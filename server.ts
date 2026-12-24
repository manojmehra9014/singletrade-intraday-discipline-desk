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
  passesCostEfficiencyGate,
  passesPreExecutionSlippageGuard,
} from './src/lib/quantEngine.ts';
import {
  buildHistoricalDaysFromRawMap,
  runWalkForwardOnDataset,
  runWalkForwardValidation,
} from './src/lib/quantBacktest.ts';
import { evaluateLiveGates } from './src/lib/liveGates.ts';
import {
  getCachedScripMasterDate,
  resolveWatchlistTokens,
} from './src/lib/scripMaster.ts';
import {
  cancelSmartApiOrder,
  fetchSmartApiFiveMinCandles,
  fetchSmartApiLtp,
  fetchSmartApiNetPositions,
  fetchSmartApiOrderBook,
  fetchSmartApiRmsNet,
  findLiveOrderByTag,
  getSmartApiFillPrice,
  getSmartApiOrder,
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
  reconcileBrokerPositions,
  serializeJournalCsv,
} from './src/lib/tradingRules.ts';
import type {
  ActivePosition,
  CandleBar,
  DeskSessionState,
  JournalEntry,
  LiveGateReport,
  OutcomeStatus,
  PendingLiveEntry,
  SmartApiStatus,
  TradeDirection,
  ValidationArtifact,
  WatchlistCandidate,
} from './src/lib/types.ts';

const PORT = Number(process.env.PORT) || 3000;
// Loopback by default. Exposing the desk (HOST=0.0.0.0, e.g. Cloud Run) requires DESK_PASSWORD.
const HOST = process.env.HOST?.trim() || '127.0.0.1';
const DESK_PASSWORD = process.env.DESK_PASSWORD?.trim() || '';
const DATA_DIR = path.resolve(process.cwd(), process.env.DATA_DIR?.trim() || 'data');
const VALIDATION_REPORT_PATH = path.resolve(process.cwd(), 'research', 'validation_report.json');
const ALERT_WEBHOOK_URL = process.env.ALERT_WEBHOOK_URL?.trim() || '';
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
let lastCycleDoneMs = 0;
let lastAlertText = '';

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Unattended operation needs a human to hear about trades and failures.
 * POSTs {text, content} so Slack, Discord, and Telegram (chat_id in the URL) all accept it.
 */
function notify(text: string) {
  console.error(`[ALERT] ${text}`);
  if (!ALERT_WEBHOOK_URL || text === lastAlertText) return; // no repeat spam every 15s poll
  lastAlertText = text;
  const message = `SingleTrade: ${text}`;
  fetch(ALERT_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: message, content: message }),
    signal: AbortSignal.timeout(5000),
  }).catch((err) => console.error('Alert webhook failed:', errorMessage(err)));
}

/** Broker order tags (≤20 alphanumerics). The entry tag is fixed per day: one entry, ever. */
function entryOrderTag(istDate: string): string {
  return `ST${istDate.replace(/-/g, '').slice(2)}E`;
}
function orderTag(kind: 'S' | 'X' | 'H'): string {
  return `ST${getTodayIstDateString().replace(/-/g, '').slice(2)}${kind}${Date.now().toString(36).slice(-6)}`;
}

function loadValidationArtifact(): ValidationArtifact | null {
  try {
    return JSON.parse(fs.readFileSync(VALIDATION_REPORT_PATH, 'utf-8')) as ValidationArtifact;
  } catch {
    return null;
  }
}

function computeLiveGates(store: PersistedServerStore, journal: JournalEntry[]): LiveGateReport {
  return evaluateLiveGates({
    journal,
    capital: store.session.capital ?? 0,
    today: store.session.date,
    research: loadValidationArtifact(),
    orderTypesConfirmed: process.env.ANGEL_ORDER_TYPES_CONFIRMED?.trim() === 'true',
    publicIpConfigured: Boolean(process.env.ANGEL_PUBLIC_IP?.trim()),
    killSwitchReason: store.session.killSwitchReason,
  });
}

