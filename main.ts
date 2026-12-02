// Breakout scale-in trend rider for the xStocks 24h race.
//
// Idea (written from scratch for this bounty): the pool prices of the four
// xStocks move in long, slow trends punctuated by flat minutes, and a full
// round trip costs ~42 bps, so the bot only trades when a real trend is
// under way and then rides it with scale-ins instead of one big bet:
//
//  * Entry: a symbol prints a new 240-bar high AND its 60-bar return is at
//    least +30 bps AND its 60-bar range is at least 50 bps wide (the market
//    is awake and moving up, not drifting on noise). At most two positions
//    at once, ranked by 60-bar return, 15% of equity each.
//  * Scale-in: while the trend persists, every fresh 30-bar high adds
//    another 8% of equity, up to a 45% position value, so a long trend is
//    ridden with growing size and each add is its own trade.
//  * Staged profit-taking: sell a third of the position at +0.8% unrealised
//    gain and half of what is left at +1.6%, banking profit while the rest
//    rides.
//  * Exit: a trailing stop 1.0% below the highest close since entry; the
//    whole position goes at once. A 15-bar cooldown follows a full exit so
//    a whipsaw does not re-enter instantly.
//  * Nothing is ever read from the wall clock, the environment or the
//    filesystem; every decision comes from the bars in the batches and the
//    account the harness reports, so two runs are byte-identical.
//
// Amounts are bigints in micro-USDC (quote units) and raw token units;
// ratios are computed in scaled integer (bps) arithmetic.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Sym = (typeof SYMBOLS)[number];

const BPS = 10_000n;
const ENTRY_LOOKBACK = 240; // bars for the breakout high
const RET_WINDOW = 60; // bars for the 60-bar return / range
const ADD_LOOKBACK = 30; // bars for scale-in highs
const RET_MIN_BPS = 30n; // 60-bar return must be >= +30 bps
const RANGE_MIN_BPS = 50n; // 60-bar range must be >= 50 bps
const ENTRY_FRAC_BPS = 1500n; // 15% of equity on entry
const ADD_FRAC_BPS = 800n; // 8% of equity per scale-in
const MAX_POS_VALUE_BPS = 4500n; // 45% of equity max position value
const MAX_POSITIONS = 2;
const COOLDOWN_BARS = 15;
const TRAIL_BPS = 100n; // 1.0% trailing stop below peak close
const TP1_BPS = 80n; // +0.8% unrealised: sell a third
const TP2_BPS = 160n; // +1.6% unrealised: sell half of the rest
const MAX_SLIPPAGE_BPS = 300;
const MIN_NOTIONAL = 1_000_000n; // 1 USDC in micro-USDC

interface Pos {
  qty: bigint;
  cost: bigint; // micro-USDC spent (fees included in notionals)
  peak: bigint; // highest close since entry
  tp1Done: boolean;
  tp2Done: boolean;
  lastExitSeq: number;
}

const closes = new Map<Sym, bigint[]>();
const pos = new Map<Sym, Pos>();

function getPos(s: Sym): Pos {
  let p = pos.get(s);
  if (p === undefined) {
    p = { qty: 0n, cost: 0n, peak: 0n, tp1Done: false, tp2Done: false, lastExitSeq: -1_000_000 };
    pos.set(s, p);
  }
  return p;
}

