import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart2,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Filter,
  Play,
  RefreshCw,
  Scale,
  Search,
  Shield,
  SlidersHorizontal,
  Target,
  TrendingUp,
} from 'lucide-react';

interface SelectionRecord {
  id: string;
  runId: string;
  matchId: string;
  sportId: string;
  leagueName: string | null;
  homeTeam: string;
  awayTeam: string;
  kickoffAt: string;
  marketType: string;
  selectionKey: string;
  line: number | null;
  bookmakerId: string | null;
  isCrystalbet: boolean;
  oddsDecimal: number | null;
  oddsStatus: string;
  oddsCapturedAt: string | null;
  impliedProb: number | null;
  fairProb: number | null;
  marketMarginPct: number | null;
  rawModelProb: number | null;
  calibratedModelProb: number | null;
  calibrationStatus: string;
  modelAgreementPct: number | null;
  uncertaintyWidthPct: number | null;
  dataQualityScore: number | null;
  sportSampleSize: number;
  minTeamMatches: number;
  evPct: number | null;
  uncertaintyAdjustedEvPct: number | null;
  clvPct: number | null;
  marketMovementPct: number | null;
  decision: 'VALUE' | 'WATCHLIST' | 'NO BET';
  rankingScore: number;
  rankingWeightsSource: string;
  recommendedStakePct: number;
  risk: {
    analytics?: {
      riskOfRuin?: { pct: number; isApproximate: boolean; model: string };
      drawdown?: { estimated95PctOver30Positions: number };
      kelly?: { fullFraction: number; fractionalFraction: number; recommendedExposurePct: number };
    } | null;
    rawKellyStakePct?: number;
    appliedCaps?: string[];
    correlationWarning?: boolean;
  };
  explanation: {
    modelBreakdown?: Array<{ model: string; label: string; home: number; draw: number; away: number; weightPct: number }>;
    rankingFactors?: Record<string, number>;
    gatesPassed?: string[];
    gatesFailed?: string[];
    uncertaintyStdPct?: number;
    expectedHomeGoals?: number | null;
    expectedAwayGoals?: number | null;
    htRatio?: { ratio: number; source: string } | null;
    oddsProvenance?: { source: string; capturedAt: string | null; ageHours: number | null; isCrystalbet: boolean; bookmakerId: string | null };
    note?: string;
  };
  reasons: string[];
  actualOutcome: string | null;
  actualScore: string | null;
  profitUnits: number | null;
  settledAt: string | null;
}

interface PerfGroup {
  key: string;
  settledCount: number;
  wins: number;
  losses: number;
  pushes: number;
  hitRatePct: number | null;
  roiPct: number | null;
  brierScore: number | null;
  logLoss: number | null;
  avgClvPct: number | null;
}

interface RiskConfig {
  kellyMultiplier: number;
  maxSelectionCapPct: number;
  perMatchCapPct: number;
  perMarketCapPct: number;
  maxCorrelatedExposurePct: number;
  dailyExposureCapPct: number;
  minEdgePct: number;
  minSampleSize: number;
  minTeamMatches: number;
  minDataQuality: number;
  maxOddsAgeHours: number;
  minModelAgreementPct: number;
}

interface WeightRow {
  id: string;
  sportId: string;
  sourceMethod: string;
  trainSize: number;
  validationSize: number;
  holdoutSize: number;
  valObjectiveScore: number | null;
  holdoutObjectiveScore: number | null;
  holdoutRoiPct: number | null;
  holdoutBrier: number | null;
  holdoutLogLoss: number | null;
  isActive: boolean;
  createdAt: string;
}

