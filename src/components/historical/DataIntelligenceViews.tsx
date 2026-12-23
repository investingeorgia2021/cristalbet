import { Fragment, useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Database,
  Lock,
  Play,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  TrendingUp,
} from 'lucide-react';

interface ProviderStatus {
  id: string;
  name: string;
  category: string;
  sports: string[];
  requiresKey: boolean;
  envVar: string | null;
  tier: string;
  healthStatus: string;
  configured: boolean;
  lastCheckAt: string | null;
  lastSyncAt: string | null;
  lastSuccessAt: string | null;
  hasError: boolean;
  recordsSynced: number;
  scheduledEnabled: boolean;
  scheduleIntervalMin: number;
  coverageSummary: string;
}

interface CheckpointRow {
  providerId: string;
  scopeKey: string;
  cursorValue: string | null;
  lastEventTime: string | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  consecutiveFailures: number;
  nextRetryAt: string | null;
  isLocked: boolean;
  lastStatus: string;
}

interface ReadinessRow {
  sportId: string;
  marketType: string;
  status: 'READY' | 'LIMITED' | 'NOT_READY';
  readinessScore: number;
  metrics: {
    totalMatches: number;
    finishedMatches: number;
    matchesWithOdds: number;
    oddsCoveragePct: number;
    verifiedClosingPct: number;
    qualityScore: number;
    freshnessDays: number | null;
    validationSampleSize: number;
    settledPredictions: number;
    activeCalibrator: boolean;
    calibratorEceAfter: number | null;
    avgBrierScore: number | null;
  };
  blockers: string[];
  warnings: string[];
}

interface SnapshotRow {
  id: string;
  matchId: string | null;
  sportId: string;
  homeTeam: string;
  awayTeam: string;
  marketType: string;
  modelVersionTag: string | null;
  calibrationVersionId: string | null;
  calibrationStatus: string;
  snapshotHash: string;
  predictedAt: string;
}

interface BookmakerReliability {
  bookmakerId: string;
  bookmakerName: string;
  isCrystalbet: boolean;
  totalQuotes: number;
  completePct: number;
  freshPct: number;
  verifiedPct: number;
  outlierRatePct: number;
  avgMarginPct: number | null;
  reliabilityScore: number;
}

interface ErrorLogRow {
  id: string;
  providerId: string;
  operation: string;
  errorKind: string;
  httpStatus: number | null;
  message: string;
  retryCount: number;
  createdAt: string;
}

interface DashboardPayload {
  generatedAt: string;
  providers: ProviderStatus[];
  checkpoints: CheckpointRow[];
  coverage: {
    totalMatches: number;
    finishedMatches: number;
    withOddsPct: number;
    withCrystalbetOddsPct: number;
    withOpeningAndClosingPct: number;
    withTeamStatsPct: number;
    withPlayerStatsPct: number;
    freshnessDays: number | null;
    dateRange: { earliest: string | null; latest: string | null };
    bySport: Array<{
      sportId: string;
      total: number;
      finished: number;
      withOdds: number;
      withCrystalbet: number;
      earliest: string | null;
      latest: string | null;
      modelReady: boolean;
    }>;
  };
  oddsSummary: {
    totalMarketsAnalyzed: number;
    totalQuotesAnalyzed: number;
    completeQuotes: number;
    incompleteQuotes: number;
    staleQuotes: number;
    outlierQuotes: number;
    crystalbetQuotes: number;
    benchmarkQuotes: number;
    avgOverroundPct: number | null;
    withVerifiedOpenClosePct: number;
    bookmakerReliability: BookmakerReliability[];
  };
  qualityIntelligence: {
    overallScore: number;
    qualityTier: string;
    dimensions: {
      completeness: number;
      freshness: number;
      sourceReliability: number;
      consistency: number;
      duplicateDetection: number;
      outlierDetection: number;
      crossProviderAgreement: number;
    };
    issues: Array<{ code: string; severity: string; count: number; message: string }>;
  };
  quarantine: {
    active: number;
    critical: number;
    resolved: number;
  };
  missingData: {
    missingOddsMatches: number;
    missingCrystalbetMatches: number;
    missingScoresFinished: number;
    missingTeamStatsPct: number;
    missingPlayerStatsPct: number;
    incompleteOddsQuotes: number;
    staleOddsQuotes: number;
  };
  modelReadiness: ReadinessRow[];
  snapshots: {
    totalImmutable: number;
    recent: SnapshotRow[];
  };
  errorCount24h: number;
}

