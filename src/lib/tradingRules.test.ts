import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BUILTIN_WATCHLIST,
  botCharges,
  botSize,
  botTick,
  computeMarketableLimitPrice,
  detectBotSignal,
  normalizeEquitySymbol,
} from './botEngine.ts';
import {
  computePositionSizing,
  evaluateCircuitBreakers,
  manageActivePositionStep,
  parseJournalCsv,
  serializeJournalCsv,
} from './tradingRules.ts';
import type { ActivePosition, JournalEntry } from './types.ts';

test('botEngine sizing, charges, tick rounding, watchlist normalization, and ORB/VWAP/EMA signal', () => {
  assert.equal(BUILTIN_WATCHLIST.length, 15);
  assert.equal(normalizeEquitySymbol('sbin'), 'SBIN-EQ');
  assert.equal(normalizeEquitySymbol('RELIANCE-EQ'), 'RELIANCE-EQ');
  assert.equal(botTick(100.03), 100.05);

  const q = botSize({ capital: 100_000, entry: 500, sl: 495 });
  assert.ok(q > 0);
  assert.ok(q * 5 + botCharges(2 * q * 500) <= 3000);
  assert.ok(q * 500 <= 500_000);

  // Zero distance or wide stop returns 0 (skip stock and keep scanning)
  assert.equal(botSize({ capital: 100_000, entry: 500, sl: 500 }), 0);
  assert.equal(botSize({ capital: 1_000, entry: 500, sl: 400 }), 0);

  const base = [
    { open: 100, high: 101, low: 99, close: 100, volume: 1000 },
    { open: 100, high: 101, low: 99, close: 100, volume: 1000 },
    { open: 100, high: 101, low: 99, close: 100, volume: 1000 },
    { open: 100, high: 100.8, low: 99.5, close: 100.5, volume: 1000 },
  ];
  const sig = detectBotSignal([
    ...base,
    { open: 100.5, high: 102, low: 100.4, close: 101.8, volume: 5000 },
  ]);
  assert.equal(sig.hasSignal, true);
  assert.equal(sig.direction, 'BUY');
  assert.equal(sig.suggestedSl, 100.4);

  // Low-volume breakout must be rejected
  const weak = detectBotSignal([
    ...base,
    { open: 100.5, high: 102, low: 100.4, close: 101.8, volume: 500 },
  ]);
  assert.equal(weak.hasSignal, false);

  assert.equal(computeMarketableLimitPrice(500, 'BUY'), 501);
  assert.equal(computeMarketableLimitPrice(500, 'SELL'), 499);
});

test('computePositionSizing enforces 3% max risk, charges buffer, and 5%/10% targets', () => {
  const result = computePositionSizing({
    capital: 100000,
    availableMargin: 500000,
    entryPrice: 500,
    stopLossPrice: 495,
    targetPrice: 530,
    lotSize: 1,
    direction: 'BUY',
    kind: 'EQUITY',
  });

  assert.equal(result.isValid, true);
  assert.ok(result.quantity > 0);
  assert.ok(result.actualRiskRupees <= 3000);
  assert.ok(result.target5Price > 500);
  assert.ok(result.target10Price > result.target5Price);

  const tooWide = computePositionSizing({
    capital: 10000,
    availableMargin: 50000,
    entryPrice: 500,
    stopLossPrice: 150,
    targetPrice: 700,
    lotSize: 1,
    direction: 'BUY',
    kind: 'EQUITY',
  });
  assert.equal(tooWide.quantity, 0);
  assert.equal(tooWide.isValid, false);
});