interface DashboardPayload {
  lastRun: {
    id: string;
    scopeSport: string;
    matchesScanned: number;
    marketsEvaluated: number;
    valueCount: number;
    watchlistCount: number;
    noBetCount: number;
    excludedQuarantined: number;
    excludedStaleOrIncomplete: number;
    createdAt: string;
  } | null;
  upcomingFixturesInDb: number;
  counts: {
    totalScanned: number;
    todayCount: number;
    valueCount: number;
    watchlistCount: number;
    noBetCount: number;
    totalExposureRecommendedPct: number;
  };
  todayOpportunities: SelectionRecord[];
  bestValue: SelectionRecord[];
  allScanned: SelectionRecord[];
  facets: { sports: string[]; markets: string[] };
  performance: {
    status: 'ok' | 'insufficient_data';
    overall: {
      settledCount: number;
      hitRatePct: number | null;
      roiPct: number | null;
      brierScore: number | null;
      logLoss: number | null;
      ece: number | null;
      avgClvPct: number | null;
      totalProfitUnits: number;
    };
    byDecision: PerfGroup[];
    bySport: PerfGroup[];
    byMarket: PerfGroup[];
  };
  riskConfig: RiskConfig;
  rankingWeights: WeightRow[];
}

const fmtPct = (v: number | null | undefined, digits = 2, suffix = '%') =>
  v === null || v === undefined || !Number.isFinite(v) ? '—' : `${v.toFixed(digits)}${suffix}`;

const decisionBadgeClass = (d: SelectionRecord['decision']) => {
  if (d === 'VALUE') return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35';
  if (d === 'WATCHLIST') return 'bg-amber-500/15 text-amber-300 border-amber-500/35';
  return 'bg-slate-700/35 text-slate-300 border-slate-600/40';
};

