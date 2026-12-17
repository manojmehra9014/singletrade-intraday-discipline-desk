import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  BOT_DEFAULT_EQUITY_LEVERAGE,
  BOT_MAX_RISK,
  BOT_T1_PCT,
  BOT_T2_PCT,
  BUILTIN_WATCHLIST,
  botCharges,
  botSize,
  botTick,
  computeMarketableLimitPrice,
  enrichCandlesWithIndicators,
  normalizeEquitySymbol,
} from './src/lib/botEngine.ts';
import {
  computeMarketBreadth,
  computePerformanceMetrics,
  computeVolatilityAdjustedRiskPct,
  detectQuantSignal,
  evaluateStatisticalEdgeGate,
  passesCostEfficiencyGate,
  passesPreExecutionSlippageGuard,
} from './src/lib/quantEngine.ts';
import {
  buildHistoricalDaysFromRawMap,
  runWalkForwardOnDataset,
  runWalkForwardValidation,
} from './src/lib/quantBacktest.ts';
import {
  getCachedScripMasterDate,
  resolveWatchlistTokens,
} from './src/lib/scripMaster.ts';
import {
  cancelSmartApiOrder,
  fetchSmartApiFiveMinCandles,
  fetchSmartApiLtp,
  fetchSmartApiRmsNet,
  getSmartApiFillPrice,
  getSmartApiOrder,
  getSmartApiOrderStatus,
  loginSmartApi,
  placeSmartApiOrder,
  setJwtRefresher,
  type SmartApiSessionTokens,
} from './src/lib/smartApiClient.ts';
import {
  ENTRY_END_IST_MIN,
  ENTRY_START_IST_MIN,
  evaluateCircuitBreakers,
  formatIstMinutes,
  getCurrentIstMinutes,
  getTodayIstDateString,
  JOURNAL_CSV_HEADER,
  manageActivePositionStep,
  parseJournalCsv,
  roundToTick,
  serializeJournalCsv,
} from './src/lib/tradingRules.ts';
import type {
  ActivePosition,
  CandleBar,
  DeskSessionState,
  JournalEntry,
  OutcomeStatus,
  SmartApiStatus,
  TradeDirection,
  WatchlistCandidate,
} from './src/lib/types.ts';

const PORT = 3000;
// Loopback by default. Exposing the desk (HOST=0.0.0.0, e.g. Cloud Run) requires DESK_PASSWORD.
const HOST = process.env.HOST?.trim() || '127.0.0.1';
const DESK_PASSWORD = process.env.DESK_PASSWORD?.trim() || '';
const DATA_DIR = path.resolve(process.cwd(), 'data');
const JOURNAL_CSV_PATH = path.join(DATA_DIR, 'trade_journal.csv');
const STATE_JSON_PATH = path.join(DATA_DIR, 'agent_state.json');

interface PersistedServerStore {
  session: DeskSessionState;
  watchlist: WatchlistCandidate[];
}

let cachedSmartApi: (SmartApiSessionTokens & { obtainedAtMs: number }) | null = null;
let lastSyncIst: string | null = null;
let lastSmartApiError: string | null = null;
let autoLoopBusy = false;
let lastScanAtMs = 0;
let lastPositionPollAtMs = 0;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// One lock for everything that reads+writes the store or places orders, so the
// background loop and API routes never act on stale copies of the same position.
// ponytail: single global lock; a route can wait up to ~70s behind an entry fill poll.
let lockTail: Promise<unknown> = Promise.resolve();
function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = lockTail.then(fn);
  lockTail = run.catch(() => {});
  return run;
}

// Temp file + rename, so a crash mid-write never leaves a half-written file.
function writeFileAtomic(filePath: string, content: string) {
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, content, 'utf-8');
  fs.renameSync(tmp, filePath);
}

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function getSmartApiStatus(): SmartApiStatus {
  const apiKeyConfigured = Boolean(process.env.ANGEL_API_KEY?.trim());
  const clientIdConfigured = Boolean(process.env.ANGEL_CLIENT_ID?.trim());
  const pinConfigured = Boolean(process.env.ANGEL_PIN?.trim());
  const totpConfigured = Boolean(process.env.ANGEL_TOTP_SECRET?.trim());
  const allConfigured =
    apiKeyConfigured && clientIdConfigured && pinConfigured && totpConfigured;

  return {
    apiKeyConfigured,
    clientIdConfigured,
    pinConfigured,
    totpConfigured,
    allConfigured,
    connected: Boolean(cachedSmartApi),
    lastSyncIst,
    lastError: lastSmartApiError,
  };
}

function makeEmptyCandidate(
  symbolRaw: string,
  existingToken: string | null = null
): WatchlistCandidate {
  const symbol = normalizeEquitySymbol(symbolRaw);
  return {
    symbol,
    token: existingToken,
    exchange: 'NSE',
    kind: 'EQUITY',
    lotSize: 1,
    ltp: null,
    openingRangeHigh: null,
    openingRangeLow: null,
    vwap: null,
    ema9: null,
    ema21: null,
    signal: null,
    computedQty: null,
    scanNote: existingToken ? 'Token resolved · Awaiting live scan' : 'Token pending Scrip Master lookup',
    lastScannedIst: null,
    candles: [],
  };
}

function loadJournal(): JournalEntry[] {
  ensureDataDir();
  if (!fs.existsSync(JOURNAL_CSV_PATH)) {
    fs.writeFileSync(JOURNAL_CSV_PATH, `${JOURNAL_CSV_HEADER}\n`, 'utf-8');
    return [];
  }
  const csv = fs.readFileSync(JOURNAL_CSV_PATH, 'utf-8');
  return parseJournalCsv(csv);
}

function saveJournal(entries: JournalEntry[]) {
  ensureDataDir();
  writeFileAtomic(JOURNAL_CSV_PATH, serializeJournalCsv(entries));
}

function createInitialStore(): PersistedServerStore {
  const symbols = BUILTIN_WATCHLIST.map((s) => normalizeEquitySymbol(s));
  return {
    session: {
      date: getTodayIstDateString(),
      mode: 'PAPER',
      runnerSlPolicy: 'BREAKEVEN_ONLY',
      capital: null,
      misLeverageEquity: BOT_DEFAULT_EQUITY_LEVERAGE,
      watchlistSymbols: symbols,
      selectedSymbol: symbols[0],
      botStatus: 'IDLE',
      botStatusMessage:
        'Ready. Resolve NSE tokens from Angel One Scrip Master and connect SmartAPI credentials to start live scanning.',
      autoRunning: false,
      lastScanIst: null,
      scripMasterUpdatedDate: getCachedScripMasterDate(),
      resolvedTokenCount: 0,
      activePosition: null,
      lastClosedTradeId: null,
    },
    watchlist: symbols.map((sym) => makeEmptyCandidate(sym, null)),
  };
}

function loadStore(): PersistedServerStore {
  ensureDataDir();
  if (!fs.existsSync(STATE_JSON_PATH)) {
    const initial = createInitialStore();
    fs.writeFileSync(STATE_JSON_PATH, JSON.stringify(initial, null, 2), 'utf-8');
    return initial;
  }
  // Never silently reset an unreadable state file: it may hold an open live position.
  let parsed: PersistedServerStore;
  try {
    parsed = JSON.parse(fs.readFileSync(STATE_JSON_PATH, 'utf-8')) as PersistedServerStore;
  } catch {
    parsed = {} as PersistedServerStore;
  }
  if (!parsed.session || !Array.isArray(parsed.watchlist)) {
    throw new Error(
      `${STATE_JSON_PATH} is unreadable. Check the broker for open positions, then fix or delete the file.`
    );
  }
  const todayIst = getTodayIstDateString();
  if (parsed.session.date !== todayIst && !parsed.session.activePosition) {
    parsed.session.date = todayIst;
    parsed.session.lastClosedTradeId = null;
    parsed.session.autoRunning = false;
    parsed.session.botStatus = 'IDLE';
    parsed.session.botStatusMessage = 'New trading day initialized. Ready to connect SmartAPI.';
    parsed.watchlist = parsed.watchlist.map((w) => makeEmptyCandidate(w.symbol, w.token));
  }
  return parsed;
}