test('evaluateCircuitBreakers mirrors bot.py blocked(): tradedToday, 30 paper trades, 2 losing live days, -6% week, -10% month', () => {
  const sampleLiveLosses: JournalEntry[] = [
    {
      id: '1',
      date: '2026-12-14',
      mode: 'live',
      symbol: 'SBIN-EQ',
      side: 'BUY',
      entry: 800,
      exit: 790,
      qty: 500,
      sl: 790,
      t1: 820,
      t2: 840,
      pnl_rs: -5000,
      pnl_pct: -2.5,
      charges: 150,
      outcome: 'stop',
      reason: 'ORB breakout',
      lesson: 'Stop respected',
    },
    {
      id: '2',
      date: '2026-12-15',
      mode: 'live',
      symbol: 'INFY-EQ',
      side: 'BUY',
      entry: 1800,
      exit: 1785,
      qty: 500,
      sl: 1785,
      t1: 1820,
      t2: 1840,
      pnl_rs: -7500,
      pnl_pct: -3.75,
      charges: 200,
      outcome: 'stop',
      reason: 'VWAP cross',
      lesson: 'Weekly limit hit',
    },
  ];

  // Weekly loss = -12500 on 200,000 = -6.25% <= -6%, plus 2 consecutive live losses, and tradedToday on 2026-12-15
  const status = evaluateCircuitBreakers(sampleLiveLosses, 200000, '2026-12-15');
  assert.equal(status.consecutiveLiveLosingDays, 2);
  assert.equal(status.paperOnlyNextDay, true);
  assert.equal(status.weeklyHalt, true);
  assert.equal(status.tradedToday, true);

  // One paper trade on a later day serves the cooldown; otherwise LIVE would be locked forever.
  const lastLive = sampleLiveLosses[sampleLiveLosses.length - 1];
  const afterPaperDay = evaluateCircuitBreakers(
    [...sampleLiveLosses, { ...lastLive, date: '2026-12-16', mode: 'paper' }],
    200000,
    '2026-12-17'
  );
  assert.equal(afterPaperDay.consecutiveLiveLosingDays, 2);
  assert.equal(afterPaperDay.paperOnlyNextDay, false);
  assert.equal(status.liveEligible, false);

  // Paper trades below the minimum keep liveEligible false
  const twentyPaper: JournalEntry[] = Array.from({ length: 30 }, (_, i) => ({
    id: `p-${i}`,
    date: `2026-11-${String((i % 28) + 1).padStart(2, '0')}`,
    mode: 'paper',
    symbol: 'RELIANCE-EQ',
    side: 'BUY',
    entry: 1300,
    exit: 1310,
    qty: 100,
    sl: 1290,
    t1: 1350,
    t2: 1400,
    pnl_rs: 900,
    pnl_pct: 0.9,
    charges: 100,
    outcome: 'target2',
    reason: 'ORB',
    lesson: 'Good',
  }));
  const ready = evaluateCircuitBreakers(twentyPaper, 100000, '2026-12-15');
  assert.equal(ready.paperTradeCount, 30);
  assert.equal(ready.liveEligible, true);
  assert.equal(evaluateCircuitBreakers(twentyPaper.slice(0, 29), 100000, '2026-12-15').liveEligible, false);
});

test('manageActivePositionStep books 50% at T1, supports BREAKEVEN_ONLY vs SWING_TRAIL, and exits at T2 or 15:10', () => {
  const pos: ActivePosition = {
    id: 'pos-1',
    symbol: 'SBIN-EQ',
    token: '3045',
    exchange: 'NSE',
    direction: 'BUY',
    mode: 'PAPER',
    entryPrice: 800,
    marketableLimitPrice: 801.6,
    initialQty: 500,
    remainingQty: 500,
    initialSl: 794,
    currentSl: 794,
    target5Price: 820,
    target10Price: 840,
    halfBooked: false,
    bookedPnlRupees: 0,
    chargesEstimate: 104,
    capitalAtEntry: 200000,
    entryOrderId: 'PAPER',
    slOrderId: 'PAPER-SLM',
    slOrderStatus: 'ACTIVE_EXCHANGE',
    openedAtIst: '09:40',
    reason: 'ORB + VWAP + EMA9/21',
    lastLtp: 800,
    events: [],
  };

  const stepHalf = manageActivePositionStep({
    position: pos,
    currentLtp: 821,
    swingLow5m: 810,
    swingHigh5m: 822,
    istMinutes: 10 * 60 + 15,
  });
  assert.equal(stepHalf.action, 'BOOK_HALF_AND_BREAKEVEN');
  assert.equal(stepHalf.exitQty, 250);
  assert.equal(stepHalf.newSl, 800);

  const afterHalf: ActivePosition = {
    ...pos,
    remainingQty: 250,
    halfBooked: true,
    currentSl: 800,
    bookedPnlRupees: 5250,
  };

  const holdBe = manageActivePositionStep({
    position: afterHalf,
    currentLtp: 830,
    swingLow5m: 816,
    swingHigh5m: 832,
    istMinutes: 11 * 60,
    runnerSlPolicy: 'BREAKEVEN_ONLY',
  });
  assert.equal(holdBe.action, 'HOLD');

  const trail = manageActivePositionStep({
    position: afterHalf,
    currentLtp: 830,
    swingLow5m: 816,
    swingHigh5m: 832,
    istMinutes: 11 * 60,
    runnerSlPolicy: 'SWING_TRAIL',
  });
  assert.equal(trail.action, 'TRAIL_SL');
  assert.equal(trail.newSl, 816);

  const hitT2 = manageActivePositionStep({
    position: afterHalf,
    currentLtp: 840.5,
    swingLow5m: 830,
    swingHigh5m: 842,
    istMinutes: 12 * 60,
  });
  assert.equal(hitT2.action, 'EXIT_TARGET_10PCT');

  const hitTime = manageActivePositionStep({
    position: afterHalf,
    currentLtp: 810,
    swingLow5m: 805,
    swingHigh5m: 815,
    istMinutes: 15 * 60 + 10,
  });
  assert.equal(hitTime.action, 'EXIT_TIME_310');
});

