import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { BOT_MAX_RISK, botSize, estimateNseMisCharges } from './botEngine.ts';
import {
  computeAdaptiveRiskMultiplier,
  computeEfficiencyRatio,
  computeIntradayBaselineVolume,
  computeMarketBreadth,
  computePerformanceMetrics,
  computeVolatilityAdjustedRiskPct,
  detectMarketRegime,
  detectQuantSignal,
  getAdaptiveRiskPct,
  passesCostEfficiencyGate,
  passesPreExecutionSlippageGuard,
} from './quantEngine.ts';
import {
  angelCandlesToResearchBars,
  historyChunks,
  buildHistoricalDaysFromRawMap,
  runMonteCarloSimulation,
  runWalkForwardOnDataset,
  runWalkForwardValidation,
} from './quantBacktest.ts';
import type { JournalEntry } from './types.ts';

test('computeIntradayBaselineVolume excludes opening 3 auction bars when >= 6 bars exist', () => {
  const bars = [
    { open: 100, high: 102, low: 99, close: 101, volume: 100_000 },
    { open: 101, high: 102, low: 100, close: 101, volume: 90_000 },
    { open: 101, high: 102, low: 100, close: 101, volume: 80_000 },
    { open: 101, high: 101.5, low: 100.5, close: 101, volume: 10_000 },
    { open: 101, high: 101.5, low: 100.5, close: 101, volume: 12_000 },
    { open: 101, high: 103, low: 101, close: 102.8, volume: 20_000 },
  ];
  assert.equal(computeIntradayBaselineVolume(bars), 11_000);
});

test('detectMarketRegime identifies TREND_EXPANSION vs CHOP_RANGE vs HIGH_VOLATILITY', () => {
  const chop = Array.from({ length: 10 }, (_, i) => ({
    open: i % 2 === 0 ? 100 : 100.2,
    high: 100.4,
    low: 99.8,
    close: i % 2 === 0 ? 100.2 : 100,
    volume: 5000,
  }));
  const chopRegime = detectMarketRegime(chop);
  assert.equal(chopRegime.regime, 'CHOP_RANGE');
  assert.ok(chopRegime.efficiencyRatio < 0.25);

  const trend = Array.from({ length: 12 }, (_, i) => ({
    open: 100 + i * 0.6,
    high: 100 + i * 0.6 + 0.7,
    low: 100 + i * 0.6 - 0.1,
    close: 100 + i * 0.6 + 0.55,
    volume: 10_000 + i * 1_000,
  }));
  assert.equal(detectMarketRegime(trend).regime, 'TREND_EXPANSION');
  assert.ok(computeEfficiencyRatio(trend) > 0.7);

  const highVol = Array.from({ length: 8 }, (_, i) => ({
    open: 100,
    high: 102 + (i % 2),
    low: 98,
    close: i % 2 === 0 ? 101.5 : 98.5,
    volume: 20_000,
  }));
  assert.equal(detectMarketRegime(highVol).regime, 'HIGH_VOLATILITY');
});

test('detectQuantSignal fires ORB_BREAKOUT and VWAP_PULLBACK, and blocks CHOP_RANGE & late entries', () => {
  const orbBars = [
    { open: 100, high: 101, low: 99.5, close: 100.2, volume: 15_000 },
    { open: 100.2, high: 101, low: 99.6, close: 100.4, volume: 14_000 },
    { open: 100.4, high: 101, low: 99.8, close: 100.6, volume: 13_000 },
    { open: 100.6, high: 101.0, low: 100.2, close: 100.8, volume: 5_000 },
    { open: 100.8, high: 101.0, low: 100.4, close: 100.9, volume: 5_000 },
    { open: 100.9, high: 102.2, low: 100.8, close: 102.0, volume: 12_000 },
  ];

  const orbSig = detectQuantSignal(orbBars, 10 * 60);
  assert.equal(orbSig.hasSignal, true);
  assert.equal(orbSig.direction, 'BUY');
  assert.equal(orbSig.strategy, 'ORB_BREAKOUT');
  assert.ok((orbSig.score ?? 0) > 40);

  const lateSig = detectQuantSignal(orbBars, 13 * 60 + 20);
  assert.equal(lateSig.hasSignal, false);

  const pullbackBars = [
    { open: 100, high: 101, low: 99.5, close: 100.2, volume: 15_000 },
    { open: 100.2, high: 101, low: 99.6, close: 100.4, volume: 14_000 },
    { open: 100.4, high: 101, low: 99.8, close: 100.6, volume: 13_000 },
    { open: 100.6, high: 102.2, low: 100.5, close: 102.0, volume: 12_000 },
    { open: 102.0, high: 102.4, low: 101.5, close: 101.7, volume: 6_000 },
    { open: 101.7, high: 101.8, low: 100.9, close: 101.15, volume: 5_500 },
    { open: 101.15, high: 102.5, low: 101.1, close: 102.3, volume: 11_000 },
  ];
  const pbSig = detectQuantSignal(pullbackBars, 10 * 60 + 30);
  assert.equal(pbSig.hasSignal, true);
  assert.equal(pbSig.direction, 'BUY');
  assert.equal(pbSig.strategy, 'VWAP_PULLBACK');
});