function saveStore(store: PersistedServerStore) {
  ensureDataDir();
  writeFileAtomic(STATE_JSON_PATH, JSON.stringify(store, null, 2));
}

async function ensureSmartApiSession(forceRefresh = false): Promise<SmartApiSessionTokens> {
  const maxAgeMs = 4 * 60 * 60 * 1000;
  if (
    !forceRefresh &&
    cachedSmartApi &&
    Date.now() - cachedSmartApi.obtainedAtMs < maxAgeMs
  ) {
    return cachedSmartApi;
  }
  const tokens = await loginSmartApi();
  cachedSmartApi = { ...tokens, obtainedAtMs: Date.now() };
  lastSmartApiError = null;
  return cachedSmartApi;
}

// Expired JWT mid-cycle: log in again once. Later calls in the same cycle still
// carry the old JWT, so reuse the newer session instead of logging in again.
setJwtRefresher(async (expiredJwt) => {
  if (cachedSmartApi && cachedSmartApi.jwtToken !== expiredJwt) {
    return cachedSmartApi.jwtToken;
  }
  return (await ensureSmartApiSession(true)).jwtToken;
});

function parseAngelClosedFiveMinCandles(
  rawCandles: Array<[string, number, number, number, number, number]>,
  nowMs: number = Date.now()
): CandleBar[] {
  const closedRaw = rawCandles
    .filter(([ts]) => {
      const startMs = Date.parse(ts);
      return Number.isFinite(startMs) && startMs + 5 * 60 * 1000 <= nowMs;
    })
    .map(([ts, o, h, l, c, v]) => {
      const hhmm = ts.slice(11, 16);
      const [hh, mm] = hhmm.split(':').map(Number);
      return {
        time: hhmm,
        minutes: (hh || 9) * 60 + (mm || 15),
        open: Number(o),
        high: Number(h),
        low: Number(l),
        close: Number(c),
        volume: Number(v),
      };
    });

  return enrichCandlesWithIndicators(closedRaw);
}

function closePositionToJournal(params: {
  store: PersistedServerStore;
  journal: JournalEntry[];
  lastExitPrice: number;
  outcome: OutcomeStatus;
  reason: string;
  lesson: string;
  eventType: 'EXIT_10PCT' | 'SL_HIT' | 'TIME_EXIT_310' | 'MANUAL_EXIT';
}): { entry: JournalEntry; updatedJournal: JournalEntry[] } {
  const { store, journal, lastExitPrice, outcome, reason, lesson, eventType } = params;
  const pos = store.session.activePosition;
  if (!pos) {
    throw new Error('No active position to close.');
  }

  const d = pos.direction === 'BUY' ? 1 : -1;
  const remainingPnl = (lastExitPrice - pos.entryPrice) * d * pos.remainingQty;
  const grossPnl = pos.bookedPnlRupees + remainingPnl;
  const exitTurnover = (pos.bookedTurnoverRupees ?? 0) + pos.remainingQty * lastExitPrice;
  const estimatedCharges = Number(
    botCharges(pos.initialQty * pos.entryPrice + exitTurnover).toFixed(2)
  );
  const netPnl = Number((grossPnl - estimatedCharges).toFixed(2));
  const pnlPct =
    pos.capitalAtEntry > 0
      ? Number(((netPnl / pos.capitalAtEntry) * 100).toFixed(2))
      : 0;

  const nowIst = formatIstMinutes(getCurrentIstMinutes());
  pos.events.push({
    timeIst: nowIst,
    type: eventType,
    message: reason,
    price: lastExitPrice,
  });

  const entry: JournalEntry = {
    id: `row-${journal.length + 1}-${store.session.date}-${pos.symbol}`, // matches parseJournalCsv
    date: store.session.date,
    mode: pos.mode === 'LIVE' ? 'live' : 'paper',
    symbol: pos.symbol,
    side: pos.direction,
    entry: Number(pos.entryPrice.toFixed(2)),
    exit: Number(lastExitPrice.toFixed(2)),
    qty: pos.initialQty,
    sl: Number(pos.initialSl.toFixed(2)),
    t1: Number(pos.target5Price.toFixed(2)),
    t2: Number(pos.target10Price.toFixed(2)),
    pnl_rs: netPnl,
    pnl_pct: pnlPct,
    charges: estimatedCharges,
    outcome,
    reason: pos.reason,
    lesson: lesson || reason,
  };

  const updatedJournal = [...journal, entry];
  saveJournal(updatedJournal);

  store.session.activePosition = null;
  store.session.autoRunning = false;
  store.session.lastClosedTradeId = entry.id;
  store.session.botStatus = 'DONE_TODAY';
  store.session.botStatusMessage = `Trade closed (${outcome}). Net P&L ₹${netPnl.toFixed(2)} (${pnlPct.toFixed(2)}%) logged to trade_journal.csv.`;
  saveStore(store);

  return { entry, updatedJournal };
}

async function resolveAndUpdateStoreTokens(
  store: PersistedServerStore,
  forceRefresh = false
): Promise<{ missing: string[] }> {
  const result = await resolveWatchlistTokens(store.session.watchlistSymbols, forceRefresh);
  const existingMap = new Map(store.watchlist.map((w) => [w.symbol, w]));

  store.watchlist = store.session.watchlistSymbols
    .map((sym) => normalizeEquitySymbol(sym))
    .filter(Boolean)
    .map((sym) => {
      const token = result.tokens[sym] ?? null;
      const existing = existingMap.get(sym);
      if (existing) {
        return {
          ...existing,
          token,
          scanNote: token
            ? existing.candles.length > 0
              ? existing.scanNote
              : 'Token resolved · Awaiting live scan'
            : 'Symbol not found in NSE Scrip Master',
        };
      }
      return makeEmptyCandidate(sym, token);
    });

  store.session.scripMasterUpdatedDate = result.updatedDate;
  store.session.resolvedTokenCount = store.watchlist.filter((w) => Boolean(w.token)).length;
  if (!store.watchlist.some((w) => w.symbol === store.session.selectedSymbol)) {
    store.session.selectedSymbol = store.watchlist[0]?.symbol || '';
  }
  saveStore(store);
  return { missing: result.missing };
}

/**
 * Places the entry and its exchange SL. Returns true when the day's trade attempt
 * is over (entered, not filled, or exited), false when the candidate was skipped
 * before any order and scanning should continue.
 */