/**
 * Capital trades are sized on. PAPER uses PAPER_CAPITAL when set, so paper trading
 * works with ₹0 in the account; LIVE always uses the real Angel One balance.
 */
async function fetchTradingCapital(jwtToken: string, mode: DeskSessionState['mode']): Promise<number> {
  const paperCapital = process.env.PAPER_CAPITAL?.trim();
  if (mode === 'PAPER' && paperCapital) {
    const value = Number(paperCapital);
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`PAPER_CAPITAL must be a positive number of rupees, got "${paperCapital}".`);
    }
    return value;
  }
  return fetchSmartApiRmsNet(jwtToken);
}

/** Broker positions the desk does not own. Non-empty = never open a new trade. */
async function strayBrokerPositions(jwtToken: string): Promise<string[]> {
  return reconcileBrokerPositions(null, await fetchSmartApiNetPositions(jwtToken)).strays;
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
  notify(`${pos.mode} ${pos.symbol} closed (${outcome}) @ ₹${lastExitPrice.toFixed(2)}, net ₹${netPnl.toFixed(2)}.`);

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

  const qty = botSize({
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
  const entryTag = entryOrderTag(store.session.date);

  if (!isLive) {
    store.session.tradeAttemptedDate = store.session.date;
    await openPosition(store, jwtToken, {
      mode: 'PAPER', symbol: candidate.symbol, token, side, qty, fillPx: px, sl,
      limitPrice, capital, reason, entryOrderId: 'PAPER',
    });
    return true;
  }

  // The broker is the source of truth, not our state file (which can be lost or stale).
  const strays = await strayBrokerPositions(jwtToken);
  const priorEntry = findLiveOrderByTag(await fetchSmartApiOrderBook(jwtToken), entryTag);
  if (strays.length > 0 || priorEntry) {
    store.session.autoRunning = false;
    store.session.botStatus = 'BLOCKED';
    store.session.botStatusMessage = priorEntry
      ? `Today's entry order already exists at the broker (${priorEntry.orderid}, ${priorEntry.orderstatus}). Not placing a second one.`
      : `Broker shows open positions the desk does not own (${strays.join(', ')}). Close or reconcile them before the bot trades.`;
    saveStore(store);
    notify(store.session.botStatusMessage);
    return true;
  }

  // Persist the attempt before the order exists: the day's trade counts even if it
  // never fills, and if anything below throws (or the process dies) the next cycle
  // settles the order by its tag instead of leaving a fill with no stop.
  store.session.tradeAttemptedDate = store.session.date;
  const pending: PendingLiveEntry = {
    date: store.session.date, tag: entryTag, orderId: null, symbol: candidate.symbol, token,
    side, qty, sl, limitPrice, capital, reason,
  };
  store.session.pendingEntry = pending;
  saveStore(store);

  pending.orderId = await placeSmartApiOrder(jwtToken, {
    exchange: 'NSE',
    tradingsymbol: candidate.symbol,
    symboltoken: token,
    transactiontype: side,
    ordertype: 'LIMIT',
    quantity: qty,
    price: limitPrice,
    ordertag: entryTag,
  });
  saveStore(store);
  await settleLiveEntry(store, jwtToken, 12);
  return true;
}

const TERMINAL_ORDER_STATUSES = ['complete', 'rejected', 'cancelled'];
const orderStatusOf = (row: { orderstatus?: string } | null) => String(row?.orderstatus || '').toLowerCase();

/**
 * Resolves session.pendingEntry: waits up to `polls` × 5s for a fill, cancels the
 * rest, then opens the position (with its exchange SL) for whatever filled, or ends
 * the day flat. Throws, leaving pendingEntry for the next cycle, whenever the
 * order's fate is still unknown.
 */
async function settleLiveEntry(store: PersistedServerStore, jwtToken: string, polls: number): Promise<void> {
  const pe = store.session.pendingEntry;
  if (!pe) return;
  if (pe.date !== getTodayIstDateString()) {
    store.session.pendingEntry = null;
    saveStore(store);
    notify(`Unsettled ${pe.symbol} entry from ${pe.date} dropped (MIS is squared off by the broker). Verify the contract note.`);
    return;
  }

  const findRow = async () =>
    (await fetchSmartApiOrderBook(jwtToken)).find(
      (o) => (pe.orderId !== null && o.orderid === pe.orderId) || o.ordertag === pe.tag
    ) ?? null;

  let row = await findRow();
  if (!row) {
    if (pe.orderId !== null) {
      throw new Error(`Entry order ${pe.orderId} (${pe.symbol}) is missing from the broker order book. Check the broker.`);
    }
    // Never reached the broker (placement failed and the tag lookup found nothing).
    store.session.pendingEntry = null;
    store.session.autoRunning = false;
    store.session.botStatus = 'DONE_TODAY';
    store.session.botStatusMessage = `Entry order for ${pe.symbol} was not placed. Done for today.`;
    saveStore(store);
    return;
  }
  for (let i = 0; i < polls && !TERMINAL_ORDER_STATUSES.includes(orderStatusOf(row)); i++) {
    await sleep(5000);
    row = (await findRow()) ?? row;
  }
  if (!TERMINAL_ORDER_STATUSES.includes(orderStatusOf(row))) {
    try {
      await cancelSmartApiOrder(jwtToken, row.orderid, 'NORMAL');
    } catch (cancelErr) {
      console.error('Cancel error on unfilled entry:', cancelErr);
    }
    // It may have filled, fully or partly, between the last poll and the cancel.
    row = (await findRow()) ?? row;
    if (!TERMINAL_ORDER_STATUSES.includes(orderStatusOf(row))) {
      throw new Error(`Entry order ${row.orderid} (${pe.symbol}) still ${orderStatusOf(row) || 'unknown'} after cancel; retrying.`);
    }
  }

  const filledShares = Math.floor(Number(row.filledshares ?? 0));
  const filledQty = filledShares > 0 ? filledShares : orderStatusOf(row) === 'complete' ? pe.qty : 0;
  if (filledQty <= 0) {
    store.session.pendingEntry = null;
    store.session.autoRunning = false;
    store.session.botStatus = 'DONE_TODAY';
    store.session.botStatusMessage = `Entry LIMIT order ${row.orderid} ${orderStatusOf(row)} with no fill. Done for today.`;
    saveStore(store);
    return;
  }
  const avg = Number(row.averageprice ?? 0);
  const fillPx =
    Number.isFinite(avg) && avg > 0
      ? avg
      : await fetchSmartApiLtp(jwtToken, { exchange: 'NSE', tradingsymbol: pe.symbol, symboltoken: pe.token });
  await openPosition(store, jwtToken, {
    mode: 'LIVE', symbol: pe.symbol, token: pe.token, side: pe.side, qty: filledQty, fillPx, sl: pe.sl,
    limitPrice: pe.limitPrice, capital: pe.capital, reason: pe.reason, entryOrderId: row.orderid,
  });
}

/**
 * Records a filled entry as the active position, then (LIVE) places its exchange SL.
 * The position is saved before the SL is sent, so a crash in between is repaired by
 * the next poll (no slOrderId → stop re-placed). SL rejected → market exit + journal.
 */
async function openPosition(
  store: PersistedServerStore,
  jwtToken: string,
  p: {
    mode: 'PAPER' | 'LIVE'; symbol: string; token: string; side: TradeDirection; qty: number;
    fillPx: number; sl: number; limitPrice: number; capital: number; reason: string; entryOrderId: string;
  }
): Promise<void> {
  const { symbol, token, side, qty, fillPx, sl, capital } = p;
  const isLive = p.mode === 'LIVE';
  const d = side === 'BUY' ? 1 : -1;
  const exitSide: TradeDirection = side === 'BUY' ? 'SELL' : 'BUY';
  const t1 = botTick(fillPx + (d * BOT_T1_PCT * capital) / qty);
  const t2 = botTick(fillPx + (d * BOT_T2_PCT * capital) / qty);
  const nowIst = formatIstMinutes(getCurrentIstMinutes());
  const position: ActivePosition = {
    id: `pos-${Date.now()}`,
    symbol,
    token,
    exchange: 'NSE',
    direction: side,
    mode: p.mode,
    entryPrice: Number(fillPx.toFixed(2)),
    marketableLimitPrice: p.limitPrice,
    initialQty: qty,
    remainingQty: qty,
    initialSl: sl,
    currentSl: sl,
    target5Price: t1,
    target10Price: t2,
    halfBooked: false,
    bookedPnlRupees: 0,
    chargesEstimate: Number(botCharges(2 * qty * fillPx).toFixed(2)),
    capitalAtEntry: capital,
    entryOrderId: p.entryOrderId,
    slOrderId: isLive ? '' : 'PAPER-SLM',
    slOrderStatus: 'ACTIVE_EXCHANGE',
    openedAtIst: nowIst,
    reason: p.reason,
    lastLtp: fillPx,
    events: [
      {
        timeIst: nowIst,
        type: 'ENTRY_FILL',
        message: `${isLive ? 'LIVE orderBook() fill' : 'PAPER live LTP'}: ${side} ${qty} ${symbol} @ ₹${fillPx.toFixed(2)} (limit cap ₹${p.limitPrice.toFixed(2)}).`,
        price: fillPx,
      },
    ],
  };
  store.session.activePosition = position;
  store.session.pendingEntry = null;
  store.session.selectedSymbol = symbol;
  saveStore(store);

  if (isLive) {
    try {
      position.slOrderId = await placeSmartApiOrder(jwtToken, {
        exchange: 'NSE',
        tradingsymbol: symbol,
        symboltoken: token,
        transactiontype: exitSide,
        ordertype: 'STOPLOSS_MARKET',
        quantity: qty,
        triggerprice: sl,
        ordertag: orderTag('S'),
      });
    } catch (slErr) {
      // Rule 4: SL failed -> immediate market exit. Journaled, so the loss limits
      // and the one-trade rule see it.
      const slMsg = errorMessage(slErr) || 'rejected';
      position.slOrderStatus = 'REJECTED_EXITED';
      saveStore(store);
      let exitPx: number;
      try {
        const exitOid = await placeSmartApiOrder(jwtToken, {
          exchange: 'NSE',
          tradingsymbol: symbol,
          symboltoken: token,
          transactiontype: exitSide,
          ordertype: 'MARKET',
          quantity: qty,
          ordertag: orderTag('X'),
        });
        exitPx = await getSmartApiFillPrice(jwtToken, exitOid, () =>
          fetchSmartApiLtp(jwtToken, { exchange: 'NSE', tradingsymbol: symbol, symboltoken: token })
        );
      } catch (exitErr) {
        // Position stays active, so the loop keeps managing it (and retries the stop).
        throw new Error(
          `SL rejected (${slMsg}) AND market exit failed (${errorMessage(exitErr)}). ${symbol} x${qty} is OPEN without an exchange SL: exit at the broker now.`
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
      return;
    }
  }

  position.events.push({
    timeIst: nowIst,
    type: 'SL_PLACED',
    message: `STOPLOSS_MARKET placed at ₹${sl.toFixed(2)} (${position.slOrderId}).`,
    price: sl,
  });
  store.session.botStatus = 'IN_POSITION';
  store.session.botStatusMessage = `Monitoring ${side} ${symbol} x${qty} every 15s (Entry ₹${fillPx.toFixed(2)}, SL ₹${sl.toFixed(2)}, T1 ₹${t1.toFixed(2)}, T2 ₹${t2.toFixed(2)}).`;
  saveStore(store);
  notify(`${p.mode} ${side} ${symbol} x${qty} @ ₹${fillPx.toFixed(2)}, SL ₹${sl.toFixed(2)}.`);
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
  // Throttle on this mode's own record, and on drawdown *now* (as the backtest
  // does), not the worst drawdown ever seen.
  const modeJournal = journal.filter((e) => e.mode === store.session.mode.toLowerCase());
  const perf = computePerformanceMetrics(modeJournal, capital);
  let consecutiveLosses = 0;
  for (let j = modeJournal.length - 1; j >= 0; j--) {
    if (modeJournal[j].pnl_rs < 0) consecutiveLosses++;
    else break;
  }
  const staleSymbols = new Set<string>();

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
    // The newest closed bar starts 5-10 min ago. Older = feed lag/outage: never signal on it.
    if (!lastBar || nowIstMin - lastBar.minutes > 12) {
      staleSymbols.add(item.symbol);
      item.scanNote = lastBar
        ? `Skipped: stale candles (last bar ${lastBar.time} IST)`
        : 'Skipped: no closed candles yet';
    }
  }

  // Pass 2: Evaluate cross-sectional Market Breadth + Regime + Alpha Scoring
  const breadth = computeMarketBreadth(
    store.watchlist
      .filter((w) => !staleSymbols.has(w.symbol))
      .map((w) => w.candles)
      .filter((c) => c.length >= 3)
  );

  for (let idx = 0; idx < store.watchlist.length; idx++) {
    const item = store.watchlist[idx];
    if (!item.token || item.candles.length === 0 || staleSymbols.has(item.symbol)) continue;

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
        drawdownPct: perf.currentDrawdownPct,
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

/**
 * Exits the whole open position now (MARKET in LIVE, LTP in PAPER) and journals it.
 * If the exchange SL had already filled, journals that instead: the position was flat.
 */
async function flattenActivePosition(
  store: PersistedServerStore,
  journal: JournalEntry[],
  jwtToken: string,
  why: string,
  lesson: string
): Promise<{ entry: JournalEntry; updatedJournal: JournalEntry[] }> {
  const pos = store.session.activePosition;
  if (!pos) throw new Error('No active position open.');
  const ltpOf = () =>
    fetchSmartApiLtp(jwtToken, { exchange: 'NSE', tradingsymbol: pos.symbol, symboltoken: pos.token });

  const filledSlPx = await cancelLiveSl(store, jwtToken, pos.lastLtp);
  if (filledSlPx !== null) return journalStopHit(store, journal, filledSlPx);

  let exitPx: number;
  if (pos.mode === 'LIVE') {
    const oid = await placeSmartApiOrder(jwtToken, {
      exchange: 'NSE',
      tradingsymbol: pos.symbol,
      symboltoken: pos.token,
      transactiontype: pos.direction === 'BUY' ? 'SELL' : 'BUY',
      ordertype: 'MARKET',
      quantity: pos.remainingQty,
      ordertag: orderTag('X'),
    });
    exitPx = await getSmartApiFillPrice(jwtToken, oid, ltpOf);
  } else {
    exitPx = await ltpOf();
  }
  return closePositionToJournal({
    store,
    journal,
    lastExitPrice: exitPx,
    outcome: 'manual',
    reason: `${why} market exit @ ₹${exitPx.toFixed(2)}.`,
    lesson,
    eventType: 'MANUAL_EXIT',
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

  // Server was down through square-off: MIS is auto-closed by the broker, and a
  // paper position must not live into a new day. Price it at the last LTP seen.
  if (store.session.date !== getTodayIstDateString()) {
    closePositionToJournal({
      store,
      journal,
      lastExitPrice: pos.lastLtp,
      outcome: 'time',
      reason: `Desk was offline at square-off; exit priced at last seen LTP ₹${pos.lastLtp.toFixed(2)}.`,
      lesson: 'VERIFY exit price against the contract note: desk missed the 15:10 square-off.',
      eventType: 'TIME_EXIT_310',
    });
    return;
  }

  const currentLtp = await ltpOf();
  pos.lastLtp = currentLtp;

  const closeMarket = async (qty: number, tag: 'X' | 'H' = 'X'): Promise<number> => {
    if (!isLive) return ltpOf();
    const oid = await placeSmartApiOrder(jwtToken, {
      exchange: 'NSE',
      tradingsymbol: pos.symbol,
      symboltoken: pos.token,
      transactiontype: exitSide,
      ordertype: 'MARKET',
      quantity: qty,
      ordertag: orderTag(tag),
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
        ordertag: orderTag('S'),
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
    // Compare with what the broker actually holds.
    const { heldQty, seen, strays } = reconcileBrokerPositions(pos, await fetchSmartApiNetPositions(jwtToken));
    if (strays.length > 0) notify(`Broker holds positions the desk does not own: ${strays.join(', ')}.`);
    if (!seen) {
      notify(`Broker position book has no ${pos.symbol} row; managing on the desk's record. Check the broker.`);
    } else if (heldQty === 0) {
      // Closed outside the desk (broker app, RMS square-off). The resting SL-M would
      // otherwise open a fresh reverse position when touched: cancel it first.
      const slFillPx = await cancelLiveSl(store, jwtToken, currentLtp);
      closePositionToJournal({
        store,
        journal,
        lastExitPrice: slFillPx ?? currentLtp,
        outcome: slFillPx !== null ? 'stop' : 'manual',
        reason: `Broker shows ${pos.symbol} flat; position was closed outside the desk.`,
        lesson: 'VERIFY exit price against the contract note: priced from LTP at detection.',
        eventType: slFillPx !== null ? 'SL_HIT' : 'MANUAL_EXIT',
      });
      return;
    } else if (heldQty !== d * pos.remainingQty) {
      const partlyClosed = heldQty * d > 0 && Math.abs(heldQty) < pos.remainingQty;
      if (!partlyClosed) {
        store.session.botStatusMessage = `Broker holds ${heldQty} ${pos.symbol}, desk expects ${d * pos.remainingQty}. Not acting until reconciled at the broker.`;
        saveStore(store);
        notify(store.session.botStatusMessage);
        return;
      }
      // Some qty left without the desk (crash mid half-book, broker app). Protection
      // first: resize the stop to what is really held. A stop for the old qty would
      // open a reverse position when touched. Booked P&L for the gap is estimated at LTP.
      const gone = pos.remainingQty - Math.abs(heldQty);
      const slFillPx = await cancelLiveSl(store, jwtToken, currentLtp);
      if (slFillPx !== null) {
        journalStopHit(store, journal, slFillPx);
        return;
      }
      pos.bookedPnlRupees += (currentLtp - pos.entryPrice) * d * gone;
      pos.bookedTurnoverRupees = (pos.bookedTurnoverRupees ?? 0) + currentLtp * gone;
      pos.remainingQty = Math.abs(heldQty);
      saveStore(store);
      notify(`${pos.symbol}: ${gone} qty closed outside the desk. Now managing ${pos.remainingQty} with a resized stop; verify P&L against the contract note.`);
      if (!(await placeSlProtect(pos.currentSl))) return;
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
        fillPx = await closeMarket(half, 'H');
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
    lastCycleDoneMs = Date.now();
  } catch (err) {
    console.error('Auto cycle failed:', err);
  } finally {
    autoLoopBusy = false;
  }
}

async function autoCycleLocked(): Promise<void> {
  const store = loadStore();
  if (!store.session.autoRunning && !store.session.activePosition && !store.session.pendingEntry) {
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

    // An entry order whose fill was never settled (error or crash mid-entry).
    if (store.session.pendingEntry) {
      await settleLiveEntry(store, tokens.jwtToken, 0);
      return;
    }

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

    const capital = store.session.capital ?? (await fetchTradingCapital(tokens.jwtToken, store.session.mode));
    store.session.capital = capital;
    // Early live trades size against a slice of capital (liveGates.liveCapitalFraction).
    const sizingCapital =
      store.session.mode === 'LIVE' ? capital * computeLiveGates(store, journal).liveCapitalFraction : capital;
    store.session.botStatus = 'SCANNING';
    store.session.botStatusMessage = `Scanning ${store.watchlist.filter((w) => w.token).length} NSE stocks on live 5-min closed candles...`;
    saveStore(store);

    await scanWatchlistLive({
      store,
      jwtToken: tokens.jwtToken,
      capital: sizingCapital,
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
    notify(`ERROR${latest.session.activePosition ? ` (position ${latest.session.activePosition.symbol} open)` : ''}: ${msg}`);
  }
}

/**
 * Logs in, fetches RMS capital, applies every pre-trade rule (one trade a day,
 * loss limits, kill switch, LIVE gates) and arms Auto Mode. Shared by the
 * Start button and the daily auto-start. Call under the lock.
 * status 502 = login/network failure (worth retrying); 400/403 = blocked by config or rules.
 */
async function armBot(
  store: PersistedServerStore,
  journal: JournalEntry[]
): Promise<{ status: number; error?: string }> {
  if (store.session.killSwitchReason) {
    return { status: 403, error: `Kill switch engaged: ${store.session.killSwitchReason}. Release it first.` };
  }
  if (!getSmartApiStatus().allConfigured) {
    return {
      status: 400,
      error:
        'Configure ANGEL_API_KEY, ANGEL_CLIENT_ID, ANGEL_PIN, and ANGEL_TOTP_SECRET in Secrets before starting live Auto Mode.',
    };
  }

  try {
    const tokens = await ensureSmartApiSession(true);
    const capital = await fetchTradingCapital(tokens.jwtToken, store.session.mode);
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
    if (store.session.mode === 'LIVE' && cb.paperOnlyNextDay) {
      store.session.mode = 'PAPER';
    }
    if (store.session.mode === 'LIVE') {
      // Gates are re-checked every arm, not just at the GO LIVE click: research goes
      // stale, paper results can sour, and the broker may hold positions we don't own.
      const gates = computeLiveGates(store, journal);
      const failed = gates.checks.filter((c) => !c.passed);
      const strays = failed.length === 0 ? await strayBrokerPositions(tokens.jwtToken) : [];
      if (failed.length > 0 || strays.length > 0) {
        store.session.autoRunning = false;
        store.session.botStatus = 'BLOCKED';
        store.session.botStatusMessage =
          failed.length > 0
            ? `LIVE gate failed: ${failed[0].label} (${failed[0].detail})${failed.length > 1 ? ` +${failed.length - 1} more` : ''}.`
            : `Broker shows open positions the desk does not own (${strays.join(', ')}).`;
        saveStore(store);
        notify(store.session.botStatusMessage);
        return { status: 403, error: store.session.botStatusMessage };
      }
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
    res.json({
      ok: true,
      uptimeSeconds: Math.round(process.uptime()),
      // Should stay under ~10s. Growing = loop stuck (e.g. a hung broker call holding the lock).
      lastCycleAgeSeconds: lastCycleDoneMs ? Math.round((Date.now() - lastCycleDoneMs) / 1000) : null,
    });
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
      liveGates: computeLiveGates(store, journal),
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
      const failed = computeLiveGates(store, journal).checks.filter((c) => !c.passed);
      if (failed.length > 0) {
        res.status(403).json({
          error: `LIVE blocked by ${failed.length} gate(s): ${failed.map((c) => c.label).join('; ')}.`,
        });
        return;
      }
      store.session.mode = 'LIVE';
      saveStore(store);
      notify('Switched to LIVE mode.');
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
      const capital = await fetchTradingCapital(tokens.jwtToken, store.session.mode);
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

  // Full state payload after an action that may have closed the position.
  const stateAfter = (store: PersistedServerStore, journal: JournalEntry[], extra: object = {}) => ({
    session: store.session,
    watchlist: store.watchlist,
    journal,
    circuitBreakers: evaluateCircuitBreakers(journal, store.session.capital ?? 0, store.session.date),
    smartApiStatus: getSmartApiStatus(),
    liveGates: computeLiveGates(store, journal),
    ...extra,
  });

  app.post('/api/trade/exit', locked(async (req, res) => {
    const store = loadStore();
    const journal = loadJournal();
    if (!store.session.activePosition) {
      res.status(400).json({ error: 'No active position open.' });
      return;
    }
    const { lesson } = (req.body || {}) as { lesson?: string };
    try {
      const tokens = await ensureSmartApiSession();
      const { entry, updatedJournal } = await flattenActivePosition(
        store,
        journal,
        tokens.jwtToken,
        'Manual',
        lesson?.trim() || 'Manual market exit triggered by trader.'
      );
      res.json(stateAfter(store, updatedJournal, { closedEntry: entry }));
    } catch (err) {
      res.status(502).json({ error: errorMessage(err) || 'Emergency exit failed' });
    }
  }));

  // Kill switch: stop the bot, flatten any position, and refuse to re-arm (also
  // across restarts and AUTO_START) until a human releases it.
  app.post('/api/kill', locked(async (req, res) => {
    const store = loadStore();
    let journal = loadJournal();
    const { engage = true, reason } = (req.body || {}) as { engage?: boolean; reason?: string };

    if (!engage) {
      store.session.killSwitchReason = null;
      store.session.botStatus = store.session.activePosition ? 'IN_POSITION' : 'IDLE';
      store.session.botStatusMessage = 'Kill switch released. Start Auto Mode to resume.';
      saveStore(store);
      notify('Kill switch released.');
      res.json(stateAfter(store, journal));
      return;
    }

    const why = reason?.trim().slice(0, 200) || 'Engaged from desk';
    store.session.killSwitchReason = why;
    store.session.autoRunning = false;
    store.session.botStatus = 'BLOCKED';
    store.session.botStatusMessage = `Kill switch engaged: ${why}`;
    saveStore(store);
    notify(`KILL SWITCH engaged: ${why}`);

    if (store.session.activePosition || store.session.pendingEntry) {
      try {
        const tokens = await ensureSmartApiSession();
        await settleLiveEntry(store, tokens.jwtToken, 0);
      } catch (err) {
        const msg = `Kill switch engaged but the pending entry order could not be settled (${errorMessage(err)}). Check the broker now.`;
        store.session.botStatusMessage = msg;
        saveStore(store);
        notify(msg);
        res.status(502).json({ error: msg });
        return;
      }
    }
    if (store.session.activePosition) {
      try {
        const tokens = await ensureSmartApiSession();
        journal = (
          await flattenActivePosition(store, journal, tokens.jwtToken, 'Kill switch', `Kill switch: ${why}`)
        ).updatedJournal;
        store.session.botStatus = 'BLOCKED';
        store.session.botStatusMessage = `Kill switch engaged: ${why}. Position flattened.`;
        saveStore(store);
      } catch (err) {
        const msg = `Kill switch engaged but flatten FAILED (${errorMessage(err)}). Exit at the broker now; the exchange SL is restored on the next poll.`;
        store.session.botStatusMessage = msg;
        saveStore(store);
        notify(msg);
        res.status(502).json({ error: msg });
        return;
      }
    }
    res.json(stateAfter(store, journal));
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
      liveGates: computeLiveGates(store, journal),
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
