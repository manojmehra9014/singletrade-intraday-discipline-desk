import { useMemo, useState } from 'react';
import { Download, Search } from 'lucide-react';
import { REQUIRED_PAPER_TRADES_FOR_LIVE } from '../lib/tradingRules';
import type {
  CircuitBreakerStatus,
  JournalEntry,
  PerformanceMetrics,
} from '../lib/types';

interface JournalViewProps {
  journal: JournalEntry[];
  circuitBreakers: CircuitBreakerStatus;
  performanceMetrics?: PerformanceMetrics;
}

type OutcomeFilter = 'ALL' | 'WIN' | 'LOSS' | 'PAPER' | 'LIVE';

export function JournalView({
  journal,
  circuitBreakers,
  performanceMetrics,
}: JournalViewProps) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<OutcomeFilter>('ALL');

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return [...journal]
      .reverse()
      .filter((row) => {
        if (filter === 'WIN' && row.pnl_rs <= 0) return false;
        if (filter === 'LOSS' && row.pnl_rs >= 0) return false;
        if (filter === 'PAPER' && row.mode !== 'paper') return false;
        if (filter === 'LIVE' && row.mode !== 'live') return false;
        if (!q) return true;
        return (
          row.symbol.toLowerCase().includes(q) ||
          row.reason.toLowerCase().includes(q) ||
          row.lesson.toLowerCase().includes(q) ||
          row.date.includes(q)
        );
      });
  }, [journal, search, filter]);

  const equitySeries = useMemo(() => {
    let running = 0;
    return journal.map((entry) => {
      running += entry.pnl_rs;
      return { date: entry.date, symbol: entry.symbol, cumulative: running };
    });
  }, [journal]);

  const totalPnl = journal.reduce((acc, j) => acc + j.pnl_rs, 0);
  const wins = journal.filter((j) => j.pnl_rs > 0).length;
  const winRate = journal.length > 0 ? (wins / journal.length) * 100 : 0;

  const svgW = 760;
  const svgH = 160;
  const padX = 20;
  const padY = 18;
  const vals = [0, ...equitySeries.map((p) => p.cumulative)];
  const minVal = Math.min(...vals);
  const maxVal = Math.max(...vals);
  const span = Math.max(1000, maxVal - minVal);
  const points = vals.map((v, i) => {
    const x = padX + (i / Math.max(1, vals.length - 1)) * (svgW - padX * 2);
    const y = padY + (1 - (v - minVal) / span) * (svgH - padY * 2);
    return { x, y, v };
  });
  const linePath = points
    .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
    .join(' ');
  const zeroY = padY + (1 - (0 - minVal) / span) * (svgH - padY * 2);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-4">
        <div>
          <h1 className="text-xl font-semibold text-slate-900">
            Trade Journal (trade_journal.csv)
          </h1>
          <p className="text-sm text-slate-600 mt-1">
            Real paper and live trades recorded from Angel One prices and orderBook() fills. Zero seeded or dummy entries.
          </p>
        </div>

        <a
          href="/api/journal/export"
          download="trade_journal.csv"
          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md border border-slate-300 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap"
        >
          <Download className="w-3.5 h-3.5" />
          Export CSV
        </a>
      </div>

      {/* Circuit Breaker & Performance Strip */}
      <section
        aria-label="Journal summary and circuit breakers"
        className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4"
      >
        <div className="border border-slate-200 bg-white rounded-lg p-4">
          <div className="text-xs text-slate-500">Cumulative Net P&amp;L · Win Rate</div>
          <div
            className={`mt-1 text-xl font-mono font-semibold tabular-nums ${
              totalPnl >= 0 ? 'text-emerald-700' : 'text-red-700'
            }`}
          >
            {totalPnl >= 0 ? '+' : ''}₹{Math.round(totalPnl).toLocaleString('en-IN')}
          </div>
          <div className="text-xs text-slate-500 font-mono tabular-nums mt-1">
            {wins}/{journal.length} wins ({winRate.toFixed(0)}%)
          </div>
        </div>

        <div className="border border-slate-200 bg-white rounded-lg p-4">
          <div className="text-xs text-slate-500">Consecutive Live Losses (Max 2)</div>
          <div
            className={`mt-1 text-xl font-mono font-semibold tabular-nums ${
              circuitBreakers.paperOnlyNextDay ? 'text-red-700' : 'text-slate-900'
            }`}
          >
            {circuitBreakers.consecutiveLiveLosingDays} / 2
          </div>
          <div className="text-xs text-slate-500 mt-1">
            {circuitBreakers.paperOnlyNextDay
              ? 'Paper-only cooldown active'
              : 'Normal eligibility'}
          </div>
        </div>

        <div className="border border-slate-200 bg-white rounded-lg p-4">
          <div className="text-xs text-slate-500">Live Weekly / Monthly Drawdown</div>
          <div className="mt-1 text-xl font-mono font-semibold tabular-nums text-slate-900">
            {circuitBreakers.weeklyLivePnlPct >= 0 ? '+' : ''}
            {circuitBreakers.weeklyLivePnlPct.toFixed(2)}%{' '}
            <span className="text-xs font-normal text-slate-500">wk</span>
          </div>
          <div className="text-xs text-slate-500 font-mono tabular-nums mt-1">
            Month: {circuitBreakers.monthlyLivePnlPct >= 0 ? '+' : ''}
            {circuitBreakers.monthlyLivePnlPct.toFixed(2)}% (Halts at -6% / -10%)
          </div>
        </div>

        <div className="border border-slate-200 bg-white rounded-lg p-4">
          <div className="text-xs text-slate-500">Paper Trades to Unlock LIVE</div>
          <div className="mt-1 text-xl font-mono font-semibold tabular-nums text-slate-900">
            {circuitBreakers.paperTradeCount} / {REQUIRED_PAPER_TRADES_FOR_LIVE}
          </div>
          <div className="text-xs text-slate-500 mt-1">
            {circuitBreakers.paperTradeCount >= REQUIRED_PAPER_TRADES_FOR_LIVE
              ? `Minimum ${REQUIRED_PAPER_TRADES_FOR_LIVE} paper trades met`
              : `${REQUIRED_PAPER_TRADES_FOR_LIVE - circuitBreakers.paperTradeCount} more paper trades required`}
          </div>
        </div>
      </section>

      {/* Quant Risk-Adjusted Telemetry */}
      {performanceMetrics && (
        <section
          aria-label="Quantitative performance intelligence"
          className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3"
        >
          <div className="border border-slate-200 bg-white rounded-lg p-3">
            <div className="text-[11px] text-slate-500">Expectancy / Trade</div>
            <div className={`mt-0.5 text-sm font-mono font-semibold ${performanceMetrics.expectancyRs >= 0 ? 'text-emerald-700' : 'text-red-700'}`}>
              {performanceMetrics.expectancyRs >= 0 ? '+' : ''}₹{Math.round(performanceMetrics.expectancyRs).toLocaleString('en-IN')}
            </div>
          </div>
          <div className="border border-slate-200 bg-white rounded-lg p-3">
            <div className="text-[11px] text-slate-500">Profit Factor</div>
            <div className="mt-0.5 text-sm font-mono font-semibold text-slate-900">
              {performanceMetrics.profitFactor.toFixed(2)}
            </div>
          </div>
          <div className="border border-slate-200 bg-white rounded-lg p-3">
            <div className="text-[11px] text-slate-500">Sharpe / Sortino</div>
            <div className="mt-0.5 text-sm font-mono font-semibold text-slate-900">
              {performanceMetrics.sharpeRatio.toFixed(2)} / {performanceMetrics.sortinoRatio.toFixed(2)}
            </div>
          </div>
          <div className="border border-slate-200 bg-white rounded-lg p-3">
            <div className="text-[11px] text-slate-500">Max Drawdown</div>
            <div className="mt-0.5 text-sm font-mono font-semibold text-slate-900">
              {performanceMetrics.maxDrawdownPct.toFixed(2)}%
            </div>
          </div>
          <div className="border border-slate-200 bg-white rounded-lg p-3">
            <div className="text-[11px] text-slate-500">Payoff Ratio</div>
            <div className="mt-0.5 text-sm font-mono font-semibold text-slate-900">
              {performanceMetrics.payoffRatio.toFixed(2)}x
            </div>
          </div>
          <div className="border border-slate-200 bg-white rounded-lg p-3">
            <div className="text-[11px] text-slate-500">Total Charges</div>
            <div className="mt-0.5 text-sm font-mono font-semibold text-slate-900">
              ₹{Math.round(performanceMetrics.totalChargesRs).toLocaleString('en-IN')}
            </div>
          </div>
        </section>
      )}

      {/* Equity Curve */}
      <section className="border border-slate-200 bg-white rounded-lg p-4">
        <div className="flex items-center justify-between pb-2 border-b border-slate-100">
          <h2 className="text-sm font-semibold text-slate-900">Cumulative Net Equity Curve</h2>
          <span className="text-xs font-mono tabular-nums text-slate-500">
            {journal.length} logged sessions
          </span>
        </div>
        {journal.length === 0 ? (
          <div className="py-10 text-center text-xs text-slate-500">
            No closed trades yet. Run Auto Mode in Paper Mode to build your 20-trade baseline.
          </div>
        ) : (
          <div className="mt-2">
            <svg
              viewBox={`0 0 ${svgW} ${svgH}`}
              className="w-full h-36 block"
              role="img"
              aria-label="Cumulative net P&L equity curve"
            >
              <line
                x1={padX}
                y1={zeroY}
                x2={svgW - padX}
                y2={zeroY}
                stroke="#CBD5E1"
                strokeDasharray="4 4"
                strokeWidth="1"
              />
              {points.length > 1 && (
                <path
                  d={linePath}
                  fill="none"
                  stroke={totalPnl >= 0 ? '#0F766E' : '#DC2626'}
                  strokeWidth="2"
                />
              )}
              {points.map((pt, idx) => (
                <circle
                  key={idx}
                  cx={pt.x}
                  cy={pt.y}
                  r="3"
                  fill={pt.v >= 0 ? '#0F766E' : '#DC2626'}
                />
              ))}
            </svg>
          </div>
        )}
      </section>

      {/* Filter Toolbar & CSV Ledger Table */}
      <section className="border border-slate-200 bg-white rounded-lg overflow-hidden">
        <div className="p-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
          <div className="relative w-full sm:w-72">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter symbol, date, lesson..."
              aria-label="Filter trade journal"
              className="w-full rounded-md border border-slate-300 pl-9 pr-3 py-1.5 text-sm text-slate-900 focus:border-slate-900 focus:outline-none"
            />
          </div>

          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-md">
            {(
              [
                ['ALL', 'All'],
                ['WIN', 'Wins'],
                ['LOSS', 'Losses'],
                ['PAPER', 'Paper'],
                ['LIVE', 'Live'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setFilter(key)}
                className={`px-3 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                  filter === key
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {filtered.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500">
            {journal.length === 0
              ? 'No paper or live trades recorded yet in trade_journal.csv.'
              : 'No journal entries match the current filter.'}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-slate-600 font-medium">
                  <th className="py-2.5 px-3 whitespace-nowrap">Date</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Mode</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Symbol</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Side</th>
                  <th className="py-2.5 px-3 text-right whitespace-nowrap">Entry</th>
                  <th className="py-2.5 px-3 text-right whitespace-nowrap">Exit</th>
                  <th className="py-2.5 px-3 text-right whitespace-nowrap">Qty</th>
                  <th className="py-2.5 px-3 text-right whitespace-nowrap">SL</th>
                  <th className="py-2.5 px-3 text-right whitespace-nowrap">Net P&amp;L (₹)</th>
                  <th className="py-2.5 px-3 text-right whitespace-nowrap">P&amp;L %</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Outcome</th>
                  <th className="py-2.5 px-3 min-w-[200px]">Lesson</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                {filtered.map((row) => (
                  <tr key={row.id} className="hover:bg-slate-50/80">
                    <td className="py-2.5 px-3 text-slate-600 whitespace-nowrap">{row.date}</td>
                    <td className="py-2.5 px-3 uppercase text-slate-600 whitespace-nowrap">
                      {row.mode}
                    </td>
                    <td className="py-2.5 px-3 font-sans font-medium text-slate-900 whitespace-nowrap">
                      {row.symbol}
                    </td>
                    <td
                      className={`py-2.5 px-3 font-semibold whitespace-nowrap ${
                        row.side === 'BUY' ? 'text-emerald-700' : 'text-red-700'
                      }`}
                    >
                      {row.side}
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-800">{row.entry.toFixed(2)}</td>
                    <td className="py-2.5 px-3 text-right text-slate-800">{row.exit.toFixed(2)}</td>
                    <td className="py-2.5 px-3 text-right text-slate-800">{row.qty}</td>
                    <td className="py-2.5 px-3 text-right text-slate-600">{row.sl.toFixed(2)}</td>
                    <td
                      className={`py-2.5 px-3 text-right font-semibold whitespace-nowrap ${
                        row.pnl_rs >= 0 ? 'text-emerald-700' : 'text-red-700'
                      }`}
                    >
                      {row.pnl_rs >= 0 ? '+' : ''}
                      {row.pnl_rs.toFixed(0)}
                    </td>
                    <td
                      className={`py-2.5 px-3 text-right whitespace-nowrap ${
                        row.pnl_pct >= 0 ? 'text-emerald-700' : 'text-red-700'
                      }`}
                    >
                      {row.pnl_pct >= 0 ? '+' : ''}
                      {row.pnl_pct.toFixed(2)}%
                    </td>
                    <td className="py-2.5 px-3 font-sans font-medium text-slate-700 whitespace-nowrap">
                      {row.outcome}
                    </td>
                    <td className="py-2.5 px-3 font-sans text-slate-600">{row.lesson}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
