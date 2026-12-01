// Slow-regime ride with hold discipline — a long-only cbBTC bot for
// agent-fun/bars-replay/v1.
//
// Idea: the 1-minute tape is mostly noise (about 7 bps of per-minute
// standard deviation against a slow drift), and a full-size round trip
// costs roughly 33 bps once fee, slippage and pool impact are counted.
// Fast signals therefore churn themselves to death: every whipsaw exit
// and re-entry pays the round trip again. This bot trades rarely and
// only with the slow regime: it enters when the fast EMA crosses above
// the slow EMA while the slow EMA itself is not falling, then holds for
// a minimum time and only leaves on the cross back. Three guards bound
// the damage on a window that turns down instead of up: a catastrophic
// stop on the position's cost, an equity drawdown guard that flattens
// the book and pauses new entries, and volatility-adaptive sizing that
// halves the stake when 1-minute bars get unusually wild. Buys are also
// capped so their estimated price impact stays small against the pool
// depth at the latest close.
//
// Everything is deterministic: plain float64 arithmetic over the bars
// received, no clock, no environment, no randomness.

import { BPS, runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// --- strategy parameters -------------------------------------------------
const FAST_SPAN = 30;
const SLOW_SPAN = 150;
/** Bars a fresh position must be held before a cross-back may exit it. */
const MIN_HOLD_BARS = 90;
/** Bars of slow-EMA history the slope confirmation looks back over. */
const SLOPE_BARS = 30;
/** ATR(14) above this, in bps of price, halves the buy size. */
const VOL_HALF_ATR_BPS = 20;
/** A buy is capped so its estimated impact stays under this many bps. */
const MAX_IMPACT_BPS = 15;
/** Exit when the position is worth less than this share of its cost. */
const HARD_STOP_NUM = 97n;
const HARD_STOP_DEN = 100n;
/** Flatten when equity falls this far below its running peak (bps). */
const GUARD_BPS = 300;
/** Bars to pause new entries after a guard flatten. */
const GUARD_PAUSE_BARS = 240;
/** Orders past this far from the latest close are refused, not filled. */
const MAX_SLIPPAGE_BPS = 100;
const ATR_BARS = 14;

/** One EMA over raw price units, seeded as the mean of its first span. */
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function emaStep(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) {
    e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
  }
}

interface Series {
  fast: Ema;
  slow: Ema;
  /** fast - slow after the previous bar, once both EMAs are set. */
  prevGap: number | null;
  /** fast - slow after this bar, once both EMAs are set. */
  gap: number | null;
  /** Slow EMA value SLOPE_BARS bars ago, for the slope confirmation. */
  slowHistory: number[];
  /** True ranges of the last ATR_BARS bars, oldest first. */
  ranges: number[];
  prevClose: number | null;
}

const series = new Map<string, Series>();

function pushBar(symbol: string, o: number, h: number, l: number, c: number): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = {
      fast: { span: FAST_SPAN, warm: [], value: null },
      slow: { span: SLOW_SPAN, warm: [], value: null },
      prevGap: null,
      gap: null,
      slowHistory: [],
      ranges: [],
      prevClose: null,
    };
    series.set(symbol, s);
  }
  emaStep(s.fast, c);
  emaStep(s.slow, c);
  s.prevGap = s.gap;
  s.gap = s.fast.value !== null && s.slow.value !== null ? s.fast.value - s.slow.value : null;
  if (s.slow.value !== null) {
    s.slowHistory.push(s.slow.value);
    if (s.slowHistory.length > SLOPE_BARS + 1) s.slowHistory.shift();
  }
  const tr = s.prevClose === null ? h - l : Math.max(h - l, Math.abs(h - s.prevClose), Math.abs(l - s.prevClose));
  s.ranges.push(tr);
  if (s.ranges.length > ATR_BARS) s.ranges.shift();
  s.prevClose = c;
  return s;
}

/** ATR(14) in bps of the latest close, or null before enough bars. */
function atrBps(s: Series, close: number): number | null {
  if (s.ranges.length < ATR_BARS || close <= 0) return null;
  const mean = s.ranges.reduce((a, x) => a + x, 0) / s.ranges.length;
  return (mean / close) * 10000;
}

let peakEquity = 0n;
let heldBars = 0;
let pausedUntilSeq = -1;

await runBars({
  onBatch(state: BarsState, batch) {
    const symbol = state.hello.symbols[0].symbol;
    for (const bar of batch.bars) {
      if (bar.symbol === symbol) pushBar(symbol, Number(bar.o), Number(bar.h), Number(bar.l), Number(bar.c));
    }
    if (state.warmingUp) return [];
    if (state.equity > peakEquity) peakEquity = state.equity;
    if (peakEquity === 0n) peakEquity = state.equity;

    const s = series.get(symbol);
    if (s === undefined) return [];
    const held = state.positions.get(symbol);
    const close = state.close(symbol);
    if (close === null) return [];

    // --- exits first ------------------------------------------------------
    if (held !== undefined) {
      heldBars += 1;
      const value = state.value(symbol, held.qty);
      const guardHit = state.equity * 10000n < peakEquity * BigInt(10000 - GUARD_BPS);
      const stopHit = value * HARD_STOP_DEN < held.cost * HARD_STOP_NUM;
      const crossBack = heldBars >= MIN_HOLD_BARS && s.prevGap !== null && s.gap !== null && s.gap < 0 && s.prevGap >= 0;
      if (guardHit || stopHit || crossBack) {
        if (guardHit) pausedUntilSeq = state.seq + GUARD_PAUSE_BARS;
        heldBars = 0;
        const sell: SellInput = { side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [sell];
      }
      return [];
    }

    // --- entries ----------------------------------------------------------
    heldBars = 0;
    if (state.seq <= pausedUntilSeq) return [];
    if (s.prevGap === null || s.gap === null) return [];
    if (!(s.gap > 0 && s.prevGap <= 0)) return [];
    // Slope confirmation: the slow EMA must not be falling over SLOPE_BARS.
    if (s.slowHistory.length > SLOPE_BARS) {
      const then = s.slowHistory[0];
      const now = s.slowHistory[s.slowHistory.length - 1];
      if (now < then) return [];
    }
    const { caps, fees } = state.hello;
    let size = state.cash;
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    if (size > byWeight) size = byWeight;
    // Depth-aware cap: keep the estimated impact under MAX_IMPACT_BPS.
    const depth = state.depthAt(symbol);
    if (depth !== null && depth.length > 0) {
      // impact = amount / depth (both in quote micro-units), so cap amount.
      const cap = (BigInt(MAX_IMPACT_BPS) * depth[0]) / 10000n;
      if (size > cap) size = cap;
    }
    // Volatility-adaptive sizing: halve the stake in wild bars.
    const vol = atrBps(s, Number(close));
    if (vol !== null && vol > VOL_HALF_ATR_BPS) size /= 2n;
    if (size < BigInt(fees.min_notional_quote_units)) return [];
    const buy: BuyInput = { side: 'buy', symbol, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS };
    return [buy];
  },
});
