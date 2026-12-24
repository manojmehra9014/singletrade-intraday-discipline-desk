import {
  BOT_T1_PCT,
  BOT_T2_PCT,
  botCharges,
  botSize,
  botTick,
  detectBotSignal,
  enrichCandlesWithIndicators,
  estimateNseMisCharges,
} from './botEngine.ts';
import {
  DRIFT_PARAMS,
  computeMarketBreadth,
  computePerformanceMetrics,
  computeVolatilityAdjustedRiskPct,
  detectQuantSignal,
  passesCostEfficiencyGate,
  passesPreExecutionSlippageGuard,
} from './quantEngine.ts';
import { roundToTick } from './tradingRules.ts';
import type {
  BacktestMetrics,
  CandleBar,
  CostSensitivityRow,
  DriftParams,
  JournalEntry,
  MarketRegime,
  MonteCarloReport,
  RegimeBreakdownRow,
  RobustnessRow,
  TradeDirection,
  WalkForwardReport,
} from './types.ts';

type SyntheticDayArchetype =
  | 'TREND_BULL'
  | 'TREND_BEAR'
  | 'CHOP_WHIPSAW'
  | 'HIGH_VOL_REVERSAL';

export interface SimulatedWatchlistDay {
  date: string;
  stocks: Array<{ symbol: string; candles: CandleBar[] }>;
}

export type BacktestEngineKind = 'BASELINE' | 'QUANT_V2';
export type FeeModelKind = 'NSE_MIS' | 'CONSERVATIVE';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generateStockSession(
  rng: () => number,
  basePrice: number,
  archetype: SyntheticDayArchetype
): CandleBar[] {
  const raw: Array<{
    time: string;
    minutes: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
  }> = [];

  let price = basePrice;
  const totalBars = 69; // 09:15 to 14:55 IST

  for (let i = 0; i < totalBars; i++) {
    const minutes = 9 * 60 + 15 + i * 5;
    const hh = String(Math.floor(minutes / 60)).padStart(2, '0');
    const mm = String(minutes % 60).padStart(2, '0');

    // Realistic NSE U-shaped volume profile (opening 3 bars 3.0x, lunch 0.65x, close 1.7x)
    let volMult = 1.0;
    if (i < 3) volMult = 3.0;
    else if (i >= 30 && i <= 48) volMult = 0.65;
    else if (i >= 60) volMult = 1.7;

    let drift = 0;
    let volPct = 0.0028;

    if (archetype === 'TREND_BULL') {
      if (i < 3) {
        drift = (rng() - 0.45) * 0.0012;
      } else if (i >= 3 && i <= 18) {
        drift = 0.0005 + (rng() - 0.42) * 0.002;
      } else {
        drift = 0.00018 + (rng() - 0.46) * 0.0022;
      }
    } else if (archetype === 'TREND_BEAR') {
      if (i < 3) {
        drift = (rng() - 0.55) * 0.0012;
      } else if (i >= 3 && i <= 18) {
        drift = -0.0005 + (rng() - 0.58) * 0.002;
      } else {
        drift = -0.00018 + (rng() - 0.54) * 0.0022;
      }
    } else if (archetype === 'CHOP_WHIPSAW') {
      const sign = i % 5 < 2 ? 1 : -1;
      drift = sign * (0.0014 + rng() * 0.0012);
      volPct = 0.003;
      if (i === 5 || i === 12) volMult *= 1.85; // fakeout volume spikes
    } else {
      volPct = 0.0065;
      if (i === 4) {
        drift = 0.006;
        volMult *= 2.2;
      } else if (i >= 5 && i <= 14) {
        drift = -0.0022 + (rng() - 0.5) * 0.0035;
      } else {
        drift = (rng() - 0.5) * 0.0035;
      }
    }

    const open = botTick(price);
    const move = price * (drift + (rng() - 0.5) * volPct);
    const close = botTick(Math.max(10, price + move));
    const wickUp = Math.abs(move) * (0.2 + rng() * 0.5) + price * 0.0006;
    const wickDown = Math.abs(move) * (0.2 + rng() * 0.5) + price * 0.0006;
    const high = botTick(Math.max(open, close) + wickUp);
    const low = botTick(Math.max(5, Math.min(open, close) - wickDown));
    const volume = Math.round((8_000 + rng() * 6_000) * volMult);

    raw.push({ time: `${hh}:${mm}`, minutes, open, high, low, close, volume });
    price = close;
  }

  return enrichCandlesWithIndicators(raw);
}