async function executePickedTrade(params: {
  store: PersistedServerStore;
  jwtToken: string;
  candidate: WatchlistCandidate;
  side: TradeDirection;
  sl: number;
  capital: number;
  reason: string;
  riskPct?: number;
  signalPrice?: number;
  atr?: number;
}): Promise<boolean> {
  const {
    store,
    jwtToken,
    candidate,
    side,
    sl,
    capital,
    reason,
    riskPct = BOT_MAX_RISK,
    signalPrice,
    atr = 0,
  } = params;
  const token = candidate.token;
  if (!token) {
    throw new Error(`Missing symbol token for ${candidate.symbol}.`);
  }
  const isLive = store.session.mode === 'LIVE';
  const d = side === 'BUY' ? 1 : -1;
  const exitSide: TradeDirection = side === 'BUY' ? 'SELL' : 'BUY';
  const ltpOf = () =>
    fetchSmartApiLtp(jwtToken, {
      exchange: 'NSE',
      tradingsymbol: candidate.symbol,
      symboltoken: token,
    });

  const px = await ltpOf();

  // Price already back through the stop: a BUY with SL above market (or SELL below) is invalid.
  if ((px - sl) * d <= 0) {
    candidate.scanNote = `Signal skipped: LTP ₹${px.toFixed(2)} already through SL ₹${sl.toFixed(2)}`;
    return false;
  }

  if (
    signalPrice !== undefined &&
    !passesPreExecutionSlippageGuard({
      signalPrice,
      liveLtp: px,
      atr,
      direction: side,
    })
  ) {
    candidate.scanNote = `Signal skipped: adverse pre-execution slippage from ₹${signalPrice.toFixed(2)} to ₹${px.toFixed(2)}`;
    return false;
  }

  let qty = botSize({
    capital,
    entry: px,
    sl,
    leverage: store.session.misLeverageEquity,
    riskPct,
  });
  if (qty < 1) {
    candidate.scanNote = `Signal skipped: qty < 1 at ₹${px.toFixed(2)}`;
    return false;
  }
  if (!passesCostEfficiencyGate({ capital, entry: px, qty, riskPct })) {
    candidate.scanNote = `Signal skipped: brokerage + slippage > 25% of risk budget`;
    return false;
  }

  const limitPrice = computeMarketableLimitPrice(px, side);
  let entryOrderId = 'PAPER';
  let actualEntry = px;

  // The attempt counts for the day even if the order never fills.
  store.session.tradeAttemptedDate = store.session.date;
  saveStore(store);

  if (isLive) {
    entryOrderId = await placeSmartApiOrder(jwtToken, {
      exchange: 'NSE',
      tradingsymbol: candidate.symbol,
      symboltoken: token,
      transactiontype: side,
      ordertype: 'LIMIT',
      quantity: qty,
      price: limitPrice,
    });

    let filled = false;
    for (let i = 0; i < 12; i++) {
      const status = await getSmartApiOrderStatus(jwtToken, entryOrderId);
      if (String(status || '').toLowerCase() === 'complete') {
        filled = true;
        break;
      }
      await sleep(5000);
    }

    if (filled) {
      actualEntry = await getSmartApiFillPrice(jwtToken, entryOrderId, ltpOf);
    } else {
      try {
        await cancelSmartApiOrder(jwtToken, entryOrderId, 'NORMAL');
      } catch (cancelErr) {
        console.error('Cancel error after entry timeout:', cancelErr);
      }
      // It may have filled, fully or partly, between the last poll and the cancel.
      const row = await getSmartApiOrder(jwtToken, entryOrderId);
      const filledQty = Math.floor(Number(row?.filledshares ?? 0));
      if (!(filledQty > 0)) {
        store.session.autoRunning = false;
        store.session.botStatus = 'DONE_TODAY';
        store.session.botStatusMessage = `Entry LIMIT order ${entryOrderId} not filled within 60s. Cancelled. Done for today.`;
        saveStore(store);
        return true;
      }
      qty = filledQty;
      const avg = Number(row?.averageprice ?? 0);
      actualEntry = Number.isFinite(avg) && avg > 0 ? avg : await ltpOf();
    }
  }

  const t1 = botTick(actualEntry + (d * BOT_T1_PCT * capital) / qty);
  const t2 = botTick(actualEntry + (d * BOT_T2_PCT * capital) / qty);
  const nowIst = formatIstMinutes(getCurrentIstMinutes());
  const position: ActivePosition = {
    id: `pos-${Date.now()}`,
    symbol: candidate.symbol,
    token,
    exchange: 'NSE',
    direction: side,
    mode: store.session.mode,
    entryPrice: Number(actualEntry.toFixed(2)),
    marketableLimitPrice: limitPrice,
    initialQty: qty,
    remainingQty: qty,
    initialSl: sl,
    currentSl: sl,
    target5Price: t1,
    target10Price: t2,
    halfBooked: false,
    bookedPnlRupees: 0,
    chargesEstimate: Number(botCharges(2 * qty * actualEntry).toFixed(2)),
    capitalAtEntry: capital,
    entryOrderId,
    slOrderId: isLive ? '' : 'PAPER-SLM',
    slOrderStatus: 'ACTIVE_EXCHANGE',
    openedAtIst: nowIst,
    reason,
    lastLtp: actualEntry,
    events: [
      {
        timeIst: nowIst,
        type: 'ENTRY_FILL',
        message: `${isLive ? 'LIVE orderBook() fill' : 'PAPER live LTP'}: ${side} ${qty} ${candidate.symbol} @ ₹${actualEntry.toFixed(2)} (limit cap ₹${limitPrice.toFixed(2)}).`,
        price: actualEntry,
      },
    ],
  };

  if (isLive) {
    try {
      position.slOrderId = await placeSmartApiOrder(jwtToken, {
        exchange: 'NSE',
        tradingsymbol: candidate.symbol,
        symboltoken: token,
        transactiontype: exitSide,
        ordertype: 'STOPLOSS_MARKET',
        quantity: qty,
        triggerprice: sl,
      });
    } catch (slErr) {
      // Rule 4: SL failed -> immediate market exit. Journaled, so the loss limits
      // and the one-trade rule see it.
      const slMsg = slErr instanceof Error ? slErr.message : 'rejected';
      position.slOrderStatus = 'REJECTED_EXITED';
      store.session.activePosition = position;
      saveStore(store);
      let exitPx: number;
      try {
        const exitOid = await placeSmartApiOrder(jwtToken, {
          exchange: 'NSE',
          tradingsymbol: candidate.symbol,
          symboltoken: token,
          transactiontype: exitSide,
          ordertype: 'MARKET',
          quantity: qty,
        });
        exitPx = await getSmartApiFillPrice(jwtToken, exitOid, ltpOf);
      } catch (exitErr) {
        // Position stays active, so the loop keeps managing it on LTP.
        throw new Error(
          `SL rejected (${slMsg}) AND market exit failed (${exitErr instanceof Error ? exitErr.message : 'error'}). ${candidate.symbol} x${qty} is OPEN without an exchange SL: exit at the broker now.`
        );
      }
      closePositionToJournal({
        store,
        journal: loadJournal(),
        lastExitPrice: exitPx,
        outcome: 'stop',
        reason: `SL order failed (${slMsg}); exited at market @ ₹${exitPx.toFixed(2)}.`,
        lesson: 'Exchange rejected the stop-loss; exited immediately instead of holding unprotected.',
        eventType: 'SL_HIT',
      });
      store.session.botStatus = 'ERROR';
      store.session.botStatusMessage = `SL order failed (${slMsg}). Exited at market @ ₹${exitPx.toFixed(2)} and journaled.`;
      saveStore(store);
      return true;
    }
  }

  position.events.push({
    timeIst: nowIst,
    type: 'SL_PLACED',
    message: `STOPLOSS_MARKET placed at ₹${sl.toFixed(2)} (${position.slOrderId}).`,
    price: sl,
  });
  store.session.activePosition = position;
  store.session.selectedSymbol = candidate.symbol;
  store.session.botStatus = 'IN_POSITION';
  store.session.botStatusMessage = `Monitoring ${side} ${candidate.symbol} x${qty} every 15s (Entry ₹${actualEntry.toFixed(2)}, SL ₹${sl.toFixed(2)}, T1 ₹${t1.toFixed(2)}, T2 ₹${t2.toFixed(2)}).`;
  saveStore(store);
  return true;
}

