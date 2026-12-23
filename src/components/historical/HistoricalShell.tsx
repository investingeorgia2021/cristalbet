import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  Activity,
  AlertCircle,
  BarChart2,
  Brain,
  CheckCircle2,
  Cpu,
  Database,
  FileSpreadsheet,
  KeyRound,
  LineChart,
  Lock,
  Search,
  Server,
  ShieldCheck,
  Target,
  Users,
} from 'lucide-react';
import type { Language } from '../../types';
import {
  CrystalbetOddsSection,
  DataImportCenterSection,
  DataSourcesSection,
  MatchExplorerSection,
  OddsMovementSection,
  OverviewSection,
  type HistMatchRow,
  type OverviewData,
  type ProviderRow,
} from './DataAndOddsViews';
import {
  BacktestingSection,
  HistoricalAiSection,
  PredictionModelsSection,
  TeamPlayerAnalyticsSection,
} from './ModelingAndAiViews';
import {
  DataQualitySection,
  ModelGovernanceSection,
  MonitoringSection,
  PredictionTrackingSection,
} from './GovernanceViews';
import { BetSelectionSection } from './BetSelectionViews';
import { DataIntelligenceSection } from './DataIntelligenceViews';
import { Stage3IntelligenceSection } from './Stage3IntelligenceViews';

type EngineSection =
  | 'bet-selection'
  | 'data-intelligence'
  | 'stage3-engine'
  | 'overview'
  | 'sources'
  | 'crystalbet'
  | 'explorer'
  | 'odds-movement'
  | 'teams-players'
  | 'ai-analysis'
  | 'models'
  | 'backtesting'
  | 'import-center'
  | 'data-quality'
  | 'governance'
  | 'tracking'
  | 'monitoring';

interface AdminStatus {
  mode: 'env_token' | 'claimed_password' | 'unclaimed';
  configured: boolean;
}

const SECTIONS: Array<{ id: EngineSection; label: string; icon: typeof Database }> = [
  { id: 'bet-selection', label: '0. Bet Selection Engine', icon: Target },
  { id: 'data-intelligence', label: '1. Data Intelligence & Pipeline', icon: Activity },
  { id: 'stage3-engine', label: '2. Predictive & Simulation Engine', icon: Cpu },
  { id: 'overview', label: '3. Historical Data Center', icon: Database },
  { id: 'sources', label: '4. Data Sources & API Status', icon: Server },
  { id: 'crystalbet', label: '5. Crystalbet Odds History', icon: ShieldCheck },
  { id: 'explorer', label: '6. Historical Match Explorer', icon: Search },
  { id: 'odds-movement', label: '7. Odds Movement Analytics', icon: LineChart },
  { id: 'teams-players', label: '8. Team & Player Analytics', icon: Users },
  { id: 'ai-analysis', label: '9. AI Analysis', icon: Brain },
  { id: 'models', label: '10. Prediction Models', icon: Cpu },
  { id: 'backtesting', label: '11. Backtesting & Performance', icon: BarChart2 },
  { id: 'import-center', label: '12. Data Import Center', icon: FileSpreadsheet },
  { id: 'data-quality', label: '13. Data Quality & Audit', icon: ShieldCheck },
  { id: 'governance', label: '14. Sport Models & Versions', icon: Cpu },
  { id: 'tracking', label: '15. Prediction Tracking', icon: Activity },
  { id: 'monitoring', label: '16. Live Monitoring', icon: ShieldCheck },
];

