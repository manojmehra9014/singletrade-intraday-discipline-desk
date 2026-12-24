export type TradeDirection = 'BUY' | 'SELL';
export type InstrumentKind = 'EQUITY' | 'INDEX_OPTION';
export type TradingMode = 'PAPER' | 'LIVE';
export type RunnerSlPolicy = 'BREAKEVEN_ONLY' | 'SWING_TRAIL';
export type BotRuntimeStatus =
  | 'IDLE'
  | 'WAITING_930'
  | 'SCANNING'
  | 'IN_POSITION'
  | 'DONE_TODAY'
  | 'BLOCKED'
  | 'ERROR';

export type OutcomeStatus =
  | 'stop'
  | 'target2'
  | 'time'
  | 'manual';

export interface CandleBar {
  time: string; // HH:mm IST
  minutes: number; // minutes from midnight IST
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  vwap: number;
  ema9: number;
  ema21: number;
}

export type MarketRegime =
  | 'TREND_EXPANSION'
  | 'CHOP_RANGE'
  | 'HIGH_VOLATILITY'
  | 'INSUFFICIENT_DATA';

export type StrategyId = 'ORB_BREAKOUT' | 'VWAP_PULLBACK' | 'BREADTH_TREND_DRIFT';

export interface DriftParams {
  windowStartMin: number; // IST minutes from midnight
  windowEndMin: number;
  minEfficiency: number; // Kaufman ER floor
  maxRvol: number; // skip exhaustion volume above this
  slAtr: number; // structural stop distance in 5-min ATRs
  breadthPct: number; // share of watchlist that must agree on direction
}

export interface MarketBreadthSnapshot {
  bullCount: number;
  bearCount: number;
  totalSymbols: number;
  bullRatio: number;
  bearRatio: number;
  bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
}

export interface RegimeSnapshot {
  regime: MarketRegime;
  atr: number;
  atrPct: number;
  efficiencyRatio: number;
  orWidthAtrRatio: number;
  emaSpreadPct: number;
  reason: string;
}

export interface BotSignalSnapshot {
  hasSignal: boolean;
  direction: TradeDirection | null;
  suggestedSl: number | null;
  orh: number;
  orl: number;
  vwap: number;
  ema9: number;
  ema21: number;
  lastVolume: number;
  avgPriorVolume: number;
  volumeConfirmed: boolean;
  orbBreakoutConfirmed: boolean;
  vwapAligned: boolean;
  emaAligned: boolean;
  reason: string;
  strategy?: StrategyId | null;
  score?: number; // 0-100 composite alpha quality score
  regime?: RegimeSnapshot;
}

export interface WatchlistCandidate {
  symbol: string; // e.g. RELIANCE-EQ
  token: string | null; // resolved from Angel One scrip master
  exchange: 'NSE';
  kind: 'EQUITY';
  lotSize: 1;
  ltp: number | null;
  openingRangeHigh: number | null;
  openingRangeLow: number | null;
  vwap: number | null;
  ema9: number | null;
  ema21: number | null;
  signal: BotSignalSnapshot | null;
  computedQty: number | null;
  scanNote: string;
  lastScannedIst: string | null;
  candles: CandleBar[];
}

export interface PositionSizingInput {
  capital: number;
  availableMargin?: number;
  entryPrice: number;
  stopLossPrice: number;
  targetPrice?: number;
  lotSize: number;
  direction: TradeDirection;
  kind: InstrumentKind;
  chargesBuffer?: number;
  leverage?: number;
}

export interface PositionSizingResult {
  isValid: boolean;
  capital: number;
  availableMargin: number;
  maxRiskRupees: number;
  chargesBuffer: number;
  riskPerUnit: number;
  rawQuantity: number;
  quantity: number;
  marginRequired: number;
  actualRiskRupees: number;
  actualRiskPct: number;
  target5Price: number;
  target10Price: number;
  target5ProfitRupees: number;
  target10ProfitRupees: number;
  rewardRiskRatio: number;
  marketableLimitPrice: number;
  rejectionReasons: string[];
}

export interface JournalEntry {
  id: string;
  date: string; // YYYY-MM-DD
  mode: 'paper' | 'live';
  symbol: string;
  side: TradeDirection;
  entry: number;
  exit: number;
  qty: number;
  sl: number;
  t1: number;
  t2: number;
  pnl_rs: number;
  pnl_pct: number;
  charges: number;
  outcome: OutcomeStatus;
  reason: string;
  lesson: string;
}

export interface CircuitBreakerStatus {
  consecutiveLiveLosingDays: number;
  paperOnlyNextDay: boolean;
  weeklyLivePnlRs: number;
  weeklyLivePnlPct: number;
  weeklyHalt: boolean;
  monthlyLivePnlRs: number;
  monthlyLivePnlPct: number;
  monthlyHalt: boolean;
  paperTradeCount: number;
  liveTradeCount: number;
  liveEligible: boolean;
  tradedToday: boolean;
  activeAlerts: string[];
}

export interface ActivePosition {
  id: string;
  symbol: string;
  token: string;
  exchange: 'NSE';
  direction: TradeDirection;
  mode: TradingMode;
  entryPrice: number;
  marketableLimitPrice: number;
  initialQty: number;
  remainingQty: number;
  initialSl: number;
  currentSl: number;
  target5Price: number;
  target10Price: number;
  halfBooked: boolean;
  bookedPnlRupees: number;
  bookedTurnoverRupees?: number; // exit turnover of partial fills (e.g. half booked at T1)
  chargesEstimate: number;
  capitalAtEntry: number;
  entryOrderId: string;
  slOrderId: string;
  slOrderStatus: 'ACTIVE_EXCHANGE' | 'TRAILING' | 'REJECTED_EXITED';
  openedAtIst: string;
  reason: string;
  lastLtp: number;
  events: PositionEvent[];
}

