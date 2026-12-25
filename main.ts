// Solana 1H paper bot: vol-adjusted momentum with risk-scaled exposure.
//
// Protocol: agent-fun/bars-replay/v1. The bot speaks through the vendored
// makefun-bars shim: each batch carries the latest bar per symbol and the
// account; the reply is a list of orders that fill at the next bar's open.
//
// Strategy (deterministic, long-only, no clock / network / randomness):
//   * First tradable bar: buy a small equal slice of every priced symbol
//     (8% of equity each). This guarantees participation and trades while
//     there is no history to rank on, without committing the book.
//   * Every 12 bars from bar 12: rank symbols by volatility-adjusted
//     momentum over the trailing 12 bars -- log return divided by the
//     realised volatility of hourly log returns (a Sharpe-like score),
//     with a shorter 6-bar score blended in so a fresh turn counts too.
//   * Target book: top-2 at 24.5% of equity each; a third name at 14%
//     only when its score is clearly positive (> 0.25), so a broad
//     uptrend gets more exposure than a narrow one. A slot whose own
//     score is not positive is halved; when every score is non-positive
//     the book goes defensive (top-1 at 12%) instead of chasing a fall.
//   * Rebalancing is two-phase because a sell's proceeds never fund a
//     buy in the same reply: on the rebalance bar send only the sells
//     that trim positions above target, on the next bar send the buys
//     that bring the book up to target. Small deviations (< 2% of
//     equity) are left alone to save fees and turnover.
//   * Between rebalances, a position that falls more than 7% below its
//     average cost is sold outright (stop-loss), checked every bar, and
//     is not rebought until the next rebalance.
//   * Orders use a generous max_slippage_bps so a normal next-open move
//     does not reject them; sizes respect the weight cap with headroom
//     and every order clears the minimum notional.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 12;          // bars of history for the main momentum score
const SHORT_LOOKBACK = 6;     // bars for the fresher blended score
const REBALANCE_EVERY = 12;   // bars between target recomputations
const FIRST_REBALANCE = 12;   // first bar with a full lookback of history
const INITIAL_WEIGHT = 0.08;  // per-symbol weight of the opening equal slice
const TOP_WEIGHT = 0.245;     // weight of each of the top-2 names (cap 25%)
const THIRD_WEIGHT = 0.14;    // weight of a clearly-positive third name
const THIRD_MIN_SCORE = 0.25;
const DEFENSIVE_WEIGHT = 0.12;
const DEADBAND = 0.035;       // ignore target deviations below 3.5% of equity (fees)
const STOP_LOSS = 0.07;       // sell a position 7% below its average cost
const MAX_SLIPPAGE_BPS = 800;

/** Latest close per symbol, one entry per batch (null before its first bar). */
const history = new Map<string, (number | null)[]>();
/** Target weights waiting for their buy phase (set on a sell-phase bar). */
let pendingTarget: Map<string, number> | null = null;
/** Symbols stopped out since the last rebalance: do not rebuy them early. */
const stoppedOut = new Set<string>();
let started = false;

/** Hourly log returns over the last `bars` steps, or null if history is short. */
function logReturns(closes: (number | null)[], bars: number): number[] | null {
  const window = closes.slice(-(bars + 1));
  if (window.length < bars + 1 || window.some((c) => c === null)) return null;
  const rets: number[] = [];
  for (let i = 1; i < window.length; i++) {
    rets.push(Math.log((window[i] as number) / (window[i - 1] as number)));
  }
  return rets;
}

/**
 * Volatility-adjusted momentum: blended 12-bar and 6-bar scores. Each leg
 * is total log return over sqrt(bars) * hourly volatility, i.e. how many
 * standard deviations the move represents. No usable history -> null.
 */
function momentumScore(closes: (number | null)[]): number | null {
  let total = 0;
  let weight = 0;
  for (const [bars, legWeight] of [[LOOKBACK, 0.65], [SHORT_LOOKBACK, 0.35]] as const) {
    const rets = logReturns(closes, bars);
    if (rets === null) continue;
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const vol = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length);
    if (vol <= 1e-12) continue;
    total += legWeight * (rets.reduce((a, b) => a + b, 0) / (vol * Math.sqrt(bars)));
    weight += legWeight;
  }
  return weight === 0 ? null : total / weight;
}