function formatTs(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().replace('T', ' ').slice(0, 16) + 'Z';
}

function healthTone(status: string): string {
  if (status === 'healthy' || status === 'READY' || status === 'completed') {
    return 'text-emerald-300 border-emerald-500/35 bg-emerald-500/10';
  }
  if (status === 'degraded' || status === 'LIMITED' || status === 'running' || status === 'partial') {
    return 'text-amber-300 border-amber-500/35 bg-amber-500/10';
  }
  if (status === 'error' || status === 'failed' || status === 'NOT_READY') {
    return 'text-rose-300 border-rose-500/35 bg-rose-500/10';
  }
  return 'text-slate-300 border-slate-700 bg-slate-800/40';
}

export function DataIntelligenceSection({
  adminToken,
  onNotify,
}: {
  adminToken: string;
  onNotify: (text: string, isError?: boolean) => void;
}) {
  const [data, setData] = useState<DashboardPayload | null>(null);
  const [errorLogs, setErrorLogs] = useState<ErrorLogRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<'pipeline' | 'quarantine' | null>(null);
  const [expandedSnapId, setExpandedSnapId] = useState<string | null>(null);

  const loadDashboard = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/data-intel/dashboard');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = (await res.json()) as DashboardPayload;
      setData(payload);

      if (adminToken) {
        const errRes = await fetch('/api/data-intel/errors?limit=25', {
          headers: { Authorization: `Bearer ${adminToken}` },
        });
        if (errRes.ok) {
          const eJson = (await errRes.json()) as { errors?: ErrorLogRow[] };
          setErrorLogs(eJson.errors ?? []);
        }
      } else {
        setErrorLogs([]);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to load Data Intelligence dashboard', true);
    } finally {
      setLoading(false);
    }
  }, [adminToken, onNotify]);

  useEffect(() => {
    void loadDashboard();
  }, [loadDashboard]);

  const handleRunPipeline = async () => {
    if (!adminToken) {
      onNotify('Unlock admin write access to run the automated pipeline cycle.', true);
      return;
    }
    setBusy('pipeline');
    try {
      const res = await fetch('/api/data-intel/pipeline/run', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ forceSync: false }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Pipeline cycle failed');
      onNotify(
        `Pipeline completed in ${json.durationMs}ms · ${json.providersAttempted} provider(s) synced · ${json.quarantine?.newlyQuarantined ?? 0} newly quarantined · Quality ${json.qualityScore}/100.`
      );
      await loadDashboard();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Pipeline cycle failed', true);
    } finally {
      setBusy(null);
    }
  };

  const handleAutoQuarantine = async () => {
    if (!adminToken) {
      onNotify('Unlock admin write access to run auto-quarantine.', true);
      return;
    }
    setBusy('quarantine');
    try {
      const res = await fetch('/api/data-intel/quarantine/auto', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ maxOddsAgeHours: 72 }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Auto-quarantine failed');
      onNotify(
        `Auto-quarantine finished: ${json.newlyQuarantined} newly flagged (${json.invalidOddsQuarantined} invalid odds, ${json.outlierOddsQuarantined} outliers, ${json.scoreConflictQuarantined} score conflicts). Total active: ${json.totalQuarantined}.`
      );
      await loadDashboard();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Auto-quarantine failed', true);
    } finally {
      setBusy(null);
    }
  };

  if (loading && !data) {
    return (
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-8 text-center text-sm text-slate-400">
        Loading Data Intelligence &amp; Pipeline telemetry from SQLite...
      </div>
    );
  }

  if (!data) {
    return (
      <div className="rounded-2xl bg-[#080E1C] border border-rose-500/35 p-6 text-sm text-rose-200">
        Unable to load Data Intelligence dashboard. Check server connection and retry.
      </div>
    );
  }

  const dims = data.qualityIntelligence.dimensions;
  const dimensionItems: Array<[string, number]> = [
    ['Completeness', dims.completeness],
    ['Freshness', dims.freshness],
    ['Source Reliability', dims.sourceReliability],
    ['Consistency', dims.consistency],
    ['Duplicate Defense', dims.duplicateDetection],
    ['Outlier Defense', dims.outlierDetection],
    ['Cross-Provider Agreement', dims.crossProviderAgreement],
  ];

  return (
    <div className="space-y-6">
      {/* Header & Controls */}
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 flex flex-col xl:flex-row xl:items-center justify-between gap-4">
        <div>
          <h2 className="font-display font-bold text-lg text-white flex items-center gap-2">
            <Database className="w-5 h-5 text-sky-400" />
            Data Intelligence &amp; Automated Pipeline
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Real-time SQLite telemetry · Verified official adapters only · Zero scraping or synthetic metrics · Immutable SHA-256 snapshots.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void loadDashboard()}
            disabled={loading}
            className="h-9 px-3 rounded-lg bg-[#0E1830] hover:bg-slate-800 border border-slate-700 text-xs font-medium text-slate-200 inline-flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          <button
            type="button"
            onClick={() => void handleAutoQuarantine()}
            disabled={busy !== null || !adminToken}
            title={!adminToken ? 'Unlock admin access first' : undefined}
            className="h-9 px-3 rounded-lg bg-amber-600/20 hover:bg-amber-600/30 disabled:opacity-45 border border-amber-500/40 text-xs font-semibold text-amber-200 inline-flex items-center gap-1.5"
          >
            <ShieldAlert className="w-3.5 h-3.5" />
            {busy === 'quarantine' ? 'Scanning...' : 'Auto-Quarantine'}
          </button>
          <button
            type="button"
            onClick={() => void handleRunPipeline()}
            disabled={busy !== null || !adminToken}
            title={!adminToken ? 'Unlock admin access first' : undefined}
            className="h-9 px-3.5 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-45 text-xs font-semibold text-white inline-flex items-center gap-1.5"
          >
            <Play className="w-3.5 h-3.5" />
            {busy === 'pipeline' ? 'Running Cycle...' : 'Run Pipeline Cycle'}
          </button>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 xl:grid-cols-6 gap-3">
        <div className="rounded-xl bg-[#080E1C] border border-slate-800/90 p-3.5">
          <div className="text-[11px] text-slate-400">Data Quality Score</div>
          <div className="text-xl font-bold text-white mt-1">
            {data.qualityIntelligence.overallScore}
            <span className="text-xs font-normal text-slate-400"> / 100</span>
          </div>
          <div className="text-[11px] text-sky-300 mt-0.5">{data.qualityIntelligence.qualityTier}</div>
        </div>
        <div className="rounded-xl bg-[#080E1C] border border-slate-800/90 p-3.5">
          <div className="text-[11px] text-slate-400">Verified Matches</div>
          <div className="text-xl font-bold text-white mt-1">{data.coverage.totalMatches}</div>
          <div className="text-[11px] text-slate-400 mt-0.5">{data.coverage.finishedMatches} finished</div>
        </div>
        <div className="rounded-xl bg-[#080E1C] border border-slate-800/90 p-3.5">
          <div className="text-[11px] text-slate-400">Odds Coverage</div>
          <div className="text-xl font-bold text-white mt-1">{data.coverage.withOddsPct}%</div>
          <div className="text-[11px] text-slate-400 mt-0.5">
            Crystalbet: {data.coverage.withCrystalbetOddsPct}%
          </div>
        </div>
        <div className="rounded-xl bg-[#080E1C] border border-slate-800/90 p-3.5">
          <div className="text-[11px] text-slate-400">Data Freshness</div>
          <div className="text-xl font-bold text-white mt-1">
            {data.coverage.freshnessDays !== null ? `${data.coverage.freshnessDays}d` : '—'}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">
            Latest: {data.coverage.dateRange.latest || 'none'}
          </div>
        </div>
        <div className="rounded-xl bg-[#080E1C] border border-slate-800/90 p-3.5">
          <div className="text-[11px] text-slate-400">Active Quarantine</div>
          <div className="text-xl font-bold text-amber-300 mt-1">{data.quarantine.active}</div>
          <div className="text-[11px] text-slate-400 mt-0.5">
            {data.quarantine.critical} critical · {data.quarantine.resolved} resolved
          </div>
        </div>
        <div className="rounded-xl bg-[#080E1C] border border-slate-800/90 p-3.5">
          <div className="text-[11px] text-slate-400">Immutable Snapshots</div>
          <div className="text-xl font-bold text-emerald-300 mt-1">{data.snapshots.totalImmutable}</div>
          <div className="text-[11px] text-slate-400 mt-0.5">
            Errors (24h): {data.errorCount24h}
          </div>
        </div>
      </div>

      {/* Model Readiness Matrix */}
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5">
        <div className="flex items-center justify-between gap-2 mb-3">
          <h3 className="text-sm font-semibold text-white flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-sky-400" />
            Model Data Readiness by Sport &amp; Market
          </h3>
          <span className="text-[11px] text-slate-400">
            NOT_READY automatically blocks VALUE picks in Bet Selection Engine
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400">
                <th className="py-2 pr-3 font-medium">Sport</th>
                <th className="py-2 pr-3 font-medium">Market</th>
                <th className="py-2 pr-3 font-medium">Status</th>
                <th className="py-2 pr-3 font-medium">Score</th>
                <th className="py-2 pr-3 font-medium">Finished</th>
                <th className="py-2 pr-3 font-medium">Odds Cov.</th>
                <th className="py-2 pr-3 font-medium">Calibrator</th>
                <th className="py-2 pr-3 font-medium">Val Sample</th>
                <th className="py-2 font-medium">Blockers / Warnings</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {data.modelReadiness.map((r) => (
                <tr key={`${r.sportId}-${r.marketType}`} className="text-slate-200">
                  <td className="py-2.5 pr-3 capitalize font-medium">{r.sportId}</td>
                  <td className="py-2.5 pr-3 font-mono text-[11px]">{r.marketType}</td>
                  <td className="py-2.5 pr-3">
                    <span className={`px-2 py-0.5 rounded border text-[11px] font-semibold ${healthTone(r.status)}`}>
                      {r.status}
                    </span>
                  </td>
                  <td className="py-2.5 pr-3 font-mono">{r.readinessScore}</td>
                  <td className="py-2.5 pr-3 font-mono">{r.metrics.finishedMatches}</td>
                  <td className="py-2.5 pr-3 font-mono">
                    {r.metrics.oddsCoveragePct}% ({r.metrics.matchesWithOdds})
                  </td>
                  <td className="py-2.5 pr-3">
                    {r.metrics.activeCalibrator ? (
                      <span className="text-emerald-300">
                        Active{r.metrics.calibratorEceAfter !== null ? ` (ECE ${r.metrics.calibratorEceAfter.toFixed(3)})` : ''}
                      </span>
                    ) : (
                      <span className="text-slate-400">None</span>
                    )}
                  </td>
                  <td className="py-2.5 pr-3 font-mono">{r.metrics.validationSampleSize}</td>
                  <td className="py-2.5 text-[11px] text-slate-400 max-w-md">
                    {r.blockers.length > 0 ? (
                      <span className="text-rose-300">{r.blockers[0]}</span>
                    ) : r.warnings.length > 0 ? (
                      <span className="text-amber-200/90">{r.warnings[0]}</span>
                    ) : (
                      <span className="text-emerald-300 inline-flex items-center gap-1">
                        <CheckCircle2 className="w-3.5 h-3.5" /> Ready for live selection
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* 2-Column: 7-Dimension Quality Intelligence & Missing Data Indicators */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5">
          <h3 className="text-sm font-semibold text-white flex items-center gap-2 mb-4">
            <Activity className="w-4 h-4 text-sky-400" />
            Data Quality Intelligence (7 Dimensions)
          </h3>
          <div className="space-y-3">
            {dimensionItems.map(([label, val]) => (
              <div key={label}>
                <div className="flex justify-between text-xs mb-1">
                  <span className="text-slate-300">{label}</span>
                  <span className="font-mono text-white">{val.toFixed(1)}%</span>
                </div>
                <div className="h-2 rounded-full bg-slate-800 overflow-hidden">
                  <div
                    className={`h-full rounded-full ${
                      val >= 75 ? 'bg-emerald-500' : val >= 45 ? 'bg-amber-500' : 'bg-rose-500'
                    }`}
                    style={{ width: `${Math.max(0, Math.min(100, val))}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5">
          <h3 className="text-sm font-semibold text-white flex items-center gap-2 mb-4">
            <AlertTriangle className="w-4 h-4 text-amber-400" />
            Missing Data &amp; Odds Health Indicators
          </h3>
          <div className="grid grid-cols-2 gap-3 text-xs">
            <div className="rounded-xl bg-[#070D19] border border-slate-800 p-3">
              <div className="text-slate-400">Matches Missing Odds</div>
              <div className="text-lg font-bold text-white mt-0.5">{data.missingData.missingOddsMatches}</div>
            </div>
            <div className="rounded-xl bg-[#070D19] border border-slate-800 p-3">
              <div className="text-slate-400">Missing Crystalbet Odds</div>
              <div className="text-lg font-bold text-white mt-0.5">{data.missingData.missingCrystalbetMatches}</div>
            </div>
            <div className="rounded-xl bg-[#070D19] border border-slate-800 p-3">
              <div className="text-slate-400">Missing Team Stats</div>
              <div className="text-lg font-bold text-white mt-0.5">{data.missingData.missingTeamStatsPct}%</div>
            </div>
            <div className="rounded-xl bg-[#070D19] border border-slate-800 p-3">
              <div className="text-slate-400">Incomplete / Stale Quotes</div>
              <div className="text-lg font-bold text-amber-300 mt-0.5">
                {data.missingData.incompleteOddsQuotes} / {data.missingData.staleOddsQuotes}
              </div>
            </div>
            <div className="rounded-xl bg-[#070D19] border border-slate-800 p-3">
              <div className="text-slate-400">Outlier Odds Detected</div>
              <div className="text-lg font-bold text-rose-300 mt-0.5">{data.oddsSummary.outlierQuotes}</div>
            </div>
            <div className="rounded-xl bg-[#070D19] border border-slate-800 p-3">
              <div className="text-slate-400">Avg Market Overround</div>
              <div className="text-lg font-bold text-white mt-0.5">
                {data.oddsSummary.avgOverroundPct !== null ? `${data.oddsSummary.avgOverroundPct}%` : '—'}
              </div>
            </div>
          </div>
          <div className="mt-3 text-[11px] text-slate-400">
            Crystalbet quotes: {data.oddsSummary.crystalbetQuotes} · Benchmark quotes: {data.oddsSummary.benchmarkQuotes} · Verified open→close: {data.oddsSummary.withVerifiedOpenClosePct}%
          </div>
        </div>
      </div>

      {/* Provider Health Matrix */}
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5">
        <h3 className="text-sm font-semibold text-white flex items-center gap-2 mb-3">
          <Server className="w-4 h-4 text-sky-400" />
          Data Provider Adapters &amp; Health Status
        </h3>
        <div className="overflow-x-auto">
          <table className="w-full text-xs text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400">
                <th className="py-2 pr-3 font-medium">Provider</th>
                <th className="py-2 pr-3 font-medium">Category</th>
                <th className="py-2 pr-3 font-medium">Tier</th>
                <th className="py-2 pr-3 font-medium">Health</th>
                <th className="py-2 pr-3 font-medium">Records</th>
                <th className="py-2 pr-3 font-medium">Last Success</th>
                <th className="py-2 font-medium">Auth / Notes</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {data.providers.map((p) => (
                <tr key={p.id} className="text-slate-200">
                  <td className="py-2.5 pr-3">
                    <div className="font-medium text-white">{p.name}</div>
                    <div className="text-[11px] text-slate-400 font-mono">{p.id}</div>
                  </td>
                  <td className="py-2.5 pr-3 capitalize">{p.category}</td>
                  <td className="py-2.5 pr-3 font-mono text-[11px] text-slate-300">{p.tier}</td>
                  <td className="py-2.5 pr-3">
                    <span className={`px-2 py-0.5 rounded border text-[11px] font-semibold ${healthTone(p.healthStatus)}`}>
                      {p.healthStatus}
                    </span>
                  </td>
                  <td className="py-2.5 pr-3 font-mono">{p.recordsSynced}</td>
                  <td className="py-2.5 pr-3 font-mono text-[11px] text-slate-400">{formatTs(p.lastSuccessAt)}</td>
                  <td className="py-2.5 text-[11px] text-slate-400 max-w-sm">
                    {p.requiresKey && !p.configured && p.envVar
                      ? `Requires ${p.envVar} env secret`
                      : p.coverageSummary || '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Odds Intelligence: Bookmaker Reliability */}
      {data.oddsSummary.bookmakerReliability.length > 0 && (
        <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5">
          <h3 className="text-sm font-semibold text-white flex items-center gap-2 mb-3">
            <TrendingUp className="w-4 h-4 text-sky-400" />
            Odds Intelligence — Bookmaker Reliability
          </h3>
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400">
                  <th className="py-2 pr-3 font-medium">Bookmaker</th>
                  <th className="py-2 pr-3 font-medium">Role</th>
                  <th className="py-2 pr-3 font-medium">Quotes</th>
                  <th className="py-2 pr-3 font-medium">Complete</th>
                  <th className="py-2 pr-3 font-medium">Fresh</th>
                  <th className="py-2 pr-3 font-medium">Outlier Rate</th>
                  <th className="py-2 pr-3 font-medium">Avg Margin</th>
                  <th className="py-2 font-medium">Reliability</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {data.oddsSummary.bookmakerReliability.map((bk) => (
                  <tr key={bk.bookmakerId} className="text-slate-200">
                    <td className="py-2 pr-3 font-medium">{bk.bookmakerName}</td>
                    <td className="py-2 pr-3 text-[11px]">
                      {bk.isCrystalbet ? (
                        <span className="text-sky-300 font-semibold">Crystalbet</span>
                      ) : (
                        <span className="text-slate-400">Benchmark</span>
                      )}
                    </td>
                    <td className="py-2 pr-3 font-mono">{bk.totalQuotes}</td>
                    <td className="py-2 pr-3 font-mono">{bk.completePct}%</td>
                    <td className="py-2 pr-3 font-mono">{bk.freshPct}%</td>
                    <td className="py-2 pr-3 font-mono">{bk.outlierRatePct}%</td>
                    <td className="py-2 pr-3 font-mono">
                      {bk.avgMarginPct !== null ? `${bk.avgMarginPct}%` : '—'}
                    </td>
                    <td className="py-2 font-mono font-semibold text-white">{bk.reliabilityScore}/100</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Sync Checkpoints & Locks */}
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5">
        <h3 className="text-sm font-semibold text-white mb-3">Sync Checkpoints &amp; Retry Leases</h3>
        {data.checkpoints.length === 0 ? (
          <p className="text-xs text-slate-400">No sync checkpoints recorded yet. Run a provider sync or automated pipeline cycle.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400">
                  <th className="py-2 pr-3 font-medium">Provider</th>
                  <th className="py-2 pr-3 font-medium">Scope</th>
                  <th className="py-2 pr-3 font-medium">Status</th>
                  <th className="py-2 pr-3 font-medium">Failures</th>
                  <th className="py-2 pr-3 font-medium">Last Success</th>
                  <th className="py-2 font-medium">Next Retry</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {data.checkpoints.map((c) => (
                  <tr key={`${c.providerId}:${c.scopeKey}`} className="text-slate-200">
                    <td className="py-2 pr-3 font-mono text-[11px]">{c.providerId}</td>
                    <td className="py-2 pr-3 font-mono text-[11px] text-slate-400">{c.scopeKey}</td>
                    <td className="py-2 pr-3">
                      <span className={`px-2 py-0.5 rounded border text-[11px] font-semibold ${healthTone(c.lastStatus)}`}>
                        {c.isLocked ? 'locked' : c.lastStatus}
                      </span>
                    </td>
                    <td className="py-2 pr-3 font-mono">{c.consecutiveFailures}</td>
                    <td className="py-2 pr-3 font-mono text-[11px] text-slate-400">{formatTs(c.lastSuccessAt)}</td>
                    <td className="py-2 font-mono text-[11px] text-slate-400">{formatTs(c.nextRetryAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Immutable Prediction Data Snapshots */}
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5">
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-sm font-semibold text-white">Immutable Prediction Data Snapshots</h3>
          <span className="text-[11px] text-slate-400 font-mono">
            {data.snapshots.totalImmutable} total (protected by SQLite ABORT triggers)
          </span>
        </div>
        {data.snapshots.recent.length === 0 ? (
          <p className="text-xs text-slate-400">No prediction snapshots recorded yet. Run a Bet Selection scan to generate auditable snapshots.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400">
                  <th className="py-2 pr-3 font-medium">Fixture</th>
                  <th className="py-2 pr-3 font-medium">Sport / Market</th>
                  <th className="py-2 pr-3 font-medium">Calibration</th>
                  <th className="py-2 pr-3 font-medium">SHA-256 Hash</th>
                  <th className="py-2 font-medium">Predicted At</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {data.snapshots.recent.map((s) => (
                  <Fragment key={s.id}>
                    <tr
                      className="text-slate-200 hover:bg-slate-800/30 cursor-pointer"
                      onClick={() => setExpandedSnapId(expandedSnapId === s.id ? null : s.id)}
                    >
                      <td className="py-2 pr-3 font-medium">
                        {s.homeTeam} vs {s.awayTeam}
                      </td>
                      <td className="py-2 pr-3 font-mono text-[11px]">
                        {s.sportId} / {s.marketType}
                      </td>
                      <td className="py-2 pr-3 text-[11px]">{s.calibrationStatus}</td>
                      <td className="py-2 pr-3 font-mono text-[11px] text-sky-300">
                        {s.snapshotHash.slice(0, 16)}…
                      </td>
                      <td className="py-2 font-mono text-[11px] text-slate-400">{formatTs(s.predictedAt)}</td>
                    </tr>
                    {expandedSnapId === s.id && (
                      <tr className="bg-[#070D19]">
                        <td colSpan={5} className="p-3 text-[11px] text-slate-300 font-mono space-y-1">
                          <div>ID: {s.id}</div>
                          <div>Match ID: {s.matchId || '—'}</div>
                          <div>Model Version: {s.modelVersionTag || 'default'}</div>
                          <div>Calibrator ID: {s.calibrationVersionId || 'none'}</div>
                          <div className="break-all">SHA-256: {s.snapshotHash}</div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Admin-Only Provider Error History */}
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5">
        <h3 className="text-sm font-semibold text-white flex items-center gap-2 mb-3">
          <Lock className="w-4 h-4 text-slate-400" />
          Provider Error History (Admin Only)
        </h3>
        {!adminToken ? (
          <p className="text-xs text-slate-400">
            Unlock admin access above to inspect detailed provider error logs ({data.errorCount24h} event(s) in the last 24h).
          </p>
        ) : errorLogs.length === 0 ? (
          <p className="text-xs text-slate-400">No provider errors logged.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400">
                  <th className="py-2 pr-3 font-medium">Time</th>
                  <th className="py-2 pr-3 font-medium">Provider</th>
                  <th className="py-2 pr-3 font-medium">Kind</th>
                  <th className="py-2 pr-3 font-medium">HTTP</th>
                  <th className="py-2 pr-3 font-medium">Retries</th>
                  <th className="py-2 font-medium">Message</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {errorLogs.map((e) => (
                  <tr key={e.id} className="text-slate-200">
                    <td className="py-2 pr-3 font-mono text-[11px] text-slate-400 whitespace-nowrap">{formatTs(e.createdAt)}</td>
                    <td className="py-2 pr-3 font-mono text-[11px]">{e.providerId}</td>
                    <td className="py-2 pr-3 font-mono text-[11px] text-rose-300">{e.errorKind}</td>
                    <td className="py-2 pr-3 font-mono text-[11px]">{e.httpStatus ?? '—'}</td>
                    <td className="py-2 pr-3 font-mono text-[11px]">{e.retryCount}</td>
                    <td className="py-2 text-[11px] text-slate-300 max-w-md break-words">{e.message}</td>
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