test('computeMarketBreadth and BREADTH_TREND_DRIFT gate choppy/mixed sessions and exhaustion spikes', () => {
  const bullTrend = Array.from({ length: 10 }, (_, i) => ({
    open: 100 + i * 0.08,
    high: 100 + i * 0.08 + 0.12,
    low: 100 + i * 0.08 - 0.05,
    close: 100 + i * 0.08 + 0.07,
    volume: i < 3 ? 25_000 : 10_000,
  }));
  const bearTrend = Array.from({ length: 10 }, (_, i) => ({
    open: 100 - i * 0.08,
    high: 100 - i * 0.08 + 0.05,
    low: 100 - i * 0.08 - 0.12,
    close: 100 - i * 0.08 - 0.07,
    volume: i < 3 ? 25_000 : 10_000,
  }));

  const neutralBreadth = computeMarketBreadth([bullTrend, bullTrend, bearTrend, bearTrend]);
  assert.equal(neutralBreadth.bias, 'NEUTRAL');
  assert.equal(detectQuantSignal(bullTrend, 10 * 60 + 15, neutralBreadth).hasSignal, false);

  const bullBreadth = computeMarketBreadth([bullTrend, bullTrend, bullTrend, bearTrend]);
  assert.equal(bullBreadth.bias, 'BULLISH');
  const driftSig = detectQuantSignal(bullTrend, 10 * 60 + 15, bullBreadth);
  assert.equal(driftSig.hasSignal, true);
  assert.equal(driftSig.strategy, 'BREADTH_TREND_DRIFT');
  assert.equal(driftSig.direction, 'BUY');

  // Exhaustion volume spike (> 1.6x baseline) must be rejected by BREADTH_TREND_DRIFT
  const climaxBars = [...bullTrend.slice(0, -1), { ...bullTrend[bullTrend.length - 1], volume: 30_000 }];
  assert.equal(detectQuantSignal(climaxBars, 10 * 60 + 15, bullBreadth).hasSignal, false);
});

test('volatility-adjusted risk, slippage guard, cost gate, and statistical edge gate enforce capital safety', () => {
  assert.equal(
    getAdaptiveRiskPct({ regime: 'TREND_EXPANSION', consecutiveLosses: 0, drawdownPct: 0 }),
    BOT_MAX_RISK
  );
  assert.equal(
    computeAdaptiveRiskMultiplier({ regime: 'HIGH_VOLATILITY', consecutiveLosses: 2, drawdownPct: 6.5 }),
    0.4
  );

  const volRiskNormal = computeVolatilityAdjustedRiskPct({
    regime: 'TREND_EXPANSION',
    atrPct: 0.25,
    consecutiveLosses: 0,
    drawdownPct: 0,
  });
  const volRiskHigh = computeVolatilityAdjustedRiskPct({
    regime: 'HIGH_VOLATILITY',
    atrPct: 0.60,
    consecutiveLosses: 1,
    drawdownPct: 4,
  });
  assert.ok(volRiskNormal <= BOT_MAX_RISK);
  assert.ok(volRiskHigh < volRiskNormal);

  assert.equal(botSize({ capital: 100_000, entry: 500, sl: 495, riskPct: 0.1 }), botSize({ capital: 100_000, entry: 500, sl: 495, riskPct: 0.03 }));
  assert.ok(estimateNseMisCharges(1_000_000) < 300);

  assert.equal(
    passesPreExecutionSlippageGuard({ signalPrice: 1000, liveLtp: 1001, atr: 3, direction: 'BUY' }),
    true
  );
  assert.equal(
    passesPreExecutionSlippageGuard({ signalPrice: 1000, liveLtp: 1006, atr: 3, direction: 'BUY' }),
    false
  );

  assert.equal(
    passesCostEfficiencyGate({ capital: 5_000, entry: 500, qty: 40, riskPct: 0.03 }),
    false
  );
  assert.equal(
    passesCostEfficiencyGate({ capital: 200_000, entry: 1000, qty: 100, riskPct: 0.03 }),
    true
  );
});

