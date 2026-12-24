import { useCallback, useEffect, useState } from 'react';
import { CalculatorView } from './components/CalculatorView';
import { DeskView } from './components/DeskView';
import { JournalView } from './components/JournalView';
import { RulesSafetyView } from './components/RulesSafetyView';
import type {
  CircuitBreakerStatus,
  DeskSessionState,
  JournalEntry,
  LiveGateReport,
  MarketBreadthSnapshot,
  PerformanceMetrics,
  SmartApiStatus,
  WatchlistCandidate,
} from './lib/types';

type ActiveTab = 'desk' | 'calculator' | 'journal' | 'rules';

interface ApiStatePayload {
  session: DeskSessionState;
  watchlist: WatchlistCandidate[];
  journal: JournalEntry[];
  circuitBreakers: CircuitBreakerStatus;
  smartApiStatus: SmartApiStatus;
  performanceMetrics?: PerformanceMetrics;
  liveGates?: LiveGateReport;
  marketBreadth?: MarketBreadthSnapshot;
}

export default function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>('desk');
  const [data, setData] = useState<ApiStatePayload | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [busy, setBusy] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadState = useCallback(async () => {
    try {
      const res = await fetch('/api/state');
      if (!res.ok) throw new Error('Failed to load desk state');
      const json = (await res.json()) as ApiStatePayload;
      setData(json);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Connection error');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  // Poll live server state every 5s while Auto Mode or an active position is running
  useEffect(() => {
    if (!data?.session.autoRunning && !data?.session.activePosition) return;
    const id = window.setInterval(() => {
      void loadState();
    }, 5000);
    return () => window.clearInterval(id);
  }, [data?.session.autoRunning, data?.session.activePosition, loadState]);

  const handleUpdateSession = useCallback(async (patch: Partial<DeskSessionState>) => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to update session');
      setData((prev) => (prev ? { ...prev, ...json } : json));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Update failed');
    } finally {
      setBusy(false);
    }
  }, []);

  const handleResolveTokens = useCallback(async (force = false) => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/tokens/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to resolve Scrip Master tokens');
      setData((prev) => (prev ? { ...prev, ...json } : json));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Token resolution failed');
    } finally {
      setBusy(false);
    }
  }, []);

  const handleStartAutoBot = useCallback(async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/bot/start', { method: 'POST' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to start Auto Mode');
      setData((prev) => (prev ? { ...prev, ...json } : json));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to start Auto Mode');
    } finally {
      setBusy(false);
    }
  }, []);

  const handleStopAutoBot = useCallback(async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/bot/stop', { method: 'POST' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to stop Auto Mode');
      setData((prev) => (prev ? { ...prev, ...json } : json));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to stop Auto Mode');
    } finally {
      setBusy(false);
    }
  }, []);

  const handleScanOnce = useCallback(async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/bot/scan-once', { method: 'POST' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Live scan failed');
      setData((prev) => (prev ? { ...prev, ...json } : json));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Live scan failed');
    } finally {
      setBusy(false);
    }
  }, []);

  const handleManualExit = useCallback(async (lesson?: string) => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/trade/exit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lesson }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Exit failed');
      setData((prev) => (prev ? { ...prev, ...json } : json));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Exit failed');
    } finally {
      setBusy(false);
    }
  }, []);

  const handleKillSwitch = useCallback(async (engage: boolean) => {
    if (
      engage &&
      !window.confirm('Kill switch: stop the bot, exit any open position at market, and block trading until released?')
    ) {
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/kill', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ engage }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Kill switch failed');
      setData((prev) => (prev ? { ...prev, ...json } : json));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Kill switch failed');
      void loadState();
    } finally {
      setBusy(false);
    }
  }, [loadState]);

  const handleSwitchMode = useCallback(
    async (requestedMode: 'PAPER' | 'LIVE', confirmationText?: string) => {
      setBusy(true);
      setErrorMsg(null);
      try {
        const res = await fetch('/api/mode', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestedMode, confirmationText }),
        });
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || 'Mode change rejected');
        setData((prev) =>
          prev
            ? {
                ...prev,
                session: json.session,
                circuitBreakers: json.circuitBreakers,
                smartApiStatus: json.smartApiStatus ?? prev.smartApiStatus,
              }
            : prev
        );
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Mode change failed');
      } finally {
        setBusy(false);
      }
    },
    []
  );

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col">
      {/* 3-Zone Top Bar Contract */}
      <header className="bg-white border-b border-slate-200">
        <div className="max-w-[1440px] mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-3 md:gap-8">
          {/* Zone 1: Single text wordmark */}
          <a
            href="#desk"
            onClick={(e) => {
              e.preventDefault();
              setActiveTab('desk');
            }}
            className="text-base sm:text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
          >
            SingleTrade
          </a>

          {/* Zone 2: 4 single-line nav links */}
          <nav aria-label="Primary navigation" className="flex items-center gap-3 sm:gap-6 overflow-x-auto">
            {(
              [
                ['desk', 'Desk'],
                ['calculator', 'Calculator'],
                ['journal', 'Journal'],
                ['rules', 'Rules & Safety'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => {
                  setErrorMsg(null);
                  setActiveTab(id);
                }}
                className={`py-4 text-xs sm:text-sm font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                  activeTab === id
                    ? 'border-slate-900 text-slate-900'
                    : 'border-transparent text-slate-500 hover:text-slate-900'
                }`}
              >
                {label}
              </button>
            ))}
          </nav>

          {/* Zone 3: 1 primary CTA */}
          <div className="shrink-0">
            <button
              type="button"
              onClick={() => setActiveTab('rules')}
              className="px-3 sm:px-4 py-2 rounded-md bg-slate-900 text-white text-xs font-semibold hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
            >
              {data?.session.mode === 'LIVE' ? 'Live Mode' : 'Paper Mode'}
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 max-w-[1440px] w-full mx-auto px-4 sm:px-6 py-6">
        {loading || !data ? (
          <div className="space-y-4">
            <div className="h-20 rounded-lg border border-slate-200 bg-white animate-pulse" />
            <div className="h-96 rounded-lg border border-slate-200 bg-white animate-pulse" />
          </div>
        ) : activeTab === 'desk' ? (
          <DeskView
            session={data.session}
            watchlist={data.watchlist}
            journal={data.journal}
            circuitBreakers={data.circuitBreakers}
            smartApiStatus={data.smartApiStatus}
            onUpdateSession={handleUpdateSession}
            onResolveTokens={handleResolveTokens}
            onStartAutoBot={handleStartAutoBot}
            onStopAutoBot={handleStopAutoBot}
            onScanOnce={handleScanOnce}
            onManualExit={handleManualExit}
            onKillSwitch={handleKillSwitch}
            busy={busy}
            errorMsg={errorMsg}
            clearError={() => setErrorMsg(null)}
          />
        ) : activeTab === 'calculator' ? (
          <CalculatorView defaultCapital={data.session.capital} />
        ) : activeTab === 'journal' ? (
          <JournalView
            journal={data.journal}
            circuitBreakers={data.circuitBreakers}
            performanceMetrics={data.performanceMetrics}
          />
        ) : (
          <RulesSafetyView
            session={data.session}
            circuitBreakers={data.circuitBreakers}
            smartApiStatus={data.smartApiStatus}
            liveGates={data.liveGates}
            onSwitchMode={handleSwitchMode}
            onUpdateSession={handleUpdateSession}
            busy={busy}
            errorMsg={errorMsg}
          />
        )}
      </main>
    </div>
  );
}
