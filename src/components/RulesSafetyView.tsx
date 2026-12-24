import { useState } from 'react';
import { Check, Lock, ShieldCheck, X } from 'lucide-react';
import { REQUIRED_PAPER_TRADES_FOR_LIVE } from '../lib/tradingRules';
import type {
  CircuitBreakerStatus,
  DeskSessionState,
  LiveGateReport,
  RunnerSlPolicy,
  SmartApiStatus,
} from '../lib/types';

interface RulesSafetyViewProps {
  session: DeskSessionState;
  circuitBreakers: CircuitBreakerStatus;
  smartApiStatus: SmartApiStatus;
  liveGates?: LiveGateReport;
  onSwitchMode: (requestedMode: 'PAPER' | 'LIVE', confirmationText?: string) => Promise<void>;
  onUpdateSession: (patch: Partial<DeskSessionState>) => Promise<void>;
  busy: boolean;
  errorMsg: string | null;
}

const HARD_RULES = [
  {
    num: '01',
    title: 'One trade per day',
    desc: 'One entry and one exit. After the position closes by target, stop-loss, or time, trading stops for the day regardless of outcome.',
  },
  {
    num: '02',
    title: 'Max loss = 3% of account value',
    desc: 'Measured from login rmsLimit() available cash. Estimated charges (₹40 + 0.08% turnover) count inside the 3% risk budget.',
  },
  {
    num: '03',
    title: 'Profit target = 5% to 10% of capital',
    desc: 'Book 50% at +5% of capital, move stop-loss to breakeven (with optional 5-min swing trailing), and exit fully at +10%.',
  },
  {
    num: '04',
    title: 'Immediate exchange stop-loss order',
    desc: 'STOPLOSS_MARKET goes to the exchange right after entry fills. If the SL order is rejected, exit at market immediately.',
  },
  {
    num: '05',
    title: 'No averaging down or revenge trades',
    desc: 'Never add to a losing position, never re-enter after stopping out, and never widen a stop-loss.',
  },
  {
    num: '06',
    title: 'Intraday only (MIS) — 3:10 PM IST cutoff',
    desc: 'All open intraday positions square off automatically at market by 3:10 PM IST. Zero overnight carry.',
  },
  {
    num: '07',
    title: 'Strict entry window (9:30 AM – 1:30 PM IST)',
    desc: 'Skip opening 15-minute volatility before 9:30 AM and prohibit any new entries after 1:30 PM IST.',
  },
  {
    num: '08',
    title: 'Liquid NIFTY 50 watchlist only',
    desc: 'Scans the 15-stock NIFTY 50 equity watchlist sequentially; skips any stock whose stop-loss exceeds 3% risk and keeps scanning.',
  },
  {
    num: '09',
    title: 'No setup, no trade',
    desc: 'If no watchlist stock meets all setup criteria and size ≥ 1 by 1:30 PM IST, stand aside for the day.',
  },
  {
    num: '10',
    title: 'Trade automatically (no YES approval)',
    desc: 'Once a setup meets every criterion and position size fits the 3% rule, Auto Mode places the order immediately and records the real fill.',
  },
];

const LIVE_DATA_SOURCES = [
  { data: 'Account capital', source: 'rmsLimit() — actual available cash at login' },
  { data: 'Symbol tokens', source: 'Angel One OpenAPIScripMaster.json (cached daily)' },
  { data: '5-min candles (ORB, VWAP, EMA, Vol)', source: 'getCandleData() — closed candles only' },
  { data: 'Current price', source: 'ltpData() — polled every 15s while open' },
  { data: 'Entry & exit fills (Live Mode)', source: 'orderBook() averageprice after complete' },
  { data: 'Charges sizing buffer', source: '₹40 + 0.08% of turnover estimate in botCharges()' },
];

