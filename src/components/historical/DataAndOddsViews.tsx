import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Database,
  FileSpreadsheet,
  Plus,
  RefreshCw,
  ShieldAlert,
  Upload,
} from 'lucide-react';
import {
  ResponsiveContainer,
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
} from 'recharts';

export interface OverviewData {
  databasePath: string;
  storageWarning: string;
  migrations: Array<{ version: number; name: string; applied_at: string }>;
  counts: {
    historicalMatches: number;
    finishedMatches: number;
    teamStatsRows: number;
    playerStatsRows: number;
    historicalOddsRows: number;
    oddsSnapshots: number;
    crystalbetOddsRows: number;
    crystalbetSnapshots: number;
    otherBookmakerOddsRows: number;
    prematchOddsRows: number;
    liveOddsRows: number;
    modelEvaluations: number;
    importJobs: number;
  };
  bySport: Array<{
    sport_id: string;
    total: number;
    finished: number;
    earliest_date: string | null;
    latest_date: string | null;
  }>;
  bySource: Array<{ source_type: string; total: number }>;
  lastJob: { created_at: string; source_label: string; status: string } | null;
  missingData: string[];
}

export interface ProviderRow {
  id: string;
  name: string;
  category: string;
  supported_sports: string[];
  requires_api_key: number;
  env_var_name: string | null;
  rate_limit_per_min: number;
  supports_scheduled_sync: number;
  reliability_tier: string;
  notes: string;
  health_status: string;
  configured: number;
  last_check_at: string | null;
  last_sync_at: string | null;
  last_success_at: string | null;
  last_error: string | null;
  records_synced: number;
  scheduled_enabled: number;
  schedule_interval_min: number;
  coverage_summary: string | null;
}

export interface HistMatchRow {
  id: string;
  sport_id: string;
  league_name: string;
  season: string | null;
  round: string | null;
  kickoff_at: string;
  match_date: string;
  home_team: string;
  away_team: string;
  status: string;
  home_score: number | null;
  away_score: number | null;
  ht_home_score: number | null;
  ht_away_score: number | null;
  source_type: string;
  provider_id: string | null;
  cb_home: number | null;
  cb_draw: number | null;
  cb_away: number | null;
  bench_home: number | null;
  bench_draw: number | null;
  bench_away: number | null;
  snapshot_count: number;
}

const panel = 'rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 sm:p-6';
const field =
  'w-full h-9 px-3 rounded-lg bg-[#070D19] border border-slate-700/80 text-xs sm:text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-500';
const btnPrimary =
  'h-9 px-4 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-xs sm:text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap';
const btnSecondary =
  'h-9 px-3.5 rounded-lg bg-[#0E1830] hover:bg-[#152447] disabled:opacity-50 border border-slate-700/70 text-slate-200 text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap';

const tooltipStyle = {
  backgroundColor: '#0A1122',
  borderColor: 'rgba(56,189,248,0.35)',
  borderRadius: '10px',
  color: '#F1F5F9',
  fontSize: '12px',
};