export function HistoricalShell({ language }: { language: Language }) {
  const [section, setSection] = useState<EngineSection>('bet-selection');
  const [overview, setOverview] = useState<OverviewData | null>(null);
  const [providers, setProviders] = useState<ProviderRow[]>([]);
  const [matches, setMatches] = useState<HistMatchRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [aiTargetMatch, setAiTargetMatch] = useState<HistMatchRow | null>(null);

  // Admin auth token held strictly in React state memory (never localStorage)
  const [adminStatus, setAdminStatus] = useState<AdminStatus>({ mode: 'unclaimed', configured: false });
  const [adminToken, setAdminToken] = useState('');
  const [passwordInput, setPasswordInput] = useState('');
  const [authBusy, setAuthBusy] = useState(false);

  const [banner, setBanner] = useState<{ text: string; isError: boolean } | null>(null);

  const notify = useCallback((text: string, isError = false) => {
    setBanner({ text, isError });
  }, []);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [ovRes, provRes, matchRes, authRes] = await Promise.all([
        fetch('/api/historical/overview'),
        fetch('/api/historical/providers'),
        fetch('/api/historical/matches?limit=250'),
        fetch('/api/admin/status'),
      ]);
      if (ovRes.ok) setOverview(await ovRes.json());
      if (provRes.ok) setProviders(await provRes.json());
      if (matchRes.ok) {
        const mData = await matchRes.json();
        setMatches(mData.matches ?? []);
      }
      if (authRes.ok) setAdminStatus(await authRes.json());
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Failed to reach Historical Engine API', true);
    } finally {
      setLoading(false);
    }
  }, [notify]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleAdminSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!passwordInput.trim()) return;
    setAuthBusy(true);
    try {
      const endpoint = adminStatus.mode === 'unclaimed' ? '/api/admin/claim' : '/api/admin/login';
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: passwordInput }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Authentication failed');
      setAdminToken(data.token);
      setPasswordInput('');
      setAdminStatus({ mode: data.mode, configured: true });
      notify(
        adminStatus.mode === 'unclaimed'
          ? 'Admin password claimed and unlocked for this session.'
          : 'Admin write access unlocked for this session.'
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Auth failed', true);
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSyncOpenLiga = async (league: string, season: string) => {
    try {
      const res = await fetch('/api/historical/providers/openliga-db/sync', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ league, season }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || data.error || 'Sync failed');
      notify(data.message);
      await loadAll();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'OpenLigaDB sync failed', true);
    }
  };

  return (
    <div className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8">
      {/* Top Engine Identity & Inline Admin Unlock Strip */}
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-4 sm:p-5 mb-6 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <Activity className="w-5 h-5 text-sky-400 shrink-0 mt-0.5" />
          <div>
            <h1 className="font-display font-bold text-lg sm:text-xl text-white">
              Historical Sports Data Intelligence Engine
            </h1>
            <p className="text-xs text-slate-400 mt-0.5">
              Persistent local SQLite archive · Multi-provider adapters · Crystalbet odds ledger · Leakage-free Elo &amp; Poisson backtesting.
            </p>
          </div>
        </div>

        {/* Inline Admin Auth / First-Run Claim */}
        <div className="shrink-0">
          {adminToken ? (
            <div className="flex items-center gap-3 text-xs">
              <span className="inline-flex items-center gap-1.5 text-emerald-300 font-medium">
                <KeyRound className="w-3.5 h-3.5" /> Write access unlocked (session memory)
              </span>
              <button
                type="button"
                onClick={() => setAdminToken('')}
                className="px-2.5 py-1 rounded-lg bg-[#0E1830] border border-slate-700 text-slate-300 hover:text-white"
              >
                Lock
              </button>
            </div>
          ) : (
            <form onSubmit={handleAdminSubmit} className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] text-amber-300 inline-flex items-center gap-1">
                <Lock className="w-3.5 h-3.5" />
                {adminStatus.mode === 'unclaimed'
                  ? 'First-run admin setup (min 10 chars):'
                  : adminStatus.mode === 'env_token'
                  ? 'Enter SPORTS_ADMIN_TOKEN:'
                  : 'Admin password:'}
              </span>
              <input
                type="password"
                autoComplete="off"
                value={passwordInput}
                onChange={(e) => setPasswordInput(e.target.value)}
                placeholder={adminStatus.mode === 'unclaimed' ? 'Create admin password...' : 'Unlock write ops...'}
                className="h-8 px-2.5 rounded-lg bg-[#070D19] border border-slate-700 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-sky-500 w-44"
              />
              <button
                type="submit"
                disabled={authBusy || !passwordInput}
                className="h-8 px-3 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-xs font-semibold"
              >
                {adminStatus.mode === 'unclaimed' ? 'Claim & Unlock' : 'Unlock'}
              </button>
            </form>
          )}
        </div>
      </div>

      {banner && (
        <div
          className={`mb-6 rounded-xl border p-3.5 text-xs flex items-center justify-between gap-3 ${
            banner.isError
              ? 'border-rose-500/35 bg-rose-500/10 text-rose-200'
              : 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200'
          }`}
        >
          <span className="flex items-center gap-2">
            {banner.isError ? <AlertCircle className="w-4 h-4 shrink-0" /> : <CheckCircle2 className="w-4 h-4 shrink-0" />}
            {banner.text}
          </span>
          <button type="button" onClick={() => setBanner(null)} className="text-slate-400 hover:text-white">
            Dismiss
          </button>
        </div>
      )}

      {/* Mobile Horizontal Section Bar */}
      <div className="lg:hidden flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-3 mb-5 border-b border-slate-800">
        {SECTIONS.map((s) => (
          <button
            key={s.id}
            type="button"
            onClick={() => setSection(s.id)}
            className={`px-3 py-2 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
              section === s.id
                ? 'bg-blue-600 text-white'
                : 'bg-[#080E1C] border border-slate-800 text-slate-300'
            }`}
          >
            {s.label}
          </button>
        ))}
      </div>

      {/* Main 2-Column Workspace (250px Sidebar + Content) */}
      <div className="grid grid-cols-1 lg:grid-cols-[256px_minmax(0,1fr)] gap-6 items-start">
        <aside className="hidden lg:block sticky top-28 rounded-2xl bg-[#080E1C] border border-slate-800/90 p-2.5 space-y-1">
          {SECTIONS.map((s) => {
            const Icon = s.icon;
            const active = section === s.id;
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => setSection(s.id)}
                className={`w-full px-3 py-2.5 rounded-xl text-left text-xs font-medium flex items-center gap-2.5 transition-colors ${
                  active
                    ? 'bg-blue-600/20 text-sky-200 border border-blue-500/35'
                    : 'text-slate-300 hover:text-white hover:bg-[#0E1830] border border-transparent'
                }`}
              >
                <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-sky-400' : 'text-slate-500'}`} />
                <span className="truncate">{s.label}</span>
              </button>
            );
          })}
        </aside>

        <div className="min-w-0">
          {section === 'bet-selection' && (
            <BetSelectionSection adminToken={adminToken} onNotify={notify} />
          )}
          {section === 'data-intelligence' && (
            <DataIntelligenceSection adminToken={adminToken} onNotify={notify} />
          )}
          {section === 'stage3-engine' && (
            <Stage3IntelligenceSection adminToken={adminToken} onNotify={notify} />
          )}
          {section === 'overview' && (
            <OverviewSection
              overview={overview}
              loading={loading}
              adminToken={adminToken}
              onSyncOpenLiga={handleSyncOpenLiga}
              onRefresh={() => void loadAll()}
              onJumpTo={(sec) => setSection(sec as EngineSection)}
            />
          )}
          {section === 'sources' && (
            <DataSourcesSection
              providers={providers}
              adminToken={adminToken}
              onRefresh={() => void loadAll()}
              onNotify={notify}
            />
          )}
          {section === 'crystalbet' && (
            <CrystalbetOddsSection
              matches={matches}
              adminToken={adminToken}
              onNotify={notify}
              onRefreshAll={() => void loadAll()}
            />
          )}
          {section === 'explorer' && (
            <MatchExplorerSection
              onSelectForAi={(m) => {
                setAiTargetMatch(m);
                setSection('ai-analysis');
              }}
            />
          )}
          {section === 'odds-movement' && <OddsMovementSection matches={matches} />}
          {section === 'teams-players' && <TeamPlayerAnalyticsSection />}
          {section === 'ai-analysis' && (
            <HistoricalAiSection matches={matches} initialMatch={aiTargetMatch} language={language} />
          )}
          {section === 'models' && <PredictionModelsSection />}
          {section === 'backtesting' && (
            <BacktestingSection adminToken={adminToken} onNotify={notify} />
          )}
          {section === 'import-center' && (
            <DataImportCenterSection
              adminToken={adminToken}
              onNotify={notify}
              onRefreshAll={() => void loadAll()}
            />
          )}
          {section === 'data-quality' && (
            <DataQualitySection adminToken={adminToken} onNotify={notify} />
          )}
          {section === 'governance' && (
            <ModelGovernanceSection adminToken={adminToken} onNotify={notify} />
          )}
          {section === 'tracking' && (
            <PredictionTrackingSection adminToken={adminToken} onNotify={notify} />
          )}
          {section === 'monitoring' && <MonitoringSection adminToken={adminToken} />}
        </div>
      </div>
    </div>
  );
}
