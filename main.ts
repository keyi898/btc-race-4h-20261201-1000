// Long-biased clip oscillator for cbBTC 1-minute bars (agent-fun/bars-replay/v1).
//
// Cost structure drives the design. A fill pays a 4 bps fee, 2 bps of modelled
// slippage and constant-product impact against the bar's open depth. Impact
// scales with order size: at the dev window's ~750k USDC depth a 100 USDC clip
// pays ~1.3 bps of impact while a 1,000 USDC order pays ~13 bps, so a round
// trip in minimum-size clips costs ~15 bps instead of ~26 bps full-size.
// One-minute closes move only ~5 bps on average, so the bot never chases a
// single bar; it harvests multi-bar excursions around a moving average while
// staying mostly long:
//
//   - Base weight 75% of equity in CBBTC, reached and held in 100 USDC clips,
//     at most one order per batch.
//   - Dip add: when the close sits at least 25 bps below the 20-bar SMA, buy
//     one clip (never above 95% weight).
//   - Pop trim: when the close sits at least 35 bps above the SMA, sell one
//     clip (never below 30% weight), banking the excursion.
//   - Otherwise walk one clip per bar back toward the base weight when the
//     position is a clip under it, or two clips over it.
//   - Drawdown brake: if equity falls under 90% of its peak, the base drops
//     to 10% and dip adds stop until the run ends (insurance for the race
//     window's 25% max-drawdown guardrail).
//   - Trade-count safeguard: from seq 150, if filled trades lag the pace
//     needed for 20 fills in a 240-bar window, spend minimum-size round
//     trips on bars where the oscillator has no order of its own — buying
//     dips and selling pops while there is time to be choosy, alternating
//     blindly only from seq 215, when the count matters more than the price.
//   - Buys are skipped when the latest close depth implies more than 30 bps
//     of own impact for a clip, so a thin pool cannot tax the entry.
//
// Every order carries max_slippage_bps 150: wide enough that ordinary
// minute-to-minute moves never reject a fill, tight enough to refuse a
// pathological print. Deterministic: no wall clock, no environment reads,
// no randomness; the same bars always produce the same orders.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SMA_BARS = 20;
const BASE_WEIGHT_BPS = 7500;
const BRAKE_WEIGHT_BPS = 1000;
const DIP_ADD_BPS = 25;
const POP_TRIM_BPS = 35;
const DIP_CAP_BPS = 9500;
const POP_FLOOR_BPS = 3000;
const BRAKE_DRAWDOWN_BPS = 1000;
const MAX_IMPACT_BPS = 30n;
const MAX_SLIPPAGE_BPS = 150;
const BPS_DEN = 10000n;

const closes: number[] = [];
let peakEquity: bigint | null = null;
let brakeOn = false;
let filledTrades = 0;
let safeguardTurn = 0;

/** Quantity whose value at `close` is at least `clip` quote units (rounded up). */
function qtyForValue(state: BarsState, symbol: string, clip: bigint, close: bigint): bigint {
  const meta = state.symbols.get(symbol);
  if (meta === undefined || close <= 0n) return 0n;
  const num = clip * 10n ** BigInt(meta.qty_scale + meta.price_scale);
  const den = close * 10n ** BigInt(state.hello.capital.quote_scale);
  return (num + den - 1n) / den;
}

function clipBuy(state: BarsState, symbol: string, clip: bigint): OrderInput | null {
  const amount = state.cash < clip ? state.cash : clip;
  if (amount < BigInt(state.hello.fees.min_notional_quote_units)) return null;
  const impact = state.impactBps(symbol, amount);
  if (impact !== null && impact > MAX_IMPACT_BPS) return null;
  return { side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function clipSell(state: BarsState, symbol: string, clip: bigint, close: bigint): OrderInput | null {
  const held = state.positions.get(symbol);
  if (held === undefined || held.qty <= 0n) return null;
  let qty = qtyForValue(state, symbol, clip, close);
  if (qty > held.qty) qty = held.qty;
  if (qty <= 0n) return null;
  if (qty < held.qty && state.value(symbol, qty, close) < BigInt(state.hello.fees.min_notional_quote_units)) return null;
  return { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    const symbol = state.hello.symbols[0]!.symbol;
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && !fill.client_id.startsWith('_')) filledTrades++;
    }
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    closes.push(Number(bar.c));

    if (peakEquity === null || state.equity > peakEquity) peakEquity = state.equity;
    if (state.equity * BPS_DEN < peakEquity * (BPS_DEN - BigInt(BRAKE_DRAWDOWN_BPS))) brakeOn = true;
    if (state.warmingUp) return [];

    const clip = BigInt(state.hello.fees.min_notional_quote_units);
    const held = state.positions.get(symbol);
    const heldValue = held === undefined ? 0n : state.value(symbol, held.qty, close);
    const baseBps = brakeOn ? BRAKE_WEIGHT_BPS : BASE_WEIGHT_BPS;
    const baseValue = (state.equity * BigInt(baseBps)) / BPS_DEN;

    let order: OrderInput | null = null;
    let devBps: number | null = null;
    if (closes.length < SMA_BARS) {
      if (baseValue - heldValue >= clip) order = clipBuy(state, symbol, clip);
    } else {
      let sum = 0;
      for (let i = closes.length - SMA_BARS; i < closes.length; i++) sum += closes[i]!;
      const sma = sum / SMA_BARS;
      devBps = ((Number(bar.c) - sma) / sma) * 10000;
      if (!brakeOn && devBps <= -DIP_ADD_BPS && heldValue * BPS_DEN < state.equity * BigInt(DIP_CAP_BPS)) {
        order = clipBuy(state, symbol, clip);
      } else if (devBps >= POP_TRIM_BPS && heldValue * BPS_DEN > state.equity * BigInt(POP_FLOOR_BPS)) {
        order = clipSell(state, symbol, clip, close);
      } else if (baseValue - heldValue >= clip) {
        order = clipBuy(state, symbol, clip);
      } else if (heldValue - baseValue >= clip * 2n) {
        order = clipSell(state, symbol, clip, close);
      }
    }

    if (order === null) {
      const seq = batch.seq;
      const lagging =
        (seq >= 150 && filledTrades < 12) ||
        (seq >= 190 && filledTrades < 17) ||
        (seq >= 215 && filledTrades < 20);
      if (lagging) {
        safeguardTurn++;
        if (seq < 215 && devBps !== null && devBps < 0) {
          order = clipBuy(state, symbol, clip);
        } else if (seq < 215 && devBps !== null && devBps > 0) {
          order = clipSell(state, symbol, clip, close);
        } else {
          order =
            safeguardTurn % 2 === 1
              ? (clipBuy(state, symbol, clip) ?? clipSell(state, symbol, clip, close))
              : (clipSell(state, symbol, clip, close) ?? clipBuy(state, symbol, clip));
        }
      }
    }
    return order === null ? [] : [order];
  },
});