/**
 * Generates correlated multi-stock synthetic stress sessions (with shared market
 * day regime plus stock-level idiosyncrasy) when offline/without cached NSE JSON.
 */
export function generateSyntheticMarketDataset(
  days: number,
  seed: number,
  stocksPerDay = 8
): SimulatedWatchlistDay[] {
  const rng = mulberry32(seed);
  const marketArchetypes: SyntheticDayArchetype[] = [
    'TREND_BULL',
    'TREND_BEAR',
    'CHOP_WHIPSAW',
    'CHOP_WHIPSAW',
    'HIGH_VOL_REVERSAL',
  ];
  const symbols = [
    'RELIANCE-EQ',
    'HDFCBANK-EQ',
    'ICICIBANK-EQ',
    'INFY-EQ',
    'TCS-EQ',
    'SBIN-EQ',
    'AXISBANK-EQ',
    'LT-EQ',
  ];
  const dataset: SimulatedWatchlistDay[] = [];

  for (let d = 0; d < days; d++) {
    const dt = new Date(Date.UTC(2026, 0, 1 + d));
    const date = dt.toISOString().slice(0, 10);
    const dayRegime = marketArchetypes[Math.floor(rng() * marketArchetypes.length)];
    const stocks: Array<{ symbol: string; candles: CandleBar[] }> = [];

    for (let s = 0; s < stocksPerDay; s++) {
      // 75% aligned with broad market day regime, 25% idiosyncratic chop/opposite
      const stockArch =
        rng() < 0.75
          ? dayRegime
          : marketArchetypes[Math.floor(rng() * marketArchetypes.length)];
      const basePrice = 400 + s * 280 + Math.round(rng() * 140);
      stocks.push({
        symbol: symbols[s % symbols.length],
        candles: generateStockSession(rng, basePrice, stockArch),
      });
    }
    dataset.push({ date, stocks });
  }

  return dataset;
}

/**
 * Groups raw symbol-keyed historical bar records into chronologically sorted
 * `SimulatedWatchlistDay[]` sessions with precomputed VWAP/EMA indicators.
 */
export type ResearchBar = {
  date: string;
  time: string;
  minutes: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

/**
 * Splits [fromDate, toDate] (IST YYYY-MM-DD, inclusive) into non-overlapping
 * windows of at most maxDays calendar days: Angel getCandleData serves at most
 * 100 days of FIVE_MINUTE data per request.
 */
export function historyChunks(fromDate: string, toDate: string, maxDays = 100): Array<[string, string]> {
  const day = 86_400_000;
  const end = Date.parse(`${toDate}T00:00:00Z`);
  const chunks: Array<[string, string]> = [];
  for (let start = Date.parse(`${fromDate}T00:00:00Z`); start <= end; start += maxDays * day) {
    const last = Math.min(start + (maxDays - 1) * day, end);
    chunks.push([new Date(start).toISOString().slice(0, 10), new Date(last).toISOString().slice(0, 10)]);
  }
  return chunks;
}

/** Angel candles ["2026-12-23T09:15:00+05:30", o, h, l, c, v] → regular-session research bars, oldest first, deduped. */
export function angelCandlesToResearchBars(
  raw: Array<[string, number, number, number, number, number]>
): ResearchBar[] {
  const byTs = new Map<string, ResearchBar>();
  for (const [ts, o, h, l, c, v] of raw) {
    const date = ts.slice(0, 10);
    const time = ts.slice(11, 16);
    const [hh, mm] = time.split(':').map(Number);
    const minutes = hh * 60 + mm;
    const values = [o, h, l, c, v].map(Number);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(minutes) || values.some((x) => !Number.isFinite(x))) continue;
    if (minutes < 9 * 60 + 15 || minutes > 15 * 60 + 25) continue;
    const [open, high, low, close, volume] = values;
    byTs.set(`${date} ${time}`, { date, time, minutes, open, high, low, close, volume: Math.round(volume) });
  }
  return [...byTs.values()].sort((a, b) => a.date.localeCompare(b.date) || a.minutes - b.minutes);
}

