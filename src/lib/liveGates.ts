import { computePerformanceMetrics, STRATEGY_VERSION } from './quantEngine.ts';
import { evaluateCircuitBreakers, REQUIRED_PAPER_TRADES_FOR_LIVE } from './tradingRules.ts';
import type {
  JournalEntry,
  LiveGateCheck,
  LiveGateReport,
  ValidationArtifact,
} from './types.ts';

/**
 * Every threshold a strategy must clear before real money. All checks must pass;
 * there is no override. Changing a number here is a risk decision: note why in AUDIT.md.
 */
export const LIVE_GATE = {
  maxResearchAgeDays: 45,
  minOosProfitFactor: 1.2,
  minTStat: 2.0, // ~95% confidence the mean trade is above zero
  // PF 1.0 next door = the edge is gone; 1.1 (the OOS floor used elsewhere) leaves room for live slippage.
  minNeighbourProfitFactor: 1.1,
  maxMonteCarloP95DrawdownPct: 15,
  minPaperProfitFactor: 1.2,
  maxPaperDrawdownPct: 10,
} as const;

/**
 * Staged capital: the first live trades size against a slice of RMS capital, so
 * a gap between paper and live (fills, slippage, broker quirks) costs little.
 */
export function liveCapitalFraction(liveTradeCount: number): number {
  if (liveTradeCount < 10) return 0.25;
  if (liveTradeCount < 30) return 0.5;
  return 1;
}

function daysBetween(fromIsoDate: string, toIsoDate: string): number {
  return Math.floor(
    (Date.parse(`${toIsoDate.slice(0, 10)}T00:00:00Z`) -
      Date.parse(`${fromIsoDate.slice(0, 10)}T00:00:00Z`)) /
      86_400_000
  );
}

function researchChecks(research: ValidationArtifact | null, today: string): LiveGateCheck[] {
  const check = (id: string, label: string, passed: boolean, detail: string): LiveGateCheck => ({
    id,
    group: 'RESEARCH',
    label,
    passed,
    detail,
  });
  const labels = {
    artifact: 'Backtest on real NSE data, current strategy version, recent',
    oos: `Out-of-sample PF ≥ ${LIVE_GATE.minOosProfitFactor} with positive expectancy`,
    costs: 'Profitable under every fee/slippage stress',
    significance: `Edge statistically significant (t ≥ ${LIVE_GATE.minTStat})`,
    robustness: 'Edge survives neighbouring parameters (not curve-fit)',
    tail: `Monte Carlo p95 drawdown ≤ ${LIVE_GATE.maxMonteCarloP95DrawdownPct}%`,
  };
  if (!research) {
    const missing = 'No research/validation_report.json. Run `npm run research`.';
    return Object.entries(labels).map(([id, label]) => check(`research.${id}`, label, false, missing));
  }

  const r = research.report;
  const ageDays = daysBetween(research.generatedAt, today);
  const artifactProblems = [
    r.dataSource !== 'HISTORICAL_NSE' && 'synthetic data, not real NSE',
    research.strategyVersion !== STRATEGY_VERSION &&
      `report is for ${research.strategyVersion}, live code is ${STRATEGY_VERSION}`,
    ageDays > LIVE_GATE.maxResearchAgeDays && `${ageDays} days old (max ${LIVE_GATE.maxResearchAgeDays})`,
  ].filter(Boolean);

  const oos = r.outOfSampleQuant;
  const stress = r.costSensitivity ?? [];
  const worstStress = stress.reduce((m, row) => Math.min(m, row.netPnlRs), Infinity);
  const tStat = r.monteCarlo?.tStat ?? 0;
  const neighbours = r.robustness ?? [];
  const weakest = neighbours.reduce<(typeof neighbours)[number] | null>(
    (w, row) => (!w || row.profitFactor < w.profitFactor ? row : w),
    null
  );
  const p95Dd = r.monteCarlo?.p95MaxDrawdownPct ?? Infinity;

  return [
    check(
      'research.artifact',
      labels.artifact,
      artifactProblems.length === 0,
      artifactProblems.length === 0
        ? `${research.strategyVersion}, ${research.firstDate} → ${research.lastDate}, ${ageDays}d old.`
        : `Stale or wrong report: ${artifactProblems.join('; ')}.`
    ),
    check(
      'research.oos',
      labels.oos,
      oos.profitFactor >= LIVE_GATE.minOosProfitFactor && oos.expectancyRs > 0,
      `OOS: ${oos.totalTrades} trades, PF ${oos.profitFactor}, expectancy ₹${oos.expectancyRs}.`
    ),
    check(
      'research.costs',
      labels.costs,
      stress.length > 0 && worstStress > 0,
      stress.length > 0 ? `Worst stress case net ₹${Math.round(worstStress)}.` : 'No stress results.'
    ),
    check(
      'research.significance',
      labels.significance,
      tStat >= LIVE_GATE.minTStat,
      `t = ${tStat} over the full backtest. More data, not more tuning, is the fix.`
    ),
    check(
      'research.robustness',
      labels.robustness,
      weakest !== null && weakest.profitFactor >= LIVE_GATE.minNeighbourProfitFactor && weakest.netPnlRs > 0,
      weakest
        ? `Weakest neighbour: ${weakest.label} → PF ${weakest.profitFactor}, net ₹${Math.round(weakest.netPnlRs)}.`
        : 'No robustness sweep in report.'
    ),
    check(
      'research.tail',
      labels.tail,
      p95Dd <= LIVE_GATE.maxMonteCarloP95DrawdownPct,
      `p95 max drawdown ${p95Dd}%.`
    ),
  ];
}