async function scanWatchlistLive(params: {
  store: PersistedServerStore;
  jwtToken: string;
  capital: number;
  allowAutoEntry: boolean;
  journal?: JournalEntry[];
}): Promise<void> {
  const { store, jwtToken, capital, allowAutoEntry, journal = [] } = params;
  const todayStr = getTodayIstDateString();
  const nowIstMin = getCurrentIstMinutes();
  const nowStr = `${todayStr} ${formatIstMinutes(nowIstMin)}`;
  const scanIst = `${formatIstMinutes(nowIstMin)} IST`;
  const perf = computePerformanceMetrics(journal, capital);
  let consecutiveLosses = 0;
  for (let j = journal.length - 1; j >= 0; j--) {
    if (journal[j].pnl_rs < 0) consecutiveLosses++;
    else break;
  }

  const rankedCandidates: Array<{
    item: WatchlistCandidate;
    direction: TradeDirection;
    sl: number;
    reason: string;
    score: number;
    riskPct: number;
    signalPrice: number;
    atr: number;
  }> = [];

  // Pass 1: Fetch closed 5-min candles for all watchlist symbols first so we can
  // compute cross-sectional intraday market breadth without look-ahead bias.
  for (let idx = 0; idx < store.watchlist.length; idx++) {
    const item = store.watchlist[idx];
    if (!item.token) {
      item.scanNote = 'Skipped: missing Scrip Master token';
      continue;
    }

    let rawCandles: Awaited<ReturnType<typeof fetchSmartApiFiveMinCandles>>;
    try {
      rawCandles = await fetchSmartApiFiveMinCandles(jwtToken, {
        exchange: 'NSE',
        symboltoken: item.token,
        fromdate: `${todayStr} 09:15`,
        todate: nowStr,
      });
    } catch (err) {
      item.scanNote = `Skipped: candle fetch failed (${errorMessage(err)})`;
      continue;
    } finally {
      await sleep(400); // Stay under SmartAPI candle-data rate limit (bot.py)
    }

    const bars = parseAngelClosedFiveMinCandles(rawCandles);
    item.candles = bars;
    item.lastScannedIst = scanIst;
    const lastBar = bars[bars.length - 1];
    if (lastBar) {
      item.ltp = lastBar.close;
    }
  }

  // Pass 2: Evaluate cross-sectional Market Breadth + Regime + Alpha Scoring
  const breadth = computeMarketBreadth(
    store.watchlist.map((w) => w.candles).filter((c) => c.length >= 3)
  );

  for (let idx = 0; idx < store.watchlist.length; idx++) {
    const item = store.watchlist[idx];
    if (!item.token || item.candles.length === 0) continue;

    const bars = item.candles;
    const lastBar = bars[bars.length - 1];
    const sig = detectQuantSignal(bars, nowIstMin, breadth);

    item.openingRangeHigh = bars.length >= 3 ? sig.orh : null;
    item.openingRangeLow = bars.length >= 3 ? sig.orl : null;
    item.vwap = bars.length > 0 ? sig.vwap : null;
    item.ema9 = bars.length > 0 ? sig.ema9 : null;
    item.ema21 = bars.length > 0 ? sig.ema21 : null;
    item.signal = sig;

    if (sig.hasSignal && sig.direction && sig.suggestedSl !== null) {
      let liveLtp: number;
      try {
        liveLtp = await fetchSmartApiLtp(jwtToken, {
          exchange: 'NSE',
          tradingsymbol: item.symbol,
          symboltoken: item.token,
        });
      } catch (err) {
        item.scanNote = `Signal skipped: LTP fetch failed (${errorMessage(err)})`;
        continue;
      }
      item.ltp = liveLtp;
      const atr = sig.regime?.atr ?? 0;
      if (
        lastBar &&
        !passesPreExecutionSlippageGuard({
          signalPrice: lastBar.close,
          liveLtp,
          atr,
          direction: sig.direction,
        })
      ) {
        item.computedQty = 0;
        item.scanNote = `Signal skipped: adverse slippage from ₹${lastBar.close.toFixed(2)} to ₹${liveLtp.toFixed(2)}`;
        continue;
      }

      const riskPct = computeVolatilityAdjustedRiskPct({
        regime: sig.regime?.regime ?? 'TREND_EXPANSION',
        atrPct: sig.regime?.atrPct ?? 0.25,
        consecutiveLosses,
        drawdownPct: perf.maxDrawdownPct,
      });
      const qty = botSize({
        capital,
        entry: liveLtp,
        sl: sig.suggestedSl,
        leverage: store.session.misLeverageEquity,
        riskPct,
      });
      item.computedQty = qty;

      if ((liveLtp - sig.suggestedSl) * (sig.direction === 'BUY' ? 1 : -1) <= 0) {
        item.scanNote = `Signal skipped: LTP ₹${liveLtp.toFixed(2)} already through SL ₹${sig.suggestedSl.toFixed(2)}`;
      } else if (qty < 1) {
        item.scanNote = 'Signal skipped: SL too wide for adaptive risk budget';
      } else if (!passesCostEfficiencyGate({ capital, entry: liveLtp, qty, riskPct })) {
        item.scanNote = 'Signal skipped: brokerage + slippage cost drag > 25% of risk';
      } else {
        const score = sig.score ?? 50;
        item.scanNote = `VALID ${sig.direction} (${sig.strategy ?? 'BREADTH_TREND_DRIFT'}, Score ${score}/100) · Qty ${qty} @ ₹${liveLtp.toFixed(2)} (SL ₹${sig.suggestedSl.toFixed(2)})`;
        rankedCandidates.push({
          item,
          direction: sig.direction,
          sl: sig.suggestedSl,
          reason: sig.reason,
          score,
          riskPct,
          signalPrice: lastBar?.close ?? liveLtp,
          atr,
        });
      }
    } else {
      item.computedQty = null;
      item.scanNote = sig.reason;
    }
  }

  store.session.lastScanIst = scanIst;
  lastSyncIst = scanIst;
  saveStore(store);

  if (allowAutoEntry && rankedCandidates.length > 0) {
    // Execute the highest-ranked setup across the entire watchlist (eliminates first-match bias)
    rankedCandidates.sort((a, b) => b.score - a.score);
    for (const pick of rankedCandidates) {
      const attemptOver = await executePickedTrade({
        store,
        jwtToken,
        candidate: pick.item,
        side: pick.direction,
        sl: pick.sl,
        capital,
        reason: pick.reason,
        riskPct: pick.riskPct,
        signalPrice: pick.signalPrice,
        atr: pick.atr,
      });
      if (attemptOver) return;
    }
  }
}

/** Average fill price of an order if it has completed, else null. */
async function getCompletedFillPrice(
  jwtToken: string,
  orderId: string,
  fallbackPx: number
): Promise<number | null> {
  if (!orderId) return null;
  const row = await getSmartApiOrder(jwtToken, orderId);
  if (String(row?.orderstatus || '').toLowerCase() !== 'complete') return null;
  const avg = Number(row?.averageprice ?? 0);
  return Number.isFinite(avg) && avg > 0 ? avg : fallbackPx;
}

/**
 * Cancels the live exchange SL. Returns its fill price if it had already filled
 * (position is flat at the broker), else null. Clears slOrderId once cancelled so
 * a dead order id is never retried.
 */
async function cancelLiveSl(
  store: PersistedServerStore,
  jwtToken: string,
  fallbackPx: number
): Promise<number | null> {
  const pos = store.session.activePosition;
  if (!pos || pos.mode !== 'LIVE' || !pos.slOrderId) return null;
  try {
    await cancelSmartApiOrder(jwtToken, pos.slOrderId, 'STOPLOSS');
  } catch (err) {
    const filledPx = await getCompletedFillPrice(jwtToken, pos.slOrderId, fallbackPx);
    if (filledPx !== null) return filledPx;
    throw err;
  }
  pos.slOrderId = '';
  saveStore(store);
  return null;
}

function journalStopHit(store: PersistedServerStore, journal: JournalEntry[], exitPx: number) {
  return closePositionToJournal({
    store,
    journal,
    lastExitPrice: exitPx,
    outcome: 'stop',
    reason: `Stop-loss hit at ₹${exitPx.toFixed(2)}.`,
    lesson: 'Respected exchange stop-loss without widening or averaging down.',
    eventType: 'SL_HIT',
  });
}