export function RulesSafetyView({
  session,
  circuitBreakers,
  smartApiStatus,
  liveGates,
  onSwitchMode,
  onUpdateSession,
  busy,
  errorMsg,
}: RulesSafetyViewProps) {
  const [liveConfirm, setLiveConfirm] = useState('');

  const envVars = [
    { name: 'ANGEL_API_KEY', ok: smartApiStatus.apiKeyConfigured },
    { name: 'ANGEL_CLIENT_ID', ok: smartApiStatus.clientIdConfigured },
    { name: 'ANGEL_PIN', ok: smartApiStatus.pinConfigured },
    { name: 'ANGEL_TOTP_SECRET', ok: smartApiStatus.totpConfigured },
  ];

  const handleGoLive = async (e: React.FormEvent) => {
    e.preventDefault();
    await onSwitchMode('LIVE', liveConfirm);
    setLiveConfirm('');
  };

  return (
    <div className="space-y-6">
      <div className="border-b border-slate-200 pb-4">
        <h1 className="text-xl font-semibold text-slate-900">
          Hard Rules, Live Data Sources &amp; SmartAPI Gate
        </h1>
        <p className="text-sm text-slate-600 mt-1">
          Zero dummy or synthetic market data. Both Paper Mode and Live Mode run on live Angel One candles and LTPs.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left 7 Cols: 10 Hard Rules + Live Data Table */}
        <div className="lg:col-span-7 space-y-6">
          <section className="border border-slate-200 bg-white rounded-lg p-5">
            <h2 className="text-sm font-semibold text-slate-900 border-b border-slate-100 pb-3">
              Non-Negotiable Auto-Mode Rules
            </h2>
            <ol className="divide-y divide-slate-100">
              {HARD_RULES.map((rule) => (
                <li key={rule.num} className="py-3 flex items-start gap-3">
                  <span className="font-mono text-xs font-semibold text-slate-400 pt-0.5 shrink-0">
                    {rule.num}.
                  </span>
                  <div>
                    <div className="text-sm font-semibold text-slate-900">{rule.title}</div>
                    <p className="text-xs text-slate-600 mt-0.5 leading-relaxed">{rule.desc}</p>
                  </div>
                </li>
              ))}
            </ol>
          </section>

          <section className="border border-slate-200 bg-white rounded-lg p-5">
            <h2 className="text-sm font-semibold text-slate-900 border-b border-slate-100 pb-3">
              Live Market Data Sources (No Dummy Data)
            </h2>
            <dl className="divide-y divide-slate-100 text-xs">
              {LIVE_DATA_SOURCES.map((row) => (
                <div key={row.data} className="py-2.5 flex flex-wrap justify-between gap-2">
                  <dt className="font-medium text-slate-900">{row.data}</dt>
                  <dd className="font-mono text-slate-600">{row.source}</dd>
                </div>
              ))}
            </dl>
          </section>
        </div>

        {/* Right 5 Cols: Mode Gate, Runner SL Policy & Env Vars */}
        <div className="lg:col-span-5 space-y-6">
          <section className="border border-slate-200 bg-white rounded-lg p-5 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h2 className="text-sm font-semibold text-slate-900">
                Execution Mode (PAPER vs LIVE)
              </h2>
              <span className="text-xs font-mono font-semibold text-slate-900">
                Active: {session.mode}
              </span>
            </div>

            <div className="space-y-2 text-xs text-slate-600">
              <div className="flex justify-between font-mono tabular-nums">
                <span>Paper Trades Logged</span>
                <span className="font-semibold text-slate-900">
                  {circuitBreakers.paperTradeCount} / {REQUIRED_PAPER_TRADES_FOR_LIVE}
                </span>
              </div>
              <div className="w-full h-2 bg-slate-100 rounded-full overflow-hidden">
                <div
                  className="h-full bg-slate-900 transition-all"
                  style={{
                    width: `${Math.min(
                      100,
                      (circuitBreakers.paperTradeCount / REQUIRED_PAPER_TRADES_FOR_LIVE) * 100
                    )}%`,
                  }}
                />
              </div>
              <p className="text-slate-500 pt-1">
                Auto Mode places orders without a YES prompt, so LIVE stays locked until every gate below passes. They are re-checked each time the bot arms.
              </p>
              {liveGates && (
                <>
                  <ul className="divide-y divide-slate-100 border border-slate-200 rounded-md">
                    {liveGates.checks.map((c) => (
                      <li key={c.id} className="px-2.5 py-2 flex items-start gap-2">
                        {c.passed ? (
                          <Check className="w-3.5 h-3.5 text-emerald-700 shrink-0 mt-0.5" aria-label="passed" />
                        ) : (
                          <X className="w-3.5 h-3.5 text-red-700 shrink-0 mt-0.5" aria-label="failed" />
                        )}
                        <div className="min-w-0">
                          <div className="text-slate-900">
                            <span className="font-mono text-[10px] text-slate-400 mr-1">{c.group}</span>
                            {c.label}
                          </div>
                          <div className="text-slate-500">{c.detail}</div>
                        </div>
                      </li>
                    ))}
                  </ul>
                  <p className="text-slate-500">
                    First live trades size against {Math.round(liveGates.liveCapitalFraction * 100)}% of RMS capital (25% for 10 trades, 50% to 30, then full).
                  </p>
                </>
              )}
            </div>

            <div className="border-t border-slate-100 pt-3 space-y-1.5">
              <div className="text-xs font-medium text-slate-700">
                Post-5% Runner Stop-Loss Policy
              </div>
              <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-md">
                {(
                  [
                    ['BREAKEVEN_ONLY', 'Breakeven Hold'],
                    ['SWING_TRAIL', '5m Swing Trail'],
                  ] as [RunnerSlPolicy, string][]
                ).map(([pol, label]) => (
                  <button
                    key={pol}
                    type="button"
                    disabled={busy}
                    onClick={() => void onUpdateSession({ runnerSlPolicy: pol })}
                    className={`py-1.5 px-2 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                      session.runnerSlPolicy === pol
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <p className="text-xs text-slate-500">
                {session.runnerSlPolicy === 'BREAKEVEN_ONLY'
                  ? 'Matches bot.py default: holds breakeven SL after booking 50% at +5%.'
                  : 'Optional: trails SL to 5-min swing low/high after booking 50% at +5%.'}
              </p>
            </div>

            {session.mode === 'LIVE' ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void onSwitchMode('PAPER')}
                className="w-full px-4 py-2 rounded-md border border-slate-900 text-xs font-semibold text-slate-900 hover:bg-slate-50"
              >
                Return to PAPER Mode
              </button>
            ) : (
              <form onSubmit={handleGoLive} className="space-y-3 border-t border-slate-100 pt-3">
                <label
                  htmlFor="go-live-input"
                  className="block text-xs font-medium text-slate-700"
                >
                  Type <span className="font-mono font-semibold">GO LIVE</span> to switch to real Angel One orders
                </label>
                <input
                  id="go-live-input"
                  type="text"
                  value={liveConfirm}
                  onChange={(e) => setLiveConfirm(e.target.value)}
                  placeholder="GO LIVE"
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm font-mono uppercase text-slate-900"
                />
                <button
                  type="submit"
                  disabled={
                    busy ||
                    !circuitBreakers.liveEligible ||
                    (liveGates ? !liveGates.allPassed : true) ||
                    !smartApiStatus.allConfigured ||
                    liveConfirm.trim().toUpperCase() !== 'GO LIVE'
                  }
                  className="w-full inline-flex items-center justify-center gap-2 px-4 py-2 rounded-md bg-slate-900 text-white text-xs font-semibold hover:bg-slate-800 disabled:bg-slate-200 disabled:text-slate-500 disabled:cursor-not-allowed"
                >
                  {circuitBreakers.liveEligible && smartApiStatus.allConfigured ? (
                    <ShieldCheck className="w-4 h-4" />
                  ) : (
                    <Lock className="w-4 h-4" />
                  )}
                  Authorize GO LIVE
                </button>
                {errorMsg && <p className="text-xs text-red-700">{errorMsg}</p>}
              </form>
            )}
          </section>

          <section className="border border-slate-200 bg-white rounded-lg p-5 space-y-3">
            <h2 className="text-sm font-semibold text-slate-900 border-b border-slate-100 pb-2">
              Angel One SmartAPI Environment Check
            </h2>
            <p className="text-xs text-slate-500">
              Secrets stay strictly on the Node.js server. Configure all four variables to connect live market feeds and execution.
            </p>
            <ul className="divide-y divide-slate-100 text-xs font-mono">
              {envVars.map((v) => (
                <li key={v.name} className="py-2 flex items-center justify-between">
                  <span className="text-slate-800">{v.name}</span>
                  <span
                    className={`inline-flex items-center gap-1 font-sans font-medium ${
                      v.ok ? 'text-emerald-700' : 'text-slate-500'
                    }`}
                  >
                    {v.ok && <Check className="w-3.5 h-3.5" />}
                    {v.ok ? 'Configured' : 'Not set'}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        </div>
      </div>
    </div>
  );
}