export interface PositionEvent {
  timeIst: string;
  type:
    | 'ENTRY_FILL'
    | 'SL_PLACED'
    | 'BOOK_HALF_5PCT'
    | 'TRAIL_SL'
    | 'EXIT_10PCT'
    | 'SL_HIT'
    | 'TIME_EXIT_310'
    | 'MANUAL_EXIT';
  message: string;
  price: number;
}

export interface PositionStepAction {
  action:
    | 'HOLD'
    | 'BOOK_HALF_AND_BREAKEVEN'
    | 'TRAIL_SL'
    | 'EXIT_TARGET_10PCT'
    | 'EXIT_STOP_LOSS'
    | 'EXIT_TIME_310';
  newSl?: number;
  exitQty?: number;
  exitPrice?: number;
  reason: string;
}

export interface SmartApiStatus {
  apiKeyConfigured: boolean;
  clientIdConfigured: boolean;
  pinConfigured: boolean;
  totpConfigured: boolean;
  allConfigured: boolean;
  connected: boolean;
  lastSyncIst: string | null;
  lastError: string | null;
}

export interface DeskSessionState {
  date: string;
  mode: TradingMode;
  runnerSlPolicy: RunnerSlPolicy;
  capital: number | null; // null until fetched live from Angel One rmsLimit()
  misLeverageEquity: number;
  watchlistSymbols: string[];
  selectedSymbol: string;
  botStatus: BotRuntimeStatus;
  botStatusMessage: string;
  autoRunning: boolean;
  lastScanIst: string | null;
  scripMasterUpdatedDate: string | null;
  resolvedTokenCount: number;
  activePosition: ActivePosition | null;
  lastClosedTradeId: string | null;
  tradeAttemptedDate?: string | null; // IST date an entry was attempted; blocks re-arming that day
  autoArmedDate?: string | null; // IST date AUTO_START last armed (or found armed) the bot
  killSwitchReason?: string | null; // set = no arming (manual or AUTO_START) until released
  // A LIVE entry order sent but not yet settled (filled → position + SL, or flat).
  // Persisted before placement, so a crash or broker error never orphans a fill without a stop.
  pendingEntry?: PendingLiveEntry | null;
}

export interface PendingLiveEntry {
  date: string;
  tag: string;
  orderId: string | null; // null until the broker returns it; the tag finds it either way
  symbol: string;
  token: string;
  side: TradeDirection;
  qty: number;
  sl: number;
  limitPrice: number;
  capital: number;
  reason: string;
}

export interface PerformanceMetrics {
  totalTrades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  profitFactor: number;
  netPnlRs: number;
  grossPnlRs: number;
  totalChargesRs: number;
  costDragPct: number;
  expectancyRs: number;
  avgWinRs: number;
  avgLossRs: number;
  payoffRatio: number;
  maxDrawdownPct: number;
  sharpeRatio: number;
  sortinoRatio: number;
  currentDrawdownPct: number; // peak-to-now, what risk throttling should react to
}

export interface BacktestMetrics extends PerformanceMetrics {
  label: string;
  tradingDays: number;
  skippedDays: number;
  finalCapital: number;
  totalReturnPct: number;
  calmarRatio: number;
}

export interface MonteCarloReport {
  runs: number;
  p05NetRs: number;
  medianNetRs: number;
  p95NetRs: number;
  p95MaxDrawdownPct: number;
  profitProbabilityPct: number;
  weeklyBreachProbPct: number;
  tStat: number;
}

export interface RegimeBreakdownRow {
  regime: MarketRegime;
  trades: number;
  winRatePct: number;
  netPnlRs: number;
  profitFactor: number;
}

export interface CostSensitivityRow {
  label: string;
  slippageBps: number;
  feeRatePct: number;
  netPnlRs: number;
  profitFactor: number;
  expectancyRs: number;
  maxDrawdownPct: number;
}

export interface WalkForwardReport {
  dataSource: 'HISTORICAL_NSE' | 'SYNTHETIC_STRESS';
  inSampleBaseline: BacktestMetrics;
  inSampleQuant: BacktestMetrics;
  outOfSampleBaseline: BacktestMetrics;
  outOfSampleQuant: BacktestMetrics;
  oosExpectancyEdgeRs: number;
  oosDrawdownReductionPct: number;
  passedValidation: boolean;
  rollingFolds?: BacktestMetrics[];
  monteCarlo?: MonteCarloReport;
  regimeBreakdown?: RegimeBreakdownRow[];
  costSensitivity?: CostSensitivityRow[];
  robustness?: RobustnessRow[];
}

/** One neighbouring parameter set: an edge that vanishes here was curve-fit. */
export interface RobustnessRow {
  label: string;
  trades: number;
  profitFactor: number;
  netPnlRs: number;
}

/** What `npm run research` writes and the live gates read. */
export interface ValidationArtifact {
  generatedAt: string; // ISO
  strategyVersion: string;
  firstDate: string;
  lastDate: string;
  report: WalkForwardReport;
}

export interface LiveGateCheck {
  id: string;
  group: 'RESEARCH' | 'PAPER' | 'OPERATIONS' | 'RISK';
  label: string;
  passed: boolean;
  detail: string;
}

export interface LiveGateReport {
  allPassed: boolean;
  checks: LiveGateCheck[];
  liveCapitalFraction: number; // share of RMS capital the next live trade may size against
}
