import {
  BOT_MAX_RISK,
  botEma,
  botTick,
  botVwap,
  estimateNseMisCharges,
} from './botEngine.ts';
import type {
  BotSignalSnapshot,
  CandleBar,
  DriftParams,
  JournalEntry,
  MarketBreadthSnapshot,
  MarketRegime,
  PerformanceMetrics,
  RegimeSnapshot,
  StrategyId,
  TradeDirection,
} from './types.ts';

/**
 * Tuned parameters of the live BREADTH_TREND_DRIFT strategy. They were chosen on
 * the same 60 days used to backtest them, so they are in-sample by construction:
 * research/validation_report.json and the live gates hold them to account.
 * Change any value -> bump STRATEGY_VERSION -> re-run `npm run research`.
 */
export const STRATEGY_VERSION = 'breadth-drift-v1';
export const DRIFT_PARAMS: DriftParams = {
  windowStartMin: 10 * 60,
  windowEndMin: 10 * 60 + 30,
  minEfficiency: 0.25,
  maxRvol: 1.6,
  slAtr: 4.0,
  breadthPct: 0.6,
};

type MinimalBar = Pick<CandleBar, 'open' | 'high' | 'low' | 'close' | 'volume'>;

/**
 * Average True Range (ATR) over `period` closed bars.
 */
export function computeAtr(candles: MinimalBar[], period = 14): number {
  if (candles.length === 0) return 0;
  if (candles.length === 1) return Math.max(0, candles[0].high - candles[0].low);

  const trs: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const cur = candles[i];
    const prevClose = candles[i - 1].close;
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prevClose),
      Math.abs(cur.low - prevClose)
    );
    trs.push(tr);
  }
  const window = trs.slice(-Math.min(period, trs.length));
  return window.reduce((a, b) => a + b, 0) / window.length;
}

/**
 * Kaufman Efficiency Ratio in [0, 1]: net directional displacement divided by
 * total path length over the last `period` bars. High values indicate clean trends;
 * low values indicate choppy mean-reversion.
 */
export function computeEfficiencyRatio(candles: MinimalBar[], period = 8): number {
  if (candles.length < 3) return 0;
  const slice = candles.slice(-Math.min(period + 1, candles.length));
  const netMove = Math.abs(slice[slice.length - 1].close - slice[0].close);
  let pathLen = 0;
  for (let i = 1; i < slice.length; i++) {
    pathLen += Math.abs(slice[i].close - slice[i - 1].close);
  }
  if (pathLen <= 0) return 0;
  return Math.min(1, netMove / pathLen);
}

/**
 * Computes intraday baseline volume excluding the opening 3 auction/OR bars
 * (09:15-09:30 IST) once >= 6 bars exist, preventing opening volume spikes from
 * masking genuine mid-morning institutional flow.
 */
export function computeIntradayBaselineVolume(candles: MinimalBar[]): number {
  if (candles.length <= 1) return 0;
  const prior = candles.slice(0, -1);
  const relevant = candles.length >= 6 ? prior.slice(3) : prior;
  if (relevant.length === 0) return 0;
  return relevant.reduce((acc, c) => acc + c.volume, 0) / relevant.length;
}

/**
 * Computes cross-sectional intraday market breadth across the watchlist basket.
 * Requires >= 60% directional agreement (price vs VWAP and day open) to declare
 * a directional bias; otherwise classifies the session as NEUTRAL (mixed/chop).
 */
