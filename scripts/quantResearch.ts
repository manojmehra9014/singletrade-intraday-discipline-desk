import fs from 'node:fs';
import path from 'node:path';
import { BUILTIN_WATCHLIST } from '../src/lib/botEngine.ts';
import { evaluateLiveGates } from '../src/lib/liveGates.ts';
import { STRATEGY_VERSION } from '../src/lib/quantEngine.ts';
import { getTodayIstDateString } from '../src/lib/tradingRules.ts';
import type { ValidationArtifact } from '../src/lib/types.ts';
import {
  angelCandlesToResearchBars,
  buildHistoricalDaysFromRawMap,
  historyChunks,
  runWalkForwardOnDataset,
  runWalkForwardValidation,
  type ResearchBar,
} from '../src/lib/quantBacktest.ts';
import { resolveWatchlistTokens } from '../src/lib/scripMaster.ts';
import { fetchSmartApiFiveMinCandles, loginSmartApi } from '../src/lib/smartApiClient.ts';

const RESEARCH_CACHE = path.resolve(process.cwd(), 'research', 'nse_5m_60d.json');
// Read by the LIVE gates (src/lib/liveGates.ts). Only real-data runs are written.
const VALIDATION_REPORT = path.resolve(process.cwd(), 'research', 'validation_report.json');

async function fetchHistoricalNseDataset(): Promise<
  Record<
    string,
    Array<{
      date: string;
      time: string;
      minutes: number;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
    }>
  >
> {
  const out: Record<
    string,
    Array<{
      date: string;
      time: string;
      minutes: number;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
    }>
  > = {};

  for (const sym of BUILTIN_WATCHLIST) {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(`${sym}.NS`)}?interval=5m&range=60d`;
    const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!res.ok) {
      throw new Error(`Failed fetching ${sym}.NS (${res.status})`);
    }
    const json = (await res.json()) as {
      chart?: {
        result?: Array<{
          timestamp?: number[];
          indicators?: {
            quote?: Array<{
              open?: Array<number | null>;
              high?: Array<number | null>;
              low?: Array<number | null>;
              close?: Array<number | null>;
              volume?: Array<number | null>;
            }>;
          };
        }>;
      };
    };
    const r = json.chart?.result?.[0];
    const q = r?.indicators?.quote?.[0];
    if (!r?.timestamp || !q) continue;

    const bars: typeof out[string] = [];
    for (let i = 0; i < r.timestamp.length; i++) {
      const o = q.open?.[i];
      const h = q.high?.[i];
      const l = q.low?.[i];
      const c = q.close?.[i];
      const v = q.volume?.[i];
      if (o == null || h == null || l == null || c == null || v == null) continue;
      const istMs = r.timestamp[i] * 1000 + 330 * 60 * 1000;
      const ist = new Date(istMs);
      const hh = ist.getUTCHours();
      const mm = ist.getUTCMinutes();
      const minutes = hh * 60 + mm;
      if (minutes < 9 * 60 + 15 || minutes > 15 * 60 + 25) continue;
      bars.push({
        date: ist.toISOString().slice(0, 10),
        time: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`,
        minutes,
        open: Number(o.toFixed(2)),
        high: Number(h.toFixed(2)),
        low: Number(l.toFixed(2)),
        close: Number(c.toFixed(2)),
        volume: Math.round(v),
      });
    }
    out[`${sym}-EQ`] = bars;
    await new Promise((resolve) => setTimeout(resolve, 120));
  }

  fs.mkdirSync(path.dirname(RESEARCH_CACHE), { recursive: true });
  fs.writeFileSync(RESEARCH_CACHE, JSON.stringify(out));
  return out;
}

/**
 * Pulls `days` of 5-min history per watchlist symbol from Angel One getCandleData
 * (100-day windows), beyond Yahoo's 60-day limit. Needs the ANGEL_* keys in .env.
 * Fails on any symbol rather than writing a partial dataset (it would skew breadth).
 */