export function buildHistoricalDaysFromRawMap(
  rawBySymbol: Record<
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
): SimulatedWatchlistDay[] {
  const datesSet = new Set<string>();
  const byDateSym = new Map<string, typeof rawBySymbol[string]>();

  for (const [sym, bars] of Object.entries(rawBySymbol)) {
    for (const b of bars) {
      datesSet.add(b.date);
      const key = `${b.date}|${sym}`;
      const arr = byDateSym.get(key);
      if (arr) arr.push(b);
      else byDateSym.set(key, [b]);
    }
  }

  const sortedDates = [...datesSet].sort();
  return sortedDates
    .map((date) => {
      const stocks: Array<{ symbol: string; candles: CandleBar[] }> = [];
      for (const sym of Object.keys(rawBySymbol)) {
        const dayBars = (byDateSym.get(`${date}|${sym}`) ?? []).sort(
          (a, b) => a.minutes - b.minutes
        );
        if (dayBars.length >= 25) {
          stocks.push({ symbol: sym, candles: enrichCandlesWithIndicators(dayBars) });
        }
      }
      return { date, stocks };
    })
    .filter((d) => d.stocks.length >= 5);
}

interface BacktestTradeRecord {
  entry: JournalEntry;
  regime: MarketRegime;
}

/**
 * Strictly bias-free historical simulator:
 * - Enters at NEXT bar open (`candles[barIdx + 1].open`) + slippage
 * - Evaluates gap-aware worst-case SL BEFORE targets inside every bar
 * - Fills T1/T2 at exact target levels (never bar high/low) with no same-bar double fill
 */