export function computeMarketBreadth(
  watchlistBars: Array<MinimalBar[]>,
  breadthPct = DRIFT_PARAMS.breadthPct
): MarketBreadthSnapshot {
  let bullCount = 0;
  let bearCount = 0;
  let totalSymbols = 0;

  for (const bars of watchlistBars) {
    if (bars.length < 3) continue;
    totalSymbols++;
    const last = bars[bars.length - 1];
    const dayOpen = bars[0].open;
    const vwap = botVwap(bars);
    if (last.close > vwap && last.close > dayOpen) {
      bullCount++;
    } else if (last.close < vwap && last.close < dayOpen) {
      bearCount++;
    }
  }

  const denom = Math.max(1, totalSymbols);
  const bullRatio = Number((bullCount / denom).toFixed(3));
  const bearRatio = Number((bearCount / denom).toFixed(3));

  let bias: MarketBreadthSnapshot['bias'] = 'NEUTRAL';
  if (totalSymbols >= 3) {
    if (bullRatio >= breadthPct) bias = 'BULLISH';
    else if (bearRatio >= breadthPct) bias = 'BEARISH';
  }

  return {
    bullCount,
    bearCount,
    totalSymbols,
    bullRatio,
    bearRatio,
    bias,
  };
}

/**
 * Classifies the symbol's current intraday market regime using ATR, Kaufman
 * Efficiency Ratio, Opening Range expansion ratio, and EMA9/EMA21 separation.
 */
export function detectMarketRegime(candles: MinimalBar[]): RegimeSnapshot {
  if (candles.length < 5) {
    return {
      regime: 'INSUFFICIENT_DATA',
      atr: 0,
      atrPct: 0,
      efficiencyRatio: 0,
      orWidthAtrRatio: 0,
      emaSpreadPct: 0,
      reason: 'Need at least 5 closed 5-min candles to classify regime.',
    };
  }

  const atr = computeAtr(candles, 14);
  const lastClose = candles[candles.length - 1].close;
  const atrPct = lastClose > 0 ? (atr / lastClose) * 100 : 0;
  const efficiencyRatio = computeEfficiencyRatio(candles, 8);

  const orh = Math.max(...candles.slice(0, 3).map((c) => c.high));
  const orl = Math.min(...candles.slice(0, 3).map((c) => c.low));
  const orWidthAtrRatio = atr > 0 ? (orh - orl) / atr : 0;

  const closes = candles.map((c) => c.close);
  const ema9 = botEma(closes, 9);
  const ema21 = botEma(closes, 21);
  const emaSpreadPct = lastClose > 0 ? (Math.abs(ema9 - ema21) / lastClose) * 100 : 0;

  let regime: MarketRegime = 'TREND_EXPANSION';
  let reason = `Trending expansion (ER ${efficiencyRatio.toFixed(2)}, ATR ${atrPct.toFixed(2)}%).`;

  if (atrPct > 0.75 || orWidthAtrRatio > 4.2) {
    regime = 'HIGH_VOLATILITY';
    reason = `High volatility regime (ATR ${atrPct.toFixed(2)}%, OR/ATR ${orWidthAtrRatio.toFixed(1)}x): throttling risk.`;
  } else if (efficiencyRatio < 0.24 && emaSpreadPct < 0.12) {
    regime = 'CHOP_RANGE';
    reason = `Choppy range-bound regime (ER ${efficiencyRatio.toFixed(2)}, EMA spread ${emaSpreadPct.toFixed(2)}%): standing aside.`;
  }

  return {
    regime,
    atr: Number(atr.toFixed(2)),
    atrPct: Number(atrPct.toFixed(3)),
    efficiencyRatio: Number(efficiencyRatio.toFixed(3)),
    orWidthAtrRatio: Number(orWidthAtrRatio.toFixed(2)),
    emaSpreadPct: Number(emaSpreadPct.toFixed(3)),
    reason,
  };
}

