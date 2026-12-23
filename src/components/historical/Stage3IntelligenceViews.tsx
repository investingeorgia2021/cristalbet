import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Cpu,
  Play,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trophy,
} from 'lucide-react';

interface ModelDescriptor {
  id: string;
  label: string;
  domain: string;
  requiresOptionalData: boolean;
  optionalDataKey?: string;
}

interface TournamentCandidate {
  modelId: string;
  isBaseline: boolean;
  trainLogLoss: number;
  valLogLoss: number;
  valBrier: number;
  valEce: number;
  valAccuracy: number;
  holdoutLogLoss: number;
  holdoutBrier: number;
  holdoutEce: number;
  overfittingGap: number;
  vsBaselinePValue: number | null;
  statisticallySignificant: boolean;
  bmaWeight: number;
  perfWeight: number;
}

interface TournamentFoldMetric {
  foldIndex: number;
  label: string;
  trainStart: string;
  trainEnd: string;
  trainSamples: number;
  validationStart: string;
  validationEnd: string;
  validationSamples: number;
  testStart: string;
  testEnd: string;
  testSamples: number;
  selectedModel: string;
  ensembleWeights: Record<string, number>;
  metrics: {
    bestSingleLogLoss: number;
    bestSingleBrier: number;
    bestSingleEce: number;
    ensembleLogLoss: number;
    ensembleBrier: number;
    ensembleEce: number;
  };
  evaluationTimestamp: string;
}

interface TournamentRun {
  id: string;
  sportId: string;
  marketType: string;
  status: string;
  evaluationScheme?: string;
  inferenceNote?: string;
  eceMethod?: string;
  walkForwardFolds?: number;
  foldMetrics?: TournamentFoldMetric[];
  sampleSize: number;
  trainSize: number;
  valSize: number;
  holdoutSize: number;
  candidates: TournamentCandidate[];
  bestModel: string | null;
  ensemble: {
    weights?: Record<string, number>;
    valLogLoss?: number;
    valBrier?: number;
    holdoutLogLoss?: number;
    holdoutBrier?: number;
    beatsBestSingleOnVal?: boolean;
    holdoutVerified?: boolean;
    promotionEligible?: boolean;
    promoted?: boolean;
    activeModelDeployed?: boolean;
    deploymentStatus?: string;
  };
  promotionEligible?: boolean;
  deploymentStatus?: string;
  ensemblePromoted: boolean;
  ensembleReason: string;
  warnings: string[];
  createdAt: string;
}

interface SimulationResult {
  id: string | null;
  sportId: string;
  homeTeam: string;
  awayTeam: string;
  simulationCount: number;
  randomSeed: number;
  modelVersion: string;
  disclaimer: string;
  distribution: {
    outcome: { home: number; draw: number; away: number };
    btts?: { yes: number; no: number };
    expectedScore: { home: number; away: number; total: number; margin: number };
    topScores: Array<{ score: string; probability: number }>;
    quantiles?: {
      totalP10: number;
      totalP50: number;
      totalP90: number;
      marginP10: number;
      marginP50: number;
      marginP90: number;
    };
  };
  uncertainty: {
    homeCi95: [number, number];
    drawCi95: [number, number] | null;
    awayCi95: [number, number];
    mcStandardErrorHome: number;
  };
  convergence: {
    halfRunHomeProb: number;
    fullRunHomeProb: number;
    halfToFullDiff: number;
    maxBatchDiff: number;
    converged: boolean;
  };
}

interface UncertaintyReport {
  uncertainty: {
    predictiveUncertainty: number;
    modelUncertainty: number;
    dataUncertainty: number;
    modelDisagreementPp: number;
    probabilityStability: number;
    probability: { home: number; draw: number; away: number };
    confidenceScore: number;
    confidenceLevel: 'Low' | 'Medium' | 'High';
    confidenceCapReason: string | null;
  };
}