export function simulateDatasetDetailed(params: {
  dataset: SimulatedWatchlistDay[];
  engine: BacktestEngineKind;
  startingCapital?: number;
  slippageBps?: number;
  feeModel?: FeeModelKind;
  driftParams?: DriftParams;
}): { metrics: BacktestMetrics; records: BacktestTradeRecord[] } {
  const {
    dataset,
    engine,
    startingCapital = 200_000,
    slippageBps = 3,
    feeModel = 'NSE_MIS',
    driftParams = DRIFT_PARAMS,
  } = params;
  const slip = slippageBps / 10_000;
  const feesFn = feeModel === 'NSE_MIS' ? estimateNseMisCharges : botCharges;
  const records: BacktestTradeRecord[] = [];

  let capital = startingCapital;
  let peakCapital = startingCapital;
  let consecutiveLosses = 0;
  let skippedDays = 0;

  for (const day of dataset) {
    let traded = false;
    const minBars = Math.min(...day.stocks.map((s) => s.candles.length));
    const ddPct = peakCapital > 0 ? ((peakCapital - capital) / peakCapital) * 100 : 0;

    for (let barIdx = 4; barIdx < minBars - 2 && !traded; barIdx++) {
      const istMin = day.stocks[0]?.candles[barIdx]?.minutes ?? 9 * 60 + 35;
      if (istMin > 13 * 60 + 30) break;

      const breadth =
        engine === 'QUANT_V2'
          ? computeMarketBreadth(
              day.stocks.map((s) => s.candles.slice(0, barIdx + 1)),
              driftParams.breadthPct
            )
          : undefined;

      const candidates: Array<{
        symbol: string;
        candles: CandleBar[];
        direction: TradeDirection;
        sl: number;
        score: number;
        riskPct: number;
        atr: number;
        regime: MarketRegime;
        reason: string;
      }> = [];

      for (const stock of day.stocks) {
        const window = stock.candles.slice(0, barIdx + 1);
        if (engine === 'BASELINE') {
          const sig = detectBotSignal(window);
          if (sig.hasSignal && sig.direction && sig.suggestedSl !== null) {
            candidates.push({
              symbol: stock.symbol,
              candles: stock.candles,
              direction: sig.direction,
              sl: sig.suggestedSl,
              score: 50,
              riskPct: 0.03,
              atr: 0,
              regime: 'TREND_EXPANSION',
              reason: sig.reason,
            });
            break; // Legacy first-match
          }
        } else {
          const sig = detectQuantSignal(window, istMin, breadth, driftParams);
          if (sig.hasSignal && sig.direction && sig.suggestedSl !== null) {
            const regime = sig.regime?.regime ?? 'TREND_EXPANSION';
            const riskPct = computeVolatilityAdjustedRiskPct({
              regime,
              atrPct: sig.regime?.atrPct ?? 0.25,
              consecutiveLosses,
              drawdownPct: ddPct,
            });
            candidates.push({
              symbol: stock.symbol,
              candles: stock.candles,
              direction: sig.direction,
              sl: sig.suggestedSl,
              score: sig.score ?? 50,
              riskPct,
              atr: sig.regime?.atr ?? 0,
              regime,
              reason: sig.reason,
            });
          }
        }
      }

      if (candidates.length === 0) continue;
      if (engine === 'QUANT_V2') {
        candidates.sort((a, b) => b.score - a.score);
      }

      for (const pick of candidates) {
        const signalBar = pick.candles[barIdx];
        const nextBar = pick.candles[barIdx + 1];
        if (!nextBar || nextBar.minutes > 13 * 60 + 30) continue;

        const d = pick.direction === 'BUY' ? 1 : -1;
        const entryPrice = botTick(nextBar.open * (1 + d * slip));
        if ((entryPrice - pick.sl) * d <= 0) continue;

        if (
          engine === 'QUANT_V2' &&
          !passesPreExecutionSlippageGuard({
            signalPrice: signalBar.close,
            liveLtp: nextBar.open,
            atr: pick.atr,
            direction: pick.direction,
          })
        ) {
          continue;
        }

        const qty = botSize({
          capital,
          entry: entryPrice,
          sl: pick.sl,
          riskPct: pick.riskPct,
          chargesFn: feesFn,
        });
        if (qty < 1) continue;

        if (
          engine === 'QUANT_V2' &&
          !passesCostEfficiencyGate({
            capital,
            entry: entryPrice,
            qty,
            riskPct: pick.riskPct,
          })
        ) {
          continue;
        }

        const t1 = roundToTick(entryPrice + (d * capital * BOT_T1_PCT) / qty);
        const t2 = roundToTick(entryPrice + (d * capital * BOT_T2_PCT) / qty);

        let remQty = qty;
        let sl = pick.sl;
        let halfBooked = false;
        let bookedPnl = 0;
        let bookedTurnover = 0;
        let exitPrice = entryPrice;
        let outcome: JournalEntry['outcome'] = 'time';

        for (let k = barIdx + 1; k < pick.candles.length; k++) {
          const b = pick.candles[k];
          const worst = d === 1 ? b.low : b.high;
          const best = d === 1 ? b.high : b.low;

          // 1. Gap-aware SL check first
          if ((sl - worst) * d >= 0) {
            const rawEx = (sl - b.open) * d >= 0 ? b.open : sl;
            exitPrice = botTick(rawEx * (1 - d * slip));
            outcome = 'stop';
            break;
          }

          // 2. Mandatory 15:10 IST square-off
          if (b.minutes >= 15 * 60 + 10) {
            exitPrice = botTick(b.open * (1 - d * slip));
            outcome = 'time';
            break;
          }

          // 3. T1 (+5% capital) half-book at exact target price (no same-bar double fill)
          if (!halfBooked && (best - t1) * d >= 0) {
            const halfQty = Math.floor(remQty / 2);
            if (halfQty > 0) {
              const fill1 = botTick(t1 * (1 - d * slip));
              bookedPnl += (fill1 - entryPrice) * d * halfQty;
              bookedTurnover += halfQty * fill1;
              remQty -= halfQty;
              halfBooked = true;
              sl = roundToTick(entryPrice);
              continue;
            }
          }

          // 4. T2 (+10% capital) full exit at exact target price
          if (halfBooked && (best - t2) * d >= 0) {
            exitPrice = botTick(t2 * (1 - d * slip));
            outcome = 'target2';
            break;
          }

          if (k === pick.candles.length - 1) {
            exitPrice = botTick(b.close * (1 - d * slip));
            outcome = 'time';
          }
        }

        const remPnl = (exitPrice - entryPrice) * d * remQty;
        const grossPnl = bookedPnl + remPnl;
        const turnover = qty * entryPrice + bookedTurnover + remQty * exitPrice;
        const charges = Number(feesFn(turnover).toFixed(2));
        const netPnl = Number((grossPnl - charges).toFixed(2));
        const pnlPct = capital > 0 ? Number(((netPnl / capital) * 100).toFixed(2)) : 0;

        records.push({
          regime: pick.regime,
          entry: {
            id: `sim-${day.date}-${pick.symbol}`,
            date: day.date,
            mode: 'paper',
            symbol: pick.symbol,
            side: pick.direction,
            entry: entryPrice,
            exit: exitPrice,
            qty,
            sl: pick.sl,
            t1,
            t2,
            pnl_rs: netPnl,
            pnl_pct: pnlPct,
            charges,
            outcome,
            reason: pick.reason,
            lesson: '',
          },
        });

        capital = Math.max(1_000, capital + netPnl);
        if (capital > peakCapital) peakCapital = capital;
        consecutiveLosses = netPnl < 0 ? consecutiveLosses + 1 : 0;
        traded = true;
        break;
      }
    }

    if (!traded) {
      skippedDays++;
    }
  }

  const journal = records.map((r) => r.entry);
  const perf = computePerformanceMetrics(journal, startingCapital);
  const totalReturnPct = ((capital - startingCapital) / startingCapital) * 100;
  const calmarRatio =
    perf.maxDrawdownPct > 0
      ? totalReturnPct / perf.maxDrawdownPct
      : totalReturnPct > 0
        ? 99.99
        : 0;

  return {
    records,
    metrics: {
      ...perf,
      label: engine,
      tradingDays: dataset.length,
      skippedDays,
      finalCapital: Number(capital.toFixed(2)),
      totalReturnPct: Number(totalReturnPct.toFixed(2)),
      calmarRatio: Number(calmarRatio.toFixed(2)),
    },
  };
}