async function pollActivePositionLive(
  store: PersistedServerStore,
  journal: JournalEntry[],
  jwtToken: string
): Promise<void> {
  const pos = store.session.activePosition;
  if (!pos) return;

  const isLive = pos.mode === 'LIVE';
  const d = pos.direction === 'BUY' ? 1 : -1;
  const exitSide: TradeDirection = pos.direction === 'BUY' ? 'SELL' : 'BUY';
  const ltpOf = () =>
    fetchSmartApiLtp(jwtToken, {
      exchange: 'NSE',
      tradingsymbol: pos.symbol,
      symboltoken: pos.token,
    });

  const currentLtp = await ltpOf();
  pos.lastLtp = currentLtp;

  const closeMarket = async (qty: number): Promise<number> => {
    if (!isLive) return ltpOf();
    const oid = await placeSmartApiOrder(jwtToken, {
      exchange: 'NSE',
      tradingsymbol: pos.symbol,
      symboltoken: pos.token,
      transactiontype: exitSide,
      ordertype: 'MARKET',
      quantity: qty,
    });
    return getSmartApiFillPrice(jwtToken, oid, ltpOf);
  };

  /**
   * Places the protective SL for the remaining qty. If the exchange rejects it,
   * exits the rest at market and journals it. Returns false when the position got closed.
   */
  const placeSlProtect = async (stopPrice: number): Promise<boolean> => {
    if (!isLive) {
      pos.slOrderId = 'PAPER-SLM';
      return true;
    }
    try {
      pos.slOrderId = await placeSmartApiOrder(jwtToken, {
        exchange: 'NSE',
        tradingsymbol: pos.symbol,
        symboltoken: pos.token,
        transactiontype: exitSide,
        ordertype: 'STOPLOSS_MARKET',
        quantity: pos.remainingQty,
        triggerprice: stopPrice,
      });
      saveStore(store);
      return true;
    } catch (slErr) {
      const slMsg = slErr instanceof Error ? slErr.message : 'rejected';
      const qty = pos.remainingQty;
      let exitPx: number;
      try {
        exitPx = await closeMarket(qty);
      } catch (exitErr) {
        throw new Error(
          `SL order failed (${slMsg}) AND market exit failed (${exitErr instanceof Error ? exitErr.message : 'error'}). ${pos.symbol} x${qty} is OPEN without an exchange SL: exit at the broker now.`
        );
      }
      closePositionToJournal({
        store,
        journal,
        lastExitPrice: exitPx,
        outcome: 'stop',
        reason: `SL protection order failed (${slMsg}); exited remaining ${qty} at market @ ₹${exitPx.toFixed(2)}.`,
        lesson: 'Exchange rejected the stop-loss; exited instead of holding unprotected.',
        eventType: 'SL_HIT',
      });
      store.session.botStatus = 'ERROR';
      store.session.botStatusMessage = `SL protection order failed (${slMsg}). Exited remaining ${qty} at market @ ₹${exitPx.toFixed(2)} and journaled.`;
      saveStore(store);
      return false;
    }
  };

  if (isLive) {
    // The exchange SL may have filled between polls even if LTP has since recovered.
    const slPx = await getCompletedFillPrice(jwtToken, pos.slOrderId, currentLtp);
    if (slPx !== null) {
      journalStopHit(store, journal, slPx);
      return;
    }
    // No live SL on record (e.g. a crash between cancel and re-place): put it back first.
    if (!pos.slOrderId && !(await placeSlProtect(pos.currentSl))) return;
  }

  const candIdx = store.watchlist.findIndex((w) => w.symbol === pos.symbol);
  let swingLow5m = pos.currentSl;
  let swingHigh5m = pos.currentSl;
  if (candIdx >= 0) {
    store.watchlist[candIdx].ltp = currentLtp;
    if (store.session.runnerSlPolicy === 'SWING_TRAIL') {
      const todayStr = getTodayIstDateString();
      const nowStr = `${todayStr} ${formatIstMinutes(getCurrentIstMinutes())}`;
      const rawCandles = await fetchSmartApiFiveMinCandles(jwtToken, {
        exchange: 'NSE',
        symboltoken: pos.token,
        fromdate: `${todayStr} 09:15`,
        todate: nowStr,
      });
      const bars = parseAngelClosedFiveMinCandles(rawCandles);
      store.watchlist[candIdx].candles = bars;
      if (bars.length > 0) {
        const recent = bars.slice(-3);
        swingLow5m = Math.min(...recent.map((b) => b.low));
        swingHigh5m = Math.max(...recent.map((b) => b.high));
      }
    }
  }

  const istMinutes = getCurrentIstMinutes();
  const step = manageActivePositionStep({
    position: pos,
    currentLtp,
    swingLow5m,
    swingHigh5m,
    istMinutes,
    runnerSlPolicy: store.session.runnerSlPolicy,
  });

  const nowIst = formatIstMinutes(istMinutes);

  if (step.action === 'EXIT_STOP_LOSS') {
    let exitPx = currentLtp;
    if (isLive) {
      await sleep(3000);
      const slPx =
        (await getCompletedFillPrice(jwtToken, pos.slOrderId, currentLtp)) ??
        (await cancelLiveSl(store, jwtToken, currentLtp));
      exitPx = slPx ?? (await closeMarket(pos.remainingQty));
    }
    journalStopHit(store, journal, exitPx);
    return;
  }

  // Every path below cancels the live SL first; if it had already filled, the trade is over.
  const filledSlPx = step.action === 'HOLD' ? null : await cancelLiveSl(store, jwtToken, currentLtp);
  if (filledSlPx !== null) {
    journalStopHit(store, journal, filledSlPx);
    return;
  }

  if (step.action === 'EXIT_TARGET_10PCT' || step.action === 'EXIT_TIME_310') {
    const exitPx = await closeMarket(pos.remainingQty);
    const isTarget = step.action === 'EXIT_TARGET_10PCT';
    closePositionToJournal({
      store,
      journal,
      lastExitPrice: exitPx,
      outcome: isTarget ? 'target2' : 'time',
      reason: isTarget
        ? `Target 2 (+10%) reached; exited remaining ${pos.remainingQty} @ ₹${exitPx.toFixed(2)}.`
        : `3:10 PM IST square-off executed @ ₹${exitPx.toFixed(2)}.`,
      lesson: isTarget
        ? 'Held runner for full +10% target.'
        : 'Squared off before 3:10 PM IST MIS cutoff.',
      eventType: isTarget ? 'EXIT_10PCT' : 'TIME_EXIT_310',
    });
    return;
  }

  if (step.action === 'BOOK_HALF_AND_BREAKEVEN') {
    const half = Math.floor(pos.remainingQty / 2);
    if (half > 0) {
      let fillPx: number;
      try {
        fillPx = await closeMarket(half);
      } catch (err) {
        // Put the old stop back before surfacing the error.
        await placeSlProtect(pos.currentSl);
        throw err;
      }
      pos.bookedPnlRupees += (fillPx - pos.entryPrice) * d * half;
      pos.bookedTurnoverRupees = (pos.bookedTurnoverRupees ?? 0) + fillPx * half;
      pos.remainingQty -= half;
      pos.events.push({
        timeIst: nowIst,
        type: 'BOOK_HALF_5PCT',
        message: `Booked ${half} qty at T1 (+5%) @ ₹${fillPx.toFixed(2)}; moving SL to breakeven ₹${pos.entryPrice.toFixed(2)}.`,
        price: fillPx,
      });
      saveStore(store);
    }
    pos.halfBooked = true;
    pos.currentSl = botTick(pos.entryPrice);
    pos.slOrderStatus = 'TRAILING';
    if (!(await placeSlProtect(pos.currentSl))) return;
    saveStore(store);
    return;
  }

  if (step.action === 'TRAIL_SL' && step.newSl !== undefined) {
    pos.currentSl = step.newSl;
    pos.slOrderStatus = 'TRAILING';
    if (!(await placeSlProtect(pos.currentSl))) return;
    pos.events.push({
      timeIst: nowIst,
      type: 'TRAIL_SL',
      message: step.reason,
      price: currentLtp,
    });
    saveStore(store);
    return;
  }

  saveStore(store);
}