test('serializeJournalCsv and parseJournalCsv round-trip safely with bot.py CSV schema', () => {
  const entry: JournalEntry = {
    id: 't1',
    date: '2026-12-15',
    mode: 'paper',
    symbol: 'INFY-EQ',
    side: 'BUY',
    entry: 1880,
    exit: 1925,
    qty: 200,
    sl: 1862,
    t1: 1905,
    t2: 1930,
    pnl_rs: 8820,
    pnl_pct: 4.41,
    charges: 180,
    outcome: 'target2',
    reason: 'ORB breakout, strong volume',
    lesson: 'Followed breakeven stop',
  };

  const csv = serializeJournalCsv([entry]);
  const parsed = parseJournalCsv(csv);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].mode, 'paper');
  assert.equal(parsed[0].symbol, 'INFY-EQ');
  assert.equal(parsed[0].reason, 'ORB breakout, strong volume');
  assert.equal(parsed[0].pnl_rs, 8820);
});

test('journal lesson with a newline stays on one CSV row', () => {
  const entry: JournalEntry = {
    id: 'n1', date: '2026-12-16', mode: 'live', symbol: 'SBIN-EQ', side: 'BUY',
    entry: 100, exit: 95, qty: 10, sl: 95, t1: 105, t2: 110,
    pnl_rs: -91.56, pnl_pct: -0.92, charges: 41.56, outcome: 'manual',
    reason: 'test', lesson: 'line one\nline two, "quoted"',
  };
  const parsed = parseJournalCsv(serializeJournalCsv([entry, { ...entry, id: 'n2', symbol: 'INFY-EQ' }]));
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].lesson, 'line one line two, "quoted"');
  assert.equal(parsed[1].symbol, 'INFY-EQ');
});

test('consecutive live losing days counts days, not trades', () => {
  const row = (id: string, date: string, pnl_rs: number): JournalEntry => ({
    id, date, mode: 'live', symbol: 'SBIN-EQ', side: 'BUY',
    entry: 100, exit: 100, qty: 1, sl: 95, t1: 105, t2: 110,
    pnl_rs, pnl_pct: 0, charges: 40, outcome: 'stop', reason: '', lesson: '',
  });
  // Two losing trades on one day after a winning day = 1 losing day, not 2.
  const oneDay = evaluateCircuitBreakers(
    [row('a', '2026-12-14', 500), row('b', '2026-12-15', -100), row('c', '2026-12-15', -50)],
    100000,
    '2026-12-16'
  );
  assert.equal(oneDay.consecutiveLiveLosingDays, 1);
  assert.equal(oneDay.paperOnlyNextDay, false);
  // A day that nets positive breaks the streak even if it had a losing trade.
  const netWin = evaluateCircuitBreakers(
    [row('a', '2026-12-14', -100), row('b', '2026-12-15', -100), row('c', '2026-12-15', 300)],
    100000,
    '2026-12-16'
  );
  assert.equal(netWin.consecutiveLiveLosingDays, 0);
});

test('journal text starting with a formula character is exported as plain text', () => {
  const entry: JournalEntry = {
    id: 'f1', date: '2026-12-16', mode: 'paper', symbol: 'SBIN-EQ', side: 'BUY',
    entry: 100, exit: 101, qty: 1, sl: 95, t1: 105, t2: 110,
    pnl_rs: 1, pnl_pct: 0, charges: 40, outcome: 'manual',
    reason: 'ok', lesson: '=HYPERLINK("http://x")',
  };
  const csv = serializeJournalCsv([entry]);
  assert.ok(csv.includes(`"'=HYPERLINK(""http://x"")"`));
});
