// Stocks race bot: slow cross-sectional momentum with a short EMA trend sleeve.
//
// The bot rebalances every 120 bars after a 240-bar warm-up. Its core target gives
// 30% of equity to each asset whose trailing 240-bar return is positive. A 10%
// sleeve is added when the 5-bar EMA is above the 20-bar EMA and the latest close
// is also above that 20-bar EMA. Per-asset targets are capped at 40% of equity and
// the whole book at 95%, below the harness 50% single-position cap. Sells are sent
// first; buys that depend on their proceeds wait for the next batch, matching the
// replay rule that same-reply sell proceeds never fund same-reply buys.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK_BARS = 240;
const REBALANCE_BARS = 120;
const CORE_BPS = 3_000n;
const SLEEVE_BPS = 1_000n;
const CAP_BPS = 4_000n;
const TOTAL_CAP_BPS = 9_500n;
const MIN_TRADE_BPS = 200n;
const PENDING_MIN_BPS = 100n;
const MAX_SLIPPAGE_BPS = 10_000;
const SCORED_BARS = 1_440;

const closes = new Map<string, (number | null)[]>();
const emaFast = new Map<string, number>();
const emaSlow = new Map<string, number>();
let firstRebalance = LOOKBACK_BARS;
let pendingTarget: Map<string, bigint> | null = null;

function updateHistory(state: BarsState, present: ReadonlySet<string>): void {
  for (const { symbol } of state.hello.symbols) {
    const close = state.close(symbol);
    const history = closes.get(symbol) ?? [];
    history.push(close === null ? null : Number(close));
    closes.set(symbol, history);
    if (close === null || !present.has(symbol)) continue;
    const value = Number(close);
    const fast = emaFast.get(symbol);
    const slow = emaSlow.get(symbol);
    emaFast.set(symbol, fast === undefined ? value : value / 3 + (fast * 2) / 3);
    emaSlow.set(symbol, slow === undefined ? value : (value * 2) / 21 + (slow * 19) / 21);
  }
}

function targetWeights(state: BarsState): Map<string, bigint> {
  const ranked: { symbol: string; ret: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const history = closes.get(symbol) ?? [];
    const now = history[state.seq];
    const then = history[state.seq - LOOKBACK_BARS];
    if (now !== null && now !== undefined && then !== null && then !== undefined && then > 0) {
      ranked.push({ symbol, ret: now / then - 1 });
    }
  }
  ranked.sort((a, b) => b.ret - a.ret);

  const weights = new Map<string, bigint>();
  for (const { symbol } of state.hello.symbols) weights.set(symbol, 0n);
  for (const { symbol, ret } of ranked.slice(0, 4)) {
    if (ret > 0) weights.set(symbol, (weights.get(symbol) ?? 0n) + CORE_BPS);
  }
  for (const { symbol } of state.hello.symbols) {
    const fast = emaFast.get(symbol);
    const slow = emaSlow.get(symbol);
    const close = state.close(symbol);
    if (fast !== undefined && slow !== undefined && close !== null && fast > slow && Number(close) > slow) {
      weights.set(symbol, (weights.get(symbol) ?? 0n) + SLEEVE_BPS);
    }
  }
  let total = 0n;
  for (const [symbol, weight] of weights) {
    const capped = weight > CAP_BPS ? CAP_BPS : weight;
    weights.set(symbol, capped);
    total += capped;
  }
  if (total > TOTAL_CAP_BPS) {
    for (const [symbol, weight] of weights) {
      weights.set(symbol, (weight * TOTAL_CAP_BPS) / total);
    }
  }
  return weights;
}

function ordersForTarget(state: BarsState, target: Map<string, bigint>, pendingPhase: boolean): OrderInput[] {
  const equity = state.equity;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const minTrade = (equity * (pendingPhase ? PENDING_MIN_BPS : MIN_TRADE_BPS)) / BPS;
  const sells: OrderInput[] = [];
  const buys: { symbol: string; notional: bigint }[] = [];

  for (const { symbol } of state.hello.symbols) {
    const position = state.positions.get(symbol);
    const qty = position?.qty ?? 0n;
    const currentValue = state.value(symbol, qty);
    const targetValue = (equity * (target.get(symbol) ?? 0n)) / BPS;
    if (targetValue < currentValue - minTrade) {
      const sellValue = currentValue - targetValue;
      const sellQty = targetValue === 0n || currentValue === 0n ? qty : (qty * sellValue) / currentValue;
      if (sellQty > 0n && (sellQty === qty || sellValue >= minNotional)) {
        sells.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    } else if (targetValue > currentValue + minTrade && state.close(symbol) !== null) {
      let notional = targetValue - currentValue;
      const room = state.weightRoom(symbol);
      if (notional > room) notional = room;
      if (notional >= minNotional) buys.push({ symbol, notional });
    }
  }

  if (sells.length > 0 && !pendingPhase) {
    pendingTarget = target;
    return sells;
  }
  let total = 0n;
  for (const buy of buys) total += buy.notional;
  const orders: OrderInput[] = [];
  for (const buy of buys) {
    const notional = total > state.cash && total > 0n ? (buy.notional * state.cash) / total : buy.notional;
    if (notional >= minNotional) {
      orders.push({ side: 'buy', symbol: buy.symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders;
}

await runBars({
  onHello(state) {
    firstRebalance = Math.max(LOOKBACK_BARS, state.warmupBars);
  },
  onBatch(state, batch) {
    updateHistory(state, new Set(batch.bars.map((bar) => bar.symbol)));
    if (state.seq >= state.warmupBars + SCORED_BARS - 1) return [];
    if (pendingTarget !== null) {
      const target = pendingTarget;
      pendingTarget = null;
      return ordersForTarget(state, target, true);
    }
    if (state.seq < firstRebalance || (state.seq - firstRebalance) % REBALANCE_BARS !== 0) return [];
    return ordersForTarget(state, targetWeights(state), false);
  },
});