async function runAutoBackgroundCycle(): Promise<void> {
  if (autoLoopBusy) return; // a cycle is already running or queued
  autoLoopBusy = true;
  try {
    await withLock(autoCycleLocked);
  } catch (err) {
    console.error('Auto cycle failed:', err);
  } finally {
    autoLoopBusy = false;
  }
}

async function autoCycleLocked(): Promise<void> {
  const store = loadStore();
  if (!store.session.autoRunning && !store.session.activePosition) {
    return;
  }

  const status = getSmartApiStatus();
  if (!status.allConfigured) {
    store.session.autoRunning = false;
    store.session.botStatus = 'ERROR';
    store.session.botStatusMessage =
      'Angel One SmartAPI credentials missing on server.';
    saveStore(store);
    return;
  }

  try {
    const tokens = await ensureSmartApiSession();
    const journal = loadJournal();

    if (store.session.activePosition) {
      if (Date.now() - lastPositionPollAtMs < 15_000) return;
      lastPositionPollAtMs = Date.now();
      await pollActivePositionLive(store, journal, tokens.jwtToken);
      lastSyncIst = `${formatIstMinutes(getCurrentIstMinutes())} IST`;
      lastSmartApiError = null;
      return;
    }

    const istMin = getCurrentIstMinutes();
    if (istMin < ENTRY_START_IST_MIN) {
      if (store.session.botStatus !== 'WAITING_930') {
        store.session.botStatus = 'WAITING_930';
        store.session.botStatusMessage =
          'Waiting for 09:30 AM IST so the first three 5-min candles form the Opening Range.';
        saveStore(store);
      }
      return;
    }

    if (istMin >= ENTRY_END_IST_MIN) {
      store.session.autoRunning = false;
      store.session.botStatus = 'DONE_TODAY';
      store.session.botStatusMessage = 'No setup by 1:30 PM IST. No trade today.';
      saveStore(store);
      return;
    }

    if (Date.now() - lastScanAtMs < 60_000) {
      return;
    }
    lastScanAtMs = Date.now();

    const capital = store.session.capital ?? (await fetchSmartApiRmsNet(tokens.jwtToken));
    store.session.capital = capital;
    store.session.botStatus = 'SCANNING';
    store.session.botStatusMessage = `Scanning ${store.watchlist.filter((w) => w.token).length} NSE stocks on live 5-min closed candles...`;
    saveStore(store);

    await scanWatchlistLive({
      store,
      jwtToken: tokens.jwtToken,
      capital,
      allowAutoEntry: true,
      journal,
    });
    lastSmartApiError = null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'SmartAPI runtime error';
    lastSmartApiError = msg;
    const latest = loadStore();
    latest.session.botStatus = 'ERROR';
    latest.session.botStatusMessage = msg;
    latest.session.autoRunning = false;
    saveStore(latest);
  }
}

/**
 * Logs in, fetches RMS capital, applies every pre-trade rule (one trade a day,
 * loss limits, 20 paper trades before LIVE) and arms Auto Mode. Shared by the
 * Start button and the daily auto-start. Call under the lock.
 * status 502 = login/network failure (worth retrying); 400/403 = blocked by config or rules.
 */
async function armBot(
  store: PersistedServerStore,
  journal: JournalEntry[]
): Promise<{ status: number; error?: string }> {
  if (!getSmartApiStatus().allConfigured) {
    return {
      status: 400,
      error:
        'Configure ANGEL_API_KEY, ANGEL_CLIENT_ID, ANGEL_PIN, and ANGEL_TOTP_SECRET in Secrets before starting live Auto Mode.',
    };
  }

  try {
    const tokens = await ensureSmartApiSession(true);
    const capital = await fetchSmartApiRmsNet(tokens.jwtToken);
    store.session.capital = capital;

    const cb = evaluateCircuitBreakers(journal, capital, store.session.date);
    if (cb.tradedToday || store.session.tradeAttemptedDate === store.session.date) {
      store.session.botStatus = 'BLOCKED';
      store.session.botStatusMessage = 'Already traded today. One trade per day limit enforced.';
      store.session.autoRunning = false;
      saveStore(store);
      return { status: 403, error: store.session.botStatusMessage };
    }
    if (cb.weeklyHalt || cb.monthlyHalt) {
      store.session.botStatus = 'BLOCKED';
      store.session.botStatusMessage = cb.activeAlerts[0] || 'Loss circuit breaker active.';
      store.session.autoRunning = false;
      saveStore(store);
      return { status: 403, error: store.session.botStatusMessage };
    }
    const edgeGate = evaluateStatisticalEdgeGate(journal, capital);
    if (store.session.mode === 'LIVE' && !edgeGate.readyForLive) {
      return {
        status: 403,
        error: edgeGate.reason,
      };
    }
    if (store.session.mode === 'LIVE' && cb.paperOnlyNextDay) {
      store.session.mode = 'PAPER';
    }

    if (store.watchlist.some((w) => !w.token)) {
      await resolveAndUpdateStoreTokens(store, false);
    }

    const istMin = getCurrentIstMinutes();
    store.session.autoRunning = true;
    store.session.botStatus = istMin < ENTRY_START_IST_MIN ? 'WAITING_930' : 'SCANNING';
    store.session.botStatusMessage =
      istMin < ENTRY_START_IST_MIN
        ? `Connected to Angel One (Capital ₹${capital.toLocaleString('en-IN')}). Waiting for 09:30 IST.`
        : `Auto Mode armed (${store.session.mode}) with ₹${capital.toLocaleString('en-IN')} RMS capital across ${store.session.resolvedTokenCount} NSE stocks.`;
    lastScanAtMs = 0;
    lastSyncIst = `${formatIstMinutes(istMin)} IST`;
    lastSmartApiError = null;
    saveStore(store);

    // Kick off an immediate cycle; it queues behind the current lock holder.
    void runAutoBackgroundCycle();
    return { status: 200 };
  } catch (err) {
    const msg = errorMessage(err);
    lastSmartApiError = msg;
    store.session.botStatus = 'ERROR';
    store.session.botStatusMessage = msg;
    saveStore(store);
    return { status: 502, error: msg };
  }
}

const MARKET_OPEN_IST_MIN = 9 * 60 + 15;
let lastAutoArmAttemptMs = 0;

/**
 * AUTO_START=true: arms Auto Mode once per trading day (Mon-Fri, 09:15-13:30 IST)
 * with no click. Login failures retry every minute; a rule block or a manual
 * stop is respected for the rest of the day. Exchange holidays are not skipped:
 * the bot finds no candles and stands down at 13:30.
 */
async function autoArmIfDue(): Promise<void> {
  if (process.env.AUTO_START?.trim() !== 'true') return;
  const now = new Date();
  const istWeekday = new Date(now.getTime() + 330 * 60 * 1000).getUTCDay();
  const istMin = getCurrentIstMinutes(now);
  if (istWeekday === 0 || istWeekday === 6) return;
  if (istMin < MARKET_OPEN_IST_MIN || istMin >= ENTRY_END_IST_MIN) return;
  if (Date.now() - lastAutoArmAttemptMs < 60_000) return;
  lastAutoArmAttemptMs = Date.now();

  await withLock(async () => {
    const store = loadStore();
    const session = store.session;
    if (session.autoArmedDate === session.date) return;
    // Already running (started by hand) counts as today's arm, so a later stop sticks.
    if (!session.autoRunning && !session.activePosition) {
      const result = await armBot(store, loadJournal());
      if (result.status === 502) return; // login/network: try again next minute
    }
    session.autoArmedDate = session.date;
    saveStore(store);
  });
}

