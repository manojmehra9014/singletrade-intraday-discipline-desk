import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Edit3,
  Lock,
  Play,
  RefreshCw,
  ShieldAlert,
  Square,
  X,
} from 'lucide-react';
import { botCharges } from '../lib/botEngine';
import type {
  CircuitBreakerStatus,
  DeskSessionState,
  JournalEntry,
  SmartApiStatus,
  WatchlistCandidate,
} from '../lib/types';
import { IntradayChart } from './IntradayChart';

interface DeskViewProps {
  session: DeskSessionState;
  watchlist: WatchlistCandidate[];
  journal: JournalEntry[];
  circuitBreakers: CircuitBreakerStatus;
  smartApiStatus: SmartApiStatus;
  onUpdateSession: (patch: Partial<DeskSessionState>) => Promise<void>;
  onResolveTokens: (force?: boolean) => Promise<void>;
  onStartAutoBot: () => Promise<void>;
  onStopAutoBot: () => Promise<void>;
  onScanOnce: () => Promise<void>;
  onManualExit: (lesson?: string) => Promise<void>;
  onKillSwitch: (engage: boolean) => Promise<void>;
  busy: boolean;
  errorMsg: string | null;
  clearError: () => void;
}

export function DeskView({
  session,
  watchlist,
  journal,
  circuitBreakers,
  smartApiStatus,
  onUpdateSession,
  onResolveTokens,
  onStartAutoBot,
  onStopAutoBot,
  onScanOnce,
  onManualExit,
  onKillSwitch,
  busy,
  errorMsg,
  clearError,
}: DeskViewProps) {
  const selected =
    watchlist.find((w) => w.symbol === session.selectedSymbol) ?? watchlist[0];

  const [editingWatchlist, setEditingWatchlist] = useState(false);
  const [watchlistText, setWatchlistText] = useState(
    session.watchlistSymbols.map((s) => s.replace(/-EQ$/, '')).join(', ')
  );
  const [lessonInput, setLessonInput] = useState('');

  useEffect(() => {
    setWatchlistText(
      session.watchlistSymbols.map((s) => s.replace(/-EQ$/, '')).join(', ')
    );
  }, [session.watchlistSymbols]);

  const activePos = session.activePosition;
  const activeCand = activePos
    ? watchlist.find((w) => w.symbol === activePos.symbol) ?? selected
    : null;

  const activeLtp = activePos ? activeCand?.ltp ?? activePos.lastLtp : 0;
  const activeUnrealizedPnl = activePos
    ? (activePos.direction === 'BUY'
        ? activeLtp - activePos.entryPrice
        : activePos.entryPrice - activeLtp) * activePos.remainingQty
    : 0;
  const estCharges = activePos
    ? botCharges(2 * activePos.initialQty * activePos.entryPrice)
    : 0;
  const activeTotalPnl = activePos
    ? activePos.bookedPnlRupees + activeUnrealizedPnl - estCharges
    : 0;
  const activeTotalPct =
    activePos && activePos.capitalAtEntry > 0
      ? (activeTotalPnl / activePos.capitalAtEntry) * 100
      : 0;

  const lastClosedTrade = session.lastClosedTradeId
    ? journal.find((j) => j.id === session.lastClosedTradeId)
    : null;

  const handleSaveWatchlist = async (e: React.FormEvent) => {
    e.preventDefault();
    const list = watchlistText
      .split(/[,\s]+/)
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    if (list.length === 0) return;
    await onUpdateSession({ watchlistSymbols: list });
    setEditingWatchlist(false);
  };

  const sig = selected?.signal ?? null;
  const signalChecks = [
    {
      id: 'orb',
      label: '15-min Opening Range Breakout (09:15–09:30 IST)',
      passed: Boolean(sig?.orbBreakoutConfirmed),
      detail:
        selected && selected.openingRangeHigh !== null && selected.openingRangeLow !== null
          ? `ORH ₹${selected.openingRangeHigh.toFixed(2)} · ORL ₹${selected.openingRangeLow.toFixed(2)}`
          : 'Needs ≥ 5 closed 5-min candles from Angel One getCandleData()',
    },
    {
      id: 'vol',
      label: 'Breakout Candle Volume > Prior Session Avg',
      passed: Boolean(sig?.volumeConfirmed),
      detail: sig
        ? `Last ${sig.lastVolume.toLocaleString('en-IN')} vs Avg ${sig.avgPriorVolume.toLocaleString('en-IN')}`
        : 'Awaiting live candle volume',
    },
    {
      id: 'vwap',
      label: 'VWAP Alignment (Close > VWAP Long / < VWAP Short)',
      passed: Boolean(sig?.vwapAligned),
      detail:
        selected && selected.vwap !== null
          ? `VWAP ₹${selected.vwap.toFixed(2)} · LTP ${selected.ltp !== null ? `₹${selected.ltp.toFixed(2)}` : '—'}`
          : 'Awaiting live VWAP',
    },
    {
      id: 'ema',
      label: '9 EMA / 21 EMA Trend Alignment',
      passed: Boolean(sig?.emaAligned),
      detail:
        selected && selected.ema9 !== null && selected.ema21 !== null
          ? `9 EMA ₹${selected.ema9.toFixed(2)} · 21 EMA ₹${selected.ema21.toFixed(2)}`
          : 'Awaiting live EMAs',
    },
  ];

  return (
    <div className="space-y-6">
      {/* Live Angel One Auto-Mode Control Bar */}
      <section
        aria-label="Live SmartAPI session and Auto Mode controls"
        className="border border-slate-200 bg-white rounded-lg p-4 space-y-4"
      >
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-4 items-center">
          <div>
            <div className="text-xs text-slate-500">Account Capital (rmsLimit)</div>
            <div className="mt-0.5 text-lg font-mono font-semibold tabular-nums text-slate-900">
              {session.capital !== null
                ? `₹${Math.round(session.capital).toLocaleString('en-IN')}`
                : 'Awaiting RMS Sync'}
            </div>
            <div className="text-xs text-slate-500 font-mono tabular-nums">
              Max 3% Risk:{' '}
              {session.capital !== null
                ? `₹${Math.round(session.capital * 0.03).toLocaleString('en-IN')}`
                : '—'}
            </div>
          </div>

          <div>
            <div className="text-xs text-slate-500">Execution Mode &amp; Quota</div>
            <div className="mt-0.5 text-sm font-semibold text-slate-900 font-mono tabular-nums">
              {session.mode} ·{' '}
              {activePos
                ? '1 / 1 Active'
                : circuitBreakers.tradedToday
                  ? '1 / 1 Closed'
                  : '0 / 1 Available'}
            </div>
            <div className="text-xs text-slate-500">
              {session.mode === 'PAPER'
                ? 'Live data, simulated fill at LTP'
                : 'Live Angel One orderBook() fills'}
            </div>
          </div>

          <div>
            <div className="text-xs text-slate-500">Scrip Master &amp; Last Scan</div>
            <div className="mt-0.5 text-sm font-mono font-semibold tabular-nums text-slate-900">
              {session.resolvedTokenCount}/{session.watchlistSymbols.length} Tokens
            </div>
            <div className="text-xs text-slate-500 font-mono tabular-nums">
              {session.lastScanIst
                ? `Scanned ${session.lastScanIst}`
                : session.scripMasterUpdatedDate
                  ? `Cached ${session.scripMasterUpdatedDate}`
                  : 'Not resolved today'}
            </div>
          </div>

          <div>
            <div className="text-xs text-slate-500">Bot Status</div>
            <div className="mt-0.5 text-sm font-mono font-semibold text-slate-900">
              {session.botStatus}
            </div>
            <div className="text-xs text-slate-500 truncate" title={session.botStatusMessage}>
              {smartApiStatus.connected ? 'SmartAPI session active' : 'SmartAPI disconnected'}
            </div>
          </div>

          <div className="flex flex-wrap lg:justify-end gap-2">
            {session.autoRunning ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void onStopAutoBot()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md bg-red-700 text-white text-xs font-semibold hover:bg-red-800 transition-colors whitespace-nowrap"
              >
                <Square className="w-3.5 h-3.5" /> Stop Auto Mode
              </button>
            ) : (
              <button
                type="button"
                disabled={
                  busy ||
                  !smartApiStatus.allConfigured ||
                  circuitBreakers.tradedToday ||
                  Boolean(session.killSwitchReason)
                }
                onClick={() => void onStartAutoBot()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md bg-slate-900 text-white text-xs font-semibold hover:bg-slate-800 disabled:bg-slate-200 disabled:text-slate-500 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
              >
                <Play className="w-3.5 h-3.5" /> Start Auto Mode
              </button>
            )}
            <button
              type="button"
              disabled={busy || !smartApiStatus.allConfigured}
              onClick={() => void onScanOnce()}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md border border-slate-300 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
            >
              <RefreshCw className="w-3.5 h-3.5" /> Scan Live
            </button>
            {session.killSwitchReason ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void onKillSwitch(false)}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md border border-red-700 bg-white text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50 transition-colors whitespace-nowrap"
              >
                <Lock className="w-3.5 h-3.5" /> Release Kill Switch
              </button>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() => void onKillSwitch(true)}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md bg-red-700 text-white text-xs font-semibold hover:bg-red-800 disabled:opacity-50 transition-colors whitespace-nowrap"
              >
                <ShieldAlert className="w-3.5 h-3.5" /> Kill Switch
              </button>
            )}
          </div>
        </div>

        {session.killSwitchReason && (
          <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2.5 flex items-start gap-2.5 text-xs text-red-900">
            <ShieldAlert className="w-4 h-4 text-red-700 shrink-0 mt-0.5" />
            <span>
              <span className="font-semibold">Kill switch engaged: </span>
              {session.killSwitchReason}. No trading until released.
            </span>
          </div>
        )}

        {/* Status / Alert Strip */}
        <div className="pt-3 border-t border-slate-100 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600">
          <span>{session.botStatusMessage}</span>
          <button
            type="button"
            disabled={busy}
            onClick={() => void onResolveTokens(false)}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border border-slate-300 bg-white font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap"
          >
            <RefreshCw className="w-3 h-3" /> Resolve NSE Tokens (Scrip Master)
          </button>
        </div>

        {!smartApiStatus.allConfigured && (
          <div className="rounded-md border border-amber-200 bg-amber-50/70 px-3 py-2.5 flex items-start gap-2.5 text-xs text-amber-900">
            <ShieldAlert className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
            <div>
              <span className="font-semibold">Live SmartAPI credentials required: </span>
              Add <span className="font-mono">ANGEL_API_KEY</span>,{' '}
              <span className="font-mono">ANGEL_CLIENT_ID</span>,{' '}
              <span className="font-mono">ANGEL_PIN</span>, and{' '}
              <span className="font-mono">ANGEL_TOTP_SECRET</span> in Secrets. Paper Mode uses the exact same live Angel One candles and LTPs with zero dummy data.
            </div>
          </div>
        )}

        {circuitBreakers.activeAlerts.length > 0 && (
          <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2.5 flex items-start gap-2.5 text-xs text-red-900">
            <ShieldAlert className="w-4 h-4 text-red-700 shrink-0 mt-0.5" />
            <div>
              <span className="font-semibold">Circuit Breaker: </span>
              {circuitBreakers.activeAlerts[0]}
            </div>
          </div>
        )}

        {errorMsg && (
          <div
            role="alert"
            className="flex items-center justify-between gap-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800"
          >
            <span>{errorMsg}</span>
            <button
              type="button"
              onClick={clearError}
              aria-label="Dismiss error"
              className="text-red-700 hover:text-red-900"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}
      </section>

      {/* Main 2-column Auto Execution Workspace */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left 8 Columns: 15-Stock Watchlist Scanner + Live 5-min Chart + Signal Breakdown */}
        <div className="lg:col-span-8 space-y-6">
          <section aria-label="15-Stock NSE Auto-Scanner Watchlist" className="border border-slate-200 bg-white rounded-lg p-4">
            <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-100">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  NSE Watchlist Auto-Scanner ({watchlist.length} Symbols)
                </h2>
                <p className="text-xs text-slate-500">
                  Scans sequentially (400ms pacing) from 09:30 to 13:30 IST; takes the first stock with a valid setup and size ≥ 1.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setEditingWatchlist((v) => !v)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-slate-300 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap"
              >
                <Edit3 className="w-3 h-3" /> Edit Watchlist
              </button>
            </div>

            {editingWatchlist && (
              <form onSubmit={handleSaveWatchlist} className="mt-3 pt-3 border-t border-slate-100 space-y-2">
                <label htmlFor="watchlist-editor" className="block text-xs font-medium text-slate-600">
                  NSE Equity Symbols (comma or space separated, e.g. SBIN INFY TCS)
                </label>
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    id="watchlist-editor"
                    type="text"
                    value={watchlistText}
                    onChange={(e) => setWatchlistText(e.target.value)}
                    className="flex-1 rounded-md border border-slate-300 px-3 py-1.5 text-xs font-mono uppercase text-slate-900"
                  />
                  <button
                    type="submit"
                    disabled={busy}
                    className="px-4 py-1.5 rounded-md bg-slate-900 text-white text-xs font-semibold hover:bg-slate-800 whitespace-nowrap"
                  >
                    Save Symbols
                  </button>
                </div>
              </form>
            )}

            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-slate-600 font-medium">
                    <th className="py-2 px-3 whitespace-nowrap">Symbol</th>
                    <th className="py-2 px-3 whitespace-nowrap">Token</th>
                    <th className="py-2 px-3 text-right whitespace-nowrap">LTP (₹)</th>
                    <th className="py-2 px-3 text-right whitespace-nowrap">15m ORB</th>
                    <th className="py-2 px-3 text-right whitespace-nowrap">Qty</th>
                    <th className="py-2 px-3 whitespace-nowrap">Scanner State</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                  {watchlist.map((item) => {
                    const isSelected = selected?.symbol === item.symbol;
                    const hasValidSetup = Boolean(
                      item.signal?.hasSignal && (item.computedQty ?? 0) >= 1
                    );
                    return (
                      <tr
                        key={item.symbol}
                        onClick={() => void onUpdateSession({ selectedSymbol: item.symbol })}
                        className={`cursor-pointer transition-colors ${
                          isSelected ? 'bg-slate-100/90' : 'hover:bg-slate-50'
                        }`}
                      >
                        <td className="py-2 px-3 font-sans font-semibold text-slate-900 whitespace-nowrap">
                          {item.symbol}
                        </td>
                        <td className="py-2 px-3 text-slate-600 whitespace-nowrap">
                          {item.token ?? 'Pending'}
                        </td>
                        <td className="py-2 px-3 text-right text-slate-900 whitespace-nowrap">
                          {item.ltp !== null ? item.ltp.toFixed(2) : '—'}
                        </td>
                        <td className="py-2 px-3 text-right text-slate-600 whitespace-nowrap">
                          {item.openingRangeLow !== null && item.openingRangeHigh !== null
                            ? `${item.openingRangeLow.toFixed(1)}–${item.openingRangeHigh.toFixed(1)}`
                            : '—'}
                        </td>
                        <td className="py-2 px-3 text-right text-slate-900 whitespace-nowrap">
                          {item.computedQty !== null ? item.computedQty : '—'}
                        </td>
                        <td
                          className={`py-2 px-3 font-sans whitespace-nowrap ${
                            hasValidSetup ? 'text-emerald-700 font-semibold' : 'text-slate-600'
                          }`}
                        >
                          {item.scanNote}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          <IntradayChart
            candidate={activeCand ?? selected}
            activePosition={activePos}
          />

          <section
            aria-label="Live signal criteria breakdown"
            className="border border-slate-200 bg-white rounded-lg p-4"
          >
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <h2 className="text-sm font-semibold text-slate-900">
                Signal Criteria ({selected?.symbol ?? '—'})
              </h2>
              <span
                className={`text-xs font-semibold ${
                  sig?.hasSignal ? 'text-emerald-700' : 'text-slate-600'
                }`}
              >
                {sig?.hasSignal ? `Signal: ${sig.direction}` : 'Awaiting Setup'}
              </span>
            </div>

            <ul className="divide-y divide-slate-100">
              {signalChecks.map((chk) => (
                <li key={chk.id} className="py-2.5 flex items-start justify-between gap-4 text-sm">
                  <div className="flex items-start gap-2.5">
                    {chk.passed ? (
                      <Check className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
                    ) : (
                      <AlertTriangle className="w-4 h-4 text-slate-400 shrink-0 mt-0.5" />
                    )}
                    <div>
                      <div className="font-medium text-slate-900">{chk.label}</div>
                      <div className="text-xs text-slate-500 font-mono tabular-nums mt-0.5">
                        {chk.detail}
                      </div>
                    </div>
                  </div>
                  <span
                    className={`text-xs font-medium shrink-0 ${
                      chk.passed ? 'text-emerald-700' : 'text-slate-500'
                    }`}
                  >
                    {chk.passed ? 'Confirmed' : 'Pending'}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        </div>

        {/* Right 4 Columns: Active Position Monitor / EOD Summary / Auto-Mode Contract */}
        <aside className="lg:col-span-4 space-y-6">
          {activePos ? (
            <section
              aria-label="Active position monitor"
              className="border border-slate-200 bg-white rounded-lg p-4 space-y-4"
              data-testid="active-position-panel"
            >
              <div className="flex items-baseline justify-between border-b border-slate-100 pb-3">
                <div>
                  <div className="text-xs text-slate-500">
                    Active Auto Trade · {activePos.mode}
                  </div>
                  <h2 className="text-base font-semibold text-slate-900 mt-0.5">
                    {activePos.direction} {activePos.symbol}
                  </h2>
                </div>
                <span className="text-xs font-mono tabular-nums text-slate-600">
                  {activePos.openedAtIst} IST
                </span>
              </div>

              <div className="rounded-md bg-slate-50 border border-slate-200 p-3">
                <div className="text-xs text-slate-500">Live P&amp;L (after est. charges)</div>
                <div
                  className={`mt-1 text-2xl font-mono font-semibold tabular-nums ${
                    activeTotalPnl >= 0 ? 'text-emerald-700' : 'text-red-700'
                  }`}
                >
                  {activeTotalPnl >= 0 ? '+' : ''}₹{Math.round(activeTotalPnl).toLocaleString('en-IN')}{' '}
                  <span className="text-sm font-normal">
                    ({activeTotalPct >= 0 ? '+' : ''}
                    {activeTotalPct.toFixed(2)}%)
                  </span>
                </div>
                <div className="mt-2 grid grid-cols-2 gap-2 text-xs font-mono tabular-nums text-slate-600">
                  <div>Fill Entry: ₹{activePos.entryPrice.toFixed(2)}</div>
                  <div>Live LTP: ₹{activeLtp.toFixed(2)}</div>
                  <div>
                    Qty: {activePos.remainingQty}/{activePos.initialQty}
                  </div>
                  <div className="text-red-700 font-medium">
                    SL: ₹{activePos.currentSl.toFixed(2)}
                  </div>
                  <div className="text-emerald-700">T1: ₹{activePos.target5Price.toFixed(2)}</div>
                  <div className="text-emerald-800">T2: ₹{activePos.target10Price.toFixed(2)}</div>
                </div>
              </div>

              <div className="space-y-1.5 text-xs font-mono tabular-nums text-slate-600 border-t border-slate-100 pt-3">
                <div className="flex justify-between">
                  <span>Entry Order (LIMIT)</span>
                  <span className="text-slate-900">{activePos.entryOrderId}</span>
                </div>
                <div className="flex justify-between">
                  <span>Exchange SL (SL-M)</span>
                  <span className="text-emerald-700 font-medium">{activePos.slOrderId}</span>
                </div>
              </div>

              <div className="border-t border-slate-100 pt-3 space-y-2">
                <label htmlFor="trade-lesson" className="block text-xs font-medium text-slate-600">
                  Exit Lesson (optional, saved to trade_journal.csv)
                </label>
                <input
                  id="trade-lesson"
                  type="text"
                  value={lessonInput}
                  onChange={(e) => setLessonInput(e.target.value)}
                  placeholder="Note before emergency exit..."
                  className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-xs text-slate-900"
                />
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void onManualExit(lessonInput)}
                  className="w-full px-3 py-2 rounded-md bg-slate-900 text-white text-xs font-semibold hover:bg-slate-800 transition-colors"
                >
                  Emergency Market Exit Now
                </button>
              </div>

              <div className="border-t border-slate-100 pt-3">
                <div className="text-xs font-semibold text-slate-900 mb-2">Execution Log</div>
                <ul className="space-y-1.5 text-xs text-slate-600 max-h-40 overflow-y-auto">
                  {activePos.events.map((ev, idx) => (
                    <li key={idx} className="flex gap-2">
                      <span className="font-mono tabular-nums text-slate-400 shrink-0">
                        {ev.timeIst}
                      </span>
                      <span>{ev.message}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </section>
          ) : lastClosedTrade ? (
            <section
              aria-label="End of day trade summary"
              className="border border-slate-200 bg-white rounded-lg p-4 space-y-4"
              data-testid="eod-summary-panel"
            >
              <div className="border-b border-slate-100 pb-3">
                <div className="text-xs text-slate-500">
                  End-of-Day Summary · trade_journal.csv
                </div>
                <h2 className="text-base font-semibold text-slate-900 mt-0.5">
                  {lastClosedTrade.symbol} ({lastClosedTrade.side})
                </h2>
              </div>

              <div className="rounded-md bg-slate-50 border border-slate-200 p-3">
                <div className="text-xs text-slate-500">Net P&amp;L (from real fill prices)</div>
                <div
                  className={`mt-1 text-2xl font-mono font-semibold tabular-nums ${
                    lastClosedTrade.pnl_rs >= 0 ? 'text-emerald-700' : 'text-red-700'
                  }`}
                >
                  {lastClosedTrade.pnl_rs >= 0 ? '+' : ''}₹
                  {lastClosedTrade.pnl_rs.toLocaleString('en-IN')}{' '}
                  <span className="text-sm font-normal">
                    ({lastClosedTrade.pnl_pct >= 0 ? '+' : ''}
                    {lastClosedTrade.pnl_pct.toFixed(2)}%)
                  </span>
                </div>
                <div className="mt-2 grid grid-cols-2 gap-1.5 text-xs font-mono tabular-nums text-slate-600">
                  <div>Entry: ₹{lastClosedTrade.entry.toFixed(2)}</div>
                  <div>Exit: ₹{lastClosedTrade.exit.toFixed(2)}</div>
                  <div>Qty: {lastClosedTrade.qty}</div>
                  <div>Outcome: {lastClosedTrade.outcome}</div>
                </div>
              </div>

              <div className="text-xs text-slate-600 flex items-center gap-2">
                <Lock className="w-3.5 h-3.5 shrink-0" />
                <span>One trade per day completed. Auto Mode resets on the next IST date.</span>
              </div>
            </section>
          ) : (
            <section
              aria-label="Auto Mode execution behavior"
              className="border border-slate-200 bg-white rounded-lg p-4 space-y-4"
              data-testid="auto-mode-panel"
            >
              <div className="border-b border-slate-100 pb-3">
                <div className="text-xs text-slate-500">Rule 10 · Fully Automatic</div>
                <h2 className="text-base font-semibold text-slate-900 mt-0.5">
                  Auto Mode Execution Plan
                </h2>
              </div>

              <p className="text-xs text-slate-600 leading-relaxed">
                No manual <span className="font-mono font-semibold">YES</span> prompt. When armed between{' '}
                <span className="font-mono">09:30</span> and <span className="font-mono">13:30 IST</span>, the bot scans all {watchlist.length} stocks every minute and immediately executes the first setup whose stop-loss fits within 3% of live RMS capital.
              </p>

              <dl className="divide-y divide-slate-100 text-xs">
                <div className="py-2 flex justify-between gap-2">
                  <dt className="text-slate-500">Entry Order</dt>
                  <dd className="font-mono text-slate-900">Marketable LIMIT (±0.2%)</dd>
                </div>
                <div className="py-2 flex justify-between gap-2">
                  <dt className="text-slate-500">Live Fill Source</dt>
                  <dd className="font-mono text-slate-900">orderBook() averageprice</dd>
                </div>
                <div className="py-2 flex justify-between gap-2">
                  <dt className="text-slate-500">Paper Fill Source</dt>
                  <dd className="font-mono text-slate-900">Live SmartAPI ltpData()</dd>
                </div>
                <div className="py-2 flex justify-between gap-2">
                  <dt className="text-slate-500">Wide Stop-Loss</dt>
                  <dd className="font-mono text-slate-900">Skip stock, keep scanning</dd>
                </div>
                <div className="py-2 flex justify-between gap-2">
                  <dt className="text-slate-500">Protection</dt>
                  <dd className="font-mono text-slate-900">Immediate STOPLOSS_MARKET</dd>
                </div>
                <div className="py-2 flex justify-between gap-2">
                  <dt className="text-slate-500">Charges Buffer</dt>
                  <dd className="font-mono text-slate-900">₹40 + 0.08% turnover</dd>
                </div>
                <div className="py-2 flex justify-between gap-2">
                  <dt className="text-slate-500">Runner Policy</dt>
                  <dd className="font-mono text-slate-900">
                    {session.runnerSlPolicy === 'BREAKEVEN_ONLY'
                      ? 'Breakeven Hold'
                      : '5m Swing Trail'}
                  </dd>
                </div>
              </dl>
            </section>
          )}
        </aside>
      </div>
    </div>
  );
}
