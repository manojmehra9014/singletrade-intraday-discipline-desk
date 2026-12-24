import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { evaluateLiveGates, liveCapitalFraction } from './liveGates.ts';
import { STRATEGY_VERSION } from './quantEngine.ts';
import { buildHistoricalDaysFromRawMap, runWalkForwardOnDataset } from './quantBacktest.ts';
import { reconcileBrokerPositions } from './tradingRules.ts';
import { findLiveOrderByTag } from './smartApiClient.ts';
import type { BacktestMetrics, JournalEntry, ValidationArtifact } from './types.ts';

const metrics = (over: Partial<BacktestMetrics> = {}): BacktestMetrics => ({
  label: 'x', tradingDays: 30, skippedDays: 0, finalCapital: 0, totalReturnPct: 0, calmarRatio: 0,
  totalTrades: 40, wins: 24, losses: 16, winRatePct: 60, profitFactor: 1.6, netPnlRs: 30_000,
  grossPnlRs: 35_000, totalChargesRs: 5_000, costDragPct: 14, expectancyRs: 750, avgWinRs: 2_000,
  avgLossRs: 1_100, payoffRatio: 1.8, maxDrawdownPct: 5, sharpeRatio: 2, sortinoRatio: 3,
  currentDrawdownPct: 0, ...over,
});

const passingArtifact = (): ValidationArtifact => ({
  generatedAt: '2026-12-20T10:00:00Z',
  strategyVersion: STRATEGY_VERSION,
  firstDate: '2026-06-01',
  lastDate: '2026-12-19',
  report: {
    dataSource: 'HISTORICAL_NSE',
    inSampleBaseline: metrics(), inSampleQuant: metrics(),
    outOfSampleBaseline: metrics(), outOfSampleQuant: metrics(),
    oosExpectancyEdgeRs: 0, oosDrawdownReductionPct: 0, passedValidation: true,
    monteCarlo: { runs: 2000, p05NetRs: 1, medianNetRs: 2, p95NetRs: 3, p95MaxDrawdownPct: 9, profitProbabilityPct: 97, weeklyBreachProbPct: 5, tStat: 2.6 },
    costSensitivity: [{ label: 'stress', slippageBps: 5, feeRatePct: 0.08, netPnlRs: 9_000, profitFactor: 1.3, expectancyRs: 200, maxDrawdownPct: 6 }],
    robustness: [{ label: 'window +15m', trades: 38, profitFactor: 1.3, netPnlRs: 8_000 }],
  },
});

const paperTrades = (n: number, pnl: (i: number) => number): JournalEntry[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `p${i}`, date: `2026-11-${String((i % 28) + 1).padStart(2, '0')}`, mode: 'paper',
    symbol: 'SBIN-EQ', side: 'BUY', entry: 800, exit: 810, qty: 100, sl: 790, t1: 0, t2: 0,
    pnl_rs: pnl(i), pnl_pct: 0, charges: 100, outcome: 'time', reason: '', lesson: '',
  }));

const goodInput = () => ({
  journal: paperTrades(30, (i) => (i % 3 === 0 ? -900 : 1_200)),
  capital: 200_000,
  today: '2026-12-23',
  research: passingArtifact(),
  orderTypesConfirmed: true,
  publicIpConfigured: true,
  killSwitchReason: null,
});

const failedIds = (input: Parameters<typeof evaluateLiveGates>[0]) =>
  evaluateLiveGates(input).checks.filter((c) => !c.passed).map((c) => c.id);

test('live gates: everything in order passes; each failure is named', () => {
  assert.deepEqual(failedIds(goodInput()), []);
  assert.equal(evaluateLiveGates(goodInput()).allPassed, true);

  // No research report: every research gate fails, nothing else does.
  assert.deepEqual(
    failedIds({ ...goodInput(), research: null }),
    ['research.artifact', 'research.oos', 'research.costs', 'research.significance', 'research.robustness', 'research.tail']
  );

  const art = passingArtifact();
  assert.deepEqual(failedIds({ ...goodInput(), research: { ...art, strategyVersion: 'old-v0' } }), ['research.artifact']);
  assert.deepEqual(failedIds({ ...goodInput(), today: '2027-03-01' }), ['research.artifact']); // 71 days old
  assert.deepEqual(failedIds({ ...goodInput(), research: { ...art, report: { ...art.report, dataSource: 'SYNTHETIC_STRESS' } } }), ['research.artifact']);

  const weakNeighbour = { ...art, report: { ...art.report, robustness: [{ label: 'window -15m', trades: 39, profitFactor: 0.95, netPnlRs: -2_000 }] } };
  assert.deepEqual(failedIds({ ...goodInput(), research: weakNeighbour }), ['research.robustness']);

  const notSignificant = { ...art, report: { ...art.report, monteCarlo: { ...art.report.monteCarlo!, tStat: 1.58 } } };
  assert.deepEqual(failedIds({ ...goodInput(), research: notSignificant }), ['research.significance']);

  const lossUnderStress = { ...art, report: { ...art.report, costSensitivity: [{ ...art.report.costSensitivity![0], netPnlRs: -1 }] } };
  assert.deepEqual(failedIds({ ...goodInput(), research: lossUnderStress }), ['research.costs']);
});

