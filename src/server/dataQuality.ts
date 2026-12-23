import { randomUUID } from 'node:crypto';
import { db } from './db.ts';

export interface DataQualityIssue {
  code: string;
  severity: 'critical' | 'warning' | 'info';
  count: number;
  message: string;
  sampleIds: string[];
}

export interface DataQualityReport {
  id: string | null;
  checkedAt: string;
  overallScore: number; // 0..100
  qualityTier: 'High' | 'Moderate' | 'Low' | 'Insufficient';
  provenanceBreakdown: {
    provider: number;
    imported: number;
    manual: number;
    demo: number;
  };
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
  issues: DataQualityIssue[];
}

export function runDataQualityAudit(options?: { saveReport?: boolean }): DataQualityReport {
  const checkedAt = new Date().toISOString();
  const issues: DataQualityIssue[] = [];

  // Provenance breakdown
  const provRows = db
    .prepare('SELECT source_type, COUNT(*) AS n FROM historical_matches GROUP BY source_type')
    .all() as Array<{ source_type: string; n: number }>;
  const provenance = { provider: 0, imported: 0, manual: 0, demo: 0 };
  for (const r of provRows) {
    if (r.source_type === 'provider') provenance.provider = r.n;
    else if (r.source_type === 'imported') provenance.imported = r.n;
    else if (r.source_type === 'manual') provenance.manual = r.n;
    else if (r.source_type === 'demo') provenance.demo = r.n;
  }

  // Completeness on non-demo historical matches
  const totals = db
    .prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'finished' THEN 1 ELSE 0 END) AS finished,
        SUM(CASE WHEN home_score IS NOT NULL AND away_score IS NOT NULL THEN 1 ELSE 0 END) AS with_scores,
        SUM(CASE WHEN ht_home_score IS NOT NULL AND ht_away_score IS NOT NULL THEN 1 ELSE 0 END) AS with_ht,
        SUM(CASE WHEN league_name IS NOT NULL AND league_name != '' AND league_name != 'Unknown League' THEN 1 ELSE 0 END) AS with_league,
        SUM(CASE WHEN season IS NOT NULL AND season != '' THEN 1 ELSE 0 END) AS with_season,
        MIN(match_date) AS earliest,
        MAX(match_date) AS latest
      FROM historical_matches
      WHERE source_type != 'demo'
    `)
    .get() as Record<string, number | string | null>;

  const totalMatches = Number(totals.total ?? 0);
  const finishedMatches = Number(totals.finished ?? 0);
  const pct = (num: number, den: number) => (den > 0 ? Number(((num / den) * 100).toFixed(1)) : 0);

  const withOdds = (
    db
      .prepare(`
        SELECT COUNT(DISTINCT hm.id) AS n
        FROM historical_matches hm
        JOIN historical_odds ho ON ho.match_id = hm.id AND ho.source_type != 'demo'
        WHERE hm.source_type != 'demo'
      `)
      .get() as { n: number }
  ).n;

  const withCbOdds = (
    db
      .prepare(`
        SELECT COUNT(DISTINCT hm.id) AS n
        FROM historical_matches hm
        JOIN historical_odds ho ON ho.match_id = hm.id AND ho.is_crystalbet = 1 AND ho.source_type != 'demo'
        WHERE hm.source_type != 'demo'
      `)
      .get() as { n: number }
  ).n;

  const totalOddsRows = (
    db.prepare("SELECT COUNT(*) AS n FROM historical_odds WHERE source_type != 'demo'").get() as { n: number }
  ).n;
  const withOpenClose = (
    db
      .prepare(`
        SELECT COUNT(*) AS n FROM historical_odds
        WHERE source_type != 'demo' AND opening_home IS NOT NULL AND closing_home IS NOT NULL
      `)
      .get() as { n: number }
  ).n;

  const withTeamStats = (
    db
      .prepare(`
        SELECT COUNT(DISTINCT hm.id) AS n
        FROM historical_matches hm
        JOIN historical_team_statistics ts ON ts.match_id = hm.id AND ts.source_type != 'demo'
        WHERE hm.source_type != 'demo'
      `)
      .get() as { n: number }
  ).n;

  const withPlayerStats = (
    db
      .prepare(`
        SELECT COUNT(DISTINCT hm.id) AS n
        FROM historical_matches hm
        JOIN historical_player_statistics ps ON ps.match_id = hm.id AND ps.source_type != 'demo'
        WHERE hm.source_type != 'demo'
      `)
      .get() as { n: number }
  ).n;

  // Duplicate checks
  const exactMatchDupes = (
    db
      .prepare(`
        SELECT COUNT(*) AS n FROM (
          SELECT sport_id, home_team_norm, away_team_norm, kickoff_at, COUNT(*) c
          FROM historical_matches
          GROUP BY sport_id, home_team_norm, away_team_norm, kickoff_at
          HAVING c > 1
        )
      `)
      .get() as { n: number }
  ).n;

  const sameDayNearDupesRows = db
    .prepare(`
      SELECT sport_id, home_team_norm, away_team_norm, match_date, GROUP_CONCAT(id) AS ids, COUNT(*) AS c
      FROM historical_matches
      WHERE source_type != 'demo'
      GROUP BY sport_id, home_team_norm, away_team_norm, match_date
      HAVING c > 1
      LIMIT 10
    `)
    .all() as Array<{ ids: string; c: number }>;

  const dupeOddsKeys = (
    db
      .prepare(`
        SELECT COUNT(*) AS n FROM (
          SELECT match_id, bookmaker_id, odds_phase, market_type, line, COUNT(*) c
          FROM historical_odds
          GROUP BY match_id, bookmaker_id, odds_phase, market_type, line
          HAVING c > 1
        )
      `)
      .get() as { n: number }
  ).n;

  const dupeSnaps = (
    db
      .prepare(`
        SELECT COUNT(*) AS n FROM (
          SELECT match_id, bookmaker_id, odds_phase, market_type, line, selection, captured_at, COUNT(*) c
          FROM odds_snapshots
          GROUP BY match_id, bookmaker_id, odds_phase, market_type, line, selection, captured_at
          HAVING c > 1
        )
      `)
      .get() as { n: number }
  ).n;

  // Anomaly checks
  const finMissingRows = db
    .prepare(`
      SELECT id FROM historical_matches
      WHERE source_type != 'demo' AND status = 'finished' AND (home_score IS NULL OR away_score IS NULL)
      LIMIT 20
    `)
    .all() as Array<{ id: string }>;

  const extremeScoreRows = db
    .prepare(`
      SELECT id FROM historical_matches
      WHERE source_type != 'demo'
        AND (
          home_score < 0 OR away_score < 0
          OR (sport_id = 'football' AND (home_score > 20 OR away_score > 20))
          OR (sport_id = 'hockey' AND (home_score > 25 OR away_score > 25))
          OR (sport_id = 'basketball' AND (home_score > 220 OR away_score > 220))
        )
      LIMIT 20
    `)
    .all() as Array<{ id: string }>;

  const invalidOddsRows = db
    .prepare(`
      SELECT id FROM historical_odds
      WHERE source_type != 'demo'
        AND (
          (opening_home IS NOT NULL AND opening_home <= 1)
          OR (opening_away IS NOT NULL AND opening_away <= 1)
          OR (closing_home IS NOT NULL AND closing_home <= 1)
          OR (closing_away IS NOT NULL AND closing_away <= 1)
        )
      LIMIT 20
    `)
    .all() as Array<{ id: string }>;

  const oddsMarginRows = db
    .prepare(`
      SELECT id, COALESCE(closing_home, current_home, opening_home) AS h,
             COALESCE(closing_draw, current_draw, opening_draw) AS d,
             COALESCE(closing_away, current_away, opening_away) AS a
      FROM historical_odds
      WHERE source_type != 'demo' AND market_type = '1X2'
    `)
    .all() as Array<{ id: string; h: number | null; d: number | null; a: number | null }>;

  const extremeMarginIds: string[] = [];
  for (const r of oddsMarginRows) {
    if (!r.h || !r.a || r.h <= 1 || r.a <= 1) continue;
    const sum = 1 / r.h + (r.d && r.d > 1 ? 1 / r.d : 0) + 1 / r.a;
    const marginPct = (sum - 1) * 100;
    if (marginPct < -2 || marginPct > 25) {
      if (extremeMarginIds.length < 10) extremeMarginIds.push(r.id);
    }
  }

  const invertedTsRows = db
    .prepare(`
      SELECT id FROM historical_odds
      WHERE source_type != 'demo' AND opening_at IS NOT NULL AND closing_at IS NOT NULL AND closing_at < opening_at
      LIMIT 20
    `)
    .all() as Array<{ id: string }>;

  const futureFinRows = db
    .prepare(`
      SELECT id FROM historical_matches
      WHERE source_type != 'demo' AND status = 'finished' AND kickoff_at > ?
      LIMIT 20
    `)
    .all(new Date(Date.now() + 3600_000).toISOString()) as Array<{ id: string }>;

  const oddsAuditEntries = (
    db.prepare('SELECT COUNT(*) AS n FROM odds_audit_log').get() as { n: number }
  ).n;

  // Per-sport breakdown
  const sportRows = db
    .prepare(`
      SELECT hm.sport_id,
             COUNT(*) AS total,
             SUM(CASE WHEN hm.status = 'finished' THEN 1 ELSE 0 END) AS finished,
             SUM(CASE WHEN EXISTS (SELECT 1 FROM historical_odds ho WHERE ho.match_id = hm.id AND ho.source_type != 'demo') THEN 1 ELSE 0 END) AS with_odds,
             SUM(CASE WHEN EXISTS (SELECT 1 FROM historical_odds ho WHERE ho.match_id = hm.id AND ho.is_crystalbet = 1 AND ho.source_type != 'demo') THEN 1 ELSE 0 END) AS with_cb,
             MIN(hm.match_date) AS earliest,
             MAX(hm.match_date) AS latest
      FROM historical_matches hm
      WHERE hm.source_type != 'demo'
      GROUP BY hm.sport_id
      ORDER BY total DESC
    `)
    .all() as Array<{
    sport_id: string;
    total: number;
    finished: number;
    with_odds: number;
    with_cb: number;
    earliest: string | null;
    latest: string | null;
  }>;

  // Build structured issues list
  if (totalMatches === 0) {
    issues.push({
      code: 'NO_VERIFIED_MATCHES',
      severity: 'critical',
      count: 0,
      message: 'No verified (non-demo) historical matches in SQLite yet. Sync OpenLigaDB or import CSV/Excel history.',
      sampleIds: [],
    });
  }
  if (provenance.demo > 0) {
    issues.push({
      code: 'DEMO_RECORDS_ISOLATED',
      severity: 'info',
      count: provenance.demo,
      message: `${provenance.demo} demo records exist and are strictly excluded from model training and backtests.`,
      sampleIds: [],
    });
  }
  if (withCbOdds === 0 && totalMatches > 0) {
    issues.push({
      code: 'NO_CRYSTALBET_ODDS',
      severity: 'warning',
      count: 0,
      message: 'No verified Crystalbet historical odds attached to matches yet. Import CSV/Excel Crystalbet snapshots to compute CLV and margins.',
      sampleIds: [],
    });
  }
  if (sameDayNearDupesRows.length > 0) {
    issues.push({
      code: 'SAME_DAY_NEAR_DUPLICATES',
      severity: 'warning',
      count: sameDayNearDupesRows.length,
      message: `${sameDayNearDupesRows.length} team pairing(s) appear more than once on the same date with different kickoff timestamps.`,
      sampleIds: sameDayNearDupesRows.map((r) => r.ids.split(',')[0]),
    });
  }
  if (finMissingRows.length > 0) {
    issues.push({
      code: 'FINISHED_MISSING_SCORES',
      severity: 'critical',
      count: finMissingRows.length,
      message: `${finMissingRows.length} match(es) marked finished are missing final scores.`,
      sampleIds: finMissingRows.map((r) => r.id),
    });
  }
  if (extremeScoreRows.length > 0) {
    issues.push({
      code: 'EXTREME_OR_NEGATIVE_SCORES',
      severity: 'critical',
      count: extremeScoreRows.length,
      message: `${extremeScoreRows.length} match(es) have negative or implausibly high scores.`,
      sampleIds: extremeScoreRows.map((r) => r.id),
    });
  }
  if (invalidOddsRows.length > 0) {
    issues.push({
      code: 'INVALID_ODDS_VALUE',
      severity: 'critical',
      count: invalidOddsRows.length,
      message: `${invalidOddsRows.length} odds row(s) contain decimal odds <= 1.00.`,
      sampleIds: invalidOddsRows.map((r) => r.id),
    });
  }
  if (extremeMarginIds.length > 0) {
    issues.push({
      code: 'EXTREME_BOOKMAKER_MARGIN',
      severity: 'warning',
      count: extremeMarginIds.length,
      message: `${extremeMarginIds.length} 1X2 market(s) have abnormal margin (< -2% or > 25%). Verify decimal odds.`,
      sampleIds: extremeMarginIds,
    });
  }
  if (invertedTsRows.length > 0) {
    issues.push({
      code: 'INVERTED_ODDS_TIMESTAMPS',
      severity: 'warning',
      count: invertedTsRows.length,
      message: `${invertedTsRows.length} odds record(s) have closing_at earlier than opening_at.`,
      sampleIds: invertedTsRows.map((r) => r.id),
    });
  }
  if (futureFinRows.length > 0) {
    issues.push({
      code: 'FUTURE_MARKED_FINISHED',
      severity: 'warning',
      count: futureFinRows.length,
      message: `${futureFinRows.length} match(es) with a future kickoff timestamp are marked finished.`,
      sampleIds: futureFinRows.map((r) => r.id),
    });
  }
  if (withTeamStats === 0 && totalMatches > 0) {
    issues.push({
      code: 'MISSING_TEAM_STATS',
      severity: 'info',
      count: 0,
      message: 'No match-level team statistics (xG, shots, possession) imported yet; models rely on scores, Elo, form, and odds.',
      sampleIds: [],
    });
  }

  // Compute transparent 0..100 quality score
  let score = 0;
  if (totalMatches > 0) {
    score = 35; // baseline for having verified non-demo matches
    if (finishedMatches >= 30) score += 10;
    if (finishedMatches >= 100) score += 8;
    if (finishedMatches >= 300) score += 7;

    score += (pct(Number(totals.with_scores ?? 0), Math.max(1, finishedMatches)) / 100) * 10;
    score += (pct(withOdds, totalMatches) / 100) * 12;
    score += (pct(withCbOdds, totalMatches) / 100) * 8;
    score += (pct(withOpenClose, Math.max(1, totalOddsRows)) / 100) * 5;
    score += (pct(withTeamStats, totalMatches) / 100) * 5;

    // Penalties for anomalies
    score -= finMissingRows.length * 4;
    score -= extremeScoreRows.length * 5;
    score -= invalidOddsRows.length * 5;
    score -= invertedTsRows.length * 2;
    score -= exactMatchDupes * 5;
    score -= Math.min(10, sameDayNearDupesRows.length * 2);
  }
  const overallScore = Number(Math.max(0, Math.min(100, score)).toFixed(1));
  const qualityTier: DataQualityReport['qualityTier'] =
    totalMatches < 15
      ? 'Insufficient'
      : overallScore >= 80
      ? 'High'
      : overallScore >= 55
      ? 'Moderate'
      : 'Low';

  const report: DataQualityReport = {
    id: null,
    checkedAt,
    overallScore,
    qualityTier,
    provenanceBreakdown: provenance,
    completeness: {
      totalMatches,
      finishedMatches,
      withScoresPct: pct(Number(totals.with_scores ?? 0), Math.max(1, finishedMatches)),
      withHalfTimeScoresPct: pct(Number(totals.with_ht ?? 0), Math.max(1, finishedMatches)),
      withLeaguePct: pct(Number(totals.with_league ?? 0), totalMatches),
      withSeasonPct: pct(Number(totals.with_season ?? 0), totalMatches),
      withOddsPct: pct(withOdds, totalMatches),
      withCrystalbetOddsPct: pct(withCbOdds, totalMatches),
      withOpeningAndClosingPct: pct(withOpenClose, Math.max(1, totalOddsRows)),
      withTeamStatsPct: pct(withTeamStats, totalMatches),
      withPlayerStatsPct: pct(withPlayerStats, totalMatches),
      dateRange: {
        earliest: totals.earliest ? String(totals.earliest) : null,
        latest: totals.latest ? String(totals.latest) : null,
      },
    },
    duplicates: {
      exactMatchDuplicates: exactMatchDupes,
      sameDayNearDuplicates: sameDayNearDupesRows.length,
      duplicateOddsKeys: dupeOddsKeys,
      duplicateSnapshots: dupeSnaps,
    },
    anomalies: {
      finishedMissingScores: finMissingRows.length,
      negativeOrExtremeScores: extremeScoreRows.length,
      invalidOddsValues: invalidOddsRows.length,
      extremeMarginMarkets: extremeMarginIds.length,
      invertedTimestamps: invertedTsRows.length,
      futureMarkedFinished: futureFinRows.length,
    },
    oddsAuditEntries,
    bySport: sportRows.map((s) => ({
      sportId: s.sport_id,
      total: s.total,
      finished: s.finished,
      withOdds: s.with_odds,
      withCrystalbet: s.with_cb,
      earliest: s.earliest,
      latest: s.latest,
      modelReady: s.finished >= 25,
    })),
    issues,
  };

  if (options?.saveReport) {
    const id = randomUUID();
    report.id = id;
    db.prepare(`
      INSERT INTO data_quality_reports(id, overall_score, quality_tier, summary_json, issues_json)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      id,
      overallScore,
      qualityTier,
      JSON.stringify({
        provenanceBreakdown: report.provenanceBreakdown,
        completeness: report.completeness,
        duplicates: report.duplicates,
        anomalies: report.anomalies,
      }),
      JSON.stringify(issues)
    );
  }

  return report;
}

export function getRecentDataQualityReports(limit = 10) {
  const rows = db
    .prepare('SELECT * FROM data_quality_reports ORDER BY created_at DESC LIMIT ?')
    .all(Math.max(1, Math.min(50, limit))) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: String(r.id),
    overallScore: Number(r.overall_score),
    qualityTier: String(r.quality_tier),
    summary: JSON.parse(String(r.summary_json || '{}')),
    issues: JSON.parse(String(r.issues_json || '[]')),
    createdAt: String(r.created_at),
  }));
}