export function BetSelectionSection({
  adminToken,
  onNotify,
}: {
  adminToken: string;
  onNotify: (msg: string, isError?: boolean) => void;
}) {
  const [data, setData] = useState<DashboardPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const [sportFilter, setSportFilter] = useState('all');
  const [marketFilter, setMarketFilter] = useState('all');
  const [decisionFilter, setDecisionFilter] = useState<'ALL' | 'VALUE' | 'WATCHLIST' | 'NO BET'>('ALL');
  const [todayOnly, setTodayOnly] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [showRiskPanel, setShowRiskPanel] = useState(false);
  const [riskDraft, setRiskDraft] = useState<RiskConfig | null>(null);

  const loadDashboard = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/bet-selection/dashboard');
      if (!res.ok) throw new Error('Failed to load Bet Selection dashboard');
      const json = (await res.json()) as DashboardPayload;
      setData(json);
      setRiskDraft(json.riskConfig);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to load Bet Selection data', true);
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void loadDashboard();
  }, [loadDashboard]);

  const handleRunScan = async () => {
    if (!adminToken) {
      onNotify('Unlock Admin session above to run and persist a new scan.', true);
      return;
    }
    setBusy(true);
    try {
      const res = await fetch('/api/bet-selection/scan', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ sportId: sportFilter }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Scan failed');
      onNotify(
        `Scan complete: ${json.matchesScanned} matches, ${json.marketsEvaluated} markets → ${json.valueCount} VALUE, ${json.watchlistCount} WATCHLIST, ${json.noBetCount} NO BET.`
      );
      await loadDashboard();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Scan failed', true);
    } finally {
      setBusy(false);
    }
  };

  const handleSettle = async () => {
    if (!adminToken) {
      onNotify('Unlock Admin session above to settle finished selections.', true);
      return;
    }
    setBusy(true);
    try {
      const res = await fetch('/api/bet-selection/settle', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ commissionPct: 0 }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Settlement failed');
      onNotify(`Settlement complete: ${json.settled} settled, ${json.skipped} skipped.`);
      await loadDashboard();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Settlement failed', true);
    } finally {
      setBusy(false);
    }
  };

  const handleLearnWeights = async () => {
    if (!adminToken) {
      onNotify('Unlock Admin session above to optimize sport ranking weights.', true);
      return;
    }
    const targetSport = sportFilter === 'all' ? 'football' : sportFilter;
    setBusy(true);
    try {
      const res = await fetch('/api/bet-selection/ranking-weights/learn', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ sportId: targetSport }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Weight learning failed');
      if (json.status === 'insufficient_data') {
        onNotify(json.reason, true);
      } else {
        onNotify(
          `Optimized ${targetSport} ranking weights on Validation: '${json.selectedProfile}' (Holdout ROI: ${json.holdoutReportOnly?.roiPct}%).`
        );
      }
      await loadDashboard();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to learn ranking weights', true);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveRisk = async () => {
    if (!adminToken || !riskDraft) {
      onNotify('Unlock Admin session above to update risk limits.', true);
      return;
    }
    setBusy(true);
    try {
      const res = await fetch('/api/bet-selection/risk-config', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify(riskDraft),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Risk policy update failed');
      onNotify('Risk & exposure limits updated.');
      setShowRiskPanel(false);
      await loadDashboard();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Invalid risk policy', true);
    } finally {
      setBusy(false);
    }
  };

  const todayIso = new Date().toISOString().slice(0, 10);
  const filteredRecords = useMemo(() => {
    const list = data?.allScanned ?? [];
    const q = searchQuery.trim().toLowerCase();
    return list.filter((r) => {
      if (sportFilter !== 'all' && r.sportId !== sportFilter) return false;
      if (marketFilter !== 'all' && r.marketType !== marketFilter) return false;
      if (decisionFilter !== 'ALL' && r.decision !== decisionFilter) return false;
      if (todayOnly && r.kickoffAt.slice(0, 10) !== todayIso) return false;
      if (q && !`${r.homeTeam} ${r.awayTeam} ${r.leagueName ?? ''} ${r.marketType} ${r.selectionKey}`.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [data, sportFilter, marketFilter, decisionFilter, todayOnly, searchQuery, todayIso]);

  const bestValue = useMemo(
    () => (data?.bestValue ?? []).filter((r) => (sportFilter === 'all' || r.sportId === sportFilter) && (marketFilter === 'all' || r.marketType === marketFilter)),
    [data, sportFilter, marketFilter]
  );

  const perf = data?.performance.overall;

  return (
    <div className="space-y-6">
      {/* Module Header & Controls */}
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 text-sky-400 text-xs font-semibold uppercase tracking-wider">
            <Target className="w-4 h-4" />
            Bet Selection &amp; Intelligence Engine
          </div>
          <h2 className="font-display font-bold text-xl text-white mt-1">
            Real Statistical Value Scanner &amp; Portfolio Risk Controls
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Scans verified prematch fixtures in SQLite across 1X2, DC, O/U, BTTS, AH, HT 1X2 &amp; ML. Strictly excludes quarantined, stale, incomplete, and uncalibrated edges.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleRunScan()}
            className="h-9 px-3.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-semibold inline-flex items-center gap-1.5"
          >
            <Play className="w-3.5 h-3.5" /> Run Scan
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleSettle()}
            className="h-9 px-3 rounded-lg bg-[#0E1830] hover:bg-slate-800 border border-slate-700 text-slate-200 text-xs font-medium inline-flex items-center gap-1.5"
          >
            <CheckCircle2 className="w-3.5 h-3.5 text-sky-400" /> Settle Finished
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleLearnWeights()}
            className="h-9 px-3 rounded-lg bg-[#0E1830] hover:bg-slate-800 border border-slate-700 text-slate-200 text-xs font-medium inline-flex items-center gap-1.5"
          >
            <Scale className="w-3.5 h-3.5 text-violet-400" /> Learn Weights
          </button>
          <button
            type="button"
            onClick={() => setShowRiskPanel((v) => !v)}
            className="h-9 px-3 rounded-lg bg-[#0E1830] hover:bg-slate-800 border border-slate-700 text-slate-200 text-xs font-medium inline-flex items-center gap-1.5"
          >
            <SlidersHorizontal className="w-3.5 h-3.5 text-amber-400" /> Risk Policy
          </button>
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadDashboard()}
            className="h-9 w-9 rounded-lg bg-[#0E1830] hover:bg-slate-800 border border-slate-700 text-slate-300 inline-flex items-center justify-center"
            aria-label="Refresh Bet Selection Dashboard"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* KPI Summary Strip */}
      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
        <div className="rounded-xl bg-[#080E1C] border border-slate-800/90 p-3.5">
          <div className="text-[11px] text-slate-400">Today&apos;s Opportunities</div>
          <div className="font-mono-num text-xl font-bold text-white mt-1">{data?.counts.todayCount ?? 0}</div>
          <div className="text-[10px] text-slate-500 mt-0.5">{data?.upcomingFixturesInDb ?? 0} prematch in SQLite</div>
        </div>
        <div className="rounded-xl bg-[#080E1C] border border-emerald-500/25 p-3.5">
          <div className="text-[11px] text-emerald-300">VALUE</div>
          <div className="font-mono-num text-xl font-bold text-emerald-400 mt-1">{data?.counts.valueCount ?? 0}</div>
          <div className="text-[10px] text-slate-500 mt-0.5">All gates verified</div>
        </div>
        <div className="rounded-xl bg-[#080E1C] border border-amber-500/25 p-3.5">
          <div className="text-[11px] text-amber-300">WATCHLIST</div>
          <div className="font-mono-num text-xl font-bold text-amber-400 mt-1">{data?.counts.watchlistCount ?? 0}</div>
          <div className="text-[10px] text-slate-500 mt-0.5">Needs confirmation</div>
        </div>
        <div className="rounded-xl bg-[#080E1C] border border-slate-800/90 p-3.5">
          <div className="text-[11px] text-slate-400">NO BET</div>
          <div className="font-mono-num text-xl font-bold text-slate-200 mt-1">{data?.counts.noBetCount ?? 0}</div>
          <div className="text-[10px] text-slate-500 mt-0.5">{data?.counts.totalScanned ?? 0} scanned total</div>
        </div>
        <div className="rounded-xl bg-[#080E1C] border border-slate-800/90 p-3.5">
          <div className="text-[11px] text-slate-400">Settled Hit / ROI</div>
          <div className="font-mono-num text-lg font-bold text-white mt-1">
            {fmtPct(perf?.hitRatePct, 1)} <span className="text-slate-600">/</span> {fmtPct(perf?.roiPct, 1)}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">n={perf?.settledCount ?? 0} settled · CLV {fmtPct(perf?.avgClvPct, 2)}</div>
        </div>
        <div className="rounded-xl bg-[#080E1C] border border-slate-800/90 p-3.5">
          <div className="text-[11px] text-slate-400">Recommended Exposure</div>
          <div className="font-mono-num text-xl font-bold text-sky-400 mt-1">
            {fmtPct(data?.counts.totalExposureRecommendedPct, 2)}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">Daily cap {data?.riskConfig.dailyExposureCapPct ?? 12}%</div>
        </div>
      </div>

      {/* Collapsible Risk & Exposure Policy Editor */}
      {showRiskPanel && riskDraft && (
        <div className="rounded-2xl bg-[#080E1C] border border-amber-500/30 p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <Shield className="w-4 h-4 text-amber-400" />
              Bankroll Exposure &amp; Selection Thresholds
            </div>
            <button
              type="button"
              onClick={() => void handleSaveRisk()}
              disabled={busy || !adminToken}
              className="h-8 px-3 rounded-lg bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white text-xs font-semibold"
            >
              Save Policy (Admin)
            </button>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3 text-xs">
            {(
              [
                ['kellyMultiplier', 'Kelly Multiplier (0..1)'],
                ['maxSelectionCapPct', 'Max Selection Cap %'],
                ['perMatchCapPct', 'Per Match Cap %'],
                ['perMarketCapPct', 'Per Market Cap %'],
                ['maxCorrelatedExposurePct', 'Correlation Cap %'],
                ['dailyExposureCapPct', 'Daily Exposure Cap %'],
                ['minEdgePct', 'Min VALUE Edge %'],
                ['minSampleSize', 'Min Sport Sample (n)'],
                ['minTeamMatches', 'Min Team Matches'],
                ['minDataQuality', 'Min Data Quality'],
                ['maxOddsAgeHours', 'Max Odds Age (h)'],
                ['minModelAgreementPct', 'Min Model Agreement %'],
              ] as Array<[keyof RiskConfig, string]>
            ).map(([key, label]) => (
              <label key={key} className="space-y-1">
                <span className="text-[11px] text-slate-400 block">{label}</span>
                <input
                  type="number"
                  step="any"
                  value={riskDraft[key]}
                  onChange={(e) => setRiskDraft({ ...riskDraft, [key]: Number(e.target.value) })}
                  className="w-full h-8 px-2.5 rounded-lg bg-[#070D19] border border-slate-700 text-white font-mono-num focus:outline-none focus:border-sky-500"
                />
              </label>
            ))}
          </div>
        </div>
      )}

      {/* Best Value Opportunities */}
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <h3 className="font-display font-semibold text-base text-white flex items-center gap-2">
            <TrendingUp className="w-4 h-4 text-emerald-400" />
            Best Value Opportunities
          </h3>
          {data?.lastRun && (
            <span className="text-[11px] text-slate-400 font-mono-num">
              Last scan: {new Date(data.lastRun.createdAt).toLocaleString()} · Excluded: {data.lastRun.excludedQuarantined} quarantined, {data.lastRun.excludedStaleOrIncomplete} stale/incomplete
            </span>
          )}
        </div>
        {bestValue.length === 0 ? (
          <div className="rounded-xl border border-slate-800 bg-[#070D19]/70 p-6 text-center text-xs text-slate-400">
            No verified <span className="text-emerald-300 font-semibold">VALUE</span> opportunities passed all provenance, calibration, agreement, sample-size, and uncertainty-adjusted EV gates. This engine intentionally returns <span className="font-semibold text-slate-200">NO BET</span> rather than forcing weak picks.
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
            {bestValue.map((item) => (
              <div
                key={item.id}
                className="rounded-xl border border-emerald-500/30 bg-emerald-500/[0.04] p-4 flex flex-col justify-between gap-3"
              >
                <div>
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="text-sky-300 font-medium uppercase">{item.sportId} · {item.leagueName ?? 'Verified League'}</span>
                    <span className="font-mono-num px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 font-semibold">
                      Rank {item.rankingScore.toFixed(1)}
                    </span>
                  </div>
                  <div className="text-sm font-semibold text-white mt-1.5">
                    {item.homeTeam} vs {item.awayTeam}
                  </div>
                  <div className="text-xs text-slate-300 mt-0.5">
                    {item.marketType} {item.line !== null ? `(${item.line > 0 ? `+${item.line}` : item.line})` : ''} · Pick:{' '}
                    <span className="text-emerald-300 font-semibold uppercase">{item.selectionKey}</span> @{' '}
                    <span className="font-mono-num text-white">{item.oddsDecimal?.toFixed(2)}</span>
                  </div>
                </div>
                <div className="grid grid-cols-3 gap-2 text-[11px] font-mono-num border-t border-slate-800/80 pt-2.5">
                  <div>
                    <div className="text-slate-500">EV / Adj EV</div>
                    <div className="text-emerald-300 font-semibold">
                      {fmtPct(item.evPct, 1)} / {fmtPct(item.uncertaintyAdjustedEvPct, 1)}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Model / Fair</div>
                    <div className="text-white">
                      {fmtPct(item.calibratedModelProb !== null ? item.calibratedModelProb * 100 : null, 1)} / {fmtPct(item.fairProb !== null ? item.fairProb * 100 : null, 1)}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Stake Cap</div>
                    <div className="text-sky-300 font-semibold">{fmtPct(item.recommendedStakePct, 2)}</div>
                  </div>
                </div>
                {item.risk.correlationWarning && (
                  <div className="text-[10px] text-amber-300 flex items-center gap-1">
                    <AlertTriangle className="w-3 h-3 shrink-0" /> Correlated same-match selection (exposure reduced).
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Filters & All Matches Scanned Table */}
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <h3 className="font-display font-semibold text-base text-white flex items-center gap-2">
            <Filter className="w-4 h-4 text-sky-400" />
            All Matches Scanned ({filteredRecords.length})
          </h3>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-2.5" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search team or market..."
                className="h-8 pl-8 pr-2.5 rounded-lg bg-[#070D19] border border-slate-700 text-white placeholder:text-slate-500 focus:outline-none focus:border-sky-500 w-44"
              />
            </div>
            <select
              value={sportFilter}
              onChange={(e) => setSportFilter(e.target.value)}
              className="h-8 px-2 rounded-lg bg-[#070D19] border border-slate-700 text-slate-200"
            >
              <option value="all">All Sports</option>
              {(data?.facets.sports ?? ['football', 'basketball', 'tennis', 'hockey']).map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
            <select
              value={marketFilter}
              onChange={(e) => setMarketFilter(e.target.value)}
              className="h-8 px-2 rounded-lg bg-[#070D19] border border-slate-700 text-slate-200"
            >
              <option value="all">All Markets</option>
              {(data?.facets.markets ?? ['1X2', 'DC', 'OU', 'BTTS', 'AH', 'HT_1X2', 'ML']).map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
            <select
              value={decisionFilter}
              onChange={(e) => setDecisionFilter(e.target.value as typeof decisionFilter)}
              className="h-8 px-2 rounded-lg bg-[#070D19] border border-slate-700 text-slate-200"
            >
              <option value="ALL">All Statuses</option>
              <option value="VALUE">VALUE</option>
              <option value="WATCHLIST">WATCHLIST</option>
              <option value="NO BET">NO BET</option>
            </select>
            <label className="inline-flex items-center gap-1.5 text-slate-300 px-2">
              <input
                type="checkbox"
                checked={todayOnly}
                onChange={(e) => setTodayOnly(e.target.checked)}
                className="rounded border-slate-600"
              />
              Today only
            </label>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800 text-[11px] uppercase tracking-wider text-slate-400">
                <th className="py-2.5 pr-3">Fixture</th>
                <th className="py-2.5 pr-3">Market / Pick</th>
                <th className="py-2.5 pr-3">Odds</th>
                <th className="py-2.5 pr-3">Model / Fair</th>
                <th className="py-2.5 pr-3">EV / Adj EV</th>
                <th className="py-2.5 pr-3">Conf / DQ</th>
                <th className="py-2.5 pr-3">Rank</th>
                <th className="py-2.5 pr-3">Stake %</th>
                <th className="py-2.5 pr-3">Status</th>
                <th className="py-2.5 text-right">Explain</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {filteredRecords.length === 0 ? (
                <tr>
                  <td colSpan={10} className="py-8 text-center text-slate-400">
                    {data?.lastRun
                      ? 'No scanned records match your current filters.'
                      : 'No scan has been executed yet. Import verified prematch fixtures/odds and click Run Scan (Admin).'}
                  </td>
                </tr>
              ) : (
                filteredRecords.map((r) => {
                  const open = expandedId === r.id;
                  return (
                    <Fragment key={r.id}>
                      <tr className="hover:bg-[#0E1830]/60 transition-colors">
                        <td className="py-2.5 pr-3">
                          <div className="font-medium text-white">{r.homeTeam} vs {r.awayTeam}</div>
                          <div className="text-[10px] text-slate-500">
                            {r.sportId} · {r.leagueName ?? '—'} · {r.kickoffAt.slice(0, 16).replace('T', ' ')}
                          </div>
                        </td>
                        <td className="py-2.5 pr-3">
                          <div className="text-slate-200 font-medium">
                            {r.marketType} {r.line !== null ? r.line : ''} · <span className="text-sky-300 uppercase">{r.selectionKey}</span>
                          </div>
                          <div className="text-[10px] text-slate-500">
                            {r.bookmakerId ?? 'no bookmaker'} · {r.oddsStatus}
                          </div>
                        </td>
                        <td className="py-2.5 pr-3 font-mono-num text-white">
                          {r.oddsDecimal !== null ? r.oddsDecimal.toFixed(2) : '—'}
                        </td>
                        <td className="py-2.5 pr-3 font-mono-num text-slate-200">
                          {fmtPct(r.calibratedModelProb !== null ? r.calibratedModelProb * 100 : null, 1)} / {fmtPct(r.fairProb !== null ? r.fairProb * 100 : null, 1)}
                        </td>
                        <td className={`py-2.5 pr-3 font-mono-num font-semibold ${(r.evPct ?? -1) > 0 ? 'text-emerald-300' : 'text-slate-400'}`}>
                          {fmtPct(r.evPct, 1)} / {fmtPct(r.uncertaintyAdjustedEvPct, 1)}
                        </td>
                        <td className="py-2.5 pr-3 font-mono-num text-slate-300">
                          {r.modelAgreementPct ?? '—'}% / {r.dataQualityScore?.toFixed(0) ?? '—'}
                        </td>
                        <td className="py-2.5 pr-3 font-mono-num text-white">{r.rankingScore.toFixed(1)}</td>
                        <td className="py-2.5 pr-3 font-mono-num text-sky-300">
                          {r.decision === 'VALUE' ? fmtPct(r.recommendedStakePct, 2) : '0.00%'}
                        </td>
                        <td className="py-2.5 pr-3">
                          <span className={`inline-flex px-2 py-0.5 rounded-full border text-[10px] font-semibold ${decisionBadgeClass(r.decision)}`}>
                            {r.decision}
                          </span>
                          {r.settledAt && (
                            <div className="text-[10px] text-slate-400 mt-0.5 font-mono-num">
                              {r.actualOutcome} ({r.profitUnits !== null && r.profitUnits >= 0 ? `+${r.profitUnits}` : r.profitUnits}u)
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 text-right">
                          <button
                            type="button"
                            onClick={() => setExpandedId(open ? null : r.id)}
                            className="p-1 rounded-md text-slate-400 hover:text-white hover:bg-slate-800"
                            aria-label="Toggle explanation"
                          >
                            {open ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                          </button>
                        </td>
                      </tr>
                      {open && (
                        <tr key={`${r.id}-exp`} className="bg-[#070D19]/90">
                          <td colSpan={10} className="p-4">
                            <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 text-xs">
                              <div className="space-y-2">
                                <div className="font-semibold text-sky-300 flex items-center gap-1.5">
                                  <Activity className="w-3.5 h-3.5" /> Model &amp; Calibration Breakdown
                                </div>
                                <div className="text-[11px] text-slate-400">
                                  Calibration: <span className="text-white">{r.calibrationStatus}</span> · Sample n={r.sportSampleSize} (min team {r.minTeamMatches}) · Uncertainty ±{fmtPct(r.explanation.uncertaintyStdPct, 1)}
                                </div>
                                {r.explanation.modelBreakdown && (
                                  <div className="space-y-1">
                                    {r.explanation.modelBreakdown.map((mb) => (
                                      <div key={mb.model} className="flex justify-between font-mono-num text-[11px] text-slate-300 bg-[#080E1C] px-2 py-1 rounded">
                                        <span>{mb.label} ({mb.weightPct}%)</span>
                                        <span>H {mb.home}% · D {mb.draw}% · A {mb.away}%</span>
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>

                              <div className="space-y-2">
                                <div className="font-semibold text-emerald-300">Selection Gates &amp; Explanation</div>
                                <ul className="space-y-1 text-[11px]">
                                  {(r.explanation.gatesPassed ?? []).map((g, i) => (
                                    <li key={`p-${i}`} className="text-emerald-300/90">✓ {g}</li>
                                  ))}
                                  {(r.explanation.gatesFailed ?? r.reasons).map((f, i) => (
                                    <li key={`f-${i}`} className="text-rose-300/90">✗ {f}</li>
                                  ))}
                                </ul>
                              </div>

                              <div className="space-y-2">
                                <div className="font-semibold text-amber-300">Risk, Provenance &amp; Ranking</div>
                                <div className="text-[11px] text-slate-300 space-y-1">
                                  <div>Odds provenance: <span className="text-white">{r.oddsStatus}</span> · Movement: <span className="font-mono-num">{fmtPct(r.marketMovementPct, 2)}</span> · CLV: <span className="font-mono-num">{fmtPct(r.clvPct, 2)}</span></div>
                                  <div>Ranking weights: <span className="text-sky-300">{r.rankingWeightsSource}</span></div>
                                  <div>Applied caps: <span className="text-slate-400">{(r.risk.appliedCaps ?? []).length ? r.risk.appliedCaps?.join(', ') : 'none'}</span></div>
                                  {r.risk.analytics?.riskOfRuin && (
                                    <div className="text-amber-300/90">
                                      Approx. Risk of Ruin: {r.risk.analytics.riskOfRuin.pct}% (simplified model, not exact) · 95% DD est: {r.risk.analytics.drawdown?.estimated95PctOver30Positions}%
                                    </div>
                                  )}
                                </div>
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Feedback & Per-Sport Ranking Weights */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 space-y-3">
          <h3 className="font-display font-semibold text-base text-white flex items-center gap-2">
            <BarChart2 className="w-4 h-4 text-sky-400" />
            Feedback &amp; Learning Performance (Immutable Ledger)
          </h3>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs font-mono-num">
            <div className="p-2.5 rounded-lg bg-[#070D19] border border-slate-800">
              <div className="text-[10px] text-slate-500">Brier Score</div>
              <div className="text-white font-semibold mt-0.5">{perf?.brierScore !== null && perf?.brierScore !== undefined ? perf.brierScore.toFixed(4) : '—'}</div>
            </div>
            <div className="p-2.5 rounded-lg bg-[#070D19] border border-slate-800">
              <div className="text-[10px] text-slate-500">Log Loss</div>
              <div className="text-white font-semibold mt-0.5">{perf?.logLoss !== null && perf?.logLoss !== undefined ? perf.logLoss.toFixed(4) : '—'}</div>
            </div>
            <div className="p-2.5 rounded-lg bg-[#070D19] border border-slate-800">
              <div className="text-[10px] text-slate-500">ECE</div>
              <div className="text-white font-semibold mt-0.5">{perf?.ece !== null && perf?.ece !== undefined ? `${(perf.ece * 100).toFixed(2)}%` : '—'}</div>
            </div>
            <div className="p-2.5 rounded-lg bg-[#070D19] border border-slate-800">
              <div className="text-[10px] text-slate-500">Net Profit</div>
              <div className={`font-semibold mt-0.5 ${(perf?.totalProfitUnits ?? 0) >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>
                {perf?.settledCount ? `${perf.totalProfitUnits >= 0 ? '+' : ''}${perf.totalProfitUnits.toFixed(2)}u` : '—'}
              </div>
            </div>
          </div>
          {(data?.performance.byDecision ?? []).length === 0 ? (
            <div className="text-xs text-slate-400 pt-2">
              No settled selections yet. Losses and wins are permanently locked via SQLite immutability triggers.
            </div>
          ) : (
            <div className="space-y-1.5 text-xs pt-1">
              {data!.performance.byDecision.map((g) => (
                <div key={g.key} className="flex items-center justify-between bg-[#070D19] border border-slate-800/80 rounded-lg px-3 py-2 font-mono-num">
                  <span className="font-semibold text-slate-200">{g.key} (n={g.settledCount})</span>
                  <span className="text-slate-300">Hit {fmtPct(g.hitRatePct, 1)} · ROI {fmtPct(g.roiPct, 1)} · CLV {fmtPct(g.avgClvPct, 2)}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 space-y-3">
          <h3 className="font-display font-semibold text-base text-white flex items-center gap-2">
            <Scale className="w-4 h-4 text-violet-400" />
            Per-Sport Ranking Weights (Validation-Selected)
          </h3>
          {(data?.rankingWeights ?? []).length === 0 ? (
            <div className="text-xs text-slate-400">
              No sport-specific weights optimized yet (requires ≥60 settled selections per sport). Conservative defaults are active without claiming optimality.
            </div>
          ) : (
            <div className="space-y-2 text-xs">
              {data!.rankingWeights.slice(0, 6).map((w) => (
                <div key={w.id} className="p-3 rounded-lg bg-[#070D19] border border-slate-800 flex items-center justify-between gap-2">
                  <div>
                    <div className="text-white font-semibold uppercase">{w.sportId} · {w.sourceMethod}</div>
                    <div className="text-[10px] text-slate-500 font-mono-num">
                      Train {w.trainSize} / Val {w.validationSize} / Holdout {w.holdoutSize} (report-only)
                    </div>
                  </div>
                  <div className="text-right font-mono-num text-[11px]">
                    <div className="text-emerald-300">Holdout ROI {fmtPct(w.holdoutRoiPct, 1)}</div>
                    <div className="text-slate-400">Brier {w.holdoutBrier?.toFixed(4) ?? '—'}</div>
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
