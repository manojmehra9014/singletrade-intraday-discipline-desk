# Audit: SingleTrade as an Autonomous Trading System

Audited: 2026-12-23 · Branch `oracle-vm-deploy` · Scope: strategy evidence, execution engine, risk controls, operations.
Follows `REVIEW.md` (2026-12-16), whose C1–C8 / I1–I7 fixes were re-read and still hold.

## 1. Verdict

**The engineering is close to ready for unattended PAPER trading. The strategy is not ready for real money.**

The edge in `BREADTH_TREND_DRIFT` is not statistically established, and it disappears when its tuned entry
window moves by 15 minutes. This pass does not re-tune it: tuning again on the same 60 days would only fit
the noise more closely. Instead it adds controls that keep LIVE locked until the evidence exists, and it
closes the execution gaps that would lose money even with a real edge.

## 2. Strategy evidence (cached NSE 5-min data, 2026-09-18 → 2026-12-16, 60 sessions, 15 stocks)

`npm run research` reproduces every number below.

| Check | Result | Reading |
|---|---|---|
| Trades | 38 in 60 days | Too few to separate skill from luck |
| Profit factor / net | 1.86 / ₹32,184 on ₹2L | Looks good in isolation |
| t-statistic of mean trade | **1.58** | Not significant (needs ≥ 2.0, ~95%) |
| Monte Carlo p05 net | **−₹1,781** | 1 in 20 resamples loses money |
| Entry window 09:45–10:15 (−15m) | **PF 1.06**, net ₹2,279 | Edge gone |
| Entry window 10:15–10:45 (+15m) | **PF 1.00**, net ₹144 | Edge gone |
| Breadth threshold 65% (vs 60%) | **PF 1.02**, net ₹753 | Edge gone |
| ER, RVOL, SL-width neighbours | PF 1.60–2.21 | These parameters are robust |
| Net without the 3 best trades | ₹14,554 | Not driven by one or two outliers |
| Long / short | ₹30,171 / ₹2,013 | Profit is almost all long side |
| Exits at T1/T2 (+5%/+10% of capital) | **0 of 38** | T1 needs a 4.2% intraday move on average; every exit was time or stop |
| Basket move in holding window (10:30→15:10) | −4.1 bps/day mean | Long profit is not just intraday market drift |

**Why the out-of-sample split overstates the edge:** the drift parameters were chosen using all 60 days
(see the comment on `detectQuantSignal`), so the "OOS" half was seen during design. Its PF of 4.25 on 17 trades
is in-sample in practice. The only true out-of-sample evidence is forward paper trading after the design
date, which is why the paper gates exist.

**On the targets:** with a 4-ATR stop the position is about 1.7× capital in notional. "+5% of capital" then
means a ~4% stock move before 15:10, which large caps rarely make. The staged-exit machinery is correct but
decorative for this strategy. Moving to R-multiple targets is a strategy change and needs new data to
validate (see the roadmap). It was deliberately not changed here.

## 3. Defects found and fixed in this pass