/** bps change from `old` to `now`, truncated toward zero (both > 0). */
function bpsChange(now: bigint, old: bigint): bigint {
  return ((now - old) * BPS) / old;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];

    // Fold in the fills the harness reports for the previous batch's orders,
    // keeping our own cost basis exact (the account's qty is already post-fill).
    for (const f of batch.fills) {
      const s = f.symbol as Sym;
      if (!SYMBOLS.includes(s)) continue;
      const p = getPos(s);
      if (f.status !== 'filled') continue;
      const qty = BigInt(f.qty);
      if (f.side === 'buy') {
        p.qty += qty;
        p.cost += BigInt(f.notional_quote_units);
        const c = state.close(s);
        if (c !== null && p.peak === 0n) p.peak = c;
      } else {
        // p.qty is still the pre-fill quantity here: this map is only
        // updated from fills, one batch after the orders were sent.
        const before = p.qty;
        if (before > 0n) p.cost = (p.cost * (before - qty)) / before;
        p.qty -= qty;
        if (p.qty <= 0n) {
          p.qty = 0n;
          p.cost = 0n;
          p.peak = 0n;
          p.tp1Done = false;
          p.tp2Done = false;
          p.lastExitSeq = state.seq;
        }
      }
    }

    // Record today's closes and update peaks.
    for (const b of batch.bars) {
      const s = b.symbol as Sym;
      if (!SYMBOLS.includes(s)) continue;
      const arr = closes.get(s) ?? [];
      arr.push(BigInt(b.c));
      if (arr.length > ENTRY_LOOKBACK + 80) arr.splice(0, arr.length - (ENTRY_LOOKBACK + 80));
      closes.set(s, arr);
      const p = pos.get(s);
      if (p !== undefined && p.qty > 0n && BigInt(b.c) > p.peak) p.peak = BigInt(b.c);
    }

    const orders: OrderInput[] = [];
    const equity = state.equity;
    if (equity <= 0n) return [];

    // --- exits and staged profit-taking -------------------------------------
    const exiting = new Set<Sym>();
    for (const s of SYMBOLS) {
      const p = pos.get(s);
      if (p === undefined || p.qty <= 0n) continue;
      const c = state.close(s);
      if (c === null) continue;
      const value = state.value(s, p.qty, c);
      const gainBps = p.cost > 0n ? ((value - p.cost) * BPS) / p.cost : 0n;
      if (p.peak > 0n && c * BPS < p.peak * (BPS - TRAIL_BPS)) {
        orders.push({ side: 'sell', symbol: s, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        exiting.add(s);
      } else if (!p.tp2Done && gainBps >= TP2_BPS) {
        const q = p.qty / 2n;
        if (q > 0n && state.value(s, q, c) >= MIN_NOTIONAL) {
          orders.push({ side: 'sell', symbol: s, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
          p.tp2Done = true;
        }
      } else if (!p.tp1Done && gainBps >= TP1_BPS) {
        const q = p.qty / 3n;
        if (q > 0n && state.value(s, q, c) >= MIN_NOTIONAL) {
          orders.push({ side: 'sell', symbol: s, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
          p.tp1Done = true;
        }
      }
    }

    // --- entries and scale-ins ----------------------------------------------
    const held = SYMBOLS.filter((s) => {
      const p = pos.get(s);
      return p !== undefined && p.qty > 0n;
    }).length;
    const openSlots = MAX_POSITIONS - held;
    const candidates: { s: Sym; ret: bigint }[] = [];

    for (const s of SYMBOLS) {
      const arr = closes.get(s) ?? [];
      if (arr.length < ENTRY_LOOKBACK + 2) continue;
      const c = arr[arr.length - 1]!;
      const c60 = arr[arr.length - 1 - RET_WINDOW]!;
      const ret = bpsChange(c, c60);
      let hi = 0n;
      let lo = -1n;
      for (let i = arr.length - RET_WINDOW - 1; i < arr.length; i++) {
        if (arr[i]! > hi) hi = arr[i]!;
        if (lo < 0n || arr[i]! < lo) lo = arr[i]!;
      }
      const range = bpsChange(hi, lo);
      let prevHi = 0n;
      for (let i = arr.length - ENTRY_LOOKBACK - 1; i < arr.length - 1; i++) prevHi = arr[i]! > prevHi ? arr[i]! : prevHi;
      const isNewHigh = c > prevHi;
      if (!isNewHigh || ret < RET_MIN_BPS || range < RANGE_MIN_BPS) continue;

      const p = pos.get(s);
      if (p !== undefined && p.qty > 0n && !exiting.has(s)) {
        // Scale-in: fresh short-window high while the trend persists.
        let addHi = 0n;
        for (let i = arr.length - ADD_LOOKBACK - 1; i < arr.length - 1; i++) addHi = arr[i]! > addHi ? arr[i]! : addHi;
        if (c > addHi) {
          const value = state.value(s, p.qty, c);
          const cap = (MAX_POS_VALUE_BPS * equity) / BPS;
          if (value < cap) {
            let spend = (ADD_FRAC_BPS * equity) / BPS;
            const room = cap - value;
            if (spend > room) spend = room;
            if (spend >= MIN_NOTIONAL) {
              orders.push({ side: 'buy', symbol: s, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
            }
          }
        }
      } else if (openSlots > 0 && state.seq - getPos(s).lastExitSeq >= COOLDOWN_BARS) {
        candidates.push({ s, ret });
      }
    }

    candidates.sort((a, b) => (a.ret > b.ret ? -1 : a.ret < b.ret ? 1 : 0));
    let cash = state.cash;
    for (const { s } of candidates.slice(0, Math.max(0, openSlots))) {
      let spend = (ENTRY_FRAC_BPS * equity) / BPS;
      const cap = (5000n * equity) / BPS; // harness max weight 50% of equity
      if (spend > cap) spend = cap;
      if (spend > cash) spend = cash;
      if (spend >= MIN_NOTIONAL) {
        orders.push({ side: 'buy', symbol: s, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cash -= spend;
      }
    }

    return orders;
  },
});