test('computePerformanceMetrics and Monte Carlo simulation produce accurate statistics', () => {
  const entries: JournalEntry[] = [
    {
      id: '1', date: '2026-12-01', mode: 'paper', symbol: 'SBIN-EQ', side: 'BUY',
      entry: 800, exit: 816, qty: 250, sl: 792, t1: 810, t2: 820,
      pnl_rs: 3600, pnl_pct: 1.8, charges: 200, outcome: 'target2', reason: 'ORB', lesson: '',
    },
    {
      id: '2', date: '2026-12-02', mode: 'paper', symbol: 'INFY-EQ', side: 'BUY',
      entry: 1500, exit: 1490, qty: 150, sl: 1490, t1: 1520, t2: 1540,
      pnl_rs: -1700, pnl_pct: -0.85, charges: 200, outcome: 'stop', reason: 'ORB', lesson: '',
    },
    {
      id: '3', date: '2026-12-03', mode: 'paper', symbol: 'RELIANCE-EQ', side: 'BUY',
      entry: 1300, exit: 1326, qty: 200, sl: 1290, t1: 1315, t2: 1330,
      pnl_rs: 4900, pnl_pct: 2.45, charges: 300, outcome: 'target2', reason: 'VWAP', lesson: '',
    },
  ];
  const m = computePerformanceMetrics(entries, 200_000);
  assert.equal(m.totalTrades, 3);
  assert.ok(m.profitFactor > 4);
  assert.ok(m.sharpeRatio > 0);

  const mc = runMonteCarloSimulation([3600, -1700, 4900, 2100, -1200, 3100], 200_000, 500, 42);
  assert.equal(mc.runs, 500);
  assert.ok(mc.profitProbabilityPct > 80);
  assert.ok(mc.p95MaxDrawdownPct >= 0);
});

test('Bias-free Walk-Forward Validation passes on genuine 60-day NSE data (when cached) and synthetic stress fallback', () => {
  const researchPath = path.resolve(process.cwd(), 'research', 'nse_5m_60d.json');
  if (fs.existsSync(researchPath)) {
    const rawMap = JSON.parse(fs.readFileSync(researchPath, 'utf-8'));
    const days = buildHistoricalDaysFromRawMap(rawMap);
    const nseReport = runWalkForwardOnDataset(days, 200_000, 'HISTORICAL_NSE');
    assert.equal(nseReport.dataSource, 'HISTORICAL_NSE');
    assert.equal(nseReport.passedValidation, true);
    assert.ok(nseReport.outOfSampleQuant.expectancyRs > 0);
    assert.ok(nseReport.outOfSampleQuant.profitFactor >= 1.2);
    assert.ok(nseReport.inSampleQuant.profitFactor >= 1.1);
    assert.ok((nseReport.rollingFolds ?? []).every((f) => f.netPnlRs > 0));
    assert.equal(nseReport.robustness?.length, 10);
  }

  const fallbackReport = runWalkForwardValidation(200_000);
  assert.equal(fallbackReport.dataSource, 'SYNTHETIC_STRESS');
  assert.ok(fallbackReport.outOfSampleQuant.netPnlRs > fallbackReport.outOfSampleBaseline.netPnlRs);
  assert.ok(fallbackReport.outOfSampleQuant.profitFactor >= fallbackReport.outOfSampleBaseline.profitFactor);
  assert.ok(fallbackReport.outOfSampleQuant.maxDrawdownPct <= fallbackReport.outOfSampleBaseline.maxDrawdownPct);
  assert.ok(fallbackReport.outOfSampleQuant.sharpeRatio > fallbackReport.outOfSampleBaseline.sharpeRatio);
});

test('Angel history: ≤100-day non-overlapping chunks, and candles parsed to session bars', () => {
  const chunks = historyChunks('2026-01-01', '2026-12-23');
  assert.deepEqual(chunks[0], ['2026-01-01', '2026-04-10']);
  assert.equal(chunks[chunks.length - 1][1], '2026-12-23');
  for (let i = 1; i < chunks.length; i++) {
    assert.equal(Date.parse(chunks[i][0]) - Date.parse(chunks[i - 1][1]), 86_400_000, 'no gap, no overlap');
  }
  assert.deepEqual(historyChunks('2026-12-23', '2026-12-23'), [['2026-12-23', '2026-12-23']]);

  const bars = angelCandlesToResearchBars([
    ['2026-12-23T09:20:00+05:30', 101, 102, 100, 101.5, 900.4],
    ['2026-12-23T09:15:00+05:30', 100, 101, 99, 100.5, 1000],
    ['2026-12-23T09:15:00+05:30', 100, 101, 99, 100.5, 1000], // overlapping chunk repeat
    ['2026-12-23T15:30:00+05:30', 1, 1, 1, 1, 1], // closing auction, not a session bar
    ['bad', 1, 1, 1, 1, 1],
  ]);
  assert.deepEqual(bars.map((b) => b.time), ['09:15', '09:20']);
  assert.deepEqual(bars[1], { date: '2026-12-23', time: '09:20', minutes: 560, open: 101, high: 102, low: 100, close: 101.5, volume: 900 });
});