// Runs a route handler under the shared lock; errors become a JSON 500.
function locked(handler: (req: express.Request, res: express.Response) => unknown) {
  return (req: express.Request, res: express.Response) => {
    withLock(async () => handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Server error' });
      }
    });
  };
}

const sha256 = (text: string) => crypto.createHash('sha256').update(text).digest();

// HTTP Basic auth (any username, DESK_PASSWORD as password). The browser prompts
// natively and resends it on every fetch, so the frontend needs no changes.
function requireDeskPassword(req: express.Request, res: express.Response, next: express.NextFunction) {
  const [scheme, encoded] = (req.headers.authorization || '').split(' ');
  const decoded = scheme === 'Basic' && encoded ? Buffer.from(encoded, 'base64').toString('utf-8') : '';
  const given = decoded.slice(decoded.indexOf(':') + 1);
  if (decoded.includes(':') && crypto.timingSafeEqual(sha256(given), sha256(DESK_PASSWORD))) {
    next();
    return;
  }
  res.setHeader('WWW-Authenticate', 'Basic realm="SingleTrade desk"');
  res.status(401).send('Authentication required');
}

async function startServer() {
  const isLoopback = ['127.0.0.1', 'localhost', '::1'].includes(HOST);
  if (!isLoopback && !DESK_PASSWORD) {
    throw new Error(
      `Refusing to listen on ${HOST} without DESK_PASSWORD: anyone on the network could place live orders. Set DESK_PASSWORD or HOST=127.0.0.1.`
    );
  }

  const app = express();
  // Before auth so uptime monitors need no password. Exposes nothing sensitive.
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, uptimeSeconds: Math.round(process.uptime()) });
  });
  if (DESK_PASSWORD) app.use(requireDeskPassword);
  app.use(express.json());

  app.get('/api/state', (_req, res) => {
    const store = loadStore();
    const journal = loadJournal();
    const capital = store.session.capital ?? 0;
    const circuitBreakers = evaluateCircuitBreakers(
      journal,
      capital,
      store.session.date
    );
    const marketBreadth = computeMarketBreadth(
      store.watchlist.map((w) => w.candles).filter((c) => c.length >= 3)
    );
    res.json({
      session: store.session,
      watchlist: store.watchlist,
      journal,
      circuitBreakers,
      smartApiStatus: getSmartApiStatus(),
      performanceMetrics: computePerformanceMetrics(journal, capital > 0 ? capital : 200_000),
      statisticalEdgeGate: evaluateStatisticalEdgeGate(journal, capital > 0 ? capital : 200_000),
      marketBreadth,
    });
  });

  app.post('/api/session', locked((req, res) => {
    const store = loadStore();
    const journal = loadJournal();
    const body = req.body as Partial<DeskSessionState>;

    if (
      typeof body.misLeverageEquity === 'number' &&
      body.misLeverageEquity >= 1 &&
      body.misLeverageEquity <= 5
    ) {
      store.session.misLeverageEquity = body.misLeverageEquity;
    }
    if (body.runnerSlPolicy === 'SWING_TRAIL' || body.runnerSlPolicy === 'BREAKEVEN_ONLY') {
      store.session.runnerSlPolicy = body.runnerSlPolicy;
    }
    if (Array.isArray(body.watchlistSymbols)) {
      const cleaned = Array.from(
        new Set(
          body.watchlistSymbols
            .map((s) => normalizeEquitySymbol(String(s || '')))
            .filter((s) => /^[A-Z0-9&-]{2,24}-EQ$/.test(s))
        )
      );
      if (cleaned.length === 0) {
        res.status(400).json({ error: 'Provide at least one valid NSE equity symbol.' });
        return;
      }
      const existingMap = new Map(store.watchlist.map((w) => [w.symbol, w]));
      store.session.watchlistSymbols = cleaned;
      store.watchlist = cleaned.map(
        (sym) => existingMap.get(sym) ?? makeEmptyCandidate(sym, null)
      );
      store.session.resolvedTokenCount = store.watchlist.filter((w) => Boolean(w.token)).length;
      if (!cleaned.includes(store.session.selectedSymbol)) {
        store.session.selectedSymbol = cleaned[0];
      }
    }
    if (typeof body.selectedSymbol === 'string') {
      const normalized = normalizeEquitySymbol(body.selectedSymbol);
      if (store.watchlist.some((w) => w.symbol === normalized)) {
        store.session.selectedSymbol = normalized;
      }
    }

    saveStore(store);
    res.json({
      session: store.session,
      watchlist: store.watchlist,
      journal,
      circuitBreakers: evaluateCircuitBreakers(
        journal,
        store.session.capital ?? 0,
        store.session.date
      ),
      smartApiStatus: getSmartApiStatus(),
    });
  }));

  app.post('/api/tokens/resolve', locked(async (req, res) => {
    const store = loadStore();
    const journal = loadJournal();
    const force = Boolean((req.body as { force?: boolean } | undefined)?.force);

    try {
      const { missing } = await resolveAndUpdateStoreTokens(store, force);
      if (missing.length > 0) {
        store.session.botStatusMessage = `Resolved ${store.session.resolvedTokenCount} NSE tokens. Not found in Scrip Master: ${missing.join(', ')}.`;
      } else {
        store.session.botStatusMessage = `Resolved all ${store.session.resolvedTokenCount} NSE equity tokens from Angel One Scrip Master (${store.session.scripMasterUpdatedDate}).`;
      }
      saveStore(store);
      res.json({
        session: store.session,
        watchlist: store.watchlist,
        journal,
        circuitBreakers: evaluateCircuitBreakers(
          journal,
          store.session.capital ?? 0,
          store.session.date
        ),
        smartApiStatus: getSmartApiStatus(),
        missing,
      });
    } catch (err) {
      res.status(502).json({
        error:
          err instanceof Error
            ? err.message
            : 'Unable to download Angel One OpenAPIScripMaster.json.',
      });
    }
  }));

  app.post('/api/mode', locked(async (req, res) => {
    const store = loadStore();
    const journal = loadJournal();
    const circuitBreakers = evaluateCircuitBreakers(
      journal,
      store.session.capital ?? 0,
      store.session.date
    );
    const { requestedMode, confirmationText } = req.body as {
      requestedMode: 'PAPER' | 'LIVE';
      confirmationText?: string;
    };

    if (requestedMode === 'PAPER') {
      store.session.mode = 'PAPER';
      saveStore(store);
      res.json({
        session: store.session,
        circuitBreakers,
        smartApiStatus: getSmartApiStatus(),
      });
      return;
    }

    if (requestedMode === 'LIVE') {
      if ((confirmationText || '').trim().toUpperCase() !== 'GO LIVE') {
        res.status(400).json({ error: 'Type GO LIVE explicitly to unlock live trading.' });
        return;
      }
      const smartApi = getSmartApiStatus();
      if (!smartApi.allConfigured) {
        res.status(400).json({
          error:
            'Angel One SmartAPI environment variables (ANGEL_API_KEY, ANGEL_CLIENT_ID, ANGEL_PIN, ANGEL_TOTP_SECRET) are not configured on the server.',
        });
        return;
      }
      // Weekly/monthly halts are % of capital: check them against real RMS capital,
      // not the 0 used before the first fetch (which would always pass).
      try {
        const tokens = await ensureSmartApiSession();
        store.session.capital = await fetchSmartApiRmsNet(tokens.jwtToken);
      } catch (err) {
        res.status(502).json({ error: `Could not fetch RMS capital to check loss limits: ${errorMessage(err)}` });
        return;
      }
      const liveCb = evaluateCircuitBreakers(journal, store.session.capital, store.session.date);
      const edgeGate = evaluateStatisticalEdgeGate(journal, store.session.capital);
      if (!liveCb.liveEligible) {
        res.status(403).json({
          error:
            liveCb.activeAlerts[0] ||
            `Need 20 paper trades in trade_journal.csv before live mode (${liveCb.paperTradeCount}/20 completed).`,
        });
        return;
      }
      if (!edgeGate.readyForLive) {
        res.status(403).json({ error: edgeGate.reason });
        return;
      }
      store.session.mode = 'LIVE';
      saveStore(store);
      res.json({
        session: store.session,
        circuitBreakers: liveCb,
        smartApiStatus: getSmartApiStatus(),
      });
      return;
    }

    res.status(400).json({ error: 'Invalid mode requested.' });
  }));

  app.post('/api/bot/start', locked(async (_req, res) => {
    const store = loadStore();
    const journal = loadJournal();
    const result = await armBot(store, journal);
    if (result.error) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({
      session: store.session,
      watchlist: store.watchlist,
      journal,
      circuitBreakers: evaluateCircuitBreakers(journal, store.session.capital ?? 0, store.session.date),
      smartApiStatus: getSmartApiStatus(),
    });
  }));

  app.post('/api/bot/stop', locked((_req, res) => {
    const store = loadStore();
    const journal = loadJournal();
    store.session.autoRunning = false;
    store.session.botStatus = store.session.activePosition ? 'IN_POSITION' : 'IDLE';
    store.session.botStatusMessage = store.session.activePosition
      ? 'Auto scanner paused; active position remains open.'
      : 'Auto Mode stopped by user.';
    saveStore(store);
    res.json({
      session: store.session,
      watchlist: store.watchlist,
      journal,
      circuitBreakers: evaluateCircuitBreakers(
        journal,
        store.session.capital ?? 0,
        store.session.date
      ),
      smartApiStatus: getSmartApiStatus(),
    });
  }));

  app.post('/api/bot/scan-once', locked(async (_req, res) => {
    const store = loadStore();
    const journal = loadJournal();
    const status = getSmartApiStatus();
    if (!status.allConfigured) {
      res.status(400).json({
        error:
          'Configure ANGEL_API_KEY, ANGEL_CLIENT_ID, ANGEL_PIN, and ANGEL_TOTP_SECRET in Secrets to fetch live candles and LTP from Angel One.',
      });
      return;
    }

    try {
      const tokens = await ensureSmartApiSession();
      const capital = await fetchSmartApiRmsNet(tokens.jwtToken);
      store.session.capital = capital;

      if (store.watchlist.some((w) => !w.token)) {
        await resolveAndUpdateStoreTokens(store, false);
      }

      await scanWatchlistLive({
        store,
        jwtToken: tokens.jwtToken,
        capital,
        allowAutoEntry: false,
        journal,
      });

      lastSmartApiError = null;
      store.session.botStatusMessage = `Live scan completed at ${store.session.lastScanIst} (${store.session.resolvedTokenCount} NSE symbols, RMS ₹${capital.toLocaleString('en-IN')}).`;
      saveStore(store);

      res.json({
        session: store.session,
        watchlist: store.watchlist,
        journal,
        circuitBreakers: evaluateCircuitBreakers(journal, capital, store.session.date),
        smartApiStatus: getSmartApiStatus(),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Live scan failed';
      lastSmartApiError = msg;
      res.status(502).json({ error: msg });
    }
  }));

  app.post('/api/trade/exit', locked(async (req, res) => {
    const store = loadStore();
    const journal = loadJournal();
    const pos = store.session.activePosition;
    if (!pos) {
      res.status(400).json({ error: 'No active position open.' });
      return;
    }

    const { lesson } = (req.body || {}) as { lesson?: string };

    try {
      const tokens = await ensureSmartApiSession();
      const isLive = pos.mode === 'LIVE';
      const exitSide: TradeDirection = pos.direction === 'BUY' ? 'SELL' : 'BUY';

      // If the exchange SL already filled, the position is flat: journal it as a stop.
      const filledSlPx = await cancelLiveSl(store, tokens.jwtToken, pos.lastLtp);
      if (filledSlPx !== null) {
        const { entry, updatedJournal } = journalStopHit(store, journal, filledSlPx);
        res.json({
          session: store.session,
          watchlist: store.watchlist,
          journal: updatedJournal,
          circuitBreakers: evaluateCircuitBreakers(
            updatedJournal,
            store.session.capital ?? 0,
            store.session.date
          ),
          smartApiStatus: getSmartApiStatus(),
          closedEntry: entry,
        });
        return;
      }

      let exitPx: number;
      if (isLive) {
        const oid = await placeSmartApiOrder(tokens.jwtToken, {
          exchange: 'NSE',
          tradingsymbol: pos.symbol,
          symboltoken: pos.token,
          transactiontype: exitSide,
          ordertype: 'MARKET',
          quantity: pos.remainingQty,
        });
        exitPx = await getSmartApiFillPrice(tokens.jwtToken, oid, async () =>
          fetchSmartApiLtp(tokens.jwtToken, {
            exchange: 'NSE',
            tradingsymbol: pos.symbol,
            symboltoken: pos.token,
          })
        );
      } else {
        exitPx = await fetchSmartApiLtp(tokens.jwtToken, {
          exchange: 'NSE',
          tradingsymbol: pos.symbol,
          symboltoken: pos.token,
        });
      }

      const { entry, updatedJournal } = closePositionToJournal({
        store,
        journal,
        lastExitPrice: exitPx,
        outcome: 'manual',
        reason: `Manual market exit @ ₹${exitPx.toFixed(2)}.`,
        lesson: lesson?.trim() || 'Manual market exit triggered by trader.',
        eventType: 'MANUAL_EXIT',
      });

      res.json({
        session: store.session,
        watchlist: store.watchlist,
        journal: updatedJournal,
        circuitBreakers: evaluateCircuitBreakers(
          updatedJournal,
          store.session.capital ?? 0,
          store.session.date
        ),
        smartApiStatus: getSmartApiStatus(),
        closedEntry: entry,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Emergency exit failed';
      res.status(502).json({ error: msg });
    }
  }));

  app.get('/api/journal/export', (_req, res) => {
    loadJournal();
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="trade_journal.csv"');
    res.sendFile(JOURNAL_CSV_PATH);
  });

  app.get('/api/quant/report', (_req, res) => {
    const store = loadStore();
    const journal = loadJournal();
    const capital = store.session.capital ?? 200_000;
    const researchPath = path.resolve(process.cwd(), 'research', 'nse_5m_60d.json');
    let walkForward;
    if (fs.existsSync(researchPath)) {
      const rawMap = JSON.parse(fs.readFileSync(researchPath, 'utf-8'));
      const days = buildHistoricalDaysFromRawMap(rawMap);
      walkForward = runWalkForwardOnDataset(days, capital, 'HISTORICAL_NSE');
    } else {
      walkForward = runWalkForwardValidation(capital);
    }
    res.json({
      performanceMetrics: computePerformanceMetrics(journal, capital),
      statisticalEdgeGate: evaluateStatisticalEdgeGate(journal, capital),
      walkForward,
    });
  });

  // Server background loop for live Auto Mode scanning (60s) and position monitoring (15s)
  setInterval(() => {
    autoArmIfDue().catch((err) => console.error('Auto-start failed:', err));
    void runAutoBackgroundCycle();
  }, 5000);

  if (process.env.NODE_ENV !== 'production') {
    // Imported only in dev, so production doesn't load the bundler.
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, HOST, () => {
    console.log(`SingleTrade server listening on http://${HOST}:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
