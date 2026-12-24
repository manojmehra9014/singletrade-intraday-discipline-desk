import {
  botCharges,
  computeMarketableLimitPrice,
} from './botEngine.ts';
import type {
  ActivePosition,
  CircuitBreakerStatus,
  JournalEntry,
  PositionSizingInput,
  PositionSizingResult,
  PositionStepAction,
  RunnerSlPolicy,
} from './types.ts';

export const MAX_RISK_PCT = 0.03;
export const TARGET_1_PCT = 0.05;
export const TARGET_2_PCT = 0.10;
export const MIN_REWARD_RISK = 1.7;
export const ENTRY_START_IST_MIN = 9 * 60 + 30; // 09:30 AM IST (570)
export const ENTRY_END_IST_MIN = 13 * 60 + 30; // 01:30 PM IST (810)
export const SQUARE_OFF_IST_MIN = 15 * 60 + 10; // 03:10 PM IST (910)
// 20 trades cannot tell a 55% edge from a coin flip; 30 is the floor, the live gates add the rest.
export const REQUIRED_PAPER_TRADES_FOR_LIVE = 30;

export function roundToTick(price: number, tick = 0.05): number {
  return Number((Math.round(price / tick) * tick).toFixed(2));
}

export function formatIstMinutes(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.floor(totalMinutes)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function getCurrentIstMinutes(now: Date = new Date()): number {
  const utcMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  return (utcMinutes + 330) % 1440; // UTC+5:30
}

export function getTodayIstDateString(now: Date = new Date()): string {
  const istMs = now.getTime() + 330 * 60 * 1000;
  const ist = new Date(istMs);
  return ist.toISOString().slice(0, 10);
}

function getIsoWeekKey(dateStr: string): string {
  const dt = new Date(`${dateStr}T00:00:00Z`);
  const dayNum = dt.getUTCDay() || 7;
  dt.setUTCDate(dt.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((dt.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
  return `${dt.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

/**
 * Round-trip charges estimate matching bot.py: ₹40 + 0.08% of turnover.
 */
export function estimateRoundTripCharges(
  kind: 'EQUITY' | 'INDEX_OPTION',
  turnover: number
): number {
  if (turnover <= 0) return 40;
  if (kind === 'EQUITY') {
    return Math.round(botCharges(turnover));
  }
  const brokerage = 60;
  const stt = turnover * 0.0005;
  const exchangeAndSebi = turnover * 0.00055;
  const gst = (brokerage + exchangeAndSebi) * 0.18;
  return Math.round(brokerage + stt + exchangeAndSebi + gst + 15);
}

export function computePositionSizing(input: PositionSizingInput): PositionSizingResult {
  const {
    capital,
    entryPrice,
    stopLossPrice,
    targetPrice,
    lotSize: rawLotSize,
    direction,
    kind,
  } = input;

  const lotSize = Math.max(1, Math.floor(rawLotSize));
  const availableMargin =
    input.availableMargin ??
    (input.leverage ? capital * input.leverage : capital * (kind === 'EQUITY' ? 5 : 1));
  const maxRiskRupees = capital * MAX_RISK_PCT;
  const riskPerUnit = Math.abs(entryPrice - stopLossPrice);
  const rejectionReasons: string[] = [];

  if (capital <= 0) {
    rejectionReasons.push('Available capital must be greater than ₹0.');
  }
  if (entryPrice <= 0 || stopLossPrice <= 0) {
    rejectionReasons.push('Entry and stop-loss prices must be positive.');
  }
  if (direction === 'BUY' && stopLossPrice >= entryPrice) {
    rejectionReasons.push('For BUY trades, stop-loss must be strictly below entry price.');
  }
  if (direction === 'SELL' && stopLossPrice <= entryPrice) {
    rejectionReasons.push('For SELL trades, stop-loss must be strictly above entry price.');
  }
  if (targetPrice !== undefined && targetPrice > 0) {
    if (direction === 'BUY' && targetPrice <= entryPrice) {
      rejectionReasons.push('For BUY trades, target must be strictly above entry price.');
    }
    if (direction === 'SELL' && targetPrice >= entryPrice) {
      rejectionReasons.push('For SELL trades, target must be strictly below entry price.');
    }
  }
  if (riskPerUnit <= 0) {
    rejectionReasons.push('Stop-loss distance cannot be zero.');
  }

  const chargesForQty = (q: number) =>
    input.chargesBuffer !== undefined
      ? input.chargesBuffer
      : estimateRoundTripCharges(kind, 2 * q * entryPrice);

  const rawMaxRiskQty =
    riskPerUnit > 0 && capital > 0 ? Math.floor(maxRiskRupees / riskPerUnit) : 0;
  const maxMarginQty =
    entryPrice > 0 ? Math.floor(availableMargin / entryPrice / lotSize) * lotSize : 0;

  let quantity = Math.min(
    Math.floor(rawMaxRiskQty / lotSize) * lotSize,
    maxMarginQty
  );

  while (
    quantity > 0 &&
    riskPerUnit > 0 &&
    quantity * riskPerUnit + chargesForQty(quantity) > maxRiskRupees
  ) {
    quantity -= lotSize;
  }
  quantity = Math.max(0, quantity);

  const chargesBuffer = chargesForQty(quantity);
  const usableRiskBudget = Math.max(0, maxRiskRupees - chargesBuffer);
  const rawQuantity =
    riskPerUnit > 0 && usableRiskBudget > 0 ? Math.floor(usableRiskBudget / riskPerUnit) : 0;

  if (quantity < lotSize) {
    rejectionReasons.push(
      rawQuantity < lotSize
        ? `Skip trade: stop-loss width (₹${riskPerUnit.toFixed(2)}) is too wide for 3% max risk (₹${maxRiskRupees.toFixed(0)}).`
        : `Skip trade: insufficient available margin (₹${availableMargin.toLocaleString('en-IN')}).`
    );
  }

  const marginRequired = quantity * entryPrice;
  const actualRiskRupees = quantity > 0 ? quantity * riskPerUnit + chargesBuffer : 0;
  const actualRiskPct = capital > 0 ? (actualRiskRupees / capital) * 100 : 0;

  const target5Delta = quantity > 0 ? (capital * TARGET_1_PCT) / quantity : 0;
  const target10Delta = quantity > 0 ? (capital * TARGET_2_PCT) / quantity : 0;

  const target5Price =
    quantity > 0
      ? roundToTick(direction === 'BUY' ? entryPrice + target5Delta : entryPrice - target5Delta)
      : 0;
  const target10Price =
    quantity > 0
      ? roundToTick(direction === 'BUY' ? entryPrice + target10Delta : entryPrice - target10Delta)
      : 0;

  const effectiveTarget = targetPrice && targetPrice > 0 ? targetPrice : target10Price;
  const targetDistance = Math.abs(effectiveTarget - entryPrice);
  const rewardRiskRatio = riskPerUnit > 0 ? targetDistance / riskPerUnit : 0;
  const projectedTargetProfit = targetDistance * quantity;
  const target5ProfitRupees = capital * TARGET_1_PCT;
  const target10ProfitRupees = capital * TARGET_2_PCT;

  if (targetPrice && targetPrice > 0 && quantity >= lotSize) {
    if (projectedTargetProfit < target5ProfitRupees) {
      rejectionReasons.push(
        `Chart target profit (₹${Math.round(projectedTargetProfit).toLocaleString('en-IN')}) is below 5% of capital.`
      );
    }
    if (rewardRiskRatio < MIN_REWARD_RISK) {
      rejectionReasons.push(
        `Reward-to-risk (${rewardRiskRatio.toFixed(2)}:1) is below minimum 1.7:1.`
      );
    }
  }

  const marketableLimitPrice =
    entryPrice > 0 ? computeMarketableLimitPrice(entryPrice, direction) : 0;

  return {
    isValid: rejectionReasons.length === 0 && quantity >= lotSize,
    capital,
    availableMargin,
    maxRiskRupees,
    chargesBuffer,
    riskPerUnit,
    rawQuantity,
    quantity,
    marginRequired,
    actualRiskRupees,
    actualRiskPct,
    target5Price,
    target10Price,
    target5ProfitRupees,
    target10ProfitRupees,
    rewardRiskRatio,
    marketableLimitPrice,
    rejectionReasons,
  };
}

/**
 * Mirrors bot.py blocked(rows, capital, live) exactly:
 * - Already traded today -> blocked
 * - Live mode requires >= REQUIRED_PAPER_TRADES_FOR_LIVE paper trades
 * - Weekly (-6% of capital), Monthly (-10% of capital), and 2 consecutive losing days evaluated on LIVE trades
 */
export function evaluateCircuitBreakers(
  entries: JournalEntry[],
  capital: number = 100000,
  todayStr: string = getTodayIstDateString()
): CircuitBreakerStatus {
  const sorted = [...entries].sort((a, b) => a.date.localeCompare(b.date));
  const tradedToday = sorted.some((r) => r.date === todayStr);

  const paperTradeCount = sorted.filter((e) => e.mode === 'paper').length;
  const liveEntries = sorted.filter((e) => e.mode === 'live');
  const liveTradeCount = liveEntries.length;

  // Net live P&L per day (in date order), so several trades on one day count as one day.
  const dailyLivePnl = new Map<string, number>();
  for (const e of liveEntries) {
    dailyLivePnl.set(e.date, (dailyLivePnl.get(e.date) ?? 0) + e.pnl_rs);
  }
  let consecutiveLiveLosingDays = 0;
  for (const dayPnl of [...dailyLivePnl.values()].reverse()) {
    if (dayPnl >= 0) break;
    consecutiveLiveLosingDays++;
  }

  const currentWeek = getIsoWeekKey(todayStr);
  const currentMonth = todayStr.slice(0, 7);

  const weeklyLivePnlRs = liveEntries
    .filter((e) => e.date && getIsoWeekKey(e.date) === currentWeek)
    .reduce((acc, e) => acc + e.pnl_rs, 0);

  const monthlyLivePnlRs = liveEntries
    .filter((e) => e.date.startsWith(currentMonth))
    .reduce((acc, e) => acc + e.pnl_rs, 0);

  const safeCap = capital > 0 ? capital : 1;
  const weeklyLivePnlPct = (weeklyLivePnlRs / safeCap) * 100;
  const monthlyLivePnlPct = (monthlyLivePnlRs / safeCap) * 100;

  // Served by one paper day: paper trades add no live rows, so without this the
  // streak could never reset and LIVE would stay locked for good.
  const lastLiveDate = liveEntries[liveEntries.length - 1]?.date ?? '';
  const paperDayServed = sorted.some((e) => e.mode === 'paper' && e.date > lastLiveDate);
  const paperOnlyNextDay = consecutiveLiveLosingDays >= 2 && !paperDayServed;
  const weeklyHalt = capital > 0 && weeklyLivePnlRs <= -0.06 * capital;
  const monthlyHalt = capital > 0 && monthlyLivePnlRs <= -0.10 * capital;

  const liveEligible =
    paperTradeCount >= REQUIRED_PAPER_TRADES_FOR_LIVE &&
    !paperOnlyNextDay &&
    !weeklyHalt &&
    !monthlyHalt;

  const activeAlerts: string[] = [];
  if (tradedToday) {
    activeAlerts.push('Already traded today.');
  }
  if (weeklyHalt) {
    activeAlerts.push('Down 6% this week. Stopped until Monday.');
  }
  if (monthlyHalt) {
    activeAlerts.push('Down 10% this month. Stopped; review the journal.');
  }
  if (paperOnlyNextDay) {
    activeAlerts.push('2 losing live days in a row: paper only today.');
  }

  return {
    consecutiveLiveLosingDays,
    paperOnlyNextDay,
    weeklyLivePnlRs: Number(weeklyLivePnlRs.toFixed(2)),
    weeklyLivePnlPct: Number(weeklyLivePnlPct.toFixed(2)),
    weeklyHalt,
    monthlyLivePnlRs: Number(monthlyLivePnlRs.toFixed(2)),
    monthlyLivePnlPct: Number(monthlyLivePnlPct.toFixed(2)),
    monthlyHalt,
    paperTradeCount,
    liveTradeCount,
    liveEligible,
    tradedToday,
    activeAlerts,
  };
}

/**
 * Compares what the desk believes is open with the broker's net positions.
 * `heldQty` is the broker's signed qty for the desk's own symbol. `seen` is false
 * when the broker listed no row for it at all: that is "unknown", not "flat"
 * (closed intraday positions stay listed with netqty 0), so never act on it.
 * `strays` are other open positions the desk knows nothing about.
 */
export function reconcileBrokerPositions(
  expected: { token: string } | null,
  broker: Array<{ symboltoken: string; tradingsymbol: string; netqty: number }>
): { heldQty: number; seen: boolean; strays: string[] } {
  let heldQty = 0;
  let seen = false;
  const strays: string[] = [];
  for (const p of broker) {
    if (expected && p.symboltoken === expected.token) {
      seen = true;
      heldQty += p.netqty;
    } else if (p.netqty) {
      strays.push(`${p.tradingsymbol} ${p.netqty > 0 ? '+' : ''}${p.netqty}`);
    }
  }
  return { heldQty, seen, strays };
}

export function manageActivePositionStep(params: {
  position: ActivePosition;
  currentLtp: number;
  swingLow5m: number;
  swingHigh5m: number;
  istMinutes: number;
  runnerSlPolicy?: RunnerSlPolicy;
}): PositionStepAction {
  const {
    position,
    currentLtp,
    swingLow5m,
    swingHigh5m,
    istMinutes,
    runnerSlPolicy = 'BREAKEVEN_ONLY',
  } = params;
  const isBuy = position.direction === 'BUY';
  const d = isBuy ? 1 : -1;

  // 1. Exchange Stop-Loss check
  if ((position.currentSl - currentLtp) * d >= 0) {
    return {
      action: 'EXIT_STOP_LOSS',
      exitQty: position.remainingQty,
      exitPrice: position.currentSl,
      reason: `Stop-loss triggered at ₹${position.currentSl.toFixed(2)}.`,
    };
  }

  // 2. Full exit at Target 2 (+10% of capital) or 3:10 PM IST cutoff
  if ((currentLtp - position.target10Price) * d >= 0 || istMinutes >= SQUARE_OFF_IST_MIN) {
    const isTarget = (currentLtp - position.target10Price) * d >= 0;
    return {
      action: isTarget ? 'EXIT_TARGET_10PCT' : 'EXIT_TIME_310',
      exitQty: position.remainingQty,
      exitPrice: currentLtp,
      reason: isTarget
        ? `Target 2 reached at ₹${currentLtp.toFixed(2)}. Full exit executed.`
        : '3:10 PM IST mandatory intraday square-off reached.',
    };
  }

  // 3. Book 50% at Target 1 (+5% of capital) and move SL to breakeven
  if (!position.halfBooked && (currentLtp - position.target5Price) * d >= 0) {
    const halfQty = Math.floor(position.remainingQty / 2);
    return {
      action: 'BOOK_HALF_AND_BREAKEVEN',
      exitQty: halfQty,
      exitPrice: currentLtp,
      newSl: roundToTick(position.entryPrice),
      reason: `Target 1 hit at ₹${currentLtp.toFixed(2)}. Booked ${halfQty} qty and moved SL to breakeven (₹${position.entryPrice.toFixed(2)}).`,
    };
  }

  // 4. Optional 5-min swing trailing stop after half booked
  if (position.halfBooked && runnerSlPolicy === 'SWING_TRAIL') {
    if (isBuy && swingLow5m > position.currentSl && swingLow5m < currentLtp) {
      return {
        action: 'TRAIL_SL',
        newSl: roundToTick(swingLow5m),
        reason: `Trailing SL tightened to 5-min swing low ₹${roundToTick(swingLow5m).toFixed(2)}.`,
      };
    }
    if (!isBuy && swingHigh5m < position.currentSl && swingHigh5m > currentLtp) {
      return {
        action: 'TRAIL_SL',
        newSl: roundToTick(swingHigh5m),
        reason: `Trailing SL tightened to 5-min swing high ₹${roundToTick(swingHigh5m).toFixed(2)}.`,
      };
    }
  }

  return {
    action: 'HOLD',
    reason: 'Monitoring live LTP every 15s with active exchange stop-loss.',
  };
}

export const JOURNAL_CSV_HEADER =
  'date,mode,symbol,side,entry,exit,qty,sl,t1,t2,pnl_rs,pnl_pct,charges,outcome,reason,lesson';

function csvEscape(value: string | number): string {
  // The parser reads one row per line, so newlines inside a field are flattened.
  let str = String(value).replace(/\r?\n/g, ' ');
  // Spreadsheets run cells starting with = + - @ as formulas; a leading ' keeps them text.
  if (/^[=+\-@]/.test(str)) str = `'${str}`;
  if (str.includes(',') || str.includes('"')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function formatJournalCsvRow(entry: JournalEntry): string {
  return [
    entry.date,
    entry.mode,
    entry.symbol,
    entry.side,
    entry.entry.toFixed(2),
    entry.exit.toFixed(2),
    entry.qty,
    entry.sl.toFixed(2),
    entry.t1.toFixed(2),
    entry.t2.toFixed(2),
    entry.pnl_rs.toFixed(2),
    entry.pnl_pct.toFixed(2),
    entry.charges.toFixed(2),
    entry.outcome,
    csvEscape(entry.reason),
    csvEscape(entry.lesson),
  ].join(',');
}

export function serializeJournalCsv(entries: JournalEntry[]): string {
  return [JOURNAL_CSV_HEADER, ...entries.map(formatJournalCsvRow)].join('\n') + '\n';
}

function splitCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      result.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current);
  return result;
}

export function parseJournalCsv(csvText: string): JournalEntry[] {
  const lines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length <= 1) return [];

  return lines.slice(1).map((line, index) => {
    const cols = splitCsvLine(line);
    return {
      id: `row-${index + 1}-${cols[0]}-${cols[2]}`,
      date: cols[0] || '',
      mode: (cols[1] === 'live' ? 'live' : 'paper') as JournalEntry['mode'],
      symbol: cols[2] || '',
      side: (cols[3] === 'SELL' ? 'SELL' : 'BUY') as JournalEntry['side'],
      entry: Number(cols[4]) || 0,
      exit: Number(cols[5]) || 0,
      qty: Number(cols[6]) || 0,
      sl: Number(cols[7]) || 0,
      t1: Number(cols[8]) || 0,
      t2: Number(cols[9]) || 0,
      pnl_rs: Number(cols[10]) || 0,
      pnl_pct: Number(cols[11]) || 0,
      charges: Number(cols[12]) || 0,
      outcome: (cols[13] || 'stop') as JournalEntry['outcome'],
      reason: cols[14] || '',
      lesson: cols[15] || '',
    };
  });
}