| # | Severity | Where | Problem | Fix |
|---|---|---|---|---|
| A1 | Critical | `smartApiClient.ts` `placeSmartApiOrder` | A timeout after the broker accepted an order looked like a failure. On entry: an unknown open position with no stop. On exit: a retry sends a **duplicate** order that reverses the position. | Every LIVE order now carries an `ordertag`. On any placement error the order book is searched by tag before the error is reported. Verified by e2e: dropped exit response, exactly one exit order. |
| A2 | Critical | `server.ts` `executePickedTrade` | One-trade-per-day relied only on local files. Lose or restore `data/agent_state.json` and the bot could enter twice. | Entry tag is fixed per day (`ST<yymmdd>E`). Before a LIVE entry the broker order book is checked for it, and broker positions for strays. Either one blocks the entry. |
| A3 | Critical | `server.ts` `pollActivePositionLive` | Exit in the broker app (or RMS square-off) left the desk's SL-M resting. If touched, it opens a **fresh reverse position** that nothing manages. | Each LIVE poll reconciles against `getPosition`. Broker flat → cancel the stop, journal, alert. Partly closed → resize the stop to what the broker really holds. Anything else → alert and do not act. |
| A4 | Critical | same | (Introduced and caught during this pass.) Treating "no row in the position book" as flat would cancel a live stop if Angel's payload shape differed from the docs. | Only an explicit row at `netqty 0` counts as flat. A missing row = unknown (alert, keep managing). An unexpected payload shape throws. |
| A5 | High | same | A position open across midnight (desk offline at 15:10) was managed as if it were the next morning. A PAPER position would live on into a new day. | A position from a previous session date is closed at its last seen LTP, journaled under its own date, and flagged to verify against the contract note. |
| A6 | High | `scanWatchlistLive` | A lagging candle feed (outage, holiday half-data) could fire a signal on 20-minute-old bars and skew breadth. | Symbols whose newest closed bar is > 12 min old are excluded from signals and breadth. |
| A7 | High | `scanWatchlistLive` | Risk throttling used the **worst drawdown ever** (permanently throttled after one bad patch) and mixed paper with live trades. The backtest uses current drawdown. | Uses current peak-to-now drawdown and the active mode's own loss streak, matching the backtest. |
| A8 | High | ops | Nobody hears about "SL rejected AND market exit failed: exit at the broker now" unless they are looking at the UI. | `ALERT_WEBHOOK_URL` (Slack / Discord / Telegram) receives entries, exits, errors, kill switch events and broker mismatches. Repeats are de-duplicated. |
| A9 | High | ops | No kill switch. Stop only paused scanning, and AUTO_START re-armed the next day. | `POST /api/kill` (and a desk button): stop, flatten at market, persist `killSwitchReason`. It blocks every arm path, including restarts and AUTO_START, until released. |
| A10 | Medium | `executePickedTrade` | A rejected entry order still held the global lock for 60s of polling. | Polling stops on `rejected` / `cancelled`. |
| A11 | Medium | `smartApiClient.ts` | `X-ClientPublicIP` was hard-coded to `127.0.0.1`. | Read from `ANGEL_PUBLIC_IP`, which is now a LIVE gate. |
| A12 | Medium | gates | The LIVE gate was 20 paper trades with PF ≥ 1.05. That cannot distinguish an edge from a coin flip, and it ignored research entirely. | Replaced by the gates in §5. They are re-checked on every LIVE arm, not just at the GO LIVE click. |
| A13 | Critical | `server.ts` `executePickedTrade` | Any error after the LIVE entry order was sent (a network blip while polling for the fill, a failed fill-price lookup) or a crash left a possibly filled position with **no stop and nothing tracking it**: `tradeAttemptedDate` blocked re-arming, and the cycle only ran with an active position. | `session.pendingEntry` is saved before placement. `settleLiveEntry` (normal path and every later cycle, and the kill switch) finds the order by id or tag, cancels any unfilled rest, then adopts the fill with an SL or ends the day flat. If the order's fate is unknown it throws and retries. The position is saved before its SL is sent, so a crash there is repaired by the existing "no slOrderId → re-place stop" step. e2e (6), (7); disabling the recovery makes (6) fail. |
| A14 | Medium | `tradingRules.ts` `evaluateCircuitBreakers` | "2 losing live days → paper only next day" never cleared: paper trades add no live rows, so the streak never reset and the `risk.breakers` gate locked LIVE for good. | Cleared once a paper trade is logged on a later date than the last live trade. Unit-tested. |

## 4. Decisions, including what was deliberately not built