test('live gates: paper record, operations and risk', () => {
  assert.deepEqual(failedIds({ ...goodInput(), journal: goodInput().journal.slice(0, 29) }), ['paper.count']);
  assert.deepEqual(failedIds({ ...goodInput(), journal: paperTrades(30, (i) => (i % 2 ? 1_000 : -1_000)) }), ['paper.edge']);

  // Profitable overall but a 12% drawdown on the way.
  const deepDip = paperTrades(30, (i) => (i < 8 ? -3_000 : 3_000));
  assert.deepEqual(failedIds({ ...goodInput(), journal: deepDip }), ['paper.drawdown']);

  assert.deepEqual(failedIds({ ...goodInput(), orderTypesConfirmed: false }), ['ops.orderTypes']);
  assert.deepEqual(failedIds({ ...goodInput(), publicIpConfigured: false }), ['ops.staticIp']);
  assert.deepEqual(failedIds({ ...goodInput(), killSwitchReason: 'broker outage' }), ['ops.killSwitch']);

  const twoLosingLiveDays: JournalEntry[] = [
    { ...paperTrades(1, () => -1_000)[0], id: 'l1', mode: 'live', date: '2026-12-21' },
    { ...paperTrades(1, () => -1_000)[0], id: 'l2', mode: 'live', date: '2026-12-22' },
  ];
  assert.deepEqual(failedIds({ ...goodInput(), journal: [...goodInput().journal, ...twoLosingLiveDays] }), ['risk.breakers']);
});

test('live capital ramps 25% -> 50% -> 100% with live trade count', () => {
  assert.equal(liveCapitalFraction(0), 0.25);
  assert.equal(liveCapitalFraction(9), 0.25);
  assert.equal(liveCapitalFraction(10), 0.5);
  assert.equal(liveCapitalFraction(29), 0.5);
  assert.equal(liveCapitalFraction(30), 1);
});

test('broker reconciliation: own position, strays, flat vs. missing row', () => {
  const book = [
    { symboltoken: '3045', tradingsymbol: 'SBIN-EQ', netqty: -40 },
    { symboltoken: '2885', tradingsymbol: 'RELIANCE-EQ', netqty: 10 },
    { symboltoken: '1594', tradingsymbol: 'INFY-EQ', netqty: 0 }, // closed earlier today
  ];
  assert.deepEqual(reconcileBrokerPositions({ token: '3045' }, book), { heldQty: -40, seen: true, strays: ['RELIANCE-EQ +10'] });
  assert.deepEqual(reconcileBrokerPositions(null, book).strays, ['SBIN-EQ -40', 'RELIANCE-EQ +10']);
  // Listed with 0 = genuinely flat; not listed = unknown, never treated as flat.
  assert.deepEqual(reconcileBrokerPositions({ token: '1594' }, book), { heldQty: 0, seen: true, strays: ['SBIN-EQ -40', 'RELIANCE-EQ +10'] });
  assert.deepEqual(reconcileBrokerPositions({ token: '9999' }, []), { heldQty: 0, seen: false, strays: [] });
});

test('order tag lookup ignores rejected/cancelled orders', () => {
  const rows = [
    { orderid: '1', orderstatus: 'rejected', ordertag: 'ST261223E' },
    { orderid: '2', orderstatus: 'open', ordertag: 'ST261223Sabc' },
  ];
  assert.equal(findLiveOrderByTag(rows, 'ST261223E'), null);
  assert.equal(findLiveOrderByTag(rows, 'ST261223Sabc')?.orderid, '2');
  assert.equal(findLiveOrderByTag(rows, 'nope'), null);
});

// Pins the audit finding: on the cached 60 days, the current strategy is NOT
// fit for live money. If this starts failing, the evidence changed: re-read AUDIT.md.
test('current strategy fails significance and robustness gates on cached NSE data', () => {
  const researchPath = path.resolve(process.cwd(), 'research', 'nse_5m_60d.json');
  if (!fs.existsSync(researchPath)) return;
  const days = buildHistoricalDaysFromRawMap(JSON.parse(fs.readFileSync(researchPath, 'utf-8')));
  const report = runWalkForwardOnDataset(days, 200_000, 'HISTORICAL_NSE');
  const research: ValidationArtifact = {
    generatedAt: '2026-12-23T00:00:00Z', strategyVersion: STRATEGY_VERSION,
    firstDate: days[0].date, lastDate: days[days.length - 1].date, report,
  };
  const failed = failedIds({ ...goodInput(), research });
  assert.ok(failed.includes('research.significance'), failed.join());
  assert.ok(failed.includes('research.robustness'), failed.join());
});