export function runStrategyBacktest(params: {
  dataset: SimulatedWatchlistDay[];
  engine: 'BASELINE' | 'QUANT' | 'QUANT_V2';
  startingCapital?: number;
  slippageBps?: number;
  feeModel?: FeeModelKind;
}): BacktestMetrics {
  const mapped: BacktestEngineKind =
    params.engine === 'BASELINE' ? 'BASELINE' : 'QUANT_V2';
  return simulateDatasetDetailed({
    dataset: params.dataset,
    engine: mapped,
    startingCapital: params.startingCapital,
    slippageBps: params.slippageBps,
    feeModel: params.feeModel,
  }).metrics;
}

/**
 * 2,000-run Monte Carlo bootstrap simulation over realized trade P&Ls to quantify
 * tail drawdown risk, probability of positive net return, and t-statistic.
 */
export function runMonteCarloSimulation(
  pnls: number[],
  startingCapital = 200_000,
  runs = 2000,
  seed = 42
): MonteCarloReport {
  if (pnls.length < 2) {
    return {
      runs,
      p05NetRs: 0,
      medianNetRs: 0,
      p95NetRs: 0,
      p95MaxDrawdownPct: 0,
      profitProbabilityPct: 0,
      weeklyBreachProbPct: 0,
      tStat: 0,
    };
  }

  const mean = pnls.reduce((a, b) => a + b, 0) / pnls.length;
  const variance =
    pnls.reduce((acc, x) => acc + (x - mean) ** 2, 0) / (pnls.length - 1);
  const sd = Math.sqrt(variance);
  const tStat = sd > 0 ? mean / (sd / Math.sqrt(pnls.length)) : 0;

  const rng = mulberry32(seed);
  const nets: number[] = [];
  const dds: number[] = [];
  let weeklyBreaches = 0;

  for (let r = 0; r < runs; r++) {
    let eq = startingCapital;
    let peak = startingCapital;
    let maxDd = 0;
    let hitWeekly6 = false;

    for (let t = 0; t < pnls.length; t++) {
      const sample = pnls[Math.floor(rng() * pnls.length)];
      eq += sample;
      if (eq > peak) peak = eq;
      const dd = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
      if (dd > maxDd) maxDd = dd;
      if (dd >= 6) hitWeekly6 = true;
    }

    if (hitWeekly6) weeklyBreaches++;
    nets.push(eq - startingCapital);
    dds.push(maxDd);
  }

  nets.sort((a, b) => a - b);
  dds.sort((a, b) => a - b);

  const p05Idx = Math.floor(0.05 * (runs - 1));
  const p50Idx = Math.floor(0.5 * (runs - 1));
  const p95Idx = Math.floor(0.95 * (runs - 1));
  const profCount = nets.filter((n) => n > 0).length;

  return {
    runs,
    p05NetRs: Number(nets[p05Idx].toFixed(2)),
    medianNetRs: Number(nets[p50Idx].toFixed(2)),
    p95NetRs: Number(nets[p95Idx].toFixed(2)),
    p95MaxDrawdownPct: Number(dds[p95Idx].toFixed(2)),
    profitProbabilityPct: Number(((profCount / runs) * 100).toFixed(1)),
    weeklyBreachProbPct: Number(((weeklyBreaches / runs) * 100).toFixed(1)),
    tStat: Number(tStat.toFixed(2)),
  };
}

