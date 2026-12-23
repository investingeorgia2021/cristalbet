import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  GitBranch,
  History,
  Lock,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  TrendingUp,
} from 'lucide-react';

interface QualityReport {
  id: string | null;
  checkedAt: string;
  overallScore: number;
  qualityTier: string;
  provenanceBreakdown: { provider: number; imported: number; manual: number; demo: number };
  completeness: {
    totalMatches: number;
    finishedMatches: number;
    withScoresPct: number;
    withHalfTimeScoresPct: number;
    withLeaguePct: number;
    withSeasonPct: number;
    withOddsPct: number;
    withCrystalbetOddsPct: number;
    withOpeningAndClosingPct: number;
    withTeamStatsPct: number;
    withPlayerStatsPct: number;
    dateRange: { earliest: string | null; latest: string | null };
  };
  duplicates: {
    exactMatchDuplicates: number;
    sameDayNearDuplicates: number;
    duplicateOddsKeys: number;
    duplicateSnapshots: number;
  };
  anomalies: {
    finishedMissingScores: number;
    negativeOrExtremeScores: number;
    invalidOddsValues: number;
    extremeMarginMarkets: number;
    invertedTimestamps: number;
    futureMarkedFinished: number;
  };
  oddsAuditEntries: number;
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
  issues: Array<{ code: string; severity: string; count: number; message: string }>;
}

interface OddsAuditRow {
  id: string;
  bookmaker_name: string | null;
  home_team: string | null;
  away_team: string | null;
  field_changed: string;
  old_value: string | null;
  new_value: string | null;
  source_type: string;
  changed_at: string;
}