/* ---------------- 1. Historical Data Center ---------------- */
export function OverviewSection({
  overview,
  loading,
  adminToken,
  onSyncOpenLiga,
  onRefresh,
  onJumpTo,
}: {
  overview: OverviewData | null;
  loading: boolean;
  adminToken: string;
  onSyncOpenLiga: (league: string, season: string) => Promise<void>;
  onRefresh: () => void;
  onJumpTo: (section: string) => void;
}) {
  const [league, setLeague] = useState('bl1');
  const [season, setSeason] = useState('2024');
  const [syncing, setSyncing] = useState(false);

  const handleQuickSync = async () => {
    setSyncing(true);
    try {
      await onSyncOpenLiga(league, season);
    } finally {
      setSyncing(false);
    }
  };

  if (loading && !overview) {
    return <div className={panel + ' text-sm text-slate-400'}>Loading historical coverage...</div>;
  }
  if (!overview) return null;

  const c = overview.counts;
  const kpis = [
    { label: 'Verified Historical Matches', value: c.historicalMatches.toLocaleString(), sub: `${c.finishedMatches.toLocaleString()} finished` },
    { label: 'Crystalbet Odds Records', value: c.crystalbetOddsRows.toLocaleString(), sub: `${c.crystalbetSnapshots.toLocaleString()} snapshots` },
    { label: 'Benchmark Bookmaker Odds', value: c.otherBookmakerOddsRows.toLocaleString(), sub: `${c.prematchOddsRows} Prematch · ${c.liveOddsRows} LIVE` },
    { label: 'Team & Player Stats', value: (c.teamStatsRows + c.playerStatsRows).toLocaleString(), sub: `${c.teamStatsRows} team · ${c.playerStatsRows} player` },
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h2 className="font-display font-bold text-xl sm:text-2xl text-white">Historical Data Center</h2>
          <p className="text-xs sm:text-sm text-slate-400 mt-1">
            Real SQLite coverage across verified matches, stats, Crystalbet odds, and external benchmarks. Demo data is strictly excluded.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={onRefresh} className={btnSecondary}>
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
          <button type="button" onClick={() => onJumpTo('import-center')} className={btnPrimary}>
            <Upload className="w-3.5 h-3.5" /> Import CSV / Excel
          </button>
        </div>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {kpis.map((k) => (
          <div key={k.label} className={panel}>
            <div className="text-xs text-slate-400">{k.label}</div>
            <div className="font-mono-num text-2xl sm:text-3xl font-bold text-white mt-2">{k.value}</div>
            <div className="text-[11px] text-sky-400/90 mt-1">{k.sub}</div>
          </div>
        ))}
      </div>

      {/* Quick Real Public Historical Sync */}
      <div className={panel + ' flex flex-col lg:flex-row lg:items-center justify-between gap-4'}>
        <div className="space-y-1">
          <h3 className="font-display font-semibold text-sm text-white">
            Sync Real Public Football History (OpenLigaDB — No API Key Required)
          </h3>
          <p className="text-xs text-slate-400">
            Fetches verified Bundesliga (bl1 / bl2) final scores, half-time scores, rounds, and kickoff timestamps directly into SQLite with duplicate protection.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <select value={league} onChange={(e) => setLeague(e.target.value)} className={field + ' !w-36'}>
            <option value="bl1">Bundesliga (bl1)</option>
            <option value="bl2">2. Bundesliga (bl2)</option>
          </select>
          <select value={season} onChange={(e) => setSeason(e.target.value)} className={field + ' !w-28'}>
            <option value="2024">2024/25</option>
            <option value="2023">2023/24</option>
            <option value="2022">2022/23</option>
          </select>
          <button
            type="button"
            disabled={syncing || !adminToken}
            onClick={() => void handleQuickSync()}
            className={btnPrimary}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
            {syncing ? 'Syncing...' : 'Sync Season'}
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Coverage by Sport */}
        <div className={panel + ' lg:col-span-7'}>
          <h3 className="font-display font-semibold text-sm text-white mb-4">Data Coverage by Sport</h3>
          {overview.bySport.length === 0 ? (
            <p className="text-xs text-slate-400 py-6">
              No verified historical matches stored yet. Run the OpenLigaDB sync above or import CSV/Excel history.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs sm:text-sm text-left">
                <thead className="text-xs text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="py-2 pr-3 font-medium">Sport</th>
                    <th className="py-2 px-3 font-medium text-right">Matches</th>
                    <th className="py-2 px-3 font-medium text-right">Finished</th>
                    <th className="py-2 pl-3 font-medium text-right">Date Span</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {overview.bySport.map((row) => (
                    <tr key={row.sport_id}>
                      <td className="py-2.5 pr-3 text-white capitalize font-medium">{row.sport_id}</td>
                      <td className="py-2.5 px-3 text-right font-mono-num text-slate-200">{row.total}</td>
                      <td className="py-2.5 px-3 text-right font-mono-num text-sky-300">{row.finished}</td>
                      <td className="py-2.5 pl-3 text-right font-mono-num text-slate-400">
                        {row.earliest_date ?? '—'} → {row.latest_date ?? '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Missing Data & Storage Disclosure */}
        <div className={panel + ' lg:col-span-5 space-y-4'}>
          <h3 className="font-display font-semibold text-sm text-white">Missing Data & Provenance</h3>
          {overview.missingData.length === 0 ? (
            <div className="text-xs text-emerald-300 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" /> Core historical datasets populated.
            </div>
          ) : (
            <ul className="space-y-2 text-xs text-amber-200/90">
              {overview.missingData.map((msg, i) => (
                <li key={i} className="flex items-start gap-2">
                  <AlertCircle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                  <span>{msg}</span>
                </li>
              ))}
            </ul>
          )}

          <div className="pt-3 border-t border-slate-800 text-xs text-slate-400 space-y-1.5">
            <div>
              Last Job:{' '}
              <span className="text-slate-200">
                {overview.lastJob
                  ? `${overview.lastJob.source_label} (${overview.lastJob.status}) · ${new Date(
                      overview.lastJob.created_at
                    ).toLocaleString()}`
                  : 'None yet'}
              </span>
            </div>
            <div>
              Schema Migrations:{' '}
              <span className="font-mono-num text-sky-300">
                v{overview.migrations[overview.migrations.length - 1]?.version ?? 0} ({overview.migrations.length} applied)
              </span>
            </div>
            <div className="text-[11px] text-slate-500 pt-1">{overview.storageWarning}</div>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ---------------- 2. Data Sources & API Status ---------------- */
export function DataSourcesSection({
  providers,
  adminToken,
  onRefresh,
  onNotify,
}: {
  providers: ProviderRow[];
  adminToken: string;
  onRefresh: () => void;
  onNotify: (msg: string, isError?: boolean) => void;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [checkingHealth, setCheckingHealth] = useState(false);

  const authHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${adminToken}`,
  };

  const handleHealthAll = async () => {
    setCheckingHealth(true);
    try {
      const res = await fetch('/api/historical/providers/health', {
        method: 'POST',
        headers: authHeaders,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Health check failed');
      onNotify(`Checked ${data.results?.length ?? 0} provider adapters.`);
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Health check failed', true);
    } finally {
      setCheckingHealth(false);
    }
  };

  const handleSync = async (providerId: string) => {
    setBusyId(providerId);
    try {
      const body = providerId === 'openliga-db' ? { league: 'bl1', season: '2024' } : {};
      const res = await fetch(`/api/historical/providers/${encodeURIComponent(providerId)}/sync`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || data.error || 'Sync failed');
      onNotify(data.message || 'Provider synced.');
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Sync failed', true);
    } finally {
      setBusyId(null);
    }
  };

  const handleScheduleToggle = async (provider: ProviderRow) => {
    setBusyId(provider.id);
    try {
      const next = provider.scheduled_enabled !== 1;
      const res = await fetch(`/api/historical/providers/${encodeURIComponent(provider.id)}/schedule`, {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify({ enabled: next, intervalMin: provider.schedule_interval_min || 60 }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to update schedule');
      onNotify(`${provider.name}: scheduled sync ${next ? 'enabled' : 'disabled'}.`);
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Schedule update failed', true);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="font-display font-bold text-xl sm:text-2xl text-white">Data Sources & API Status</h2>
          <p className="text-xs sm:text-sm text-slate-400 mt-1">
            Legitimate provider adapter registry, rate-limit budgets, scheduled incremental syncs, and live health diagnostics.
          </p>
        </div>
        <button
          type="button"
          disabled={checkingHealth || !adminToken}
          onClick={() => void handleHealthAll()}
          className={btnPrimary}
        >
          <RefreshCw className={`w-3.5 h-3.5 ${checkingHealth ? 'animate-spin' : ''}`} />
          Run Health Checks
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {providers.map((p) => {
          const statusColor =
            p.health_status === 'healthy'
              ? 'text-emerald-300'
              : p.health_status === 'error'
              ? 'text-rose-300'
              : 'text-amber-300';
          return (
            <div key={p.id} className={panel + ' flex flex-col justify-between gap-4'}>
              <div className="space-y-2.5">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h3 className="font-display font-semibold text-sm text-white">{p.name}</h3>
                    <div className="text-[11px] text-slate-400 mt-0.5">
                      {p.category} · {p.reliability_tier.replace(/_/g, ' ')} · {p.rate_limit_per_min} req/min
                    </div>
                  </div>
                  <span className={`text-xs font-semibold capitalize shrink-0 ${statusColor}`}>
                    {p.health_status}
                  </span>
                </div>

                <p className="text-xs text-slate-300 leading-relaxed">{p.notes}</p>

                <div className="text-[11px] text-slate-400 space-y-1 pt-1">
                  <div>
                    Sports: <span className="text-slate-200">{p.supported_sports.join(', ')}</span>
                  </div>
                  {p.env_var_name && (
                    <div>
                      Server Secret: <span className="font-mono-num text-sky-300">{p.env_var_name}</span>{' '}
                      ({p.configured ? 'present' : 'not set'})
                    </div>
                  )}
                  <div>
                    Synced Records: <span className="font-mono-num text-white">{p.records_synced}</span>
                    {p.last_sync_at && (
                      <> · Last Sync: {new Date(p.last_sync_at).toLocaleString()}</>
                    )}
                  </div>
                  {p.last_error && (
                    <div className="text-rose-300">Last Error: {p.last_error}</div>
                  )}
                </div>
              </div>

              {p.id !== 'manual-csv-excel' && (
                <div className="pt-3 border-t border-slate-800 flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    disabled={busyId === p.id || !adminToken}
                    onClick={() => void handleSync(p.id)}
                    className={btnSecondary}
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${busyId === p.id ? 'animate-spin' : ''}`} />
                    Sync Now
                  </button>

                  {p.supports_scheduled_sync === 1 && (
                    <button
                      type="button"
                      disabled={busyId === p.id || !adminToken}
                      onClick={() => void handleScheduleToggle(p)}
                      className="text-xs text-slate-300 hover:text-white inline-flex items-center gap-1.5"
                    >
                      <Clock className="w-3.5 h-3.5 text-sky-400" />
                      {p.scheduled_enabled === 1
                        ? `Scheduled (${p.schedule_interval_min}m) — Disable`
                        : 'Enable Hourly Sync'}
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* ---------------- 3. Crystalbet Odds History ---------------- */
export function CrystalbetOddsSection({
  matches,
  adminToken,
  onNotify,
  onRefreshAll,
}: {
  matches: HistMatchRow[];
  adminToken: string;
  onNotify: (msg: string, isError?: boolean) => void;
  onRefreshAll: () => void;
}) {
  const [phase, setPhase] = useState<'all' | 'prematch' | 'live'>('all');
  const [market, setMarket] = useState('all');
  const [rows, setRows] = useState<Array<Record<string, unknown>>>([]);
  const [loading, setLoading] = useState(true);

  // Manual Crystalbet snapshot form
  const [matchId, setMatchId] = useState('');
  const [snapPhase, setSnapPhase] = useState<'prematch' | 'live'>('prematch');
  const [snapType, setSnapType] = useState<'opening' | 'update' | 'closing'>('opening');
  const [snapMarket, setSnapMarket] = useState('1X2');
  const [homeOdds, setHomeOdds] = useState('2.10');
  const [drawOdds, setDrawOdds] = useState('3.40');
  const [awayOdds, setAwayOdds] = useState('3.35');
  const [saving, setSaving] = useState(false);

  const loadOdds = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({ crystalbetOnly: 'true', phase, market });
      const res = await fetch(`/api/historical/odds?${qs.toString()}`);
      if (res.ok) {
        const data = await res.json();
        setRows(data.rows ?? []);
      }
    } finally {
      setLoading(false);
    }
  }, [phase, market]);

  useEffect(() => {
    void loadOdds();
  }, [loadOdds]);

  const handleSaveSnapshot = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await fetch('/api/historical/odds/snapshot', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          matchId,
          bookmakerName: 'Crystalbet',
          oddsPhase: snapPhase,
          snapshotType: snapType,
          marketType: snapMarket,
          homeOdds: Number(homeOdds),
          drawOdds: drawOdds ? Number(drawOdds) : null,
          awayOdds: Number(awayOdds),
          capturedAt: new Date().toISOString(),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not record Crystalbet snapshot');
      onNotify(`Recorded Crystalbet ${snapPhase} ${snapType} snapshot (${data.snapshotsInserted} lines).`);
      void loadOdds();
      onRefreshAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Save failed', true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="font-display font-bold text-xl sm:text-2xl text-white">Crystalbet Odds History</h2>
        <p className="text-xs sm:text-sm text-slate-400 mt-1">
          Dedicated Crystalbet bookmaker ledger separating Opening, Current, and Closing odds across Prematch and LIVE markets.
        </p>
      </div>

      {/* Transparent Compliance & Limitation Disclosure */}
      <div className="rounded-xl border border-amber-500/30 bg-amber-500/8 p-4 flex items-start gap-3 text-xs text-amber-100/90">
        <ShieldAlert className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
        <div>
          <strong>Crystalbet Official Data Notice:</strong> Crystalbet does not publish an open unauthenticated historical odds API. This platform never scrapes or bypasses access controls. Connect an authorized partner feed (<span className="font-mono-num">CRYSTALBET_FEED_URL</span>), import Crystalbet CSV/Excel files in the Data Import Center, or record timestamped snapshots below. Crystalbet records are always isolated from external bookmakers via <span className="font-mono-num">is_crystalbet = 1</span>.
        </div>
      </div>

      {/* Record Crystalbet Snapshot Form */}
      <form onSubmit={handleSaveSnapshot} className={panel + ' space-y-4'}>
        <h3 className="font-display font-semibold text-sm text-white">
          Record Crystalbet Timestamped Snapshot
        </h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <select value={matchId} onChange={(e) => setMatchId(e.target.value)} required className={field}>
            <option value="">Select historical match...</option>
            {matches.slice(0, 120).map((m) => (
              <option key={m.id} value={m.id}>
                {m.match_date} · {m.home_team} vs {m.away_team}
              </option>
            ))}
          </select>
          <select value={snapPhase} onChange={(e) => setSnapPhase(e.target.value as 'prematch' | 'live')} className={field}>
            <option value="prematch">Prematch Odds</option>
            <option value="live">LIVE Odds</option>
          </select>
          <select value={snapType} onChange={(e) => setSnapType(e.target.value as 'opening' | 'update' | 'closing')} className={field}>
            <option value="opening">Opening Line</option>
            <option value="update">Line Movement Update</option>
            <option value="closing">Closing Line</option>
          </select>
          <select value={snapMarket} onChange={(e) => setSnapMarket(e.target.value)} className={field}>
            <option value="1X2">1X2</option>
            <option value="Totals">Totals (O/U)</option>
            <option value="Handicap">Handicap</option>
            <option value="BTTS">BTTS</option>
          </select>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 items-end">
          <label className="text-xs text-slate-400">
            Home / Over (1)
            <input type="number" step="0.01" min="1.01" required value={homeOdds} onChange={(e) => setHomeOdds(e.target.value)} className={field + ' mt-1 font-mono-num'} />
          </label>
          <label className="text-xs text-slate-400">
            Draw (X, optional)
            <input type="number" step="0.01" min="1.01" value={drawOdds} onChange={(e) => setDrawOdds(e.target.value)} className={field + ' mt-1 font-mono-num'} />
          </label>
          <label className="text-xs text-slate-400">
            Away / Under (2)
            <input type="number" step="0.01" min="1.01" required value={awayOdds} onChange={(e) => setAwayOdds(e.target.value)} className={field + ' mt-1 font-mono-num'} />
          </label>
          <button type="submit" disabled={saving || !adminToken || !matchId} className={btnPrimary}>
            <Plus className="w-3.5 h-3.5" /> Save Crystalbet Line
          </button>
        </div>
      </form>

      {/* Filter & Crystalbet Ledger Table */}
      <div className={panel + ' space-y-4'}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            {(['all', 'prematch', 'live'] as const).map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => setPhase(p)}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium capitalize transition-colors ${
                  phase === p ? 'bg-blue-600 text-white' : 'bg-[#0C1426] text-slate-300 hover:text-white'
                }`}
              >
                {p === 'all' ? 'All Phases' : p}
              </button>
            ))}
            <select value={market} onChange={(e) => setMarket(e.target.value)} className={field + ' !w-36'}>
              <option value="all">All Markets</option>
              <option value="1X2">1X2</option>
              <option value="Totals">Totals</option>
              <option value="Handicap">Handicap</option>
              <option value="BTTS">BTTS</option>
            </select>
          </div>
          <span className="text-xs text-slate-400 font-mono-num">{rows.length} Crystalbet records</span>
        </div>

        {loading ? (
          <div className="py-8 text-center text-xs text-slate-400">Loading Crystalbet ledger...</div>
        ) : rows.length === 0 ? (
          <div className="py-8 text-center text-xs text-slate-400">
            No Crystalbet odds stored yet. Import a Crystalbet CSV/Excel file or record a snapshot above.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="py-2.5 pr-3">Fixture</th>
                  <th className="py-2.5 px-2">Phase / Market</th>
                  <th className="py-2.5 px-2 text-right">Opening (1/X/2)</th>
                  <th className="py-2.5 px-2 text-right">Closing / Curr</th>
                  <th className="py-2.5 px-2 text-right">Home Drift</th>
                  <th className="py-2.5 pl-2 text-right">Margin %</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {rows.map((r) => (
                  <tr key={String(r.id)} className="hover:bg-[#0D1629]">
                    <td className="py-3 pr-3">
                      <div className="text-white font-medium">
                        {String(r.home_team)} vs {String(r.away_team)}
                      </div>
                      <div className="text-[11px] text-slate-500">
                        {String(r.league_name)} · {String(r.kickoff_at).slice(0, 10)}
                      </div>
                    </td>
                    <td className="py-3 px-2 text-slate-300 uppercase">
                      {String(r.odds_phase)} · {String(r.market_type)}
                    </td>
                    <td className="py-3 px-2 text-right font-mono-num text-slate-300">
                      {r.opening_home ? Number(r.opening_home).toFixed(2) : '—'} /{' '}
                      {r.opening_draw ? Number(r.opening_draw).toFixed(2) : '—'} /{' '}
                      {r.opening_away ? Number(r.opening_away).toFixed(2) : '—'}
                    </td>
                    <td className="py-3 px-2 text-right font-mono-num text-sky-300 font-semibold">
                      {(r.closing_home ?? r.current_home) ? Number(r.closing_home ?? r.current_home).toFixed(2) : '—'} /{' '}
                      {(r.closing_draw ?? r.current_draw) ? Number(r.closing_draw ?? r.current_draw).toFixed(2) : '—'} /{' '}
                      {(r.closing_away ?? r.current_away) ? Number(r.closing_away ?? r.current_away).toFixed(2) : '—'}
                    </td>
                    <td className="py-3 px-2 text-right font-mono-num text-slate-200">
                      {r.drift_home_pct !== null && r.drift_home_pct !== undefined
                        ? `${Number(r.drift_home_pct) > 0 ? '+' : ''}${Number(r.drift_home_pct).toFixed(1)}%`
                        : '—'}
                    </td>
                    <td className="py-3 pl-2 text-right font-mono-num text-violet-300">
                      {r.margin_pct !== null && r.margin_pct !== undefined ? `${Number(r.margin_pct).toFixed(2)}%` : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

/* ---------------- 4. Historical Match Explorer ---------------- */
export function MatchExplorerSection({
  onSelectForAi,
}: {
  onSelectForAi: (match: HistMatchRow) => void;
}) {
  const [sport, setSport] = useState('all');
  const [league, setLeague] = useState('all');
  const [team, setTeam] = useState('');
  const [bookmaker, setBookmaker] = useState('all');
  const [phase, setPhase] = useState('all');
  const [market, setMarket] = useState('all');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');

  const [matches, setMatches] = useState<HistMatchRow[]>([]);
  const [leagues, setLeagues] = useState<string[]>([]);
  const [bookmakers, setBookmakers] = useState<Array<{ id: string; name: string }>>([]);
  const [loading, setLoading] = useState(true);
  const [selectedDetail, setSelectedDetail] = useState<Record<string, unknown> | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({
        sport,
        league,
        team,
        bookmaker,
        phase,
        market,
        dateFrom,
        dateTo,
      });
      const res = await fetch(`/api/historical/matches?${qs.toString()}`);
      if (res.ok) {
        const data = await res.json();
        setMatches(data.matches ?? []);
        setLeagues(data.facets?.leagues ?? []);
        setBookmakers(data.facets?.bookmakers ?? []);
      }
    } finally {
      setLoading(false);
    }
  }, [sport, league, team, bookmaker, phase, market, dateFrom, dateTo]);

  useEffect(() => {
    void load();
  }, [load]);

  const inspectMatch = async (id: string) => {
    const res = await fetch(`/api/historical/matches/${encodeURIComponent(id)}`);
    if (res.ok) setSelectedDetail(await res.json());
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="font-display font-bold text-xl sm:text-2xl text-white">Historical Match Explorer</h2>
        <p className="text-xs sm:text-sm text-slate-400 mt-1">
          Query stored historical fixtures by sport, league, team, bookmaker, market, Prematch/LIVE phase, and date range.
        </p>
      </div>

      {/* Multi-Facet Filter Bar */}
      <div className={panel + ' grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2.5'}>
        <select value={sport} onChange={(e) => setSport(e.target.value)} className={field}>
          <option value="all">All Sports</option>
          {['football', 'basketball', 'tennis', 'volleyball', 'hockey', 'baseball', 'handball', 'rugby', 'cricket', 'esports', 'other'].map((s) => (
            <option key={s} value={s}>{s}</option>
          ))}
        </select>
        <select value={league} onChange={(e) => setLeague(e.target.value)} className={field}>
          <option value="all">All Leagues</option>
          {leagues.map((l) => <option key={l} value={l}>{l}</option>)}
        </select>
        <input value={team} onChange={(e) => setTeam(e.target.value)} placeholder="Filter team..." className={field} />
        <select value={bookmaker} onChange={(e) => setBookmaker(e.target.value)} className={field}>
          <option value="all">All Books</option>
          {bookmakers.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
        </select>
        <select value={market} onChange={(e) => setMarket(e.target.value)} className={field}>
          <option value="all">All Markets</option>
          <option value="1X2">1X2</option>
          <option value="Totals">Totals</option>
          <option value="Handicap">Handicap</option>
        </select>
        <select value={phase} onChange={(e) => setPhase(e.target.value)} className={field}>
          <option value="all">Prematch + LIVE</option>
          <option value="prematch">Prematch</option>
          <option value="live">LIVE</option>
        </select>
        <input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} className={field} aria-label="From date" />
        <input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} className={field} aria-label="To date" />
      </div>

      <div className={panel}>
        <div className="flex items-center justify-between mb-3">
          <span className="text-xs text-slate-400 font-mono-num">{matches.length} fixtures shown</span>
          <button type="button" onClick={() => void load()} className={btnSecondary}>
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
        </div>

        {loading ? (
          <div className="py-8 text-center text-xs text-slate-400">Querying SQLite archive...</div>
        ) : matches.length === 0 ? (
          <div className="py-10 text-center text-xs text-slate-400">
            No matching historical records. Sync OpenLigaDB or import CSV/Excel matches in the Data Import Center.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="py-2.5 pr-3">Date / League</th>
                  <th className="py-2.5 px-2">Matchup</th>
                  <th className="py-2.5 px-2 text-center">Score (HT)</th>
                  <th className="py-2.5 px-2 text-right text-sky-400">Crystalbet 1X2</th>
                  <th className="py-2.5 px-2 text-right">Benchmark 1X2</th>
                  <th className="py-2.5 px-2">Source</th>
                  <th className="py-2.5 pl-2 text-right">Inspect</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {matches.map((m) => (
                  <tr key={m.id} className="hover:bg-[#0D1629]">
                    <td className="py-2.5 pr-3">
                      <div className="font-mono-num text-slate-200">{m.match_date}</div>
                      <div className="text-[11px] text-slate-500 truncate max-w-[180px]">{m.league_name}</div>
                    </td>
                    <td className="py-2.5 px-2 text-white font-medium">
                      {m.home_team} <span className="text-slate-500">vs</span> {m.away_team}
                    </td>
                    <td className="py-2.5 px-2 text-center font-mono-num text-white font-semibold">
                      {m.home_score !== null && m.away_score !== null ? `${m.home_score}–${m.away_score}` : m.status}
                      {m.ht_home_score !== null && m.ht_away_score !== null && (
                        <span className="text-slate-500 font-normal ml-1">({m.ht_home_score}–{m.ht_away_score})</span>
                      )}
                    </td>
                    <td className="py-2.5 px-2 text-right font-mono-num text-sky-300">
                      {m.cb_home ? `${m.cb_home.toFixed(2)} / ${m.cb_draw?.toFixed(2) ?? '—'} / ${m.cb_away?.toFixed(2) ?? '—'}` : '—'}
                    </td>
                    <td className="py-2.5 px-2 text-right font-mono-num text-slate-300">
                      {m.bench_home ? `${m.bench_home.toFixed(2)} / ${m.bench_draw?.toFixed(2) ?? '—'} / ${m.bench_away?.toFixed(2) ?? '—'}` : '—'}
                    </td>
                    <td className="py-2.5 px-2 text-slate-400">
                      {m.source_type}{m.provider_id ? ` · ${m.provider_id}` : ''}
                    </td>
                    <td className="py-2.5 pl-2 text-right space-x-2 whitespace-nowrap">
                      <button type="button" onClick={() => void inspectMatch(m.id)} className="text-sky-400 hover:text-sky-300 font-medium">
                        Details
                      </button>
                      <button type="button" onClick={() => onSelectForAi(m)} className="text-violet-300 hover:text-violet-200 font-medium">
                        AI
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {selectedDetail && (
        <div className={panel + ' space-y-3'}>
          <div className="flex items-center justify-between">
            <h3 className="font-display font-semibold text-sm text-white">
              Fixture Inspection: {String((selectedDetail.match as Record<string, unknown>).home_team)} vs{' '}
              {String((selectedDetail.match as Record<string, unknown>).away_team)}
            </h3>
            <button type="button" onClick={() => setSelectedDetail(null)} className="text-xs text-slate-400 hover:text-white">
              Close
            </button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
            <div className="p-3 rounded-xl bg-[#0C1426] border border-slate-800">
              <div className="text-slate-400 mb-1">Team Stats Rows</div>
              <div className="font-mono-num text-lg text-white font-bold">
                {(selectedDetail.teamStats as unknown[]).length}
              </div>
            </div>
            <div className="p-3 rounded-xl bg-[#0C1426] border border-slate-800">
              <div className="text-slate-400 mb-1">Player Stats Rows</div>
              <div className="font-mono-num text-lg text-white font-bold">
                {(selectedDetail.playerStats as unknown[]).length}
              </div>
            </div>
            <div className="p-3 rounded-xl bg-[#0C1426] border border-slate-800">
              <div className="text-slate-400 mb-1">Odds Snapshots Stored</div>
              <div className="font-mono-num text-lg text-sky-300 font-bold">
                {(selectedDetail.snapshots as unknown[]).length}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/* ---------------- 5. Odds Movement & Deep Crystalbet Analytics ---------------- */
export function OddsMovementSection({ matches }: { matches: HistMatchRow[] }) {
  const matchesWithSnapshots = useMemo(
    () => matches.filter((m) => m.snapshot_count > 0),
    [matches]
  );
  const [selectedId, setSelectedId] = useState('');
  const [snapshots, setSnapshots] = useState<Array<Record<string, unknown>>>([]);
  const [scope, setScope] = useState<'all' | 'crystalbet' | 'benchmark'>('all');
  const [phase, setPhase] = useState<'all' | 'prematch' | 'live'>('all');
  const [deep, setDeep] = useState<{
    summary: {
      totalMarkets: number;
      matchedFinishedFixtures: number;
      snapshotCount: number;
      crystalbetMarkets: number;
      benchmarkMarkets: number;
      avgCrystalbetMarginPct: number | null;
      avgBenchmarkMarginPct: number | null;
      marketBrier: number | null;
      marketLogLoss: number | null;
      marketAccuracy: number | null;
      avgAbsDriftPct: number | null;
    };
    driftBuckets: Array<{
      bucket: string;
      sampleSize: number;
      observedHomeWinPct: number;
      impliedHomePct: number;
      edgeVsImpliedPct: number;
    }>;
    marketCalibration: Array<{
      bin: string;
      predictedPct: number;
      observedPct: number;
      count: number;
    }>;
    leagueBreakdown: Array<{
      league: string;
      markets: number;
      avgMarginPct: number | null;
      avgAbsDriftPct: number | null;
      marketBrier: number | null;
      modelBrier: number | null;
    }>;
    marketTypeBreakdown: Array<{
      marketType: string;
      oddsPhase: string;
      records: number;
      avgMarginPct: number | null;
    }>;
    disagreementAnalysis: Array<{
      threshold: string;
      sampleSize: number;
      modelHitPct: number;
      marketImpliedPct: number;
      avgBrierDelta: number;
    }>;
    warnings: string[];
  } | null>(null);

  useEffect(() => {
    if (!selectedId && matchesWithSnapshots.length > 0) {
      setSelectedId(matchesWithSnapshots[0].id);
    }
  }, [matchesWithSnapshots, selectedId]);

  useEffect(() => {
    const qs = new URLSearchParams({ scope, phase });
    fetch(`/api/historical/odds/deep-analysis?${qs.toString()}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setDeep(d))
      .catch(() => setDeep(null));
  }, [scope, phase, matches.length]);

  useEffect(() => {
    if (!selectedId) {
      setSnapshots([]);
      return;
    }
    fetch(`/api/historical/odds/snapshots/${encodeURIComponent(selectedId)}`)
      .then((r) => (r.ok ? r.json() : { snapshots: [] }))
      .then((d) => setSnapshots(d.snapshots ?? []))
      .catch(() => setSnapshots([]));
  }, [selectedId]);

  const chartData = useMemo(() => {
    const byTime = new Map<string, Record<string, string | number>>();
    for (const s of snapshots) {
      if (String(s.selection) !== 'home') continue;
      const t = String(s.captured_at).slice(0, 16).replace('T', ' ');
      const entry = byTime.get(t) ?? { time: t };
      if (Number(s.is_crystalbet) === 1) {
        entry.crystalbet = Number(s.odds);
      } else {
        entry.benchmark = Number(s.odds);
      }
      byTime.set(t, entry);
    }
    return Array.from(byTime.values());
  }, [snapshots]);

  const sum = deep?.summary;

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="font-display font-bold text-xl sm:text-2xl text-white">
            Crystalbet Odds Movement &amp; Market Efficiency
          </h2>
          <p className="text-xs sm:text-sm text-slate-400 mt-1">
            De-vigged implied probability calibration, opening-to-closing drift correlation with actual results, overround margins, and model-vs-market disagreement.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <select value={scope} onChange={(e) => setScope(e.target.value as 'all' | 'crystalbet' | 'benchmark')} className={field + ' !w-36'}>
            <option value="all">All Books</option>
            <option value="crystalbet">Crystalbet Only</option>
            <option value="benchmark">Benchmarks</option>
          </select>
          <select value={phase} onChange={(e) => setPhase(e.target.value as 'all' | 'prematch' | 'live')} className={field + ' !w-32'}>
            <option value="all">All Phases</option>
            <option value="prematch">Prematch</option>
            <option value="live">LIVE</option>
          </select>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
        <div className={panel}>
          <div className="text-xs text-slate-400">Crystalbet Margin</div>
          <div className="font-mono-num text-2xl font-bold text-sky-300 mt-1.5">
            {sum?.avgCrystalbetMarginPct != null ? `${sum.avgCrystalbetMarginPct}%` : '—'}
          </div>
          <div className="text-[11px] text-slate-500">{sum?.crystalbetMarkets ?? 0} markets</div>
        </div>
        <div className={panel}>
          <div className="text-xs text-slate-400">Benchmark Margin</div>
          <div className="font-mono-num text-2xl font-bold text-white mt-1.5">
            {sum?.avgBenchmarkMarginPct != null ? `${sum.avgBenchmarkMarginPct}%` : '—'}
          </div>
          <div className="text-[11px] text-slate-500">{sum?.benchmarkMarkets ?? 0} markets</div>
        </div>
        <div className={panel}>
          <div className="text-xs text-slate-400">Market Brier (Fair)</div>
          <div className="font-mono-num text-2xl font-bold text-emerald-300 mt-1.5">
            {sum?.marketBrier != null ? sum.marketBrier.toFixed(4) : '—'}
          </div>
          <div className="text-[11px] text-slate-500">
            LL {sum?.marketLogLoss != null ? sum.marketLogLoss.toFixed(3) : '—'}
          </div>
        </div>
        <div className={panel}>
          <div className="text-xs text-slate-400">Avg. |Line Drift|</div>
          <div className="font-mono-num text-2xl font-bold text-violet-300 mt-1.5">
            {sum?.avgAbsDriftPct != null ? `${sum.avgAbsDriftPct}%` : '—'}
          </div>
          <div className="text-[11px] text-slate-500">Opening → Closing</div>
        </div>
        <div className={panel}>
          <div className="text-xs text-slate-400">Snapshots Stored</div>
          <div className="font-mono-num text-2xl font-bold text-white mt-1.5">{sum?.snapshotCount ?? 0}</div>
          <div className="text-[11px] text-slate-500">{sum?.matchedFinishedFixtures ?? 0} graded</div>
        </div>
      </div>

      {deep && deep.warnings.length > 0 && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/8 p-3.5 text-xs text-amber-100/90 space-y-1">
          {deep.warnings.map((w, i) => (
            <div key={i} className="flex items-start gap-2">
              <AlertCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <span>{w}</span>
            </div>
          ))}
        </div>
      )}

      {/* Single Match Line Movement Timeline */}
      <div className={panel + ' space-y-4'}>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <h3 className="font-display font-semibold text-sm text-white">Home Line Movement Timeline</h3>
          <select value={selectedId} onChange={(e) => setSelectedId(e.target.value)} className={field + ' sm:!w-80'}>
            <option value="">Select match with odds snapshots...</option>
            {matchesWithSnapshots.map((m) => (
              <option key={m.id} value={m.id}>
                {m.match_date} · {m.home_team} vs {m.away_team} ({m.snapshot_count} snaps)
              </option>
            ))}
          </select>
        </div>

        {chartData.length === 0 ? (
          <div className="py-8 text-center text-xs text-slate-400">
            No odds snapshots recorded yet for this match. Import Crystalbet or bookmaker odds CSV/Excel files to visualize movement trajectories.
          </div>
        ) : (
          <div className="h-64 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={chartData} margin={{ top: 10, right: 16, left: -10, bottom: 5 }}>
                <CartesianGrid stroke="rgba(148,163,184,0.1)" strokeDasharray="3 3" />
                <XAxis dataKey="time" stroke="#94A3B8" fontSize={11} tickLine={false} axisLine={false} />
                <YAxis stroke="#94A3B8" fontSize={11} domain={['auto', 'auto']} tickLine={false} axisLine={false} />
                <Tooltip contentStyle={tooltipStyle} />
                <Legend wrapperStyle={{ fontSize: '12px' }} />
                <Line type="monotone" dataKey="crystalbet" name="Crystalbet Home" stroke="#38BDF8" strokeWidth={2.5} dot={{ r: 3 }} connectNulls />
                <Line type="monotone" dataKey="benchmark" name="Benchmark Home" stroke="#8B5CF6" strokeWidth={2} strokeDasharray="4 4" dot={{ r: 3 }} connectNulls />
              </LineChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>

      {/* Drift Correlation & Disagreement Tables */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className={panel + ' space-y-3'}>
          <h3 className="font-display font-semibold text-sm text-white">
            Opening → Closing Drift vs Actual Home Win %
          </h3>
          {!deep || deep.driftBuckets.length === 0 ? (
            <p className="text-xs text-slate-400 py-6">Insufficient finished matches with opening &amp; closing odds.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="py-2 pr-2">Movement Bucket</th>
                    <th className="py-2 px-2 text-right">n</th>
                    <th className="py-2 px-2 text-right">Implied %</th>
                    <th className="py-2 px-2 text-right">Actual %</th>
                    <th className="py-2 pl-2 text-right">Diff</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {deep.driftBuckets.map((d) => (
                    <tr key={d.bucket}>
                      <td className="py-2 pr-2 text-slate-200">{d.bucket}</td>
                      <td className="py-2 px-2 text-right font-mono-num text-slate-400">{d.sampleSize}</td>
                      <td className="py-2 px-2 text-right font-mono-num text-slate-300">{d.impliedHomePct}%</td>
                      <td className="py-2 px-2 text-right font-mono-num text-sky-300 font-semibold">{d.observedHomeWinPct}%</td>
                      <td className={`py-2 pl-2 text-right font-mono-num ${d.edgeVsImpliedPct >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>
                        {d.edgeVsImpliedPct > 0 ? '+' : ''}{d.edgeVsImpliedPct}%
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className={panel + ' space-y-3'}>
          <h3 className="font-display font-semibold text-sm text-white">
            Model vs Market Disagreement Audit
          </h3>
          {!deep || deep.disagreementAnalysis.length === 0 ? (
            <p className="text-xs text-slate-400 py-6">
              Need finished matches with both stored odds and chronological model history.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="py-2 pr-2">Edge Threshold</th>
                    <th className="py-2 px-2 text-right">n</th>
                    <th className="py-2 px-2 text-right">Market %</th>
                    <th className="py-2 px-2 text-right">Actual Hit %</th>
                    <th className="py-2 pl-2 text-right">Brier Δ</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {deep.disagreementAnalysis.map((d) => (
                    <tr key={d.threshold}>
                      <td className="py-2 pr-2 text-slate-200">{d.threshold}</td>
                      <td className="py-2 px-2 text-right font-mono-num text-slate-400">{d.sampleSize}</td>
                      <td className="py-2 px-2 text-right font-mono-num text-slate-300">{d.marketImpliedPct}%</td>
                      <td className="py-2 px-2 text-right font-mono-num text-sky-300 font-semibold">{d.modelHitPct}%</td>
                      <td className={`py-2 pl-2 text-right font-mono-num ${d.avgBrierDelta >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>
                        {d.avgBrierDelta > 0 ? '+' : ''}{d.avgBrierDelta.toFixed(4)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="text-[11px] text-slate-500 mt-2">
                Positive Brier Δ means the statistical model was better calibrated than the de-vigged market probability on those fixtures.
              </p>
            </div>
          )}
        </div>
      </div>

      {/* League & Market-Type Margin Breakdown */}
      {deep && (deep.leagueBreakdown.length > 0 || deep.marketCalibration.length > 0) && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className={panel + ' space-y-3'}>
            <h3 className="font-display font-semibold text-sm text-white">League Efficiency &amp; Margins</h3>
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="py-2 pr-2">League</th>
                    <th className="py-2 px-2 text-right">Markets</th>
                    <th className="py-2 px-2 text-right">Margin</th>
                    <th className="py-2 px-2 text-right">Mkt Brier</th>
                    <th className="py-2 pl-2 text-right">Model Brier</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {deep.leagueBreakdown.slice(0, 12).map((l) => (
                    <tr key={l.league}>
                      <td className="py-2 pr-2 text-white font-medium">{l.league}</td>
                      <td className="py-2 px-2 text-right font-mono-num text-slate-400">{l.markets}</td>
                      <td className="py-2 px-2 text-right font-mono-num text-violet-300">{l.avgMarginPct != null ? `${l.avgMarginPct}%` : '—'}</td>
                      <td className="py-2 px-2 text-right font-mono-num text-slate-200">{l.marketBrier != null ? l.marketBrier.toFixed(4) : '—'}</td>
                      <td className="py-2 pl-2 text-right font-mono-num text-sky-300">{l.modelBrier != null ? l.modelBrier.toFixed(4) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className={panel + ' space-y-3'}>
            <h3 className="font-display font-semibold text-sm text-white">Market Implied Probability Calibration</h3>
            {deep.marketCalibration.length === 0 ? (
              <p className="text-xs text-slate-400 py-6">No graded 1X2 markets for calibration.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="text-slate-400 border-b border-slate-800">
                    <tr>
                      <th className="py-2 pr-2">Prob. Bin</th>
                      <th className="py-2 px-2 text-right">n</th>
                      <th className="py-2 px-2 text-right">De-Vigged %</th>
                      <th className="py-2 pl-2 text-right">Observed %</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {deep.marketCalibration.map((c) => (
                      <tr key={c.bin}>
                        <td className="py-2 pr-2 font-mono-num text-slate-200">{c.bin}</td>
                        <td className="py-2 px-2 text-right font-mono-num text-slate-400">{c.count}</td>
                        <td className="py-2 px-2 text-right font-mono-num text-slate-300">{c.predictedPct}%</td>
                        <td className="py-2 pl-2 text-right font-mono-num text-sky-300 font-semibold">{c.observedPct}%</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/* ---------------- 10. Data Import Center (CSV + Excel .xlsx) ---------------- */
export function DataImportCenterSection({
  adminToken,
  onNotify,
  onRefreshAll,
}: {
  adminToken: string;
  onNotify: (msg: string, isError?: boolean) => void;
  onRefreshAll: () => void;
}) {
  const [targetType, setTargetType] = useState<string>('historical_matches');
  const [filename, setFilename] = useState('historical_upload.csv');
  const [csvText, setCsvText] = useState('');
  const [excelBase64, setExcelBase64] = useState<string | null>(null);
  const [preview, setPreview] = useState<{
    format: string;
    headers: string[];
    totalRows: number;
    suggestedMapping: Record<string, string>;
    requiredFields: string[];
    optionalFields: string[];
    sampleRows: Array<Record<string, string>>;
    estimatedValid: number;
    estimatedDuplicates: number;
    estimatedInvalid: number;
    sampleErrors: string[];
  } | null>(null);
  const [columnMapping, setColumnMapping] = useState<Record<string, string>>({});
  const [jobs, setJobs] = useState<Array<Record<string, unknown>>>([]);
  const [busy, setBusy] = useState(false);

  const loadJobs = useCallback(async () => {
    const res = await fetch('/api/historical/import/jobs');
    if (res.ok) setJobs(await res.json());
  }, []);

  useEffect(() => {
    void loadJobs();
  }, [loadJobs]);

  const handleFileChange = async (file: File | undefined) => {
    if (!file) return;
    setFilename(file.name);
    setPreview(null);
    if (file.name.toLowerCase().endsWith('.xlsx')) {
      const buf = await file.arrayBuffer();
      let binary = '';
      const bytes = new Uint8Array(buf);
      for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
      setExcelBase64(btoa(binary));
      setCsvText('');
    } else {
      setExcelBase64(null);
      setCsvText(await file.text());
    }
  };

  const handlePreview = async () => {
    setBusy(true);
    try {
      const res = await fetch('/api/historical/import/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetType,
          csv: excelBase64 ? undefined : csvText,
          excelBase64: excelBase64 ?? undefined,
          columnMapping: Object.keys(columnMapping).length ? columnMapping : undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Preview failed');
      setPreview(data);
      setColumnMapping(data.suggestedMapping ?? {});
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Preview failed', true);
    } finally {
      setBusy(false);
    }
  };

  const handleExecute = async () => {
    setBusy(true);
    try {
      const res = await fetch('/api/historical/import/execute', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          targetType,
          filename,
          csv: excelBase64 ? undefined : csvText,
          excelBase64: excelBase64 ?? undefined,
          columnMapping,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Import failed');
      onNotify(
        `Import ${data.status}: ${data.rowsImported} imported, ${data.rowsUpdated} updated, ${data.rowsSkipped} skipped (${data.durationMs}ms).`
      );
      setPreview(null);
      setCsvText('');
      setExcelBase64(null);
      void loadJobs();
      onRefreshAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Import failed', true);
    } finally {
      setBusy(false);
    }
  };

  const templateHint =
    targetType === 'crystalbet_odds'
      ? 'sport,home_team,away_team,kickoff_at,odds_phase,snapshot_type,market_type,home_odds,draw_odds,away_odds,captured_at'
      : targetType === 'historical_odds'
      ? 'sport,home_team,away_team,kickoff_at,bookmaker,odds_phase,snapshot_type,market_type,home_odds,draw_odds,away_odds,captured_at'
      : targetType === 'historical_team_statistics'
      ? 'sport,home_team,away_team,kickoff_at,team_side,possession,shots,shots_on_target,expected_goals,corners'
      : targetType === 'historical_player_statistics'
      ? 'sport,home_team,away_team,kickoff_at,team_side,player_name,position,minutes_played,goals_or_points,assists,rating,absence_status'
      : 'sport,league,season,kickoff_at,home_team,away_team,status,home_score,away_score,ht_home_score,ht_away_score';

  return (
    <div className="space-y-6">
      <div>
        <h2 className="font-display font-bold text-xl sm:text-2xl text-white">Data Import Center</h2>
        <p className="text-xs sm:text-sm text-slate-400 mt-1">
          Upload CSV or Excel (.xlsx) files with automatic column mapping, duplicate detection, row validation preview, and full job history.
        </p>
      </div>

      <div className={panel + ' space-y-4'}>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <label className="text-xs text-slate-400">
            Target Dataset
            <select
              value={targetType}
              onChange={(e) => {
                setTargetType(e.target.value);
                setPreview(null);
                setColumnMapping({});
              }}
              className={field + ' mt-1'}
            >
              <option value="historical_matches">Historical Matches & Results</option>
              <option value="crystalbet_odds">Crystalbet Odds (Dedicated)</option>
              <option value="historical_odds">Other Bookmaker Odds</option>
              <option value="historical_team_statistics">Historical Team Statistics</option>
              <option value="historical_player_statistics">Historical Player Statistics</option>
            </select>
          </label>

          <label className="text-xs text-slate-400">
            Upload CSV or Excel (.xlsx)
            <input
              type="file"
              accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              onChange={(e) => void handleFileChange(e.target.files?.[0])}
              className={field + ' mt-1 py-1.5'}
            />
          </label>

          <label className="text-xs text-slate-400">
            Source Filename
            <input value={filename} onChange={(e) => setFilename(e.target.value)} className={field + ' mt-1'} />
          </label>
        </div>

        <div className="text-[11px] text-slate-400">
          Recommended headers:{' '}
          <span className="font-mono-num text-sky-300 break-all">{templateHint}</span>
        </div>

        {excelBase64 ? (
          <div className="p-3 rounded-lg bg-blue-600/10 border border-blue-500/30 text-xs text-sky-200 flex items-center gap-2">
            <FileSpreadsheet className="w-4 h-4 shrink-0" />
            Excel workbook loaded ({filename}). Click &ldquo;Validate &amp; Preview&rdquo; to inspect sheets and column mappings.
          </div>
        ) : (
          <textarea
            value={csvText}
            onChange={(e) => setCsvText(e.target.value)}
            rows={5}
            placeholder={`${templateHint}\n...`}
            className="w-full rounded-xl bg-[#070D19] border border-slate-700/80 p-3 font-mono-num text-xs text-slate-100 placeholder:text-slate-600 focus:outline-none focus:border-sky-500"
          />
        )}

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            disabled={busy || (!csvText.trim() && !excelBase64)}
            onClick={() => void handlePreview()}
            className={btnSecondary}
          >
            <Database className="w-3.5 h-3.5" /> Validate &amp; Preview
          </button>
          <button
            type="button"
            disabled={busy || !preview || !adminToken}
            onClick={() => void handleExecute()}
            className={btnPrimary}
          >
            <Upload className="w-3.5 h-3.5" /> Execute Verified Import
          </button>
        </div>
      </div>

      {/* Column Mapping & Validation Preview */}
      {preview && (
        <div className={panel + ' space-y-5'}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="font-display font-semibold text-sm text-white">
              Import Preview ({preview.format.toUpperCase()} · {preview.totalRows} rows)
            </h3>
            <div className="flex items-center gap-4 text-xs font-mono-num">
              <span className="text-emerald-300">{preview.estimatedValid} valid</span>
              <span className="text-amber-300">{preview.estimatedDuplicates} duplicates</span>
              <span className="text-rose-300">{preview.estimatedInvalid} invalid</span>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
            {[...preview.requiredFields, ...preview.optionalFields].map((f) => {
              const isReq = preview.requiredFields.includes(f);
              return (
                <label key={f} className="text-[11px] text-slate-400">
                  {f} {isReq && <span className="text-rose-400">*</span>}
                  <select
                    value={columnMapping[f] ?? ''}
                    onChange={(e) =>
                      setColumnMapping((prev) => ({ ...prev, [f]: e.target.value }))
                    }
                    className={field + ' mt-1'}
                  >
                    <option value="">(unmapped)</option>
                    {preview.headers.map((h) => (
                      <option key={h} value={h}>{h}</option>
                    ))}
                  </select>
                </label>
              );
            })}
          </div>

          {preview.sampleErrors.length > 0 && (
            <div className="p-3 rounded-lg bg-rose-500/10 border border-rose-500/30 text-xs text-rose-200 space-y-1">
              {preview.sampleErrors.map((e, i) => <div key={i}>{e}</div>)}
            </div>
          )}
        </div>
      )}

      {/* Import Job Reports */}
      <div className={panel}>
        <h3 className="font-display font-semibold text-sm text-white mb-4">Recent Import & Sync Reports</h3>
        {jobs.length === 0 ? (
          <p className="text-xs text-slate-400 py-4">No import jobs recorded yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="py-2 pr-3">Time</th>
                  <th className="py-2 px-2">Type / Target</th>
                  <th className="py-2 px-2">Source</th>
                  <th className="py-2 px-2 text-right">Imported</th>
                  <th className="py-2 px-2 text-right">Updated</th>
                  <th className="py-2 px-2 text-right">Skipped</th>
                  <th className="py-2 pl-2 text-right">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {jobs.map((j) => (
                  <tr key={String(j.id)}>
                    <td className="py-2.5 pr-3 font-mono-num text-slate-400">
                      {new Date(String(j.created_at)).toLocaleString()}
                    </td>
                    <td className="py-2.5 px-2 text-slate-200">
                      {String(j.job_type)} · {String(j.target_table)}
                    </td>
                    <td className="py-2.5 px-2 text-white truncate max-w-[180px]">{String(j.source_label)}</td>
                    <td className="py-2.5 px-2 text-right font-mono-num text-emerald-300">{Number(j.rows_imported)}</td>
                    <td className="py-2.5 px-2 text-right font-mono-num text-sky-300">{Number(j.rows_updated)}</td>
                    <td className="py-2.5 px-2 text-right font-mono-num text-slate-400">{Number(j.rows_skipped)}</td>
                    <td className="py-2.5 pl-2 text-right capitalize text-slate-200">{String(j.status)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