export function computeRegimeBreakdown(
  records: BacktestTradeRecord[]
): RegimeBreakdownRow[] {
  const byRegime = new Map<MarketRegime, JournalEntry[]>();
  for (const r of records) {
    const arr = byRegime.get(r.regime) ?? [];
    arr.push(r.entry);
    byRegime.set(r.regime, arr);
  }

  return [...byRegime.entries()].map(([regime, entries]) => {
    const perf = computePerformanceMetrics(entries, 200_000);
    return {
      regime,
      trades: perf.totalTrades,
      winRatePct: perf.winRatePct,
      netPnlRs: perf.netPnlRs,
      profitFactor: perf.profitFactor,
    };
  });
}

/**
 * Re-runs the full period with each tuned parameter nudged one step either way.
 * A real edge degrades gracefully; a curve-fit one collapses next door.
 */
export function runRobustnessSweep(
  dataset: SimulatedWatchlistDay[],
  startingCapital = 200_000,
  base: DriftParams = DRIFT_PARAMS
): RobustnessRow[] {
  const shift = (m: number) => ({ windowStartMin: base.windowStartMin + m, windowEndMin: base.windowEndMin + m });
  const neighbours: Array<[string, Partial<DriftParams>]> = [
    ['window -15m', shift(-15)],
    ['window +15m', shift(15)],
    [`ER ${(base.minEfficiency - 0.05).toFixed(2)}`, { minEfficiency: base.minEfficiency - 0.05 }],
    [`ER ${(base.minEfficiency + 0.05).toFixed(2)}`, { minEfficiency: base.minEfficiency + 0.05 }],
    [`RVOL <= ${(base.maxRvol - 0.2).toFixed(1)}`, { maxRvol: base.maxRvol - 0.2 }],
    [`RVOL <= ${(base.maxRvol + 0.2).toFixed(1)}`, { maxRvol: base.maxRvol + 0.2 }],
    [`SL ${base.slAtr - 1} ATR`, { slAtr: base.slAtr - 1 }],
    [`SL ${base.slAtr + 1} ATR`, { slAtr: base.slAtr + 1 }],
    [`breadth ${Math.round((base.breadthPct - 0.05) * 100)}%`, { breadthPct: base.breadthPct - 0.05 }],
    [`breadth ${Math.round((base.breadthPct + 0.05) * 100)}%`, { breadthPct: base.breadthPct + 0.05 }],
  ];
  return neighbours.map(([label, patch]) => {
    const m = simulateDatasetDetailed({
      dataset,
      engine: 'QUANT_V2',
      startingCapital,
      driftParams: { ...base, ...patch },
    }).metrics;
    return { label, trades: m.totalTrades, profitFactor: m.profitFactor, netPnlRs: m.netPnlRs };
  });
}

/**
 * Evaluates a multi-day dataset (either genuine historical NSE data or synthetic
 * stress data) across In-Sample / Out-of-Sample splits, rolling chronological
 * folds, Monte Carlo bootstrap, regime breakdown, and fee/slippage stress tests.
 */