export function evaluateLiveGates(input: {
  journal: JournalEntry[];
  capital: number;
  today: string; // IST YYYY-MM-DD
  research: ValidationArtifact | null;
  orderTypesConfirmed: boolean;
  publicIpConfigured: boolean;
  killSwitchReason?: string | null;
}): LiveGateReport {
  const { journal, capital, today, research } = input;
  const baseCapital = capital > 0 ? capital : 200_000;
  const paper = journal.filter((e) => e.mode === 'paper');
  const paperPerf = computePerformanceMetrics(paper, baseCapital);
  const cb = evaluateCircuitBreakers(journal, baseCapital, today);

  const checks: LiveGateCheck[] = [
    ...researchChecks(research, today),
    {
      id: 'paper.count',
      group: 'PAPER',
      label: `≥ ${REQUIRED_PAPER_TRADES_FOR_LIVE} forward paper trades`,
      passed: paper.length >= REQUIRED_PAPER_TRADES_FOR_LIVE,
      detail: `${paper.length}/${REQUIRED_PAPER_TRADES_FOR_LIVE} logged.`,
    },
    {
      id: 'paper.edge',
      group: 'PAPER',
      label: `Paper net > 0 and PF ≥ ${LIVE_GATE.minPaperProfitFactor} after charges`,
      passed: paperPerf.netPnlRs > 0 && paperPerf.profitFactor >= LIVE_GATE.minPaperProfitFactor,
      detail: `Net ₹${paperPerf.netPnlRs}, PF ${paperPerf.profitFactor}, expectancy ₹${paperPerf.expectancyRs}.`,
    },
    {
      id: 'paper.drawdown',
      group: 'PAPER',
      label: `Paper max drawdown ≤ ${LIVE_GATE.maxPaperDrawdownPct}%`,
      passed: paper.length > 0 && paperPerf.maxDrawdownPct <= LIVE_GATE.maxPaperDrawdownPct,
      detail: `${paperPerf.maxDrawdownPct}%.`,
    },
    {
      id: 'ops.orderTypes',
      group: 'OPERATIONS',
      label: 'Angel One confirmed MARKET + STOPLOSS_MARKET allowed for API orders',
      passed: input.orderTypesConfirmed,
      detail: input.orderTypesConfirmed
        ? 'ANGEL_ORDER_TYPES_CONFIRMED=true.'
        : 'Confirm with Angel One (Apr 2026 algo rules), then set ANGEL_ORDER_TYPES_CONFIRMED=true.',
    },
    {
      id: 'ops.staticIp',
      group: 'OPERATIONS',
      label: 'Static public IP registered with Angel One',
      passed: input.publicIpConfigured,
      detail: input.publicIpConfigured ? 'ANGEL_PUBLIC_IP set.' : 'Register the VM IP with Angel One and set ANGEL_PUBLIC_IP.',
    },
    {
      id: 'ops.killSwitch',
      group: 'OPERATIONS',
      label: 'Kill switch released',
      passed: !input.killSwitchReason,
      detail: input.killSwitchReason ? `Engaged: ${input.killSwitchReason}` : 'Released.',
    },
    {
      id: 'risk.breakers',
      group: 'RISK',
      label: 'No loss circuit breaker active',
      passed: !cb.weeklyHalt && !cb.monthlyHalt && !cb.paperOnlyNextDay,
      detail: cb.activeAlerts.filter((a) => a !== 'Already traded today.').join(' ') || 'Clear.',
    },
  ];

  return {
    allPassed: checks.every((c) => c.passed),
    checks,
    liveCapitalFraction: liveCapitalFraction(cb.liveTradeCount),
  };
}