export function DataQualitySection({
  adminToken,
  onNotify,
}: {
  adminToken: string;
  onNotify: (msg: string, isErr?: boolean) => void;
}) {
  const [report, setReport] = useState<QualityReport | null>(null);
  const [auditRows, setAuditRows] = useState<OddsAuditRow[]>([]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const [dqRes, auRes] = await Promise.all([
        fetch('/api/historical/data-quality'),
        fetch('/api/historical/odds/audit?limit=30'),
      ]);
      if (dqRes.ok) setReport(await dqRes.json());
      if (auRes.ok) {
        const d = await auRes.json();
        setAuditRows(d.rows ?? []);
      }
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleSaveAudit = async () => {
    if (!adminToken) {
      onNotify('Unlock admin write access above to save an audit snapshot.', true);
      return;
    }
    setBusy(true);
    try {
      const res = await fetch('/api/historical/data-quality/run', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Audit failed');
      setReport(data);
      onNotify(`Data quality audit saved (${data.overallScore}/100 · ${data.qualityTier}).`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Audit save failed', true);
    } finally {
      setBusy(false);
    }
  };

  if (!report) {
    return (
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-6 text-xs text-slate-400">
        Loading Data Quality Engine report...
      </div>
    );
  }

  const tierTone =
    report.qualityTier === 'High'
      ? 'text-emerald-300 border-emerald-500/35 bg-emerald-500/10'
      : report.qualityTier === 'Moderate'
      ? 'text-amber-300 border-amber-500/35 bg-amber-500/10'
      : 'text-rose-300 border-rose-500/35 bg-rose-500/10';

  return (
    <div className="space-y-6">
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 sm:p-6 flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 text-sky-400 text-xs font-medium">
            <ShieldCheck className="w-4 h-4" /> Data Quality Engine
          </div>
          <h2 className="font-display font-bold text-xl text-white mt-1">
            Completeness, Duplicates, Provenance &amp; Odds Audit Trail
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Audits verified SQLite records in real time. Demo entries remain isolated from models and backtests.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void load()}
            disabled={busy}
            className="h-9 px-3 rounded-lg bg-[#0E1830] border border-slate-700 text-xs text-slate-200 hover:text-white inline-flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${busy ? 'animate-spin' : ''}`} /> Refresh
          </button>
          <button
            type="button"
            onClick={() => void handleSaveAudit()}
            disabled={busy}
            className="h-9 px-3.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-xs font-semibold text-white inline-flex items-center gap-1.5"
          >
            <ClipboardCheck className="w-3.5 h-3.5" /> Save Audit Snapshot
          </button>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className={`rounded-2xl border p-4 ${tierTone}`}>
          <div className="text-[11px] opacity-80">Overall Quality Score</div>
          <div className="font-mono-num font-bold text-2xl mt-1">
            {report.overallScore}/100
          </div>
          <div className="text-[11px] mt-1">Tier: {report.qualityTier}</div>
        </div>
        <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-4">
          <div className="text-[11px] text-slate-400">Provenance Split</div>
          <div className="text-xs text-slate-200 mt-2 space-y-0.5 font-mono-num">
            <div>Provider: {report.provenanceBreakdown.provider}</div>
            <div>Imported: {report.provenanceBreakdown.imported}</div>
            <div>Manual: {report.provenanceBreakdown.manual} · Demo: {report.provenanceBreakdown.demo}</div>
          </div>
        </div>
        <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-4">
          <div className="text-[11px] text-slate-400">Duplicate Guards</div>
          <div className="text-xs text-slate-200 mt-2 space-y-0.5 font-mono-num">
            <div>Exact match dupes: {report.duplicates.exactMatchDuplicates}</div>
            <div>Same-day near: {report.duplicates.sameDayNearDuplicates}</div>
            <div>Odds key dupes: {report.duplicates.duplicateOddsKeys}</div>
          </div>
        </div>
        <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-4">
          <div className="text-[11px] text-slate-400">Integrity &amp; Odds Audit</div>
          <div className="text-xs text-slate-200 mt-2 space-y-0.5 font-mono-num">
            <div>Invalid odds: {report.anomalies.invalidOddsValues}</div>
            <div>Missing scores: {report.anomalies.finishedMissingScores}</div>
            <div>Odds audit entries: {report.oddsAuditEntries}</div>
          </div>
        </div>
      </div>

      {/* Completeness Bars */}
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5">
        <h3 className="text-sm font-semibold text-white mb-4">
          Field Completeness ({report.completeness.totalMatches} verified matches ·{' '}
          {report.completeness.dateRange.earliest ?? '—'} → {report.completeness.dateRange.latest ?? '—'})
        </h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 text-xs">
          {[
            ['Final Scores (Finished)', report.completeness.withScoresPct],
            ['Half-Time Scores', report.completeness.withHalfTimeScoresPct],
            ['League Metadata', report.completeness.withLeaguePct],
            ['Season Metadata', report.completeness.withSeasonPct],
            ['Attached Bookmaker Odds', report.completeness.withOddsPct],
            ['Crystalbet Odds Coverage', report.completeness.withCrystalbetOddsPct],
            ['Opening + Closing Odds Pairs', report.completeness.withOpeningAndClosingPct],
            ['Team Match Statistics (xG/Shots)', report.completeness.withTeamStatsPct],
            ['Player / Absence Logs', report.completeness.withPlayerStatsPct],
          ].map(([label, pct]) => (
            <div key={String(label)} className="space-y-1.5">
              <div className="flex justify-between text-slate-300">
                <span>{label}</span>
                <span className="font-mono-num text-sky-300">{pct}%</span>
              </div>
              <div className="h-1.5 rounded-full bg-slate-800 overflow-hidden">
                <div
                  className="h-full bg-gradient-to-r from-blue-600 to-sky-400 rounded-full"
                  style={{ width: `${Math.min(100, Number(pct))}%` }}
                />
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Issues List */}
      {report.issues.length > 0 && (
        <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 space-y-2.5">
          <h3 className="text-sm font-semibold text-white">Detected Quality Findings</h3>
          {report.issues.map((iss) => (
            <div
              key={iss.code}
              className={`rounded-xl border px-3.5 py-2.5 text-xs flex items-start gap-2.5 ${
                iss.severity === 'critical'
                  ? 'border-rose-500/35 bg-rose-500/10 text-rose-200'
                  : iss.severity === 'warning'
                  ? 'border-amber-500/35 bg-amber-500/10 text-amber-200'
                  : 'border-slate-700/80 bg-[#0C1426] text-slate-300'
              }`}
            >
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>{iss.message}</span>
            </div>
          ))}
        </div>
      )}

      {/* Sport Readiness */}
      {report.bySport.length > 0 && (
        <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-800/80 text-sm font-semibold text-white">
            Per-Sport Modeling Readiness
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-[#0C1426] text-slate-400 border-b border-slate-800/80">
                <tr>
                  <th className="py-2.5 px-4">Sport</th>
                  <th className="py-2.5 px-3 text-right">Total</th>
                  <th className="py-2.5 px-3 text-right">Finished</th>
                  <th className="py-2.5 px-3 text-right">With Odds</th>
                  <th className="py-2.5 px-3 text-right">Crystalbet</th>
                  <th className="py-2.5 px-3">Date Range</th>
                  <th className="py-2.5 px-4 text-right">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {report.bySport.map((s) => (
                  <tr key={s.sportId}>
                    <td className="py-2.5 px-4 text-white font-medium capitalize">{s.sportId}</td>
                    <td className="py-2.5 px-3 text-right font-mono-num text-slate-300">{s.total}</td>
                    <td className="py-2.5 px-3 text-right font-mono-num text-slate-300">{s.finished}</td>
                    <td className="py-2.5 px-3 text-right font-mono-num text-slate-300">{s.withOdds}</td>
                    <td className="py-2.5 px-3 text-right font-mono-num text-sky-300">{s.withCrystalbet}</td>
                    <td className="py-2.5 px-3 font-mono-num text-slate-400">
                      {s.earliest ?? '—'} → {s.latest ?? '—'}
                    </td>
                    <td className="py-2.5 px-4 text-right">
                      <span className={s.modelReady ? 'text-emerald-300' : 'text-amber-300'}>
                        {s.modelReady ? 'Model Ready' : 'Need ≥ 25 finished'}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Odds Audit Log */}
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-800/80 text-sm font-semibold text-white">
          Immutable Odds Mutation Audit Log (Latest 30)
        </div>
        {auditRows.length === 0 ? (
          <div className="p-5 text-xs text-slate-400">
            No odds field updates logged yet. Every future change to historical odds is recorded automatically with before/after values.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-[#0C1426] text-slate-400 border-b border-slate-800/80">
                <tr>
                  <th className="py-2.5 px-4">Match</th>
                  <th className="py-2.5 px-3">Bookmaker</th>
                  <th className="py-2.5 px-3">Field</th>
                  <th className="py-2.5 px-3 font-mono-num">Old → New</th>
                  <th className="py-2.5 px-3">Source</th>
                  <th className="py-2.5 px-4 text-right">Changed At</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {auditRows.map((a) => (
                  <tr key={a.id}>
                    <td className="py-2 px-4 text-slate-200">
                      {a.home_team ?? '—'} vs {a.away_team ?? '—'}
                    </td>
                    <td className="py-2 px-3 text-sky-300">{a.bookmaker_name ?? '—'}</td>
                    <td className="py-2 px-3 font-mono-num text-slate-300">{a.field_changed}</td>
                    <td className="py-2 px-3 font-mono-num text-slate-200">
                      {a.old_value ?? 'null'} → {a.new_value ?? 'null'}
                    </td>
                    <td className="py-2 px-3 text-slate-400">{a.source_type}</td>
                    <td className="py-2 px-4 text-right font-mono-num text-slate-500">
                      {a.changed_at.slice(0, 19)}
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

interface MarketRow {
  market: string;
  label: string;
  line: string;
  sampleSize: number;
  brierScore: number | null;
  logLoss: number | null;
  accuracyPct: number | null;
  ece: number | null;
  baselineBrier: number | null;
  note: string;
}

interface VersionRow {
  id: string;
  versionTag: string;
  sportId: string;
  marketType: string;
  leagueFilter: string;
  valLogLoss: number | null;
  holdoutLogLoss: number | null;
  holdoutBrier: number | null;
  holdoutEce: number | null;
  holdoutAccuracy: number | null;
  holdoutSize: number;
  activeModels: string[];
  prunedModels: Array<{ model: string; reason: string }>;
  isActive: boolean;
  promotionStatus: string;
  promotionReason: string | null;
  createdAt: string;
}

interface RollingFold {
  fold: number;
  trainSize: number;
  testSize: number;
  periodFrom: string;
  periodTo: string;
  ensembleLogLoss: number;
  ensembleBrier: number;
  ensembleAccuracy: number;
  ensembleEce: number | null;
  bestSingleModel: string;
  bestSingleLogLoss: number;
  deltaVsBestSingle: number;
  activeModels: string[];
}

export function ModelGovernanceSection({
  adminToken,
  onNotify,
}: {
  adminToken: string;
  onNotify: (msg: string, isErr?: boolean) => void;
}) {
  const [sport, setSport] = useState('football');
  const [markets, setMarkets] = useState<MarketRow[]>([]);
  const [marketWarnings, setMarketWarnings] = useState<string[]>([]);
  const [rolling, setRolling] = useState<{
    folds: RollingFold[];
    summary: { avgLogLoss: number | null; avgBrier: number | null; avgAccuracy: number | null; avgEce: number | null } | null;
    prunedEnsemble: {
      weights: Record<string, number>;
      activeModels: string[];
      prunedModels: Array<{ model: string; reason: string }>;
    } | null;
    warnings: string[];
  } | null>(null);
  const [versions, setVersions] = useState<VersionRow[]>([]);
  const [busy, setBusy] = useState(false);

  const loadAll = useCallback(async (sp: string) => {
    setBusy(true);
    try {
      const [mRes, rRes, vRes] = await Promise.all([
        fetch(`/api/historical/models/markets?sport=${encodeURIComponent(sp)}`),
        fetch(`/api/historical/backtest/rolling?sport=${encodeURIComponent(sp)}&folds=4`),
        fetch(`/api/historical/models/versions?sport=${encodeURIComponent(sp)}`),
      ]);
      if (mRes.ok) {
        const md = await mRes.json();
        setMarkets(md.markets ?? []);
        setMarketWarnings(md.warnings ?? []);
      }
      if (rRes.ok) setRolling(await rRes.json());
      if (vRes.ok) {
        const vd = await vRes.json();
        setVersions(vd.versions ?? []);
      }
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void loadAll(sport);
  }, [sport, loadAll]);

  const handleRetrain = async () => {
    if (!adminToken) {
      onNotify('Unlock admin write access above to run controlled retraining.', true);
      return;
    }
    setBusy(true);
    try {
      const res = await fetch('/api/historical/models/retrain', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ sportId: sport }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Retraining failed');
      onNotify(
        data.promoted
          ? `Promoted new version ${data.version.versionTag}: ${data.version.promotionReason}`
          : `Candidate logged but NOT promoted: ${data.version.promotionReason}`,
        !data.promoted
      );
      await loadAll(sport);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Retrain error', true);
    } finally {
      setBusy(false);
    }
  };

  const handleRollback = async (versionId: string) => {
    if (!adminToken) {
      onNotify('Unlock admin write access above to roll back model versions.', true);
      return;
    }
    setBusy(true);
    try {
      const res = await fetch('/api/historical/models/rollback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ versionId }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Rollback failed');
      onNotify(`Rolled back active model to ${data.version.versionTag}.`);
      await loadAll(sport);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Rollback error', true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 sm:p-6 flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 text-sky-400 text-xs font-medium">
            <GitBranch className="w-4 h-4" /> Multi-Sport Models, Rolling CV &amp; Registry
          </div>
          <h2 className="font-display font-bold text-xl text-white mt-1">
            Per-Market Backtests, Automatic Pruning &amp; Version Control
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Candidate versions replace the active model only when independent out-of-sample Log Loss improves.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={sport}
            onChange={(e) => setSport(e.target.value)}
            className="h-9 px-3 rounded-lg bg-[#070D19] border border-slate-700 text-xs text-white"
          >
            <option value="football">Football (1X2 / O/U / BTTS / AH / CS)</option>
            <option value="hockey">Hockey (1X2 / O/U / BTTS / AH / CS)</option>
            <option value="basketball">Basketball (Gaussian ML / O/U / AH)</option>
            <option value="tennis">Tennis (No-Draw ML)</option>
          </select>
          <button
            type="button"
            onClick={() => void handleRetrain()}
            disabled={busy}
            className="h-9 px-3.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-xs font-semibold text-white inline-flex items-center gap-1.5"
          >
            <TrendingUp className="w-3.5 h-3.5" /> Controlled Retrain
          </button>
        </div>
      </div>

      {/* Separate Market Backtest Table */}
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-800/80 text-sm font-semibold text-white">
          Market-by-Market Out-of-Sample Evaluation ({sport})
        </div>
        {marketWarnings.map((w) => (
          <div key={w} className="px-5 py-2.5 text-xs text-amber-200 bg-amber-500/10 border-b border-amber-500/20">
            {w}
          </div>
        ))}
        {markets.length === 0 ? (
          <div className="p-5 text-xs text-slate-400">
            Not enough verified finished {sport} matches in SQLite to evaluate individual markets yet.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-[#0C1426] text-slate-400 border-b border-slate-800/80">
                <tr>
                  <th className="py-2.5 px-4">Market</th>
                  <th className="py-2.5 px-3 text-right">n</th>
                  <th className="py-2.5 px-3 text-right">Brier</th>
                  <th className="py-2.5 px-3 text-right">Baseline Brier</th>
                  <th className="py-2.5 px-3 text-right">Log Loss</th>
                  <th className="py-2.5 px-3 text-right">ECE</th>
                  <th className="py-2.5 px-3 text-right">Hit %</th>
                  <th className="py-2.5 px-4">Method</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {markets.map((m) => (
                  <tr key={m.market}>
                    <td className="py-2.5 px-4 text-white font-medium">{m.label}</td>
                    <td className="py-2.5 px-3 text-right font-mono-num text-slate-300">{m.sampleSize}</td>
                    <td className="py-2.5 px-3 text-right font-mono-num text-sky-300">{m.brierScore ?? '—'}</td>
                    <td className="py-2.5 px-3 text-right font-mono-num text-slate-400">{m.baselineBrier ?? '—'}</td>
                    <td className="py-2.5 px-3 text-right font-mono-num text-slate-200">{m.logLoss ?? '—'}</td>
                    <td className="py-2.5 px-3 text-right font-mono-num text-slate-300">
                      {m.ece !== null ? `${(m.ece * 100).toFixed(2)}%` : '—'}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono-num text-emerald-300">
                      {m.accuracyPct !== null ? `${m.accuracyPct}%` : '—'}
                    </td>
                    <td className="py-2.5 px-4 text-slate-400">{m.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Expanding Time-Series CV & Pruning Report */}
      {rolling && (
        <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-white">
              Expanding Time-Series Cross-Validation (Rolling Backtest)
            </h3>
            {rolling.summary && (
              <div className="text-xs font-mono-num text-sky-300">
                Avg LL: {rolling.summary.avgLogLoss} · Avg Brier: {rolling.summary.avgBrier} · Avg Acc:{' '}
                {rolling.summary.avgAccuracy}%
              </div>
            )}
          </div>
          {rolling.folds.length === 0 ? (
            <div className="text-xs text-amber-200">{rolling.warnings[0]}</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-[#0C1426] text-slate-400 border-b border-slate-800/80">
                  <tr>
                    <th className="py-2 px-3">Fold</th>
                    <th className="py-2 px-3">Period</th>
                    <th className="py-2 px-3 text-right">Train / Test</th>
                    <th className="py-2 px-3 text-right">Ens. LogLoss</th>
                    <th className="py-2 px-3 text-right">Best Single</th>
                    <th className="py-2 px-3 text-right">Δ vs Best</th>
                    <th className="py-2 px-3 text-right">ECE</th>
                    <th className="py-2 px-3">Active Models</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {rolling.folds.map((f) => (
                    <tr key={f.fold}>
                      <td className="py-2 px-3 text-white font-mono-num">#{f.fold}</td>
                      <td className="py-2 px-3 font-mono-num text-slate-400">
                        {f.periodFrom} → {f.periodTo}
                      </td>
                      <td className="py-2 px-3 text-right font-mono-num text-slate-300">
                        {f.trainSize} / {f.testSize}
                      </td>
                      <td className="py-2 px-3 text-right font-mono-num text-sky-300">{f.ensembleLogLoss}</td>
                      <td className="py-2 px-3 text-right font-mono-num text-slate-300">
                        {f.bestSingleModel} ({f.bestSingleLogLoss})
                      </td>
                      <td
                        className={`py-2 px-3 text-right font-mono-num ${
                          f.deltaVsBestSingle >= 0 ? 'text-emerald-300' : 'text-rose-300'
                        }`}
                      >
                        {f.deltaVsBestSingle >= 0 ? '+' : ''}
                        {f.deltaVsBestSingle}
                      </td>
                      <td className="py-2 px-3 text-right font-mono-num text-slate-300">
                        {f.ensembleEce !== null ? `${(f.ensembleEce * 100).toFixed(2)}%` : '—'}
                      </td>
                      <td className="py-2 px-3 text-slate-300">{f.activeModels.join(', ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {rolling.prunedEnsemble && rolling.prunedEnsemble.prunedModels.length > 0 && (
            <div className="rounded-xl bg-[#0C1426] border border-slate-800 p-3.5 text-xs space-y-1">
              <div className="font-semibold text-amber-300">Auto-Pruned Models (Validation Log Loss Gate)</div>
              {rolling.prunedEnsemble.prunedModels.map((p) => (
                <div key={p.model} className="text-slate-300">
                  <span className="font-mono-num text-white">{p.model}</span> — {p.reason}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Version Registry & Rollback */}
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-800/80 text-sm font-semibold text-white">
          Model Version Registry &amp; Rollback ({versions.length})
        </div>
        {versions.length === 0 ? (
          <div className="p-5 text-xs text-slate-400">
            No versioned retraining runs recorded yet for {sport}. Click "Controlled Retrain" to evaluate and promote v1.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-[#0C1426] text-slate-400 border-b border-slate-800/80">
                <tr>
                  <th className="py-2.5 px-4">Version Tag</th>
                  <th className="py-2.5 px-3">Status</th>
                  <th className="py-2.5 px-3 text-right">Holdout n</th>
                  <th className="py-2.5 px-3 text-right">Log Loss</th>
                  <th className="py-2.5 px-3 text-right">Brier</th>
                  <th className="py-2.5 px-3 text-right">ECE</th>
                  <th className="py-2.5 px-3">Reason</th>
                  <th className="py-2.5 px-4 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {versions.map((v) => (
                  <tr key={v.id}>
                    <td className="py-2.5 px-4 font-mono-num text-white">{v.versionTag}</td>
                    <td className="py-2.5 px-3">
                      <span
                        className={
                          v.isActive
                            ? 'text-emerald-300 font-semibold'
                            : v.promotionStatus === 'rejected'
                            ? 'text-amber-300'
                            : 'text-slate-400'
                        }
                      >
                        {v.isActive ? 'ACTIVE' : v.promotionStatus}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono-num text-slate-300">{v.holdoutSize}</td>
                    <td className="py-2.5 px-3 text-right font-mono-num text-sky-300">{v.holdoutLogLoss ?? '—'}</td>
                    <td className="py-2.5 px-3 text-right font-mono-num text-slate-300">{v.holdoutBrier ?? '—'}</td>
                    <td className="py-2.5 px-3 text-right font-mono-num text-slate-300">
                      {v.holdoutEce !== null ? `${(v.holdoutEce * 100).toFixed(2)}%` : '—'}
                    </td>
                    <td className="py-2.5 px-3 text-slate-400 max-w-xs truncate">{v.promotionReason}</td>
                    <td className="py-2.5 px-4 text-right">
                      {!v.isActive && (
                        <button
                          type="button"
                          onClick={() => void handleRollback(v.id)}
                          className="px-2 py-1 rounded bg-[#0E1830] border border-slate-700 text-slate-200 hover:text-white inline-flex items-center gap-1"
                        >
                          <RotateCcw className="w-3 h-3" /> Rollback
                        </button>
                      )}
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

interface TrackedRow {
  id: string;
  sportId: string;
  homeTeam: string;
  awayTeam: string;
  marketType: string;
  predictedAt: string;
  probabilities: { home: number; draw: number; away: number };
  mostLikelyOutcome: string;
  modelVersionTag: string;
  confidenceLevel: string;
  confidenceScore: number;
  actualOutcome: string | null;
  actualScore: string | null;
  brierError: number | null;
  logLossError: number | null;
  clvPct: number | null;
}

export function PredictionTrackingSection({
  adminToken,
  onNotify,
}: {
  adminToken: string;
  onNotify: (msg: string, isErr?: boolean) => void;
}) {
  const [summary, setSummary] = useState<{
    totalTracked: number;
    settledCount: number;
    avgBrier: number | null;
    avgLogLoss: number | null;
    avgClvPct: number | null;
    accuracyPct: number | null;
  } | null>(null);
  const [rows, setRows] = useState<TrackedRow[]>([]);
  const [sport, setSport] = useState('football');
  const [homeTeam, setHomeTeam] = useState('');
  const [awayTeam, setAwayTeam] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!adminToken) {
      setSummary(null);
      setRows([]);
      return;
    }
    const res = await fetch('/api/historical/predictions/tracked?limit=60', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    if (res.ok) {
      const d = await res.json();
      setSummary(d.summary);
      setRows(d.rows ?? []);
    } else if (res.status === 401 || res.status === 403) {
      setSummary(null);
      setRows([]);
    }
  }, [adminToken]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleTrack = async () => {
    if (!adminToken) {
      onNotify('Unlock admin write access above to save an immutable prediction.', true);
      return;
    }
    if (!homeTeam.trim() || !awayTeam.trim()) return;
    setBusy(true);
    try {
      const res = await fetch('/api/historical/predictions/track', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ sportId: sport, homeTeam: homeTeam.trim(), awayTeam: awayTeam.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to record forecast');
      setHomeTeam('');
      setAwayTeam('');
      onNotify('Immutable prediction recorded in SQLite ledger.');
      await load();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Track error', true);
    } finally {
      setBusy(false);
    }
  };

  const handleSettle = async () => {
    if (!adminToken) {
      onNotify('Unlock admin write access above to settle finished tracked matches.', true);
      return;
    }
    setBusy(true);
    try {
      const res = await fetch('/api/historical/predictions/settle', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Settlement failed');
      onNotify(`Settled ${data.settled} finished forecast(s) without mutating original probabilities.`);
      await load();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Settle error', true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 sm:p-6 flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 text-sky-400 text-xs font-medium">
            <History className="w-4 h-4" /> Immutable Prediction Tracking Ledger
          </div>
          <h2 className="font-display font-bold text-xl text-white mt-1">
            Audit-Locked Forecasts &amp; Post-Match Settlement
          </h2>
          <p className="text-xs text-slate-400 mt-1 inline-flex items-center gap-1.5">
            <Lock className="w-3.5 h-3.5 text-emerald-400" /> SQLite trigger prevents rewriting probabilities, weights, or odds after creation.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void handleSettle()}
          disabled={busy}
          className="h-9 px-3.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white inline-flex items-center gap-1.5"
        >
          <CheckCircle2 className="w-3.5 h-3.5" /> Settle Finished Matches
        </button>
      </div>

      {/* Summary KPIs */}
      {summary && (
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
          {[
            ['Tracked', String(summary.totalTracked)],
            ['Settled', String(summary.settledCount)],
            ['Accuracy', summary.accuracyPct !== null ? `${summary.accuracyPct}%` : '—'],
            ['Avg Brier / LL', summary.avgBrier !== null ? `${summary.avgBrier} / ${summary.avgLogLoss}` : '—'],
            ['Avg True CLV', summary.avgClvPct !== null ? `${summary.avgClvPct}%` : '—'],
          ].map(([k, v]) => (
            <div key={k} className="rounded-xl bg-[#080E1C] border border-slate-800/90 p-3.5">
              <div className="text-[11px] text-slate-400">{k}</div>
              <div className="font-mono-num font-bold text-lg text-white mt-1">{v}</div>
            </div>
          ))}
        </div>
      )}

      {/* Record Forecast Form */}
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 flex flex-wrap items-end gap-3">
        <div>
          <label className="block text-[11px] text-slate-400 mb-1">Sport</label>
          <select
            value={sport}
            onChange={(e) => setSport(e.target.value)}
            className="h-9 px-3 rounded-lg bg-[#070D19] border border-slate-700 text-xs text-white"
          >
            <option value="football">Football</option>
            <option value="basketball">Basketball</option>
            <option value="hockey">Hockey</option>
            <option value="tennis">Tennis</option>
          </select>
        </div>
        <div className="flex-1 min-w-[140px]">
          <label className="block text-[11px] text-slate-400 mb-1">Home Team</label>
          <input
            value={homeTeam}
            onChange={(e) => setHomeTeam(e.target.value)}
            placeholder="e.g. Bayern Munich"
            className="w-full h-9 px-3 rounded-lg bg-[#070D19] border border-slate-700 text-xs text-white"
          />
        </div>
        <div className="flex-1 min-w-[140px]">
          <label className="block text-[11px] text-slate-400 mb-1">Away Team</label>
          <input
            value={awayTeam}
            onChange={(e) => setAwayTeam(e.target.value)}
            placeholder="e.g. Borussia Dortmund"
            className="w-full h-9 px-3 rounded-lg bg-[#070D19] border border-slate-700 text-xs text-white"
          />
        </div>
        <button
          type="button"
          onClick={() => void handleTrack()}
          disabled={busy || !homeTeam.trim() || !awayTeam.trim()}
          className="h-9 px-4 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-xs font-semibold text-white"
        >
          Lock Forecast
        </button>
      </div>

      {/* Tracked Predictions Table */}
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 overflow-hidden">
        {rows.length === 0 ? (
          <div className="p-6 text-xs text-slate-400">
            No tracked predictions yet. Lock a real matchup forecast above to begin immutable accuracy tracking.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-[#0C1426] text-slate-400 border-b border-slate-800/80">
                <tr>
                  <th className="py-2.5 px-4">Fixture</th>
                  <th className="py-2.5 px-3">Version</th>
                  <th className="py-2.5 px-3 font-mono-num">1 / X / 2</th>
                  <th className="py-2.5 px-3">Confidence</th>
                  <th className="py-2.5 px-3">Result</th>
                  <th className="py-2.5 px-3 text-right">Brier / LL</th>
                  <th className="py-2.5 px-4 text-right">CLV</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td className="py-2.5 px-4 text-white font-medium">
                      {r.homeTeam} vs {r.awayTeam}
                      <div className="text-[10px] text-slate-500">{r.predictedAt.slice(0, 19)}</div>
                    </td>
                    <td className="py-2.5 px-3 font-mono-num text-slate-400">{r.modelVersionTag}</td>
                    <td className="py-2.5 px-3 font-mono-num text-sky-300">
                      {r.probabilities.home}% / {r.probabilities.draw}% / {r.probabilities.away}%
                    </td>
                    <td className="py-2.5 px-3">
                      <span
                        className={
                          r.confidenceLevel === 'High'
                            ? 'text-emerald-300'
                            : r.confidenceLevel === 'Medium'
                            ? 'text-amber-300'
                            : 'text-rose-300'
                        }
                      >
                        {r.confidenceLevel} ({r.confidenceScore})
                      </span>
                    </td>
                    <td className="py-2.5 px-3 font-mono-num text-slate-200">
                      {r.actualScore ? `${r.actualScore} (${r.actualOutcome})` : 'Pending'}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono-num text-slate-300">
                      {r.brierError !== null ? `${r.brierError} / ${r.logLossError}` : '—'}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono-num text-emerald-300">
                      {r.clvPct !== null ? `${r.clvPct > 0 ? '+' : ''}${r.clvPct}%` : '—'}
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

interface MonitoringSnapshot {
  generatedAt: string;
  rateLimiter: {
    mode: 'redis' | 'memory_degraded';
    distributed: boolean;
    provider: string;
    degradedReason: string | null;
  };
  dataSources: Array<{
    sourceId: string;
    name: string;
    healthStatus: string;
    lastSuccessAt: string | null;
    totalMatches: number;
    completenessPct: number | null;
    duplicateRatePct: number | null;
    errorCount: number;
    quarantinedCount: number;
    qualityScore: number | null;
  }>;
  quarantinedRecords: number;
  lastDataRefreshAt: string | null;
  sampleSizes: {
    historicalMatches: number;
    finishedMatches: number;
  };
  predictions: {
    totalTracked: number;
    settled: number;
    unsettled: number;
    avgBrier: number | null;
    avgLogLoss: number | null;
    avgClvPct: number | null;
  };
  latestEvaluation: {
    modelName: string;
    sportId: string;
    sampleSize: number;
    brierScore: number | null;
    logLoss: number | null;
    accuracy: number | null;
    roiAvailable: boolean;
    roiPct: number | null;
    avgClvDelta: number | null;
    createdAt: string;
  } | null;
  securityEvents: {
    rateLimitEvents: number;
    authFailures: number;
    apiErrors: number;
    validationErrors: number;
    redisTimeouts?: number;
    redisAuthFailures?: number;
  } | null;
  driftEvents: Array<{
    id: string;
    sport_id: string;
    model_version_tag: string | null;
    status: string;
    psi_score: number | null;
    delta_log_loss: number | null;
    sample_size: number;
    detected_at: string;
  }>;
  modelVersions: Array<{
    id: string;
    sport_id: string;
    market_type: string;
    version_tag: string;
    is_active: number;
    promotion_status: string;
    val_log_loss: number | null;
    holdout_log_loss: number | null;
    train_size: number;
    validation_size: number;
    holdout_size: number;
    created_at: string;
  }>;
}

export function MonitoringSection({ adminToken }: { adminToken?: string }) {
  const [snap, setSnap] = useState<MonitoringSnapshot | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      const headers: Record<string, string> = {};
      if (adminToken) headers.Authorization = `Bearer ${adminToken}`;
      const res = await fetch('/api/historical/monitoring', { headers });
      if (!res.ok) throw new Error(`Monitoring API returned ${res.status}`);
      setSnap(await res.json());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load monitoring snapshot');
    } finally {
      setBusy(false);
    }
  }, [adminToken]);

  useEffect(() => {
    void load();
  }, [load]);

  if (error) {
    return (
      <div className="rounded-2xl bg-rose-500/10 border border-rose-500/35 p-5 text-xs text-rose-200">
        {error}
      </div>
    );
  }

  if (!snap) {
    return (
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-6 text-xs text-slate-400">
        Loading live SQLite monitoring metrics...
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 sm:p-6 flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 text-sky-400 text-xs font-medium">
            <ShieldCheck className="w-4 h-4" /> Real-Time SQLite Monitoring
          </div>
          <h2 className="font-display font-bold text-xl text-white mt-1">
            Sources, Accuracy, Drift, Quarantine &amp; Security Events
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Every number below is read directly from the local SQLite database. Missing data renders as — instead of demo placeholders.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          disabled={busy}
          className="h-9 px-3.5 rounded-lg bg-[#0E1830] border border-slate-700 text-xs text-slate-200 hover:text-white inline-flex items-center gap-1.5"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${busy ? 'animate-spin' : ''}`} /> Refresh
        </button>
      </div>

      {/* Rate Limiter Honesty Banner */}
      <div
        className={`rounded-xl border p-3.5 text-xs flex flex-wrap items-center justify-between gap-2 ${
          snap.rateLimiter.distributed
            ? 'bg-emerald-500/10 border-emerald-500/35 text-emerald-200'
            : 'bg-amber-500/10 border-amber-500/35 text-amber-200'
        }`}
      >
        <span>
          Rate Limiter Mode: <strong className="font-mono-num">{snap.rateLimiter.mode}</strong> ({snap.rateLimiter.provider})
          {snap.rateLimiter.degradedReason ? ` — ${snap.rateLimiter.degradedReason}` : ''}
        </span>
        <span className="font-mono-num text-[11px] opacity-80">
          Last refresh: {snap.lastDataRefreshAt ? snap.lastDataRefreshAt.slice(0, 19) : '—'}
        </span>
      </div>

      {/* Core Live KPIs */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-4">
          <div className="text-[11px] text-slate-400">Sample Sizes</div>
          <div className="font-mono-num font-bold text-xl text-white mt-1">
            {snap.sampleSizes.finishedMatches} / {snap.sampleSizes.historicalMatches}
          </div>
          <div className="text-[11px] text-slate-500 mt-1">Finished / Total verified</div>
        </div>
        <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-4">
          <div className="text-[11px] text-slate-400">Tracked Predictions</div>
          <div className="font-mono-num font-bold text-xl text-sky-300 mt-1">
            {snap.predictions.settled} / {snap.predictions.unsettled}
          </div>
          <div className="text-[11px] text-slate-500 mt-1">Settled / Unsettled ({snap.predictions.totalTracked} total)</div>
        </div>
        <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-4">
          <div className="text-[11px] text-slate-400">Live Brier / LogLoss / CLV</div>
          <div className="font-mono-num font-bold text-base text-white mt-1.5">
            {snap.predictions.avgBrier ?? '—'} / {snap.predictions.avgLogLoss ?? '—'} /{' '}
            {snap.predictions.avgClvPct !== null ? `${snap.predictions.avgClvPct}%` : '—'}
          </div>
          <div className="text-[11px] text-slate-500 mt-1">Settled tracked ledger only</div>
        </div>
        <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-4">
          <div className="text-[11px] text-slate-400">Quarantine &amp; Security</div>
          <div className="font-mono-num font-bold text-base text-amber-300 mt-1.5">
            {snap.securityEvents
              ? `Q:${snap.quarantinedRecords} · 429:${snap.securityEvents.rateLimitEvents} · 401:${snap.securityEvents.authFailures}`
              : `Q:${snap.quarantinedRecords} · Admin Only`}
          </div>
          <div className="text-[11px] text-slate-500 mt-1">
            {snap.securityEvents
              ? `API Err:${snap.securityEvents.apiErrors} · Redis TO:${snap.securityEvents.redisTimeouts ?? 0} · Auth:${snap.securityEvents.redisAuthFailures ?? 0}`
              : 'Unlock admin to view security counters'}
          </div>
        </div>
      </div>

      {/* Latest Verified Backtest Evaluation */}
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5">
        <h3 className="text-sm font-semibold text-white mb-2">Latest Saved Backtest Evaluation</h3>
        {snap.latestEvaluation ? (
          <div className="grid grid-cols-2 sm:grid-cols-6 gap-3 text-xs font-mono-num">
            <div><span className="text-slate-500 block">Model</span>{snap.latestEvaluation.modelName}</div>
            <div><span className="text-slate-500 block">Sport / n</span>{snap.latestEvaluation.sportId} ({snap.latestEvaluation.sampleSize})</div>
            <div><span className="text-slate-500 block">Brier</span>{snap.latestEvaluation.brierScore ?? '—'}</div>
            <div><span className="text-slate-500 block">LogLoss</span>{snap.latestEvaluation.logLoss ?? '—'}</div>
            <div><span className="text-slate-500 block">ROI</span>{snap.latestEvaluation.roiAvailable && snap.latestEvaluation.roiPct !== null ? `${snap.latestEvaluation.roiPct}%` : 'insufficient_data'}</div>
            <div><span className="text-slate-500 block">CLV Δ</span>{snap.latestEvaluation.avgClvDelta !== null ? `${snap.latestEvaluation.avgClvDelta}%` : '—'}</div>
          </div>
        ) : (
          <div className="text-xs text-slate-400">No saved backtest evaluation recorded in SQLite yet.</div>
        )}
      </div>

      {/* Data Source Reliability Table */}
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-800/80 text-sm font-semibold text-white">
          Data Source Reliability &amp; Completeness
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs text-left">
            <thead className="bg-[#0C1426] text-slate-400 border-b border-slate-800/80">
              <tr>
                <th className="py-2.5 px-4">Source</th>
                <th className="py-2.5 px-3">Health</th>
                <th className="py-2.5 px-3 text-right">Matches</th>
                <th className="py-2.5 px-3 text-right">Complete</th>
                <th className="py-2.5 px-3 text-right">Dup %</th>
                <th className="py-2.5 px-3 text-right">Errors</th>
                <th className="py-2.5 px-3 text-right">Quarantine</th>
                <th className="py-2.5 px-4 text-right">Score</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {snap.dataSources.map((s) => (
                <tr key={s.sourceId}>
                  <td className="py-2 px-4 text-white">{s.name}</td>
                  <td className="py-2 px-3 text-slate-300">{s.healthStatus}</td>
                  <td className="py-2 px-3 text-right font-mono-num text-slate-300">{s.totalMatches}</td>
                  <td className="py-2 px-3 text-right font-mono-num text-slate-300">{s.completenessPct !== null ? `${s.completenessPct}%` : '—'}</td>
                  <td className="py-2 px-3 text-right font-mono-num text-slate-300">{s.duplicateRatePct !== null ? `${s.duplicateRatePct}%` : '—'}</td>
                  <td className="py-2 px-3 text-right font-mono-num text-slate-300">{s.errorCount}</td>
                  <td className="py-2 px-3 text-right font-mono-num text-amber-300">{s.quarantinedCount}</td>
                  <td className="py-2 px-4 text-right font-mono-num text-sky-300">{s.qualityScore !== null ? `${s.qualityScore}/100` : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Model Drift & Recent Versions */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-800/80 text-sm font-semibold text-white">
            Model Drift Events ({snap.driftEvents.length})
          </div>
          {snap.driftEvents.length === 0 ? (
            <div className="p-5 text-xs text-slate-400">No drift checks recorded yet.</div>
          ) : (
            <div className="divide-y divide-slate-800/70 text-xs">
              {snap.driftEvents.map((d) => (
                <div key={d.id} className="px-5 py-2.5 flex items-center justify-between gap-2">
                  <div>
                    <span className="text-white font-medium capitalize">{d.sport_id}</span>
                    <span className="text-slate-500 ml-2 font-mono-num">{d.model_version_tag ?? '—'}</span>
                  </div>
                  <div className="font-mono-num text-slate-300">
                    PSI:{d.psi_score ?? '—'} · ΔLL:{d.delta_log_loss ?? '—'} ·{' '}
                    <span className={d.status === 'drift_detected' ? 'text-rose-300' : d.status === 'warning' ? 'text-amber-300' : 'text-emerald-300'}>
                      {d.status}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-800/80 text-sm font-semibold text-white">
            Recent Model Versions ({snap.modelVersions.length})
          </div>
          {snap.modelVersions.length === 0 ? (
            <div className="p-5 text-xs text-slate-400">No versioned model runs recorded yet.</div>
          ) : (
            <div className="divide-y divide-slate-800/70 text-xs">
              {snap.modelVersions.map((v) => (
                <div key={v.id} className="px-5 py-2.5 flex items-center justify-between gap-2">
                  <div>
                    <span className="text-white font-mono-num">{v.version_tag}</span>
                    <span className="text-slate-500 ml-2">{v.sport_id}/{v.market_type}</span>
                  </div>
                  <div className="font-mono-num">
                    <span className="text-slate-400 mr-2">LL:{v.val_log_loss ?? '—'}</span>
                    <span className={v.is_active ? 'text-emerald-300 font-semibold' : 'text-slate-400'}>
                      {v.is_active ? 'ACTIVE' : v.promotion_status}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
