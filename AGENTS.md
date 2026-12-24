# AGENTS.md — Coding Agent Guidelines

Guidance for AI coding agents working in **SingleTrade — Intraday Discipline Desk**.

---

## 1. Project Overview

SingleTrade is a Node.js 22+ / TypeScript / React 19 / Vite 8 application that automates a single intraday NSE equity trade per day via Angel One SmartAPI.

- **Backend & Bot**: `server.ts` (Express + 5s background loop + `withLock` mutex + `data/` persistence)
- **Domain Logic**: `src/lib/` (`botEngine.ts`, `tradingRules.ts`, `smartApiClient.ts`, `scripMaster.ts`, `types.ts`)
- **Frontend**: `src/App.tsx` + `src/components/` (`DeskView`, `IntradayChart`, `CalculatorView`, `JournalView`, `RulesSafetyView`)

---

## 2. Essential Commands

```bash
npm run dev      # Start Express + Vite dev server (tsx server.ts) on http://127.0.0.1:3000
npm run build    # Build production frontend bundle to dist/
npm start        # Run production server (NODE_ENV=production tsx server.ts)
npm run lint     # TypeScript type-check (tsc --noEmit)
npm test         # Run unit tests (node --experimental-strip-types --test src/lib/*.test.ts)
npm run test:e2e # Real server.ts against a fake Angel One broker (scripts/brokerSim.test.ts)
npm run research # Backtest + walk-forward + robustness; writes research/validation_report.json
```

Always run `npm run lint` and `npm test` after making changes, and `npm run test:e2e` after touching `server.ts` or `smartApiClient.ts`.

---

## 3. Critical Invariants (Do Not Break)

1. **Global Mutex (`withLock`)**: Every route handler that reads/writes `data/agent_state.json` or `data/trade_journal.csv` or places broker orders MUST use `locked(...)`, and background cycles MUST run inside `withLock`. Never read/save store outside the lock.
2. **Atomic Persistence**: Always use `writeFileAtomic` (write `.tmp` + `fs.renameSync`). Never silently reset a corrupt `data/agent_state.json` — it may hold an open live position.
3. **One Trade Per Day**: Preserve `tradeAttemptedDate` persistence before order placement and `tradedToday` checks in `evaluateCircuitBreakers`.
4. **Exchange SL Safety**: Never leave a LIVE position without an exchange `STOPLOSS_MARKET` order. Always check whether an existing SL order already filled (`complete`) before cancelling or placing a market exit, and handle SL rejection with an immediate market exit + journal entry.
5. **Network Safety**: Never allow non-loopback `HOST` binding without `DESK_PASSWORD`.
6. **Pure Domain Layer**: Keep `src/lib/botEngine.ts`, `src/lib/tradingRules.ts`, `src/lib/quantEngine.ts` and `src/lib/liveGates.ts` free of Express, `fs`, and network I/O so they remain unit-testable with `node --test`.
7. **Broker Is the Source of Truth**: Every LIVE order carries an `ordertag` (entry tag is fixed per day). Before a LIVE entry, check the broker for stray positions and an existing entry tag. While a LIVE position is open, reconcile against `getPosition` each poll, and resize or cancel the stop rather than leave one that could open a reverse position.
8. **LIVE Gates Fail Closed**: Never add an override to `evaluateLiveGates`. Changing `DRIFT_PARAMS` requires bumping `STRATEGY_VERSION` and re-running `npm run research`.
9. **Kill Switch Persists**: `session.killSwitchReason` blocks every arm path (manual and `AUTO_START`) until a human releases it.

---

## 4. Coding Conventions

- **TypeScript**: Strict type safety; keep shared interfaces in `src/lib/types.ts`.
- **Imports**: Backend files import `.ts` extensions explicitly (e.g., `'./src/lib/botEngine.ts'`) so Node's `--experimental-strip-types` and `tsx` resolve cleanly. Frontend files use standard extensionless imports for Vite.
- **Error Handling**: Always wrap broker/network calls in `try/catch`, surface clear messages in `botStatusMessage` / HTTP JSON `{ error }`, and never swallow order-execution failures silently.
- **CSV Safety**: Any new fields written to `data/trade_journal.csv` must go through `csvEscape` (strips newlines, neutralizes leading `=`, `+`, `-`, `@` spreadsheet formulas).
- **Minimal Diffs**: Keep changes focused; do not modify `data/*` runtime files or `.env` unless explicitly requested.
- **Vite HMR Note**: Respect `DISABLE_HMR` in `vite.config.ts` — do not alter the `server.hmr` / `server.watch` guards.