function formatMin(m: number): string {
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

function computeCandleBodyRatio(bar: MinimalBar): number {
  const range = bar.high - bar.low;
  if (range <= 0) return 0;
  return Math.abs(bar.close - bar.open) / range;
}

function scoreSignalCandidate(params: {
  rvol: number;
  efficiencyRatio: number;
  bodyRatio: number;
  emaSpreadPct: number;
  vwapDistAtr: number;
  strategy: StrategyId;
  retAtr?: number;
}): number {
  const {
    rvol,
    efficiencyRatio,
    bodyRatio,
    emaSpreadPct,
    vwapDistAtr,
    strategy,
    retAtr = 0,
  } = params;

  if (strategy === 'BREADTH_TREND_DRIFT') {
    const erScore = Math.min(45, Math.max(0, efficiencyRatio * 60));
    // Smooth institutional volume around 0.8x-1.3x baseline scores highest (avoids climax exhaustion)
    const volBalanceScore = Math.max(0, 20 - Math.abs(rvol - 1.0) * 18);
    const momentumScore = Math.min(35, Math.max(0, retAtr * 8));
    return Math.round(Math.min(100, erScore + volBalanceScore + momentumScore));
  }

  const rvolScore = Math.min(30, Math.max(0, (rvol - 0.9) * 18.75));
  const erScore = Math.min(25, Math.max(0, efficiencyRatio * 33));
  const bodyScore = Math.min(20, Math.max(0, bodyRatio * 23.5));
  const emaScore = Math.min(15, Math.max(0, emaSpreadPct * 50));
  const vwapScore =
    vwapDistAtr <= 2.2
      ? Math.max(2, 10 - Math.abs(vwapDistAtr - 0.9) * 5)
      : Math.max(0, 10 - (vwapDistAtr - 2.2) * 8);
  const strategyBonus = strategy === 'VWAP_PULLBACK' ? 3 : 0;

  return Math.round(
    Math.min(100, rvolScore + erScore + bodyScore + emaScore + vwapScore + strategyBonus)
  );
}

/**
 * Multi-strategy institutional signal detector:
 * - When `breadth` is supplied (cross-sectional watchlist context):
 *   Enforces breadth alignment (stands aside on NEUTRAL sessions) and evaluates
 *   the validated `BREADTH_TREND_DRIFT` alpha (10:00-10:30 IST, smooth ER >= 0.25,
 *   non-exhaustion RVOL <= 1.60, OR + VWAP + EMA9/21 alignment, 4.0x ATR structural SL).
 * - When `breadth` is omitted (single-symbol view): evaluates `ORB_BREAKOUT` and
 *   `VWAP_PULLBACK` with regime gating and exhaustion protection.
 */
export function detectQuantSignal(
  candles: MinimalBar[],
  istMinutes?: number,
  breadth?: MarketBreadthSnapshot,
  params: DriftParams = DRIFT_PARAMS
): BotSignalSnapshot {
  const regimeInfo = detectMarketRegime(candles);

  if (candles.length < 5) {
    const orh = candles.length > 0 ? Math.max(...candles.slice(0, 3).map((x) => x.high)) : 0;
    const orl = candles.length > 0 ? Math.min(...candles.slice(0, 3).map((x) => x.low)) : 0;
    return {
      hasSignal: false,
      direction: null,
      suggestedSl: null,
      orh: botTick(orh),
      orl: botTick(orl),
      vwap: botTick(botVwap(candles)),
      ema9: botTick(botEma(candles.map((c) => c.close), 9)),
      ema21: botTick(botEma(candles.map((c) => c.close), 21)),
      lastVolume: candles[candles.length - 1]?.volume ?? 0,
      avgPriorVolume: 0,
      volumeConfirmed: false,
      orbBreakoutConfirmed: false,
      vwapAligned: false,
      emaAligned: false,
      reason: 'Waiting for at least 5 closed 5-min candles from 09:15 IST.',
      strategy: null,
      score: 0,
      regime: regimeInfo,
    };
  }

  const orh = Math.max(...candles.slice(0, 3).map((x) => x.high));
  const orl = Math.min(...candles.slice(0, 3).map((x) => x.low));
  const vwap = botVwap(candles);
  const closes = candles.map((x) => x.close);
  const ema9 = botEma(closes, 9);
  const ema21 = botEma(closes, 21);

  const last = candles[candles.length - 1];
  const prev = candles[candles.length - 2];
  const baselineVol = computeIntradayBaselineVolume(candles);
  const rvol = baselineVol > 0 ? last.volume / baselineVol : 0;
  const bodyRatio = computeCandleBodyRatio(last);
  const atr = Math.max(regimeInfo.atr, last.close * 0.001);
  const vwapDistAtr = Math.abs(last.close - vwap) / atr;
  const retFromOpen = candles[0].open > 0 ? (last.close - candles[0].open) / candles[0].open : 0;

  const baseSnapshot = {
    orh: botTick(orh),
    orl: botTick(orl),
    vwap: botTick(vwap),
    ema9: botTick(ema9),
    ema21: botTick(ema21),
    lastVolume: last.volume,
    avgPriorVolume: Math.round(baselineVol),
    regime: regimeInfo,
  };

  if (istMinutes !== undefined && istMinutes > 13 * 60 + 15) {
    return {
      ...baseSnapshot,
      hasSignal: false,
      direction: null,
      suggestedSl: null,
      volumeConfirmed: rvol >= 1.2,
      orbBreakoutConfirmed: false,
      vwapAligned: false,
      emaAligned: false,
      strategy: null,
      score: 0,
      reason: 'Late-session filter (>13:15 IST): insufficient runway for 5%/10% targets.',
    };
  }

  // Cross-sectional Breadth-Aligned Institutional Trend Drift (validated on 60d NSE data)
  if (breadth) {
    if (breadth.bias === 'NEUTRAL') {
      return {
        ...baseSnapshot,
        hasSignal: false,
        direction: null,
        suggestedSl: null,
        volumeConfirmed: rvol <= 1.6,
        orbBreakoutConfirmed: last.close > orh || last.close < orl,
        vwapAligned: false,
        emaAligned: false,
        strategy: null,
        score: 0,
        reason: `Cross-sectional market breadth NEUTRAL (${Math.round(breadth.bullRatio * 100)}% bull / ${Math.round(breadth.bearRatio * 100)}% bear < 60%): standing aside.`,
      };
    }

    const inDriftWindow =
      istMinutes === undefined ||
      (istMinutes >= params.windowStartMin && istMinutes <= params.windowEndMin);

    if (!inDriftWindow) {
      return {
        ...baseSnapshot,
        hasSignal: false,
        direction: null,
        suggestedSl: null,
        volumeConfirmed: rvol <= 1.6,
        orbBreakoutConfirmed: last.close > orh || last.close < orl,
        vwapAligned: breadth.bias === 'BULLISH' ? last.close > vwap : last.close < vwap,
        emaAligned: breadth.bias === 'BULLISH' ? ema9 > ema21 : ema9 < ema21,
        strategy: null,
        score: 0,
        reason: `Outside ${formatMin(params.windowStartMin)}–${formatMin(params.windowEndMin)} IST breadth-drift entry window.`,
      };
    }

    const smoothTrend = regimeInfo.efficiencyRatio >= params.minEfficiency;
    const nonExhaustionVol = rvol > 0 && rvol <= params.maxRvol;

    const buyDrift =
      breadth.bias === 'BULLISH' &&
      smoothTrend &&
      nonExhaustionVol &&
      last.close > vwap &&
      ema9 > ema21 &&
      last.close > orh &&
      retFromOpen >= 0.003 &&
      retFromOpen <= 0.02;

    const sellDrift =
      breadth.bias === 'BEARISH' &&
      smoothTrend &&
      nonExhaustionVol &&
      last.close < vwap &&
      ema9 < ema21 &&
      last.close < orl &&
      -retFromOpen >= 0.003 &&
      -retFromOpen <= 0.02;

    if (buyDrift || sellDrift) {
      const direction: TradeDirection = buyDrift ? 'BUY' : 'SELL';
      const suggestedSl = botTick(
        direction === 'BUY' ? last.close - params.slAtr * atr : last.close + params.slAtr * atr
      );
      const retAtr = Math.abs(last.close - candles[0].open) / atr;
      const score = scoreSignalCandidate({
        rvol,
        efficiencyRatio: regimeInfo.efficiencyRatio,
        bodyRatio,
        emaSpreadPct: regimeInfo.emaSpreadPct,
        vwapDistAtr,
        strategy: 'BREADTH_TREND_DRIFT',
        retAtr,
      });

      return {
        ...baseSnapshot,
        hasSignal: true,
        direction,
        suggestedSl,
        volumeConfirmed: true,
        orbBreakoutConfirmed: true,
        vwapAligned: true,
        emaAligned: true,
        strategy: 'BREADTH_TREND_DRIFT',
        score,
        reason: `[Breadth Trend] ${direction} (${Math.round((direction === 'BUY' ? breadth.bullRatio : breadth.bearRatio) * 100)}% breadth, ER ${regimeInfo.efficiencyRatio.toFixed(2)}, RVOL ${rvol.toFixed(2)}x, Score ${score}/100).`,
      };
    }

    return {
      ...baseSnapshot,
      hasSignal: false,
      direction: null,
      suggestedSl: null,
      volumeConfirmed: nonExhaustionVol,
      orbBreakoutConfirmed: breadth.bias === 'BULLISH' ? last.close > orh : last.close < orl,
      vwapAligned: breadth.bias === 'BULLISH' ? last.close > vwap : last.close < vwap,
      emaAligned: breadth.bias === 'BULLISH' ? ema9 > ema21 : ema9 < ema21,
      strategy: null,
      score: 0,
      reason: !smoothTrend
        ? `Low path efficiency (ER ${regimeInfo.efficiencyRatio.toFixed(2)} < ${params.minEfficiency}).`
        : !nonExhaustionVol
          ? `Exhaustion volume spike (RVOL ${rvol.toFixed(2)}x > ${params.maxRvol}x): skipped.`
          : `Awaiting ${breadth.bias} OR + VWAP + EMA9/21 alignment (0.3%–2.0% drift).`,
    };
  }

  // Single-symbol mode (no cross-sectional breadth): Regime Gate + ORB / VWAP Pullback
  if (regimeInfo.regime === 'CHOP_RANGE') {
    return {
      ...baseSnapshot,
      hasSignal: false,
      direction: null,
      suggestedSl: null,
      volumeConfirmed: rvol >= 1.2,
      orbBreakoutConfirmed: false,
      vwapAligned: false,
      emaAligned: false,
      strategy: null,
      score: 0,
      reason: regimeInfo.reason,
    };
  }

  if (vwapDistAtr > 2.8) {
    return {
      ...baseSnapshot,
      hasSignal: false,
      direction: null,
      suggestedSl: null,
      volumeConfirmed: rvol >= 1.2,
      orbBreakoutConfirmed: last.close > orh || last.close < orl,
      vwapAligned: false,
      emaAligned: false,
      strategy: null,
      score: 0,
      reason: `Over-extended (${vwapDistAtr.toFixed(1)}x ATR from VWAP): skipping chase.`,
    };
  }

  const orbVolOk = rvol >= 1.2;
  const strongBullBody = bodyRatio >= 0.42 && last.close > last.open;
  const strongBearBody = bodyRatio >= 0.42 && last.close < last.open;

  const buyOrb =
    orbVolOk &&
    strongBullBody &&
    last.close > orh &&
    prev.close <= orh &&
    last.close > vwap &&
    ema9 > ema21;

  const sellOrb =
    orbVolOk &&
    strongBearBody &&
    last.close < orl &&
    prev.close >= orl &&
    last.close < vwap &&
    ema9 < ema21;

  if (buyOrb || sellOrb) {
    const direction: TradeDirection = buyOrb ? 'BUY' : 'SELL';
    const rawSl =
      direction === 'BUY'
        ? Math.min(last.low, last.close - 0.8 * atr)
        : Math.max(last.high, last.close + 0.8 * atr);
    const score = scoreSignalCandidate({
      rvol,
      efficiencyRatio: regimeInfo.efficiencyRatio,
      bodyRatio,
      emaSpreadPct: regimeInfo.emaSpreadPct,
      vwapDistAtr,
      strategy: 'ORB_BREAKOUT',
    });

    return {
      ...baseSnapshot,
      hasSignal: true,
      direction,
      suggestedSl: botTick(rawSl),
      volumeConfirmed: true,
      orbBreakoutConfirmed: true,
      vwapAligned: true,
      emaAligned: true,
      strategy: 'ORB_BREAKOUT',
      score,
      reason: `[ORB] ${direction} breakout (${rvol.toFixed(2)}x RVOL, ER ${regimeInfo.efficiencyRatio.toFixed(2)}, Score ${score}/100).`,
    };
  }

  const pullbackVolOk = rvol >= 1.1;
  const priorBarsAfterOr = candles.slice(3, -1);
  const hadBullBreakoutEarlier = priorBarsAfterOr.some((b) => b.close > orh);
  const hadBearBreakoutEarlier = priorBarsAfterOr.some((b) => b.close < orl);

  const touchedSupportZone =
    prev.low <= Math.max(vwap, ema9) + 0.35 * atr && prev.close >= vwap - 0.5 * atr;
  const touchedResistZone =
    prev.high >= Math.min(vwap, ema9) - 0.35 * atr && prev.close <= vwap + 0.5 * atr;

  const buyPullback =
    hadBullBreakoutEarlier &&
    pullbackVolOk &&
    strongBullBody &&
    touchedSupportZone &&
    last.close > orh &&
    last.close > prev.high &&
    last.close > vwap &&
    ema9 > ema21;

  const sellPullback =
    hadBearBreakoutEarlier &&
    pullbackVolOk &&
    strongBearBody &&
    touchedResistZone &&
    last.close < orl &&
    last.close < prev.low &&
    last.close < vwap &&
    ema9 < ema21;

  if (buyPullback || sellPullback) {
    const direction: TradeDirection = buyPullback ? 'BUY' : 'SELL';
    const rawSl =
      direction === 'BUY'
        ? Math.min(last.low, prev.low)
        : Math.max(last.high, prev.high);
    const score = scoreSignalCandidate({
      rvol,
      efficiencyRatio: regimeInfo.efficiencyRatio,
      bodyRatio,
      emaSpreadPct: regimeInfo.emaSpreadPct,
      vwapDistAtr,
      strategy: 'VWAP_PULLBACK',
    });

    return {
      ...baseSnapshot,
      hasSignal: true,
      direction,
      suggestedSl: botTick(rawSl),
      volumeConfirmed: true,
      orbBreakoutConfirmed: true,
      vwapAligned: true,
      emaAligned: true,
      strategy: 'VWAP_PULLBACK',
      score,
      reason: `[VWAP Pullback] ${direction} continuation (${rvol.toFixed(2)}x RVOL, ER ${regimeInfo.efficiencyRatio.toFixed(2)}, Score ${score}/100).`,
    };
  }

  const bullishBias = last.close >= vwap || ema9 >= ema21;
  return {
    ...baseSnapshot,
    hasSignal: false,
    direction: null,
    suggestedSl: null,
    volumeConfirmed: orbVolOk,
    orbBreakoutConfirmed: last.close > orh || last.close < orl,
    vwapAligned: bullishBias ? last.close > vwap : last.close < vwap,
    emaAligned: bullishBias ? ema9 > ema21 : ema9 < ema21,
    strategy: null,
    score: 0,
    reason: !orbVolOk
      ? `RVOL ${rvol.toFixed(2)}x < 1.20x intraday baseline.`
      : 'No qualified ORB or VWAP Pullback setup.',
  };
}

/**
 * Dynamic Anti-Martingale Risk Multiplier in [0.40, 1.00].
 */
export function computeAdaptiveRiskMultiplier(params: {
  regime: MarketRegime;
  consecutiveLosses: number;
  drawdownPct: number;
}): number {
  let mult = 1.0;

  if (params.regime === 'HIGH_VOLATILITY') {
    mult *= 0.65;
  } else if (params.regime === 'CHOP_RANGE') {
    mult *= 0.5;
  }

  if (params.consecutiveLosses >= 2) {
    mult *= 0.55;
  } else if (params.consecutiveLosses === 1) {
    mult *= 0.8;
  }

  if (params.drawdownPct >= 6) {
    mult *= 0.6;
  } else if (params.drawdownPct >= 3) {
    mult *= 0.8;
  }

  return Number(Math.max(0.4, Math.min(1.0, mult)).toFixed(2));
}

export function getAdaptiveRiskPct(params: {
  regime: MarketRegime;
  consecutiveLosses: number;
  drawdownPct: number;
}): number {
  return BOT_MAX_RISK * computeAdaptiveRiskMultiplier(params);
}

/**
 * Volatility-adjusted + drawdown-throttled risk fraction in [0.006, 0.03].
 * Targets a baseline 0.25% 5-min ATR and scales risk down smoothly during
 * high-volatility stocks/days or consecutive-loss drawdowns.
 */
export function computeVolatilityAdjustedRiskPct(params: {
  regime: MarketRegime;
  atrPct: number;
  consecutiveLosses: number;
  drawdownPct: number;
}): number {
  const { regime, atrPct, consecutiveLosses, drawdownPct } = params;
  const volScalar =
    atrPct > 0 ? Math.min(1.0, Math.max(0.55, 0.25 / Math.max(0.15, atrPct))) : 1.0;
  const adaptiveMult = computeAdaptiveRiskMultiplier({
    regime,
    consecutiveLosses,
    drawdownPct,
  });
  const raw = 0.025 * volScalar * adaptiveMult;
  return Number(Math.max(0.006, Math.min(BOT_MAX_RISK, raw)).toFixed(4));
}

/**
 * Pre-execution slippage guard: rejects entries where live LTP has already drifted
 * adversely past `max(0.25%, 0.5 * ATR)` from the closed signal candle price.
 */
export function passesPreExecutionSlippageGuard(params: {
  signalPrice: number;
  liveLtp: number;
  atr: number;
  direction: TradeDirection;
}): boolean {
  const { signalPrice, liveLtp, atr, direction } = params;
  if (signalPrice <= 0 || liveLtp <= 0) return false;
  const d = direction === 'BUY' ? 1 : -1;
  const adverseSlip = (liveLtp - signalPrice) * d;
  const maxAllowed = Math.max(liveLtp * 0.0025, 0.5 * Math.max(0, atr));
  return adverseSlip <= maxAllowed;
}

/**
 * Cost-efficiency gate: rejects trades where round-trip brokerage + taxes +
 * estimated 6 bps slippage consume more than 25% of the trade's risk budget.
 */
export function passesCostEfficiencyGate(params: {
  capital: number;
  entry: number;
  qty: number;
  riskPct?: number;
  slippageBps?: number;
}): boolean {
  const { capital, entry, qty, riskPct = BOT_MAX_RISK, slippageBps = 6 } = params;
  if (capital <= 0 || entry <= 0 || qty < 1) return false;
  const turnover = 2 * qty * entry;
  const totalFriction =
    estimateNseMisCharges(turnover) + (turnover * (slippageBps / 10_000)) / 2;
  const riskBudget = capital * Math.min(BOT_MAX_RISK, riskPct);
  return totalFriction <= riskBudget * 0.25;
}

/**
 * Computes institutional performance & risk-adjusted return metrics from
 * closed journal entries.
 */
export function computePerformanceMetrics(
  entries: JournalEntry[],
  startingCapital = 100_000
): PerformanceMetrics {
  const totalTrades = entries.length;
  if (totalTrades === 0) {
    return {
      totalTrades: 0,
      wins: 0,
      losses: 0,
      winRatePct: 0,
      profitFactor: 0,
      netPnlRs: 0,
      grossPnlRs: 0,
      totalChargesRs: 0,
      costDragPct: 0,
      expectancyRs: 0,
      avgWinRs: 0,
      avgLossRs: 0,
      payoffRatio: 0,
      maxDrawdownPct: 0,
      sharpeRatio: 0,
      sortinoRatio: 0,
      currentDrawdownPct: 0,
    };
  }

  let wins = 0;
  let losses = 0;
  let grossWins = 0;
  let grossLosses = 0;
  let netPnlRs = 0;
  let totalChargesRs = 0;

  let equity = startingCapital > 0 ? startingCapital : 100_000;
  let peak = equity;
  let maxDrawdownPct = 0;
  const returns: number[] = [];

  for (const e of entries) {
    const r = equity > 0 ? e.pnl_rs / equity : 0;
    returns.push(r);
    equity += e.pnl_rs;
    if (equity > peak) peak = equity;
    const ddPct = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;

    netPnlRs += e.pnl_rs;
    totalChargesRs += e.charges;
    if (e.pnl_rs > 0) {
      wins++;
      grossWins += e.pnl_rs;
    } else if (e.pnl_rs < 0) {
      losses++;
      grossLosses += Math.abs(e.pnl_rs);
    }
  }

  const grossPnlRs = netPnlRs + totalChargesRs;
  const winRatePct = (wins / totalTrades) * 100;
  const avgWinRs = wins > 0 ? grossWins / wins : 0;
  const avgLossRs = losses > 0 ? grossLosses / losses : 0;
  const profitFactor = grossLosses > 0 ? grossWins / grossLosses : grossWins > 0 ? 99.99 : 0;
  const payoffRatio = avgLossRs > 0 ? avgWinRs / avgLossRs : avgWinRs > 0 ? 99.99 : 0;
  const expectancyRs = netPnlRs / totalTrades;
  const costDragPct =
    Math.abs(grossPnlRs) > 0 ? (totalChargesRs / Math.abs(grossPnlRs)) * 100 : 0;

  const meanR = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance =
    returns.length > 1
      ? returns.reduce((acc, r) => acc + (r - meanR) ** 2, 0) / (returns.length - 1)
      : 0;
  const stdR = Math.sqrt(variance);
  const downsideSq = returns.filter((r) => r < 0).reduce((acc, r) => acc + r ** 2, 0);
  const downsideStd =
    returns.length > 1 ? Math.sqrt(downsideSq / (returns.length - 1)) : 0;

  const annFactor = Math.sqrt(252);
  const sharpeRatio = stdR > 0 ? (meanR / stdR) * annFactor : 0;
  const sortinoRatio = downsideStd > 0 ? (meanR / downsideStd) * annFactor : 0;

  return {
    totalTrades,
    wins,
    losses,
    winRatePct: Number(winRatePct.toFixed(2)),
    profitFactor: Number(profitFactor.toFixed(2)),
    netPnlRs: Number(netPnlRs.toFixed(2)),
    grossPnlRs: Number(grossPnlRs.toFixed(2)),
    totalChargesRs: Number(totalChargesRs.toFixed(2)),
    costDragPct: Number(costDragPct.toFixed(2)),
    expectancyRs: Number(expectancyRs.toFixed(2)),
    avgWinRs: Number(avgWinRs.toFixed(2)),
    avgLossRs: Number(avgLossRs.toFixed(2)),
    payoffRatio: Number(payoffRatio.toFixed(2)),
    maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
    sharpeRatio: Number(sharpeRatio.toFixed(2)),
    sortinoRatio: Number(sortinoRatio.toFixed(2)),
    currentDrawdownPct: Number((peak > 0 ? ((peak - equity) / peak) * 100 : 0).toFixed(2)),
  };
}
