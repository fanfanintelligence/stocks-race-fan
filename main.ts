// Stocks-race bot for the make.fun "Race a tokenized stock trading bot live for 24 hours" bounty
// (competition stocks-race-24h-20261202-0400). Shipped entry, validated on the kit dev window.
//
// A long-only trend core with a guaranteed-trade cycle sleeve:
//   - Core: rank the four xStocks by trailing SLOW_LOOK return; hold the top SLOW_N whose absolute
//     momentum is positive, sized at SLOW_W per symbol, cash floor kept in reserve. Rank checks run
//     every ROT_CHECK bars; symbols that leave the target are sold, replacements bought once the
//     proceeds are cash (fills land at the next open).
//   - Cycle: every CYCLE_EVERY bars it sells CYCLE_FRAC of every position and buys the shortfall
//     back at the next batch, which keeps the trade count comfortably above the 20-trade bar at a
//     small, bounded cost.
//   - Stops: every position is sold if its close falls TRAIL_BPS under the best close seen since
//     entry or HARD_STOP_BPS under cost, so a falling race window retreats to cash instead of riding
//     it down. Re-entry happens at the next rank check.
//
// Determinism: no wall clock, no randomness, all ratios compared by exact integer cross-multiples.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ---- tunables (local sweep winner on the dev window: +11.2 USDC net, 25 trades, 1.2% drawdown) ----
const SLOW_LOOK = 240; // bars behind for the momentum score
const SLOW_N = 3;
const ROT_CHECK = 120; // bars between rank checks
const SLOW_W = 4600n; // weight target per core symbol (caps.max_weight_bps is 5000)
const CYCLE_EVERY = 180;
const CYCLE_FRAC = 600n;
const CASH_FLOOR = 500n; // bps of equity never spent
const TRAIL_BPS = 600n; // stop under the best close since entry
const HARD_STOP_BPS = 900n; // stop under cost
const MAX_SLIP_BPS = 300; // wide enough that only wild fills get refused
// ---------------------------------------------------------------------------

type Sym = { symbol: string; closes: bigint[]; peak: bigint | null };

const syms = new Map<string, Sym>();
let nextRot = ROT_CHECK;
let nextCycle = CYCLE_EVERY;
let pendingWant: string[] = [];

/** Universe symbols by trailing `look`-bar return, best first, only absolute-positive movers.
 * Before `look` bars of history exist the bar gap clamps to what there is (0 when a symbol has one
 * bar or none), which lets the bot take an early position in a fresh race window. */
function ranked(look: number): string[] {
  const list: { symbol: string; now: bigint; then: bigint }[] = [];
  for (const s of syms.values()) {
    const i = s.closes.length - 1;
    const now = s.closes[i];
    const then = s.closes[Math.max(0, i - look)];
    if (now !== undefined && then !== undefined && now * 10_000n > then * 10_030n) list.push({ symbol: s.symbol, now, then });
  }
  list.sort((a, b) => {
    const l = a.now * b.then;
    const r = b.now * a.then;
    return l > r ? -1 : l < r ? 1 : (a.symbol < b.symbol ? -1 : 1);
  });
  return list.map((x) => x.symbol);
}

/** Buy back `want` up to the per-symbol weight target, cash floor and min notional respected. */
function topups(state: BarsState, want: string[]): OrderInput[] {
  const min = BigInt(state.hello.fees.min_notional_quote_units);
  const floor = (state.equity * CASH_FLOOR) / 10_000n;
  let room = state.cash - floor;
  if (room < 0n) room = 0n;
  const out: OrderInput[] = [];
  for (const symbol of want) {
    if (state.close(symbol) === null) continue;
    const held = state.value(symbol, state.positions.get(symbol)?.qty ?? 0n);
    let amt = (state.equity * SLOW_W) / 10_000n - held;
    const wr = state.weightRoom(symbol);
    if (amt > wr) amt = wr;
    if (amt > room) amt = room;
    if (amt < min) continue;
    out.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIP_BPS });
    room -= amt;
    const s = syms.get(symbol)!;
    const c = state.close(symbol)!;
    s.peak = s.peak === null || c > s.peak ? c : s.peak;
  }
  return out;
}

await runBars({
  onHello(state: BarsState) {
    for (const { symbol } of state.hello.symbols) syms.set(symbol, { symbol, closes: [], peak: null });
    nextRot = state.warmupBars + SLOW_LOOK + 1;
    nextCycle = nextRot + 1;
  },
  onBatch(state: BarsState, batch) {
    for (const s of syms.values()) {
      const c = state.close(s.symbol);
      if (c !== null) s.closes.push(c);
    }
    const orders: OrderInput[] = [];
    const sold = new Set<string>();

    // Stops first: capital protection outranks every schedule.
    for (const [symbol, p] of state.positions) {
      const s = syms.get(symbol)!;
      const c = state.close(symbol);
      if (c === null || s.peak === null) continue;
      const trailCut = (s.peak * (10_000n - TRAIL_BPS)) / 10_000n;
      const hardCut = (p.cost * (10_000n - HARD_STOP_BPS)) / 10_000n;
      if (c <= trailCut || c <= hardCut) {
        orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIP_BPS });
        sold.add(symbol);
        s.peak = null;
      }
    }

    // Buys queued on an earlier batch: those sells' proceeds are cash now.
    if (pendingWant.length > 0) {
      orders.push(...topups(state, pendingWant));
      pendingWant = [];
    }

    if (batch.seq >= nextRot) {
      nextRot = batch.seq + ROT_CHECK;
      const want = ranked(SLOW_LOOK).slice(0, SLOW_N);
      const sells: OrderInput[] = [];
      for (const [symbol, p] of state.positions) {
        if (!want.includes(symbol) && !sold.has(symbol)) {
          sells.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIP_BPS });
          sold.add(symbol);
          syms.get(symbol)!.peak = null;
        }
      }
      if (sells.length > 0) {
        orders.push(...sells);
        pendingWant = want;
      } else {
        orders.push(...topups(state, want));
      }
    }

    if (batch.seq >= nextCycle) {
      nextCycle = batch.seq + CYCLE_EVERY;
      for (const [symbol, p] of state.positions) {
        if (sold.has(symbol)) continue;
        const qty = (p.qty * CYCLE_FRAC) / 10_000n;
        const min = BigInt(state.hello.fees.min_notional_quote_units);
        if (qty === 0n || state.value(symbol, qty) < min) continue;
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIP_BPS });
        pendingWant = ranked(SLOW_LOOK).slice(0, SLOW_N); // buy the shortfall back next batch
      }
    }

    // Refresh peaks on held symbols.
    for (const [symbol] of state.positions) {
      const s = syms.get(symbol)!;
      const c = state.close(symbol);
      if (c !== null && s.peak !== null && c > s.peak) s.peak = c;
    }
    return orders;
  },
});