| Decision | Reason |
|---|---|
| **No ML/AI in the trade path.** | 38 trades cannot train or validate any model. An ML layer would add overfitting capacity exactly where the evidence is weakest. Revisit when there are ≥ 300 out-of-sample trades, and only as a filter that can veto trades, never one that sizes or places them. |
| **No automated strategy optimisation.** | Re-fitting parameters on recent results is the overfitting loop with automation added. Optimisation stays a manual, versioned research step: change `DRIFT_PARAMS` → bump `STRATEGY_VERSION` → `npm run research` → the gates re-evaluate. |
| **No strategy re-tune in this pass.** | Any change chosen on these 60 days would be in-sample. The data volume has to grow first. |
| **"24/7" = always-on service, not 24/7 trading.** | NSE equity intraday trades 09:15–15:30 IST on weekdays. systemd + AUTO_START + reconciliation + alerts are what make it run without routine human input. |
| **Gates fail closed, no override flag.** | An override is used in exactly the moment it should not be. Thresholds live in one place (`LIVE_GATE` in `src/lib/liveGates.ts`). Changing one is a recorded decision. |
| **Staged live capital** (25% → 50% → 100% at 10 / 30 live trades). | Paper fills at LTP with no queue, rejection or latency. The first live trades measure that gap cheaply. |
| **Broker is the source of truth for positions.** | Local files can be lost. The broker's books cannot. |
| **Single process, global lock kept.** | One trade per day does not need concurrency. The lock is what keeps orders consistent. |

## 5. Live-trading approval gates

Code: `src/lib/liveGates.ts` (pure, unit-tested). Shown on **Rules & Safety**. Checked by `POST /api/mode` (GO LIVE)
**and again on every LIVE arm**, including AUTO_START. Every gate must pass; there is no override.

| ID | Gate | Threshold | Status today |
|---|---|---|---|
| research.artifact | Backtest on real NSE data, current `STRATEGY_VERSION`, recent | `research/validation_report.json`, HISTORICAL_NSE, ≤ 45 days old | ✅ after `npm run research` |
| research.oos | Out-of-sample quality | PF ≥ 1.2, expectancy > 0 | ✅ (PF 4.25, 17 trades; see §2 caveat) |
| research.costs | Survives friction | Net > 0 at 5 bps slippage and at 4× fees | ✅ (worst ₹15,060) |
| research.significance | Edge is statistically real | t ≥ 2.0 on the full backtest | ❌ **t = 1.58** |
| research.robustness | Not curve-fit | Every one-step parameter neighbour PF ≥ 1.1 and net > 0 | ❌ **window +15m → PF 1.00** |
| research.tail | Tail risk tolerable | Monte Carlo p95 max drawdown ≤ 15% | ✅ (11.2%) |
| paper.count | Forward evidence | ≥ 30 paper trades | ❌ 0 |
| paper.edge | Forward edge after charges | Net > 0, PF ≥ 1.2 | ❌ |
| paper.drawdown | Forward risk | Max drawdown ≤ 10% | ❌ |
| ops.orderTypes | Broker permits the order types used | `ANGEL_ORDER_TYPES_CONFIRMED=true` after Angel One confirms MARKET + STOPLOSS_MARKET for API orders (Apr 2026 rules) | ❌ |
| ops.staticIp | Orders come from a registered IP | `ANGEL_PUBLIC_IP` set | ❌ |
| ops.killSwitch | Not halted | Kill switch released | ✅ |
| risk.breakers | No loss limit tripped | Not in weekly −6% / monthly −10% halt, not 2 losing live days | ✅ |
| *(arm-time)* | Broker clean | No open positions the desk does not own | checked on each LIVE arm |
| *(human)* | Explicit consent | Type `GO LIVE` | at mode switch |

Still enforced at all times: one trade per day (journal + `tradeAttemptedDate` + broker entry tag), 3% max risk
per trade including charges, exchange SL-M on every live position, 15:10 square-off, and the weekly/monthly
loss halts.

## 6. Verification