async function fetchAngelHistoricalDataset(days: number, before: string | null): Promise<Record<string, ResearchBar[]>> {
  await import('dotenv/config');
  const { jwtToken } = await loginSmartApi();
  const { tokens, missing } = await resolveWatchlistTokens(BUILTIN_WATCHLIST);
  if (missing.length > 0) throw new Error(`No Scrip Master token for: ${missing.join(', ')}`);

  // --before: stop the day before, so data the strategy was tuned on stays out.
  const day = 86_400_000;
  const to = before
    ? new Date(Date.parse(`${before}T00:00:00Z`) - day).toISOString().slice(0, 10)
    : getTodayIstDateString();
  const from = new Date(Date.parse(`${to}T00:00:00Z`) - (days - 1) * day).toISOString().slice(0, 10);
  console.log(`Fetching Angel 5-min history ${from} → ${to}.`);
  const chunks = historyChunks(from, to);
  const out: Record<string, ResearchBar[]> = {};
  for (const [sym, token] of Object.entries(tokens)) {
    const raw: Awaited<ReturnType<typeof fetchSmartApiFiveMinCandles>> = [];
    for (const [chunkFrom, chunkTo] of chunks) {
      try {
        raw.push(
          ...(await fetchSmartApiFiveMinCandles(jwtToken, {
            exchange: 'NSE',
            symboltoken: token,
            fromdate: `${chunkFrom} 09:15`,
            todate: `${chunkTo} 15:30`,
          }))
        );
      } catch (err) {
        throw new Error(`${sym} ${chunkFrom}→${chunkTo}: ${err instanceof Error ? err.message : err}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 400)); // getCandleData rate limit
    }
    out[sym] = angelCandlesToResearchBars(raw);
    const sessions = new Set(out[sym].map((b) => b.date)).size;
    console.log(`${sym}: ${out[sym].length} bars, ${sessions} sessions`);
  }

  fs.mkdirSync(path.dirname(RESEARCH_CACHE), { recursive: true });
  fs.writeFileSync(RESEARCH_CACHE, JSON.stringify(out));
  return out;
}

async function main() {
  // Last one wins, so `npm run research:angel -- --angel=200` overrides the script's bare --angel.
  const angelDaysArg = [...process.argv].reverse().find((a) => a.startsWith('--angel'));
  const angelDays = angelDaysArg ? Number(angelDaysArg.split('=')[1] ?? 365) : 0;
  if (angelDaysArg && !(Number.isInteger(angelDays) && angelDays > 0)) {
    throw new Error(`--angel=DAYS needs a whole number of days, got "${angelDaysArg}".`);
  }
  const before = process.argv.find((a) => a.startsWith('--before='))?.split('=')[1] ?? null;
  if (before !== null && (!/^\d{4}-\d{2}-\d{2}$/.test(before) || Number.isNaN(Date.parse(before)))) {
    throw new Error(`--before needs a date like 2026-09-18, got "${before}".`);
  }
  if (before !== null && !angelDaysArg) throw new Error('--before only works with --angel.');
  const forceFetch = process.argv.includes('--fetch') || angelDays > 0;
  let report;
  let dateRange: [string, string] | null = null;

  if (forceFetch || fs.existsSync(RESEARCH_CACHE)) {
    const rawMap = angelDays > 0
      ? await fetchAngelHistoricalDataset(angelDays, before)
      : forceFetch
      ? await fetchHistoricalNseDataset()
      : JSON.parse(fs.readFileSync(RESEARCH_CACHE, 'utf-8'));
    const days = buildHistoricalDaysFromRawMap(rawMap);
    console.log(
      `Loaded ${days.length} real NSE trading sessions (${days[0]?.date} to ${days[days.length - 1]?.date}).`
    );
    report = runWalkForwardOnDataset(days, 200_000, 'HISTORICAL_NSE');
    dateRange = [days[0].date, days[days.length - 1].date];
  } else {
    console.log('No research/nse_5m_60d.json cache found; running synthetic stress suite. Pass --fetch to pull live 60d NSE data.');
    report = runWalkForwardValidation(200_000);
  }

  console.log('\n=== SingleTrade Quantitative Research Report ===');
  console.log('Data Source:', report.dataSource);
  console.log('\n[In-Sample vs Out-of-Sample]');
  console.table([
    {
      Split: 'IS Baseline',
      Trades: report.inSampleBaseline.totalTrades,
      WinRate: `${report.inSampleBaseline.winRatePct}%`,
      PF: report.inSampleBaseline.profitFactor,
      NetRs: Math.round(report.inSampleBaseline.netPnlRs),
      ChargesRs: Math.round(report.inSampleBaseline.totalChargesRs),
      MaxDD: `${report.inSampleBaseline.maxDrawdownPct}%`,
      Sharpe: report.inSampleBaseline.sharpeRatio,
    },
    {
      Split: 'IS Quant V2',
      Trades: report.inSampleQuant.totalTrades,
      WinRate: `${report.inSampleQuant.winRatePct}%`,
      PF: report.inSampleQuant.profitFactor,
      NetRs: Math.round(report.inSampleQuant.netPnlRs),
      ChargesRs: Math.round(report.inSampleQuant.totalChargesRs),
      MaxDD: `${report.inSampleQuant.maxDrawdownPct}%`,
      Sharpe: report.inSampleQuant.sharpeRatio,
    },
    {
      Split: 'OOS Baseline',
      Trades: report.outOfSampleBaseline.totalTrades,
      WinRate: `${report.outOfSampleBaseline.winRatePct}%`,
      PF: report.outOfSampleBaseline.profitFactor,
      NetRs: Math.round(report.outOfSampleBaseline.netPnlRs),
      ChargesRs: Math.round(report.outOfSampleBaseline.totalChargesRs),
      MaxDD: `${report.outOfSampleBaseline.maxDrawdownPct}%`,
      Sharpe: report.outOfSampleBaseline.sharpeRatio,
    },
    {
      Split: 'OOS Quant V2',
      Trades: report.outOfSampleQuant.totalTrades,
      WinRate: `${report.outOfSampleQuant.winRatePct}%`,
      PF: report.outOfSampleQuant.profitFactor,
      NetRs: Math.round(report.outOfSampleQuant.netPnlRs),
      ChargesRs: Math.round(report.outOfSampleQuant.totalChargesRs),
      MaxDD: `${report.outOfSampleQuant.maxDrawdownPct}%`,
      Sharpe: report.outOfSampleQuant.sharpeRatio,
    },
  ]);

  if (report.rollingFolds) {
    console.log('\n[Rolling Chronological Folds]');
    console.table(
      report.rollingFolds.map((f) => ({
        Fold: f.label,
        Trades: f.totalTrades,
        WinRate: `${f.winRatePct}%`,
        PF: f.profitFactor,
        NetRs: Math.round(f.netPnlRs),
        MaxDD: `${f.maxDrawdownPct}%`,
        Sharpe: f.sharpeRatio,
      }))
    );
  }

  if (report.costSensitivity) {
    console.log('\n[Slippage & Fee Stress Matrix]');
    console.table(report.costSensitivity);
  }

  if (report.regimeBreakdown) {
    console.log('\n[Regime Breakdown]');
    console.table(report.regimeBreakdown);
  }

  if (report.monteCarlo) {
    console.log('\n[Monte Carlo Bootstrap (2,000 runs)]', report.monteCarlo);
  }

  if (report.robustness) {
    console.log('\n[Robustness: each tuned parameter nudged one step]');
    console.table(report.robustness);
  }

  console.log(
    '\nOOS Expectancy Edge:',
    `+₹${report.oosExpectancyEdgeRs}/trade`,
    '| OOS DD Reduction:',
    `${report.oosDrawdownReductionPct}%`,
    '| Validation Passed:',
    report.passedValidation
  );

  if (!dateRange) return; // synthetic data never feeds the live gates
  const artifact: ValidationArtifact = {
    generatedAt: new Date().toISOString(),
    strategyVersion: STRATEGY_VERSION,
    firstDate: dateRange[0],
    lastDate: dateRange[1],
    report,
  };
  fs.writeFileSync(VALIDATION_REPORT, JSON.stringify(artifact, null, 2));
  const research = evaluateLiveGates({
    journal: [],
    capital: 200_000,
    today: getTodayIstDateString(),
    research: artifact,
    orderTypesConfirmed: true,
    publicIpConfigured: true,
  }).checks.filter((c) => c.group === 'RESEARCH');
  console.log(`\n[LIVE research gates for ${STRATEGY_VERSION}] -> ${path.relative(process.cwd(), VALIDATION_REPORT)}`);
  for (const c of research) console.log(`${c.passed ? 'PASS' : 'FAIL'}  ${c.label} — ${c.detail}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