export function runWalkForwardOnDataset(
  dataset: SimulatedWatchlistDay[],
  startingCapital = 200_000,
  dataSource: WalkForwardReport['dataSource'] = 'HISTORICAL_NSE'
): WalkForwardReport {
  const mid = Math.floor(dataset.length / 2);
  const inSampleData = dataset.slice(0, mid);
  const outOfSampleData = dataset.slice(mid);

  const inSampleBaseline = simulateDatasetDetailed({
    dataset: inSampleData,
    engine: 'BASELINE',
    startingCapital,
  }).metrics;
  const inSampleQuant = simulateDatasetDetailed({
    dataset: inSampleData,
    engine: 'QUANT_V2',
    startingCapital,
  }).metrics;
  const outOfSampleBaseline = simulateDatasetDetailed({
    dataset: outOfSampleData,
    engine: 'BASELINE',
    startingCapital,
  }).metrics;
  const outOfSampleQuant = simulateDatasetDetailed({
    dataset: outOfSampleData,
    engine: 'QUANT_V2',
    startingCapital,
  }).metrics;

  // Rolling 3-fold stability check
  const foldSize = Math.max(10, Math.floor(dataset.length / 3));
  const rollingFolds: BacktestMetrics[] = [];
  for (let start = 0; start < dataset.length; start += foldSize) {
    const slice = dataset.slice(start, Math.min(dataset.length, start + foldSize));
    if (slice.length >= 10) {
      const m = simulateDatasetDetailed({
        dataset: slice,
        engine: 'QUANT_V2',
        startingCapital,
      }).metrics;
      rollingFolds.push({ ...m, label: `Fold ${rollingFolds.length + 1} (${slice.length}d)` });
    }
  }

  // Full-period detailed run for Monte Carlo + Regime Breakdown + Cost Sensitivity
  const fullSim = simulateDatasetDetailed({
    dataset,
    engine: 'QUANT_V2',
    startingCapital,
  });
  const monteCarlo = runMonteCarloSimulation(
    fullSim.records.map((r) => r.entry.pnl_rs),
    startingCapital
  );
  const regimeBreakdown = computeRegimeBreakdown(fullSim.records);

  const stress5bps = simulateDatasetDetailed({
    dataset,
    engine: 'QUANT_V2',
    startingCapital,
    slippageBps: 5,
    feeModel: 'NSE_MIS',
  }).metrics;
  const stressConserv = simulateDatasetDetailed({
    dataset,
    engine: 'QUANT_V2',
    startingCapital,
    slippageBps: 3,
    feeModel: 'CONSERVATIVE',
  }).metrics;

  const costSensitivity: CostSensitivityRow[] = [
    {
      label: 'NSE MIS Realistic (3 bps slip + 0.02% fees)',
      slippageBps: 3,
      feeRatePct: 0.02,
      netPnlRs: fullSim.metrics.netPnlRs,
      profitFactor: fullSim.metrics.profitFactor,
      expectancyRs: fullSim.metrics.expectancyRs,
      maxDrawdownPct: fullSim.metrics.maxDrawdownPct,
    },
    {
      label: 'Adverse Slippage Stress (5 bps slip + 0.02% fees)',
      slippageBps: 5,
      feeRatePct: 0.02,
      netPnlRs: stress5bps.netPnlRs,
      profitFactor: stress5bps.profitFactor,
      expectancyRs: stress5bps.expectancyRs,
      maxDrawdownPct: stress5bps.maxDrawdownPct,
    },
    {
      label: '4x Fee Buffer Stress (3 bps slip + 0.08% fees)',
      slippageBps: 3,
      feeRatePct: 0.08,
      netPnlRs: stressConserv.netPnlRs,
      profitFactor: stressConserv.profitFactor,
      expectancyRs: stressConserv.expectancyRs,
      maxDrawdownPct: stressConserv.maxDrawdownPct,
    },
  ];

  const oosExpectancyEdgeRs = Number(
    (outOfSampleQuant.expectancyRs - outOfSampleBaseline.expectancyRs).toFixed(2)
  );
  const oosDrawdownReductionPct = Number(
    (outOfSampleBaseline.maxDrawdownPct - outOfSampleQuant.maxDrawdownPct).toFixed(2)
  );

  const passedValidation =
    outOfSampleQuant.expectancyRs > 0 &&
    outOfSampleQuant.profitFactor >= 1.1 &&
    outOfSampleQuant.expectancyRs >= outOfSampleBaseline.expectancyRs &&
    outOfSampleQuant.maxDrawdownPct <= outOfSampleBaseline.maxDrawdownPct;

  return {
    dataSource,
    inSampleBaseline,
    inSampleQuant,
    outOfSampleBaseline,
    outOfSampleQuant,
    oosExpectancyEdgeRs,
    oosDrawdownReductionPct,
    passedValidation,
    rollingFolds,
    monteCarlo,
    regimeBreakdown,
    costSensitivity,
    robustness: runRobustnessSweep(dataset, startingCapital),
  };
}

/**
 * Fallback deterministic Walk-Forward stress validation when offline/no historical file.
 */
export function runWalkForwardValidation(
  startingCapital = 200_000
): WalkForwardReport {
  const dataset = generateSyntheticMarketDataset(80, 99194853, 8);
  return runWalkForwardOnDataset(dataset, startingCapital, 'SYNTHETIC_STRESS');
}