export function Stage3IntelligenceSection({
  adminToken,
  onNotify,
}: {
  adminToken: string;
  onNotify: (text: string, isError?: boolean) => void;
}) {
  const [sportId, setSportId] = useState<'football' | 'basketball' | 'tennis'>('football');
  const [homeTeam, setHomeTeam] = useState('Team A');
  const [awayTeam, setAwayTeam] = useState('Team B');
  const [simCount, setSimCount] = useState(10000);
  const [seed, setSeed] = useState(20260301);

  const [registry, setRegistry] = useState<Record<string, ModelDescriptor[]>>({});
  const [tournaments, setTournaments] = useState<TournamentRun[]>([]);
  const [simResult, setSimResult] = useState<SimulationResult | null>(null);
  const [uncReport, setUncReport] = useState<UncertaintyReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<'sim' | 'tourn' | 'cal' | null>(null);

  const loadMeta = useCallback(async () => {
    setLoading(true);
    try {
      const [mRes, tRes] = await Promise.all([
        fetch('/api/stage3/models'),
        fetch('/api/stage3/tournaments?limit=10'),
      ]);
      if (mRes.ok) {
        const mJson = (await mRes.json()) as { sports?: Record<string, ModelDescriptor[]> };
        setRegistry(mJson.sports ?? {});
      }
      if (tRes.ok) {
        const tJson = (await tRes.json()) as { tournaments?: TournamentRun[] };
        setTournaments(tJson.tournaments ?? []);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to load Stage 3 engine metadata', true);
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void loadMeta();
  }, [loadMeta]);

  const handleRunSimulation = async () => {
    setBusy('sim');
    try {
      const [sRes, uRes] = await Promise.all([
        fetch('/api/stage3/simulate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sportId,
            homeTeam,
            awayTeam,
            simulationCount: simCount,
            randomSeed: seed,
            persist: true,
          }),
        }),
        fetch('/api/stage3/uncertainty', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sportId, homeTeam, awayTeam }),
        }),
      ]);
      const sJson = await sRes.json();
      if (!sRes.ok) throw new Error(sJson.error || 'Simulation failed');
      setSimResult(sJson as SimulationResult);
      if (uRes.ok) {
        setUncReport((await uRes.json()) as UncertaintyReport);
      }
      onNotify(
        `Monte Carlo simulation completed (${sJson.simulationCount} runs, seed=${sJson.randomSeed}, converged=${sJson.convergence?.converged}).`
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Simulation failed', true);
    } finally {
      setBusy(null);
    }
  };

  const handleRunTournament = async () => {
    if (!adminToken) {
      onNotify('Unlock admin write access to run a walk-forward Model Tournament.', true);
      return;
    }
    setBusy('tourn');
    try {
      const res = await fetch('/api/stage3/tournament/run', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ sportId, minSample: 40 }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Tournament failed');
      onNotify(
        json.status === 'insufficient_data'
          ? `Tournament recorded as insufficient_data (${json.sampleSize} post-warmup matches).`
          : `Tournament complete: best=${json.bestModel}, ensemble promoted=${json.ensemble?.promoted}.`
      );
      await loadMeta();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Tournament failed', true);
    } finally {
      setBusy(null);
    }
  };

  const handleEvalCalibration = async () => {
    if (!adminToken) {
      onNotify('Unlock admin write access to run Stage 3 calibration evaluation.', true);
      return;
    }
    setBusy('cal');
    try {
      const res = await fetch('/api/stage3/calibration/evaluate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ sportId }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Calibration evaluation failed');
      onNotify(
        json.status === 'insufficient_data'
          ? `Calibration evaluation: insufficient settled tracking rows (${json.sampleSize}/${json.minRequired}).`
          : `Calibration evaluated: winner=${json.selectedMethod}, drift detected=${json.drift?.detected}.`
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Calibration evaluation failed', true);
    } finally {
      setBusy(null);
    }
  };

  const activeModels = registry[sportId] ?? [];
  const latestTourn = tournaments.find((t) => t.sportId === sportId) ?? tournaments[0] ?? null;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 flex flex-col xl:flex-row xl:items-center justify-between gap-4">
        <div>
          <h2 className="font-display font-bold text-lg text-white flex items-center gap-2">
            <Sparkles className="w-5 h-5 text-sky-400" />
            Stage 3: Advanced Predictive Intelligence &amp; Simulation Engine
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Sport-specific models · Strictly leakage-free features · Seeded Monte Carlo + convergence · BMA/Inverse-Brier Ensemble · Walk-forward Tournament.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void loadMeta()}
            disabled={loading}
            className="h-9 px-3 rounded-lg bg-[#0E1830] hover:bg-slate-800 border border-slate-700 text-xs text-slate-200 inline-flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          <button
            type="button"
            onClick={() => void handleEvalCalibration()}
            disabled={busy !== null || !adminToken}
            className="h-9 px-3 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 disabled:opacity-45 border border-emerald-500/40 text-xs font-semibold text-emerald-200 inline-flex items-center gap-1.5"
          >
            <ShieldCheck className="w-3.5 h-3.5" />
            {busy === 'cal' ? 'Evaluating...' : 'Evaluate Calibration'}
          </button>
          <button
            type="button"
            onClick={() => void handleRunTournament()}
            disabled={busy !== null || !adminToken}
            className="h-9 px-3.5 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-45 text-xs font-semibold text-white inline-flex items-center gap-1.5"
          >
            <Trophy className="w-3.5 h-3.5" />
            {busy === 'tourn' ? 'Running...' : 'Run Model Tournament'}
          </button>
        </div>
      </div>

      {/* Sport-Specific Model Registry */}
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-sm font-semibold text-white flex items-center gap-2">
            <Cpu className="w-4 h-4 text-sky-400" />
            Sport-Specific Model Registry
          </h3>
          <div className="flex items-center gap-1.5">
            {(['football', 'basketball', 'tennis'] as const).map((sp) => (
              <button
                key={sp}
                type="button"
                onClick={() => setSportId(sp)}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium capitalize border ${
                  sportId === sp
                    ? 'bg-blue-600/25 border-blue-500/50 text-sky-200'
                    : 'bg-[#070D19] border-slate-800 text-slate-400 hover:text-white'
                }`}
              >
                {sp}
              </button>
            ))}
          </div>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
          {activeModels.map((m) => (
            <div key={m.id} className="rounded-xl bg-[#070D19] border border-slate-800 p-3 text-xs">
              <div className="font-semibold text-white">{m.label}</div>
              <div className="text-[11px] font-mono text-sky-300 mt-0.5">
                {m.id} · domain: {m.domain}
              </div>
              {m.requiresOptionalData && (
                <div className="text-[11px] text-amber-300/90 mt-1">
                  Optional data: {m.optionalDataKey}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>

      {/* Interactive Seeded Monte Carlo Simulator */}
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 space-y-4">
        <h3 className="text-sm font-semibold text-white flex items-center gap-2">
          <BarChart3 className="w-4 h-4 text-sky-400" />
          Reproducible Monte Carlo Simulator &amp; Convergence Check
        </h3>
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
          <input
            type="text"
            value={homeTeam}
            onChange={(e) => setHomeTeam(e.target.value)}
            placeholder="Home / Player 1"
            className="h-9 px-3 rounded-lg bg-[#070D19] border border-slate-700 text-xs text-white"
          />
          <input
            type="text"
            value={awayTeam}
            onChange={(e) => setAwayTeam(e.target.value)}
            placeholder="Away / Player 2"
            className="h-9 px-3 rounded-lg bg-[#070D19] border border-slate-700 text-xs text-white"
          />
          <input
            type="number"
            min={200}
            max={100000}
            step={500}
            value={simCount}
            onChange={(e) => setSimCount(Number(e.target.value))}
            className="h-9 px-3 rounded-lg bg-[#070D19] border border-slate-700 text-xs text-white font-mono"
            title="Simulation count"
          />
          <input
            type="number"
            value={seed}
            onChange={(e) => setSeed(Number(e.target.value))}
            className="h-9 px-3 rounded-lg bg-[#070D19] border border-slate-700 text-xs text-white font-mono"
            title="Random seed"
          />
          <button
            type="button"
            onClick={() => void handleRunSimulation()}
            disabled={busy !== null}
            className="h-9 px-4 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-xs font-semibold text-white inline-flex items-center justify-center gap-1.5"
          >
            <Play className="w-3.5 h-3.5" />
            {busy === 'sim' ? 'Simulating...' : 'Run Simulation'}
          </button>
        </div>

        {simResult && (
          <div className="space-y-4 pt-2 border-t border-slate-800/80">
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-[11px] text-amber-200 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              {simResult.disclaimer}
            </div>
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
              <div className="rounded-xl bg-[#070D19] border border-slate-800 p-3">
                <div className="text-slate-400">Home / P1 Prob</div>
                <div className="text-xl font-bold text-white mt-0.5">
                  {(simResult.distribution.outcome.home * 100).toFixed(1)}%
                </div>
                <div className="text-[11px] font-mono text-slate-400">
                  95% CI: {(simResult.uncertainty.homeCi95[0] * 100).toFixed(1)}–{(simResult.uncertainty.homeCi95[1] * 100).toFixed(1)}%
                </div>
              </div>
              <div className="rounded-xl bg-[#070D19] border border-slate-800 p-3">
                <div className="text-slate-400">{simResult.sportId === 'football' ? 'Draw Prob' : 'Expected Margin'}</div>
                <div className="text-xl font-bold text-white mt-0.5">
                  {simResult.sportId === 'football'
                    ? `${(simResult.distribution.outcome.draw * 100).toFixed(1)}%`
                    : simResult.distribution.expectedScore.margin.toFixed(2)}
                </div>
                <div className="text-[11px] font-mono text-slate-400">
                  Expected Total: {simResult.distribution.expectedScore.total.toFixed(2)}
                </div>
              </div>
              <div className="rounded-xl bg-[#070D19] border border-slate-800 p-3">
                <div className="text-slate-400">Away / P2 Prob</div>
                <div className="text-xl font-bold text-white mt-0.5">
                  {(simResult.distribution.outcome.away * 100).toFixed(1)}%
                </div>
                <div className="text-[11px] font-mono text-slate-400">
                  95% CI: {(simResult.uncertainty.awayCi95[0] * 100).toFixed(1)}–{(simResult.uncertainty.awayCi95[1] * 100).toFixed(1)}%
                </div>
              </div>
              <div className="rounded-xl bg-[#070D19] border border-slate-800 p-3">
                <div className="text-slate-400">Convergence Status</div>
                <div
                  className={`text-xl font-bold mt-0.5 ${
                    simResult.convergence.converged ? 'text-emerald-300' : 'text-amber-300'
                  }`}
                >
                  {simResult.convergence.converged ? 'Converged' : 'Check N'}
                </div>
                <div className="text-[11px] font-mono text-slate-400">
                  SE: {simResult.uncertainty.mcStandardErrorHome.toFixed(4)} · Δ: {simResult.convergence.halfToFullDiff.toFixed(4)}
                </div>
              </div>
            </div>

            {simResult.distribution.topScores.length > 0 && (
              <div>
                <div className="text-[11px] text-slate-400 mb-2">Most Probable Simulated Scorelines</div>
                <div className="flex flex-wrap gap-2">
                  {simResult.distribution.topScores.slice(0, 8).map((sc) => (
                    <span
                      key={sc.score}
                      className="px-2.5 py-1 rounded-lg bg-[#070D19] border border-slate-700 text-xs font-mono text-slate-200"
                    >
                      {sc.score}: {(sc.probability * 100).toFixed(1)}%
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Uncertainty Decomposition (Probability vs Confidence strictly separated) */}
      {uncReport && (
        <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5">
          <h3 className="text-sm font-semibold text-white flex items-center gap-2 mb-3">
            <Activity className="w-4 h-4 text-sky-400" />
            Prediction Uncertainty Decomposition (Probability ≠ Confidence)
          </h3>
          <div className="grid grid-cols-2 lg:grid-cols-5 gap-3 text-xs">
            <div className="rounded-xl bg-[#070D19] border border-slate-800 p-3">
              <div className="text-slate-400">Confidence Level</div>
              <div className="text-lg font-bold text-white mt-0.5">
                {uncReport.uncertainty.confidenceLevel} ({uncReport.uncertainty.confidenceScore})
              </div>
            </div>
            <div className="rounded-xl bg-[#070D19] border border-slate-800 p-3">
              <div className="text-slate-400">Predictive Uncert.</div>
              <div className="text-lg font-bold font-mono text-white mt-0.5">
                {uncReport.uncertainty.predictiveUncertainty.toFixed(3)}
              </div>
            </div>
            <div className="rounded-xl bg-[#070D19] border border-slate-800 p-3">
              <div className="text-slate-400">Model Uncert.</div>
              <div className="text-lg font-bold font-mono text-white mt-0.5">
                {uncReport.uncertainty.modelUncertainty.toFixed(3)}
              </div>
            </div>
            <div className="rounded-xl bg-[#070D19] border border-slate-800 p-3">
              <div className="text-slate-400">Data Uncert.</div>
              <div className="text-lg font-bold font-mono text-white mt-0.5">
                {uncReport.uncertainty.dataUncertainty.toFixed(3)}
              </div>
            </div>
            <div className="rounded-xl bg-[#070D19] border border-slate-800 p-3">
              <div className="text-slate-400">Model Spread</div>
              <div className="text-lg font-bold font-mono text-white mt-0.5">
                {uncReport.uncertainty.modelDisagreementPp.toFixed(1)}pp
              </div>
            </div>
          </div>
          {uncReport.uncertainty.confidenceCapReason && (
            <p className="text-[11px] text-amber-300 mt-3">{uncReport.uncertainty.confidenceCapReason}</p>
          )}
        </div>
      )}

      {/* Model Tournament Leaderboard */}
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <h3 className="text-sm font-semibold text-white flex items-center gap-2">
            <Trophy className="w-4 h-4 text-sky-400" />
            Walk-Forward Model Tournament &amp; Dynamic Ensemble
          </h3>
          {latestTourn && (
            <span className="text-[11px] font-mono text-slate-400">
              {latestTourn.sportId} · n={latestTourn.sampleSize} (train {latestTourn.trainSize} / val {latestTourn.valSize} / holdout {latestTourn.holdoutSize}) · folds={latestTourn.walkForwardFolds ?? 0} · ece={latestTourn.eceMethod ?? 'binary_home_win'}
            </span>
          )}
        </div>
        {!latestTourn ? (
          <p className="text-xs text-slate-400">No tournament runs yet. Unlock admin access and run a Walk-Forward Model Tournament on real archived matches.</p>
        ) : latestTourn.status === 'insufficient_data' ? (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
            {latestTourn.ensembleReason}
          </div>
        ) : (
          <div className="space-y-4">
            <div className="rounded-lg border border-slate-800 bg-[#070D19] p-3 text-xs text-slate-300 space-y-1">
              <div>
                <strong className={latestTourn.promotionEligible ? 'text-emerald-300' : 'text-amber-300'}>
                  {latestTourn.promotionEligible
                    ? 'Eligible Shadow Candidate (Holdout Verified · Not Deployed): '
                    : 'Not Eligible / Shadow Standby: '}
                </strong>
                {latestTourn.ensembleReason}
              </div>
              <div className="text-[11px] text-slate-400">
                Scheme: <span className="font-mono text-sky-300">{latestTourn.evaluationScheme ?? 'independent_expanding_window_walk_forward_cv'}</span> — each fold selects its model and ensemble weights strictly on that fold&apos;s Validation window and evaluates on a separate subsequent Test window (not post-hoc binning).
                {latestTourn.inferenceNote ? ` · ${latestTourn.inferenceNote}` : ''}
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-800 text-slate-400">
                    <th className="py-2 pr-3 font-medium">Model</th>
                    <th className="py-2 pr-3 font-medium">Val LogLoss</th>
                    <th className="py-2 pr-3 font-medium">Val Brier</th>
                    <th className="py-2 pr-3 font-medium">Val ECE</th>
                    <th className="py-2 pr-3 font-medium">Holdout LL</th>
                    <th className="py-2 pr-3 font-medium">Overfit Gap</th>
                    <th className="py-2 pr-3 font-medium">p-value (approx. HAC)</th>
                    <th className="py-2 font-medium">BMA Wt</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60">
                  {latestTourn.candidates.map((c) => (
                    <tr key={c.modelId} className="text-slate-200">
                      <td className="py-2 pr-3 font-mono text-[11px]">
                        {c.modelId}
                        {c.isBaseline ? <span className="text-slate-500 ml-1">(baseline)</span> : null}
                      </td>
                      <td className="py-2 pr-3 font-mono">{c.valLogLoss.toFixed(4)}</td>
                      <td className="py-2 pr-3 font-mono">{c.valBrier.toFixed(4)}</td>
                      <td className="py-2 pr-3 font-mono">{c.valEce.toFixed(4)}</td>
                      <td className="py-2 pr-3 font-mono text-slate-400">{c.holdoutLogLoss.toFixed(4)}</td>
                      <td className="py-2 pr-3 font-mono">{c.overfittingGap.toFixed(4)}</td>
                      <td className="py-2 pr-3 font-mono">
                        {c.vsBaselinePValue !== null ? c.vsBaselinePValue.toFixed(4) : '—'}
                      </td>
                      <td className="py-2 font-mono">{(c.bmaWeight * 100).toFixed(1)}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {latestTourn.foldMetrics && latestTourn.foldMetrics.length > 0 && (
              <div className="pt-2 border-t border-slate-800/70">
                <div className="text-[11px] font-semibold text-slate-300 mb-2">
                  Independent Expanding-Window Walk-Forward Folds (Per-Fold Selection &amp; Out-of-Sample Test)
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-[11px] text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-800 text-slate-400">
                        <th className="py-1.5 pr-3 font-medium">Fold</th>
                        <th className="py-1.5 pr-3 font-medium">Train / Val / Test</th>
                        <th className="py-1.5 pr-3 font-medium">Test Window</th>
                        <th className="py-1.5 pr-3 font-medium">Selected Model</th>
                        <th className="py-1.5 pr-3 font-medium">Test Best LL</th>
                        <th className="py-1.5 font-medium">Test Ens LL / Brier</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60">
                      {latestTourn.foldMetrics.map((fm) => (
                        <tr key={fm.foldIndex} className="text-slate-200 font-mono">
                          <td className="py-1.5 pr-3">#{fm.foldIndex}</td>
                          <td className="py-1.5 pr-3">{fm.trainSamples} / {fm.validationSamples} / {fm.testSamples}</td>
                          <td className="py-1.5 pr-3 text-slate-400">
                            {fm.testStart?.slice(0, 10)} → {fm.testEnd?.slice(0, 10)}
                          </td>
                          <td className="py-1.5 pr-3 text-sky-300">{fm.selectedModel}</td>
                          <td className="py-1.5 pr-3">{fm.metrics?.bestSingleLogLoss?.toFixed(4) ?? '—'}</td>
                          <td className="py-1.5">
                            {fm.metrics?.ensembleLogLoss?.toFixed(4) ?? '—'} / {fm.metrics?.ensembleBrier?.toFixed(4) ?? '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