| Suite | Command | Covers |
|---|---|---|
| Unit (21) | `npm test` | Sizing, signals, breakers, CSV safety, position step machine, every live gate pass/fail path, capital ramp, reconciliation, order-tag lookup. One test pins the §2 finding: the current strategy fails significance and robustness on the cached data. |
| End-to-end (7) | `npm run test:e2e` | The real `server.ts` against a fake Angel One broker: (1) position closed outside desk → stop cancelled, journaled; (2) crash mid half-book → stop resized to the broker qty; (3) kill switch with a dropped exit response → exactly one exit, arming blocked; (4) PAPER position from yesterday → closed, dated yesterday; (5) LIVE arm refused while gates fail; (6) entry filled while the desk lost track → adopted with a stop; (7) unfilled resting entry → cancelled, day ends flat. |
| Mutation check | manual | Disabling the order-tag lookup makes e2e (3) fail. The test exercises the path it claims to. |
| Type-check / build | `npm run lint`, `npm run build` | Clean |

Not verified: anything against the real Angel One API (sandbox access was not available). The SmartAPI field names
`ordertag`, `getPosition.netqty` and `getPosition.symboltoken` follow Angel's published docs. Confirm them on day one of
PAPER by checking the order book and positions in the Angel app (see §8).

## 7. Roadmap

| Phase | Exit criterion | Work |
|---|---|---|
| **0. Now** | — | Run `npm run research` on the VM, set `ALERT_WEBHOOK_URL`, AUTO_START in **PAPER**. Do a kill-switch drill on a paper position. |
| **1. Evidence** (2–3 months) | t ≥ 2 on new data | Extend history beyond Yahoo's 60-day 5-min limit using Angel `getCandleData`, which serves 5-min data in 100-day chunks. Re-run research on data the parameters were **not** chosen on. Add a `strategy_version` column to the journal so paper trades from old versions stop counting. |
| **2. Strategy hygiene** | Gates pass on unseen data | If the window sensitivity persists, test a wider or volatility-anchored window and R-multiple targets (e.g. T1 = 1.5R) as a **new** `STRATEGY_VERSION`, validated only on data newer than its design date. Align the journal cost model (0.08%) with the backtest model (0.02% + slippage), or state the gap explicitly. |
| **3. Small live** | 10 live trades | Gates green → GO LIVE at 25% capital. Compare live fills with paper and backtest slippage assumptions every week. |
| **4. Scale** | 30 live trades, live PF within 25% of paper | 50% → 100% (automatic via the ramp). Monthly re-research; the 45-day expiry forces it. |

## 8. Remaining risks (not solved by code)

1. **The edge may not exist.** That is the main risk; the gates contain it but cannot remove it.
2. **Broker API assumptions.** If Angel ignores `ordertag`, duplicate protection falls back to the previous behaviour (no worse than before). If `getPosition` changes shape, the desk now throws and keeps the exchange stop in place rather than acting. Confirm both fields on the first PAPER day.
3. **MARKET / SL-M permission.** If Angel blocks them for API orders, exits and stops fail. The `ops.orderTypes` gate requires a human to confirm before LIVE.
4. **Survivorship bias.** The watchlist is today's large caps, backtested over a period when they were already large caps.
5. **Paper is optimistic on fills** (fills at LTP, no rejections), partly offset by the conservative 0.08% journal charges. The staged capital ramp exists to measure the real gap.
6. **Gap through stop.** SL-M fills at market. A circuit-limit move can exceed the 3% risk budget.
7. **Single VM.** If the VM dies with a position open, the exchange SL protects it and Angel squares off MIS at ~15:20. Alerts tell you, but only if the webhook host is reachable. Point an uptime monitor at `/api/health` and watch `lastCycleAgeSeconds`.
8. **Human attestations are only as good as the human.** `ANGEL_ORDER_TYPES_CONFIRMED` and `ANGEL_PUBLIC_IP` cannot be verified by code.