/** The book we want after this rebalance, as symbol -> weight of equity. */
function targetWeights(state: BarsState): Map<string, number> {
  const scored: { symbol: string; score: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    if (state.close(symbol) === null) continue;
    const score = momentumScore(history.get(symbol) ?? []);
    if (score !== null) scored.push({ symbol, score });
  }
  const target = new Map<string, number>();
  if (scored.length === 0) return target;
  // Best score first; symbol name breaks ties deterministically.
  scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  if (scored[0].score <= 0) {
    // Nothing is trending up: hold a small stake in the least-bad name
    // and keep the rest in cash rather than fight the tape.
    target.set(scored[0].symbol, DEFENSIVE_WEIGHT);
    return target;
  }
  for (let rank = 0; rank < Math.min(3, scored.length); rank++) {
    const { symbol, score } = scored[rank];
    let weight: number;
    if (rank < 2) weight = TOP_WEIGHT;
    else if (score > THIRD_MIN_SCORE) weight = THIRD_WEIGHT;
    else break;
    if (score <= 0) weight *= 0.5;
    target.set(symbol, weight);
  }
  return target;
}

function positionValue(state: BarsState, symbol: string): bigint {
  const held = state.positions.get(symbol);
  return held ? state.value(symbol, held.qty) : 0n;
}

/** Sells trimming every position down to its target weight. */
function sellOrders(state: BarsState, target: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  for (const symbol of [...state.positions.keys()].sort()) {
    const held = state.positions.get(symbol)!;
    const want = (target.get(symbol) ?? 0) * equity;
    const have = Number(positionValue(state, symbol));
    const excess = have - want;
    if (excess <= DEADBAND * equity || have <= 0) continue;
    // Sell the excess fraction; a zero target sells everything (no dust).
    const qty = want === 0 ? held.qty : (held.qty * BigInt(Math.floor(excess))) / BigInt(Math.floor(have));
    if (qty > 0n) {
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders;
}

/** Buys lifting positions up to target, bounded by cash and the caps. */
function buyOrders(state: BarsState, target: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  let cash = state.cash;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  for (const symbol of [...target.keys()].sort()) {
    if (stoppedOut.has(symbol)) continue;
    const want = BigInt(Math.floor((target.get(symbol) ?? 0) * equity));
    const deficit = want - positionValue(state, symbol);
    if (Number(deficit) <= DEADBAND * equity) continue;
    let amount = deficit;
    if (amount > cash) amount = cash;
    const room = state.weightRoom(symbol);
    if (amount > room) amount = room;
    if (amount < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cash -= amount;
  }
  return orders;
}

/** Sell any position trading well below its average cost. */
function stopLossOrders(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const symbol of [...state.positions.keys()].sort()) {
    const held = state.positions.get(symbol)!;
    if (held.cost <= 0n) continue;
    const value = positionValue(state, symbol);
    if (Number(value) < Number(held.cost) * (1 - STOP_LOSS)) {
      orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      stoppedOut.add(symbol);
    }
  }
  return orders;
}

/** The first tradable bar: an equal small slice of every priced symbol. */
function openingOrders(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  let cash = state.cash;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  for (const { symbol } of state.hello.symbols) {
    if (state.close(symbol) === null) continue;
    let amount = BigInt(Math.floor(INITIAL_WEIGHT * Number(state.equity)));
    if (amount > cash) amount = cash;
    const room = state.weightRoom(symbol);
    if (amount > room) amount = room;
    if (amount < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cash -= amount;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      const close = state.close(symbol);
      closes.push(close === null ? null : Number(close));
      history.set(symbol, closes);
    }
    if (state.warmingUp) return [];
    const seq = batch.seq - state.warmupBars;
    if (!started) {
      started = true;
      return openingOrders(state);
    }
    if (pendingTarget !== null) {
      const target = pendingTarget;
      pendingTarget = null;
      return buyOrders(state, target);
    }
    if (seq >= FIRST_REBALANCE && (seq - FIRST_REBALANCE) % REBALANCE_EVERY === 0) {
      stoppedOut.clear();
      const target = targetWeights(state);
      const sells = sellOrders(state, target);
      if (sells.length > 0) {
        pendingTarget = target;
        return sells;
      }
      return buyOrders(state, target);
    }
    return stopLossOrders(state);
  },
});
