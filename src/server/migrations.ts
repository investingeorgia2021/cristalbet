import { db } from './db.ts';

export interface MigrationSpec {
  version: number;
  name: string;
  sql: string;
}

const MIGRATIONS: MigrationSpec[] = [
  {
    version: 1,
    name: 'base_sports_schema_and_admin_auth',
    sql: `
      CREATE TABLE IF NOT EXISTS admin_auth (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS sports (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS leagues (
        id TEXT PRIMARY KEY,
        sport_id TEXT NOT NULL REFERENCES sports(id),
        name TEXT NOT NULL,
        country TEXT,
        UNIQUE(sport_id, name)
      );
      CREATE TABLE IF NOT EXISTS teams (
        id TEXT PRIMARY KEY,
        sport_id TEXT NOT NULL REFERENCES sports(id),
        name TEXT NOT NULL,
        short_name TEXT,
        UNIQUE(sport_id, name)
      );
      CREATE TABLE IF NOT EXISTS matches (
        id TEXT PRIMARY KEY,
        sport_id TEXT NOT NULL REFERENCES sports(id),
        league_id TEXT REFERENCES leagues(id),
        home_team_id TEXT REFERENCES teams(id),
        away_team_id TEXT REFERENCES teams(id),
        home_name TEXT NOT NULL,
        away_name TEXT NOT NULL,
        kickoff_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'prematch' CHECK(status IN ('prematch','live','finished','postponed','cancelled')),
        home_score INTEGER,
        away_score INTEGER,
        venue TEXT,
        round TEXT,
        source TEXT NOT NULL DEFAULT 'manual' CHECK(source IN ('manual','imported','provider','demo')),
        source_ref TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS matches_kickoff_idx ON matches(kickoff_at);
      CREATE INDEX IF NOT EXISTS matches_status_idx ON matches(status);
      CREATE INDEX IF NOT EXISTS matches_sport_idx ON matches(sport_id);
      CREATE TABLE IF NOT EXISTS odds (
        id TEXT PRIMARY KEY,
        match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
        bookmaker TEXT NOT NULL,
        market TEXT NOT NULL,
        selection TEXT NOT NULL,
        odds REAL NOT NULL CHECK(odds > 1),
        captured_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        source TEXT NOT NULL DEFAULT 'manual' CHECK(source IN ('manual','imported','provider','demo'))
      );
      CREATE INDEX IF NOT EXISTS odds_match_time_idx ON odds(match_id, captured_at);
      CREATE TABLE IF NOT EXISTS import_runs (
        id TEXT PRIMARY KEY,
        filename TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'imported',
        rows_total INTEGER NOT NULL,
        rows_imported INTEGER NOT NULL,
        rows_skipped INTEGER NOT NULL,
        errors_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS predictions (
        id TEXT PRIMARY KEY,
        match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
        model TEXT NOT NULL,
        market TEXT NOT NULL,
        selection TEXT NOT NULL,
        probability REAL NOT NULL CHECK(probability >= 0 AND probability <= 1),
        confidence TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        settled_outcome TEXT,
        settled_at TEXT,
        source TEXT NOT NULL DEFAULT 'provider'
      );
      CREATE TABLE IF NOT EXISTS audit_log (
        id TEXT PRIMARY KEY,
        entity TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        action TEXT NOT NULL,
        details_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `,
  },
  {
    version: 2,
    name: 'historical_intelligence_core_tables',
    sql: `
      CREATE TABLE IF NOT EXISTS bookmakers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        is_crystalbet INTEGER NOT NULL DEFAULT 0 CHECK(is_crystalbet IN (0, 1)),
        region TEXT,
        website TEXT,
        notes TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS data_providers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        category TEXT NOT NULL CHECK(category IN ('matches', 'odds', 'multi', 'crystalbet', 'import')),
        supported_sports_json TEXT NOT NULL DEFAULT '[]',
        requires_api_key INTEGER NOT NULL DEFAULT 1 CHECK(requires_api_key IN (0, 1)),
        env_var_name TEXT,
        docs_url TEXT,
        rate_limit_per_min INTEGER NOT NULL DEFAULT 30,
        supports_scheduled_sync INTEGER NOT NULL DEFAULT 0 CHECK(supports_scheduled_sync IN (0, 1)),
        is_enabled INTEGER NOT NULL DEFAULT 1 CHECK(is_enabled IN (0, 1)),
        reliability_tier TEXT NOT NULL DEFAULT 'unverified' CHECK(reliability_tier IN ('official_api', 'open_community', 'authorized_partner', 'manual_import', 'unverified')),
        notes TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS data_source_status (
        provider_id TEXT PRIMARY KEY REFERENCES data_providers(id) ON DELETE CASCADE,
        health_status TEXT NOT NULL DEFAULT 'unconfigured' CHECK(health_status IN ('healthy', 'degraded', 'error', 'unconfigured', 'unavailable')),
        configured INTEGER NOT NULL DEFAULT 0 CHECK(configured IN (0, 1)),
        last_check_at TEXT,
        last_sync_at TEXT,
        last_success_at TEXT,
        last_error TEXT,
        records_synced INTEGER NOT NULL DEFAULT 0,
        rate_limit_remaining INTEGER,
        scheduled_enabled INTEGER NOT NULL DEFAULT 0 CHECK(scheduled_enabled IN (0, 1)),
        schedule_interval_min INTEGER NOT NULL DEFAULT 60,
        coverage_summary TEXT,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS historical_matches (
        id TEXT PRIMARY KEY,
        sport_id TEXT NOT NULL REFERENCES sports(id),
        league_name TEXT NOT NULL,
        country TEXT,
        season TEXT,
        round TEXT,
        kickoff_at TEXT NOT NULL,
        match_date TEXT NOT NULL,
        home_team TEXT NOT NULL,
        away_team TEXT NOT NULL,
        home_team_norm TEXT NOT NULL,
        away_team_norm TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'finished' CHECK(status IN ('prematch', 'live', 'finished', 'postponed', 'cancelled')),
        home_score INTEGER,
        away_score INTEGER,
        ht_home_score INTEGER,
        ht_away_score INTEGER,
        period_scores_json TEXT,
        venue TEXT,
        home_rank INTEGER,
        away_rank INTEGER,
        injuries_json TEXT,
        source_type TEXT NOT NULL DEFAULT 'imported' CHECK(source_type IN ('provider', 'imported', 'manual', 'demo')),
        provider_id TEXT REFERENCES data_providers(id),
        external_event_id TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(sport_id, home_team_norm, away_team_norm, kickoff_at)
      );
      CREATE INDEX IF NOT EXISTS hist_matches_sport_date_idx ON historical_matches(sport_id, kickoff_at);
      CREATE INDEX IF NOT EXISTS hist_matches_league_idx ON historical_matches(league_name);
      CREATE INDEX IF NOT EXISTS hist_matches_teams_idx ON historical_matches(home_team_norm, away_team_norm);
      CREATE INDEX IF NOT EXISTS hist_matches_source_idx ON historical_matches(source_type, provider_id);
      CREATE INDEX IF NOT EXISTS hist_matches_status_idx ON historical_matches(status);

      CREATE TABLE IF NOT EXISTS historical_team_statistics (
        id TEXT PRIMARY KEY,
        match_id TEXT NOT NULL REFERENCES historical_matches(id) ON DELETE CASCADE,
        team_side TEXT NOT NULL CHECK(team_side IN ('home', 'away')),
        team_name TEXT NOT NULL,
        possession REAL,
        shots INTEGER,
        shots_on_target INTEGER,
        expected_goals REAL,
        corners INTEGER,
        fouls INTEGER,
        yellow_cards INTEGER,
        red_cards INTEGER,
        pass_accuracy REAL,
        metrics_json TEXT NOT NULL DEFAULT '{}',
        source_type TEXT NOT NULL DEFAULT 'imported' CHECK(source_type IN ('provider', 'imported', 'manual', 'demo')),
        provider_id TEXT REFERENCES data_providers(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(match_id, team_side)
      );
      CREATE INDEX IF NOT EXISTS hist_team_stats_match_idx ON historical_team_statistics(match_id);

      CREATE TABLE IF NOT EXISTS historical_player_statistics (
        id TEXT PRIMARY KEY,
        match_id TEXT NOT NULL REFERENCES historical_matches(id) ON DELETE CASCADE,
        team_side TEXT NOT NULL CHECK(team_side IN ('home', 'away')),
        team_name TEXT NOT NULL,
        player_name TEXT NOT NULL,
        player_name_norm TEXT NOT NULL,
        position TEXT,
        minutes_played INTEGER,
        goals_or_points REAL,
        assists REAL,
        rating REAL,
        absence_status TEXT CHECK(absence_status IS NULL OR absence_status IN ('available', 'injured', 'suspended', 'doubtful', 'rested')),
        metrics_json TEXT NOT NULL DEFAULT '{}',
        source_type TEXT NOT NULL DEFAULT 'imported' CHECK(source_type IN ('provider', 'imported', 'manual', 'demo')),
        provider_id TEXT REFERENCES data_providers(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(match_id, team_side, player_name_norm)
      );
      CREATE INDEX IF NOT EXISTS hist_player_stats_match_idx ON historical_player_statistics(match_id);
      CREATE INDEX IF NOT EXISTS hist_player_stats_name_idx ON historical_player_statistics(player_name_norm);

      CREATE TABLE IF NOT EXISTS historical_odds (
        id TEXT PRIMARY KEY,
        match_id TEXT NOT NULL REFERENCES historical_matches(id) ON DELETE CASCADE,
        bookmaker_id TEXT NOT NULL REFERENCES bookmakers(id),
        is_crystalbet INTEGER NOT NULL DEFAULT 0 CHECK(is_crystalbet IN (0, 1)),
        odds_phase TEXT NOT NULL DEFAULT 'prematch' CHECK(odds_phase IN ('prematch', 'live')),
        market_type TEXT NOT NULL DEFAULT '1X2',
        line TEXT NOT NULL DEFAULT '',
        opening_home REAL CHECK(opening_home IS NULL OR opening_home > 1),
        opening_draw REAL CHECK(opening_draw IS NULL OR opening_draw > 1),
        opening_away REAL CHECK(opening_away IS NULL OR opening_away > 1),
        current_home REAL CHECK(current_home IS NULL OR current_home > 1),
        current_draw REAL CHECK(current_draw IS NULL OR current_draw > 1),
        current_away REAL CHECK(current_away IS NULL OR current_away > 1),
        closing_home REAL CHECK(closing_home IS NULL OR closing_home > 1),
        closing_draw REAL CHECK(closing_draw IS NULL OR closing_draw > 1),
        closing_away REAL CHECK(closing_away IS NULL OR closing_away > 1),
        opening_at TEXT,
        closing_at TEXT,
        source_type TEXT NOT NULL DEFAULT 'imported' CHECK(source_type IN ('provider', 'imported', 'manual', 'demo')),
        provider_id TEXT REFERENCES data_providers(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(match_id, bookmaker_id, odds_phase, market_type, line)
      );
      CREATE INDEX IF NOT EXISTS hist_odds_match_idx ON historical_odds(match_id);
      CREATE INDEX IF NOT EXISTS hist_odds_crystal_idx ON historical_odds(is_crystalbet, odds_phase, market_type);
      CREATE INDEX IF NOT EXISTS hist_odds_bookmaker_idx ON historical_odds(bookmaker_id);

      CREATE TABLE IF NOT EXISTS odds_snapshots (
        id TEXT PRIMARY KEY,
        match_id TEXT NOT NULL REFERENCES historical_matches(id) ON DELETE CASCADE,
        historical_odds_id TEXT REFERENCES historical_odds(id) ON DELETE CASCADE,
        bookmaker_id TEXT NOT NULL REFERENCES bookmakers(id),
        is_crystalbet INTEGER NOT NULL DEFAULT 0 CHECK(is_crystalbet IN (0, 1)),
        odds_phase TEXT NOT NULL DEFAULT 'prematch' CHECK(odds_phase IN ('prematch', 'live')),
        snapshot_type TEXT NOT NULL DEFAULT 'update' CHECK(snapshot_type IN ('opening', 'update', 'closing')),
        market_type TEXT NOT NULL DEFAULT '1X2',
        line TEXT NOT NULL DEFAULT '',
        selection TEXT NOT NULL,
        odds REAL NOT NULL CHECK(odds > 1),
        captured_at TEXT NOT NULL,
        source_type TEXT NOT NULL DEFAULT 'imported' CHECK(source_type IN ('provider', 'imported', 'manual', 'demo')),
        provider_id TEXT REFERENCES data_providers(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(match_id, bookmaker_id, odds_phase, market_type, line, selection, captured_at)
      );
      CREATE INDEX IF NOT EXISTS odds_snap_match_time_idx ON odds_snapshots(match_id, captured_at);
      CREATE INDEX IF NOT EXISTS odds_snap_crystal_idx ON odds_snapshots(is_crystalbet, odds_phase, captured_at);

      CREATE TABLE IF NOT EXISTS data_import_jobs (
        id TEXT PRIMARY KEY,
        job_type TEXT NOT NULL CHECK(job_type IN ('csv_import', 'excel_import', 'provider_sync', 'crystalbet_import')),
        target_table TEXT NOT NULL,
        source_label TEXT NOT NULL,
        provider_id TEXT REFERENCES data_providers(id),
        status TEXT NOT NULL DEFAULT 'completed' CHECK(status IN ('running', 'completed', 'partial', 'failed')),
        rows_total INTEGER NOT NULL DEFAULT 0,
        rows_imported INTEGER NOT NULL DEFAULT 0,
        rows_updated INTEGER NOT NULL DEFAULT 0,
        rows_skipped INTEGER NOT NULL DEFAULT 0,
        column_mapping_json TEXT NOT NULL DEFAULT '{}',
        errors_json TEXT NOT NULL DEFAULT '[]',
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS import_jobs_created_idx ON data_import_jobs(created_at DESC);

      CREATE TABLE IF NOT EXISTS historical_predictions (
        id TEXT PRIMARY KEY,
        evaluation_id TEXT,
        match_id TEXT NOT NULL REFERENCES historical_matches(id) ON DELETE CASCADE,
        model_name TEXT NOT NULL,
        model_version TEXT NOT NULL DEFAULT '1.0',
        split_type TEXT NOT NULL DEFAULT 'walk_forward' CHECK(split_type IN ('train', 'validation', 'test', 'walk_forward', 'live_inference')),
        prob_home REAL NOT NULL CHECK(prob_home >= 0 AND prob_home <= 1),
        prob_draw REAL CHECK(prob_draw IS NULL OR (prob_draw >= 0 AND prob_draw <= 1)),
        prob_away REAL NOT NULL CHECK(prob_away >= 0 AND prob_away <= 1),
        expected_home_goals REAL,
        expected_away_goals REAL,
        predicted_outcome TEXT NOT NULL CHECK(predicted_outcome IN ('home', 'draw', 'away')),
        actual_outcome TEXT CHECK(actual_outcome IS NULL OR actual_outcome IN ('home', 'draw', 'away')),
        bookmaker_used TEXT,
        closing_odds_used REAL,
        implied_prob_closing REAL,
        clv_delta REAL,
        simulated_stake REAL,
        simulated_profit REAL,
        source_type TEXT NOT NULL DEFAULT 'provider' CHECK(source_type IN ('provider', 'imported', 'manual', 'demo')),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS hist_preds_eval_idx ON historical_predictions(evaluation_id);
      CREATE INDEX IF NOT EXISTS hist_preds_match_idx ON historical_predictions(match_id);

      CREATE TABLE IF NOT EXISTS model_evaluations (
        id TEXT PRIMARY KEY,
        model_name TEXT NOT NULL,
        sport_id TEXT NOT NULL,
        league_filter TEXT,
        date_from TEXT,
        date_to TEXT,
        split_policy TEXT NOT NULL CHECK(split_policy IN ('walk_forward', 'chronological_split')),
        train_size INTEGER NOT NULL DEFAULT 0,
        validation_size INTEGER NOT NULL DEFAULT 0,
        test_size INTEGER NOT NULL DEFAULT 0,
        sample_size INTEGER NOT NULL DEFAULT 0,
        brier_score REAL,
        log_loss REAL,
        accuracy REAL,
        accuracy_ci_low REAL,
        accuracy_ci_high REAL,
        calibration_json TEXT NOT NULL DEFAULT '[]',
        roi_available INTEGER NOT NULL DEFAULT 0 CHECK(roi_available IN (0, 1)),
        roi_eligible_sample INTEGER NOT NULL DEFAULT 0,
        roi_pct REAL,
        total_profit_units REAL,
        max_drawdown_units REAL,
        std_dev_units REAL,
        avg_clv_delta REAL,
        equity_curve_json TEXT NOT NULL DEFAULT '[]',
        assumptions_json TEXT NOT NULL DEFAULT '{}',
        warnings_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS model_evals_created_idx ON model_evaluations(created_at DESC);
    `,
  },
  {
    version: 3,
    name: 'reliability_metadata_and_learned_ensemble_weights',
    sql: `
      ALTER TABLE historical_matches ADD COLUMN data_type TEXT NOT NULL DEFAULT 'match_result';
      ALTER TABLE historical_matches ADD COLUMN reliability_status TEXT NOT NULL DEFAULT 'verified_import';

      ALTER TABLE historical_odds ADD COLUMN data_type TEXT NOT NULL DEFAULT 'bookmaker_odds';
      ALTER TABLE historical_odds ADD COLUMN reliability_status TEXT NOT NULL DEFAULT 'verified_import';

      ALTER TABLE odds_snapshots ADD COLUMN data_type TEXT NOT NULL DEFAULT 'odds_snapshot';
      ALTER TABLE odds_snapshots ADD COLUMN reliability_status TEXT NOT NULL DEFAULT 'verified_import';

      UPDATE historical_matches SET reliability_status = CASE
        WHEN source_type = 'provider' THEN 'verified_provider'
        WHEN source_type = 'imported' THEN 'verified_import'
        WHEN source_type = 'manual' THEN 'manual_unverified'
        ELSE 'demo'
      END;

      UPDATE historical_odds SET reliability_status = CASE
        WHEN source_type = 'provider' THEN 'verified_provider'
        WHEN source_type = 'imported' THEN 'verified_import'
        WHEN source_type = 'manual' THEN 'manual_unverified'
        ELSE 'demo'
      END;

      UPDATE odds_snapshots SET reliability_status = CASE
        WHEN source_type = 'provider' THEN 'verified_provider'
        WHEN source_type = 'imported' THEN 'verified_import'
        WHEN source_type = 'manual' THEN 'manual_unverified'
        ELSE 'demo'
      END;

      CREATE TABLE IF NOT EXISTS ensemble_model_weights (
        id TEXT PRIMARY KEY,
        sport_id TEXT NOT NULL,
        league_filter TEXT NOT NULL DEFAULT 'all',
        weights_json TEXT NOT NULL,
        method TEXT NOT NULL DEFAULT 'val_logloss_simplex',
        train_size INTEGER NOT NULL DEFAULT 0,
        validation_size INTEGER NOT NULL DEFAULT 0,
        val_log_loss REAL,
        val_brier REAL,
        baseline_equal_log_loss REAL,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(sport_id, league_filter)
      );
      CREATE INDEX IF NOT EXISTS ensemble_weights_sport_idx ON ensemble_model_weights(sport_id, league_filter);
    `,
  },
  {
    version: 4,
    name: 'model_versions_prediction_tracking_odds_audit_data_quality',
    sql: `
      CREATE TABLE IF NOT EXISTS model_versions (
        id TEXT PRIMARY KEY,
        sport_id TEXT NOT NULL,
        market_type TEXT NOT NULL DEFAULT '1X2',
        league_filter TEXT NOT NULL DEFAULT 'all',
        version_number INTEGER NOT NULL,
        version_tag TEXT NOT NULL UNIQUE,
        model_name TEXT NOT NULL DEFAULT 'ensemble',
        weights_json TEXT NOT NULL,
        active_models_json TEXT NOT NULL DEFAULT '[]',
        pruned_models_json TEXT NOT NULL DEFAULT '[]',
        params_json TEXT NOT NULL DEFAULT '{}',
        train_size INTEGER NOT NULL DEFAULT 0,
        validation_size INTEGER NOT NULL DEFAULT 0,
        holdout_size INTEGER NOT NULL DEFAULT 0,
        val_log_loss REAL,
        val_brier REAL,
        holdout_log_loss REAL,
        holdout_brier REAL,
        holdout_ece REAL,
        holdout_accuracy REAL,
        is_active INTEGER NOT NULL DEFAULT 0 CHECK(is_active IN (0, 1)),
        promoted_from_version TEXT,
        promotion_status TEXT NOT NULL DEFAULT 'candidate' CHECK(promotion_status IN ('active', 'rejected', 'archived', 'candidate')),
        promotion_reason TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS model_versions_lookup_idx ON model_versions(sport_id, market_type, league_filter, is_active);

      CREATE TABLE IF NOT EXISTS prediction_tracking (
        id TEXT PRIMARY KEY,
        match_id TEXT REFERENCES historical_matches(id) ON DELETE SET NULL,
        sport_id TEXT NOT NULL,
        league_name TEXT,
        home_team TEXT NOT NULL,
        away_team TEXT NOT NULL,
        kickoff_at TEXT,
        market_type TEXT NOT NULL DEFAULT '1X2',
        predicted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        probabilities_json TEXT NOT NULL,
        most_likely_outcome TEXT NOT NULL,
        models_used_json TEXT NOT NULL,
        model_version_tag TEXT NOT NULL,
        ensemble_weights_json TEXT NOT NULL,
        odds_snapshot_json TEXT,
        crystalbet_odds_json TEXT,
        confidence_level TEXT NOT NULL CHECK(confidence_level IN ('Low', 'Medium', 'High')),
        confidence_score REAL NOT NULL,
        confidence_factors_json TEXT NOT NULL DEFAULT '[]',
        data_quality_score REAL,
        source_type TEXT NOT NULL DEFAULT 'provider',
        actual_outcome TEXT,
        actual_score TEXT,
        settled_at TEXT,
        brier_error REAL,
        log_loss_error REAL,
        clv_pct REAL
      );
      CREATE INDEX IF NOT EXISTS pred_track_match_idx ON prediction_tracking(match_id);
      CREATE INDEX IF NOT EXISTS pred_track_sport_idx ON prediction_tracking(sport_id, market_type, predicted_at DESC);

      -- Enforce immutability of original forecast values, model versions, weights, and odds snapshots
      CREATE TRIGGER IF NOT EXISTS prediction_tracking_immutable_update
      BEFORE UPDATE ON prediction_tracking
      WHEN NEW.probabilities_json != OLD.probabilities_json
        OR NEW.models_used_json != OLD.models_used_json
        OR NEW.model_version_tag != OLD.model_version_tag
        OR NEW.ensemble_weights_json != OLD.ensemble_weights_json
        OR NEW.predicted_at != OLD.predicted_at
        OR COALESCE(NEW.odds_snapshot_json, '') != COALESCE(OLD.odds_snapshot_json, '')
        OR COALESCE(NEW.crystalbet_odds_json, '') != COALESCE(OLD.crystalbet_odds_json, '')
      BEGIN
        SELECT RAISE(ABORT, 'Original tracked prediction probabilities, weights, timestamps, and odds are immutable.');
      END;

      CREATE TABLE IF NOT EXISTS odds_audit_log (
        id TEXT PRIMARY KEY,
        historical_odds_id TEXT NOT NULL,
        match_id TEXT NOT NULL,
        bookmaker_id TEXT NOT NULL,
        field_changed TEXT NOT NULL,
        old_value TEXT,
        new_value TEXT,
        source_type TEXT NOT NULL,
        changed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS odds_audit_odds_idx ON odds_audit_log(historical_odds_id, changed_at DESC);

      CREATE TABLE IF NOT EXISTS data_quality_reports (
        id TEXT PRIMARY KEY,
        overall_score REAL NOT NULL,
        quality_tier TEXT NOT NULL CHECK(quality_tier IN ('High', 'Moderate', 'Low', 'Insufficient')),
        summary_json TEXT NOT NULL,
        issues_json TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS dq_reports_created_idx ON data_quality_reports(created_at DESC);
    `,
  },
  {
    version: 5,
    name: 'hardened_prediction_tracking_trigger',
    sql: `
      DROP TRIGGER IF EXISTS prediction_tracking_immutable_update;
      CREATE TRIGGER prediction_tracking_immutable_update
      BEFORE UPDATE ON prediction_tracking
      WHEN NEW.probabilities_json != OLD.probabilities_json
        OR NEW.models_used_json != OLD.models_used_json
        OR NEW.model_version_tag != OLD.model_version_tag
        OR NEW.ensemble_weights_json != OLD.ensemble_weights_json
        OR NEW.predicted_at != OLD.predicted_at
        OR COALESCE(NEW.match_id, '') != COALESCE(OLD.match_id, '')
        OR NEW.sport_id != OLD.sport_id
        OR NEW.home_team != OLD.home_team
        OR NEW.away_team != OLD.away_team
        OR NEW.market_type != OLD.market_type
        OR NEW.most_likely_outcome != OLD.most_likely_outcome
        OR NEW.confidence_level != OLD.confidence_level
        OR NEW.confidence_score != OLD.confidence_score
        OR COALESCE(NEW.odds_snapshot_json, '') != COALESCE(OLD.odds_snapshot_json, '')
        OR COALESCE(NEW.crystalbet_odds_json, '') != COALESCE(OLD.crystalbet_odds_json, '')
        OR (OLD.settled_at IS NOT NULL AND (
          COALESCE(NEW.actual_outcome, '') != COALESCE(OLD.actual_outcome, '')
          OR COALESCE(NEW.actual_score, '') != COALESCE(OLD.actual_score, '')
          OR COALESCE(NEW.settled_at, '') != COALESCE(OLD.settled_at, '')
          OR COALESCE(NEW.brier_error, -999999) != COALESCE(OLD.brier_error, -999999)
          OR COALESCE(NEW.log_loss_error, -999999) != COALESCE(OLD.log_loss_error, -999999)
          OR COALESCE(NEW.clv_pct, -999999) != COALESCE(OLD.clv_pct, -999999)
        ))
      BEGIN
        SELECT RAISE(ABORT, 'Tracked prediction record and settled outcomes are immutable.');
      END;
    `,
  },
  {
    version: 6,
    name: 'full_prediction_tracking_immutability_trigger',
    sql: `
      DROP TRIGGER IF EXISTS prediction_tracking_immutable_update;
      CREATE TRIGGER prediction_tracking_immutable_update
      BEFORE UPDATE ON prediction_tracking
      WHEN (
        NEW.id IS NOT OLD.id
        OR NEW.match_id IS NOT OLD.match_id
        OR NEW.sport_id IS NOT OLD.sport_id
        OR NEW.league_name IS NOT OLD.league_name
        OR NEW.home_team IS NOT OLD.home_team
        OR NEW.away_team IS NOT OLD.away_team
        OR NEW.kickoff_at IS NOT OLD.kickoff_at
        OR NEW.market_type IS NOT OLD.market_type
        OR NEW.predicted_at IS NOT OLD.predicted_at
        OR NEW.probabilities_json IS NOT OLD.probabilities_json
        OR NEW.most_likely_outcome IS NOT OLD.most_likely_outcome
        OR NEW.models_used_json IS NOT OLD.models_used_json
        OR NEW.model_version_tag IS NOT OLD.model_version_tag
        OR NEW.ensemble_weights_json IS NOT OLD.ensemble_weights_json
        OR NEW.odds_snapshot_json IS NOT OLD.odds_snapshot_json
        OR NEW.crystalbet_odds_json IS NOT OLD.crystalbet_odds_json
        OR NEW.confidence_level IS NOT OLD.confidence_level
        OR NEW.confidence_score IS NOT OLD.confidence_score
        OR NEW.confidence_factors_json IS NOT OLD.confidence_factors_json
        OR NEW.data_quality_score IS NOT OLD.data_quality_score
        OR NEW.source_type IS NOT OLD.source_type
      )
      OR (
        OLD.settled_at IS NOT NULL AND (
          NEW.actual_outcome IS NOT OLD.actual_outcome
          OR NEW.actual_score IS NOT OLD.actual_score
          OR NEW.settled_at IS NOT OLD.settled_at
          OR NEW.brier_error IS NOT OLD.brier_error
          OR NEW.log_loss_error IS NOT OLD.log_loss_error
          OR NEW.clv_pct IS NOT OLD.clv_pct
        )
      )
      OR (
        OLD.settled_at IS NULL AND (
          NEW.actual_outcome IS NOT NULL
          OR NEW.actual_score IS NOT NULL
          OR NEW.brier_error IS NOT NULL
          OR NEW.log_loss_error IS NOT NULL
          OR NEW.clv_pct IS NOT NULL
          OR NEW.settled_at IS NOT NULL
        ) AND NOT (
          NEW.settled_at IS NOT NULL
          AND NEW.actual_outcome IN ('home', 'draw', 'away')
          AND NEW.actual_score IS NOT NULL
          AND NEW.brier_error IS NOT NULL
          AND NEW.log_loss_error IS NOT NULL
        )
      )
      BEGIN
        SELECT RAISE(ABORT, 'Tracked prediction record and settled outcomes are immutable.');
      END;
    `,
  },
  {
    version: 7,
    name: 'quarantine_security_calibration_drift',
    sql: `
      CREATE TABLE IF NOT EXISTS data_quarantine (
        id TEXT PRIMARY KEY,
        entity_type TEXT NOT NULL CHECK(entity_type IN ('match', 'odds', 'stats')),
        entity_id TEXT NOT NULL,
        source_id TEXT,
        severity TEXT NOT NULL CHECK(severity IN ('low', 'medium', 'high', 'critical')),
        reason TEXT NOT NULL,
        details_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'quarantined' CHECK(status IN ('quarantined', 'resolved', 'ignored')),
        detected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        resolved_at TEXT,
        UNIQUE(entity_type, entity_id, reason)
      );
      CREATE INDEX IF NOT EXISTS dq_status_idx ON data_quarantine(status, detected_at);
      CREATE INDEX IF NOT EXISTS dq_source_idx ON data_quarantine(source_id);

      CREATE TABLE IF NOT EXISTS api_security_events (
        id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL CHECK(event_type IN ('rate_limit', 'auth_failure', 'api_error', 'validation_error')),
        endpoint TEXT NOT NULL,
        method TEXT NOT NULL,
        status_code INTEGER NOT NULL,
        ip_hash TEXT NOT NULL,
        detail TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS sec_events_type_time_idx ON api_security_events(event_type, created_at);

      CREATE TABLE IF NOT EXISTS probability_calibrators (
        id TEXT PRIMARY KEY,
        sport_id TEXT NOT NULL,
        market_type TEXT NOT NULL,
        method TEXT NOT NULL CHECK(method IN ('platt', 'isotonic', 'beta')),
        params_json TEXT NOT NULL,
        cal_sample_size INTEGER NOT NULL,
        holdout_sample_size INTEGER NOT NULL,
        raw_holdout_log_loss REAL,
        cal_holdout_log_loss REAL,
        raw_holdout_brier REAL,
        cal_holdout_brier REAL,
        raw_holdout_ece REAL,
        cal_holdout_ece REAL,
        is_active INTEGER NOT NULL DEFAULT 0 CHECK(is_active IN (0, 1)),
        status TEXT NOT NULL CHECK(status IN ('active', 'rejected', 'archived')),
        reason TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS cal_sport_active_idx ON probability_calibrators(sport_id, market_type, is_active);

      CREATE TABLE IF NOT EXISTS model_drift_events (
        id TEXT PRIMARY KEY,
        sport_id TEXT NOT NULL,
        model_version_tag TEXT,
        status TEXT NOT NULL CHECK(status IN ('ok', 'warning', 'drift_detected', 'insufficient_data')),
        baseline_log_loss REAL,
        recent_log_loss REAL,
        delta_log_loss REAL,
        baseline_brier REAL,
        recent_brier REAL,
        psi_score REAL,
        sample_size INTEGER NOT NULL,
        details_json TEXT NOT NULL DEFAULT '{}',
        detected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS drift_sport_time_idx ON model_drift_events(sport_id, detected_at);
    `,
  },
  {
    version: 8,
    name: 'audit_fixes_calibrator_val_and_redis_events',
    sql: `
      ALTER TABLE probability_calibrators ADD COLUMN val_sample_size INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE probability_calibrators ADD COLUMN raw_val_log_loss REAL;
      ALTER TABLE probability_calibrators ADD COLUMN cal_val_log_loss REAL;
      ALTER TABLE probability_calibrators ADD COLUMN raw_val_brier REAL;
      ALTER TABLE probability_calibrators ADD COLUMN cal_val_brier REAL;
      ALTER TABLE probability_calibrators ADD COLUMN raw_val_ece REAL;
      ALTER TABLE probability_calibrators ADD COLUMN cal_val_ece REAL;

      CREATE TABLE api_security_events_v8 (
        id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL CHECK(event_type IN ('rate_limit', 'auth_failure', 'api_error', 'validation_error', 'redis_timeout', 'redis_auth_failure')),
        endpoint TEXT NOT NULL,
        method TEXT NOT NULL,
        status_code INTEGER NOT NULL,
        ip_hash TEXT NOT NULL,
        detail TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO api_security_events_v8(id, event_type, endpoint, method, status_code, ip_hash, detail, created_at)
      SELECT id, event_type, endpoint, method, status_code, ip_hash, detail, created_at FROM api_security_events;
      DROP TABLE api_security_events;
      ALTER TABLE api_security_events_v8 RENAME TO api_security_events;
      CREATE INDEX IF NOT EXISTS sec_events_type_time_idx ON api_security_events(event_type, created_at);
    `,
  },
  {
    version: 9,
    name: 'bet_selection_intelligence_engine_v1',
    sql: `
      CREATE TABLE IF NOT EXISTS bet_selection_runs (
        id TEXT PRIMARY KEY,
        scope_sport TEXT NOT NULL DEFAULT 'all',
        matches_scanned INTEGER NOT NULL DEFAULT 0,
        markets_evaluated INTEGER NOT NULL DEFAULT 0,
        value_count INTEGER NOT NULL DEFAULT 0,
        watchlist_count INTEGER NOT NULL DEFAULT 0,
        no_bet_count INTEGER NOT NULL DEFAULT 0,
        excluded_quarantined INTEGER NOT NULL DEFAULT 0,
        excluded_stale_or_incomplete INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS bs_runs_time_idx ON bet_selection_runs(created_at);

      CREATE TABLE IF NOT EXISTS bet_selection_records (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES bet_selection_runs(id),
        match_id TEXT NOT NULL REFERENCES historical_matches(id),
        odds_row_id TEXT,
        sport_id TEXT NOT NULL,
        league_name TEXT,
        home_team TEXT NOT NULL,
        away_team TEXT NOT NULL,
        kickoff_at TEXT NOT NULL,
        market_type TEXT NOT NULL,
        selection_key TEXT NOT NULL,
        line REAL,
        bookmaker_id TEXT,
        is_crystalbet INTEGER NOT NULL DEFAULT 0,
        odds_decimal REAL,
        odds_phase TEXT,
        odds_status TEXT NOT NULL,
        odds_captured_at TEXT,
        implied_prob REAL,
        fair_prob REAL,
        market_margin_pct REAL,
        raw_model_prob REAL,
        calibrated_model_prob REAL,
        calibration_status TEXT NOT NULL,
        model_agreement_pct REAL,
        uncertainty_width_pct REAL,
        data_quality_score REAL,
        sport_sample_size INTEGER NOT NULL DEFAULT 0,
        min_team_matches INTEGER NOT NULL DEFAULT 0,
        ev_pct REAL,
        uncertainty_adjusted_ev_pct REAL,
        clv_pct REAL,
        market_movement_pct REAL,
        decision TEXT NOT NULL CHECK(decision IN ('VALUE', 'WATCHLIST', 'NO BET')),
        ranking_score REAL NOT NULL DEFAULT 0,
        ranking_weights_source TEXT NOT NULL DEFAULT 'conservative_default_insufficient_history',
        recommended_stake_pct REAL NOT NULL DEFAULT 0,
        correlation_group TEXT NOT NULL,
        risk_json TEXT NOT NULL DEFAULT '{}',
        explanation_json TEXT NOT NULL DEFAULT '{}',
        reasons_json TEXT NOT NULL DEFAULT '[]',
        model_version_tag TEXT,
        is_historical_replay INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        -- Settlement fields (written strictly once when match finishes)
        actual_outcome TEXT CHECK(actual_outcome IS NULL OR actual_outcome IN ('win', 'loss', 'push', 'void', 'half_win', 'half_loss')),
        actual_score TEXT,
        profit_units REAL,
        brier_error REAL,
        log_loss_error REAL,
        closing_clv_pct REAL,
        settled_at TEXT,
        UNIQUE(run_id, match_id, market_type, selection_key, line, bookmaker_id)
      );
      CREATE INDEX IF NOT EXISTS bs_rec_match_idx ON bet_selection_records(match_id, market_type);
      CREATE INDEX IF NOT EXISTS bs_rec_decision_idx ON bet_selection_records(decision, ranking_score DESC);
      CREATE INDEX IF NOT EXISTS bs_rec_sport_idx ON bet_selection_records(sport_id, settled_at);
      CREATE INDEX IF NOT EXISTS bs_rec_kickoff_idx ON bet_selection_records(kickoff_at);

      -- Permanent audit trail: bad predictions or losses may NEVER be deleted
      CREATE TRIGGER IF NOT EXISTS bs_records_no_delete
      BEFORE DELETE ON bet_selection_records
      BEGIN
        SELECT RAISE(ABORT, 'bet_selection_records are immutable and cannot be deleted');
      END;

      -- Pre-match prediction, odds, classification & ranking columns are permanently locked;
      -- only a single complete transition from unsettled -> settled is permitted
      CREATE TRIGGER IF NOT EXISTS bs_records_immutable_update
      BEFORE UPDATE ON bet_selection_records
      BEGIN
        SELECT CASE
          WHEN OLD.settled_at IS NOT NULL THEN
            RAISE(ABORT, 'Settled bet_selection_records cannot be modified')
          WHEN NEW.id != OLD.id
            OR NEW.run_id != OLD.run_id
            OR NEW.match_id != OLD.match_id
            OR NEW.sport_id != OLD.sport_id
            OR NEW.kickoff_at != OLD.kickoff_at
            OR NEW.market_type != OLD.market_type
            OR NEW.selection_key != OLD.selection_key
            OR COALESCE(NEW.line, -999999) != COALESCE(OLD.line, -999999)
            OR COALESCE(NEW.bookmaker_id, '') != COALESCE(OLD.bookmaker_id, '')
            OR COALESCE(NEW.odds_decimal, -1) != COALESCE(OLD.odds_decimal, -1)
            OR COALESCE(NEW.odds_status, '') != COALESCE(OLD.odds_status, '')
            OR COALESCE(NEW.raw_model_prob, -1) != COALESCE(OLD.raw_model_prob, -1)
            OR COALESCE(NEW.calibrated_model_prob, -1) != COALESCE(OLD.calibrated_model_prob, -1)
            OR COALESCE(NEW.calibration_status, '') != COALESCE(OLD.calibration_status, '')
            OR COALESCE(NEW.ev_pct, -9999) != COALESCE(OLD.ev_pct, -9999)
            OR COALESCE(NEW.uncertainty_adjusted_ev_pct, -9999) != COALESCE(OLD.uncertainty_adjusted_ev_pct, -9999)
            OR NEW.decision != OLD.decision
            OR NEW.ranking_score != OLD.ranking_score
            OR NEW.recommended_stake_pct != OLD.recommended_stake_pct
            OR NEW.explanation_json != OLD.explanation_json
            OR NEW.reasons_json != OLD.reasons_json
            OR NEW.created_at != OLD.created_at
          THEN
            RAISE(ABORT, 'Pre-match fields of bet_selection_records are strictly immutable')
          WHEN NEW.settled_at IS NOT NULL AND (NEW.actual_outcome IS NULL OR NEW.profit_units IS NULL) THEN
            RAISE(ABORT, 'Settlement requires actual_outcome and profit_units')
          WHEN NEW.settled_at IS NULL AND (NEW.actual_outcome IS NOT NULL OR NEW.profit_units IS NOT NULL OR NEW.brier_error IS NOT NULL OR NEW.log_loss_error IS NOT NULL) THEN
            RAISE(ABORT, 'Partial settlement without settled_at is forbidden')
        END;
      END;

      CREATE TABLE IF NOT EXISTS sport_ranking_weights (
        id TEXT PRIMARY KEY,
        sport_id TEXT NOT NULL,
        weights_json TEXT NOT NULL,
        source_method TEXT NOT NULL,
        train_size INTEGER NOT NULL DEFAULT 0,
        validation_size INTEGER NOT NULL DEFAULT 0,
        holdout_size INTEGER NOT NULL DEFAULT 0,
        val_objective_score REAL,
        holdout_objective_score REAL,
        holdout_roi_pct REAL,
        holdout_brier REAL,
        holdout_log_loss REAL,
        is_active INTEGER NOT NULL DEFAULT 1,
        notes TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS srw_sport_active_idx ON sport_ranking_weights(sport_id, is_active, created_at DESC);

      CREATE TABLE IF NOT EXISTS risk_exposure_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        kelly_multiplier REAL NOT NULL DEFAULT 0.25,
        max_selection_cap_pct REAL NOT NULL DEFAULT 3.0,
        per_match_cap_pct REAL NOT NULL DEFAULT 4.0,
        per_market_cap_pct REAL NOT NULL DEFAULT 8.0,
        max_correlated_exposure_pct REAL NOT NULL DEFAULT 4.5,
        daily_exposure_cap_pct REAL NOT NULL DEFAULT 12.0,
        min_edge_pct REAL NOT NULL DEFAULT 2.5,
        min_sample_size INTEGER NOT NULL DEFAULT 40,
        min_team_matches INTEGER NOT NULL DEFAULT 6,
        min_data_quality REAL NOT NULL DEFAULT 55.0,
        max_odds_age_hours REAL NOT NULL DEFAULT 24.0,
        min_model_agreement_pct REAL NOT NULL DEFAULT 62.0,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      INSERT OR IGNORE INTO risk_exposure_config(id) VALUES (1);
    `,
  },
  {
    version: 10,
    name: 'stage2_data_intelligence_pipeline_v1',
    sql: `
      -- Extended provenance & verification columns on historical_matches
      ALTER TABLE historical_matches ADD COLUMN observed_at TEXT;
      ALTER TABLE historical_matches ADD COLUMN imported_at TEXT;
      ALTER TABLE historical_matches ADD COLUMN event_time TEXT;
      ALTER TABLE historical_matches ADD COLUMN provenance TEXT NOT NULL DEFAULT 'imported';
      ALTER TABLE historical_matches ADD COLUMN verification_status TEXT NOT NULL DEFAULT 'unverified';

      -- Extended provenance & verification columns on historical_odds
      ALTER TABLE historical_odds ADD COLUMN external_id TEXT;
      ALTER TABLE historical_odds ADD COLUMN observed_at TEXT;
      ALTER TABLE historical_odds ADD COLUMN imported_at TEXT;
      ALTER TABLE historical_odds ADD COLUMN event_time TEXT;
      ALTER TABLE historical_odds ADD COLUMN provenance TEXT NOT NULL DEFAULT 'imported';
      ALTER TABLE historical_odds ADD COLUMN verification_status TEXT NOT NULL DEFAULT 'unverified';

      -- Backfill deterministic timestamps from existing immutable columns
      UPDATE historical_matches SET event_time = kickoff_at WHERE event_time IS NULL;
      UPDATE historical_matches SET imported_at = created_at WHERE imported_at IS NULL;
      UPDATE historical_matches SET observed_at = updated_at WHERE observed_at IS NULL;
      UPDATE historical_matches SET provenance = source_type WHERE provenance = 'imported' AND source_type != 'imported';
      UPDATE historical_matches SET verification_status = CASE
        WHEN source_type = 'provider' THEN 'verified_provider'
        WHEN source_type = 'imported' THEN 'verified_import'
        WHEN source_type = 'demo' THEN 'demo'
        ELSE 'manual_unverified'
      END WHERE verification_status = 'unverified';

      UPDATE historical_odds SET imported_at = created_at WHERE imported_at IS NULL;
      UPDATE historical_odds SET observed_at = COALESCE(closing_at, opening_at, updated_at) WHERE observed_at IS NULL;
      UPDATE historical_odds SET provenance = source_type WHERE provenance = 'imported' AND source_type != 'imported';
      UPDATE historical_odds SET verification_status = CASE
        WHEN source_type = 'provider' THEN 'verified_provider'
        WHEN source_type = 'imported' THEN 'verified_import'
        WHEN source_type = 'demo' THEN 'demo'
        ELSE 'manual_unverified'
      END WHERE verification_status = 'unverified';

      -- Synchronization checkpoints & concurrency leases
      CREATE TABLE IF NOT EXISTS sync_checkpoints (
        provider_id TEXT NOT NULL REFERENCES data_providers(id),
        scope_key TEXT NOT NULL DEFAULT 'default',
        cursor_value TEXT,
        last_event_time TEXT,
        last_attempt_at TEXT,
        last_success_at TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        next_retry_at TEXT,
        lock_owner TEXT,
        lock_expires_at TEXT,
        last_status TEXT NOT NULL DEFAULT 'idle',
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(provider_id, scope_key)
      );

      -- Structured provider error audit history (sensitive internals redacted on public routes)
      CREATE TABLE IF NOT EXISTS provider_error_logs (
        id TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL REFERENCES data_providers(id),
        operation TEXT NOT NULL,
        error_kind TEXT NOT NULL CHECK(error_kind IN ('timeout', 'rate_limit', 'auth_failure', 'http_error', 'network_error', 'validation_error', 'unconfigured', 'locked', 'unknown')),
        http_status INTEGER,
        message TEXT NOT NULL,
        retry_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS prov_err_time_idx ON provider_error_logs(provider_id, created_at DESC);

      -- Permanently immutable Prediction Data Snapshots
      CREATE TABLE IF NOT EXISTS prediction_data_snapshots (
        id TEXT PRIMARY KEY,
        match_id TEXT,
        sport_id TEXT NOT NULL,
        home_team TEXT NOT NULL,
        away_team TEXT NOT NULL,
        market_type TEXT NOT NULL,
        model_version_tag TEXT,
        calibration_version_id TEXT,
        calibration_status TEXT NOT NULL,
        data_snapshot_json TEXT NOT NULL,
        odds_snapshot_json TEXT NOT NULL,
        feature_values_json TEXT NOT NULL,
        probability_outputs_json TEXT NOT NULL,
        snapshot_hash TEXT NOT NULL,
        predicted_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS pred_snap_match_idx ON prediction_data_snapshots(match_id, predicted_at DESC);
      CREATE INDEX IF NOT EXISTS pred_snap_sport_idx ON prediction_data_snapshots(sport_id, predicted_at DESC);

      CREATE TRIGGER IF NOT EXISTS pred_snap_no_update
      BEFORE UPDATE ON prediction_data_snapshots
      BEGIN
        SELECT RAISE(ABORT, 'prediction_data_snapshots are strictly immutable and cannot be modified');
      END;

      CREATE TRIGGER IF NOT EXISTS pred_snap_no_delete
      BEFORE DELETE ON prediction_data_snapshots
      BEGIN
        SELECT RAISE(ABORT, 'prediction_data_snapshots are strictly immutable and cannot be deleted');
      END;
    `,
  },
  {
    version: 11,
    name: 'stage3_predictive_simulation_engine_v1',
    sql: `
      -- Immutable Monte Carlo Simulation Runs (reproducible by seed + count + input snapshot)
      CREATE TABLE IF NOT EXISTS monte_carlo_simulations (
        id TEXT PRIMARY KEY,
        match_id TEXT,
        sport_id TEXT NOT NULL,
        home_team TEXT NOT NULL,
        away_team TEXT NOT NULL,
        simulation_count INTEGER NOT NULL CHECK(simulation_count >= 100 AND simulation_count <= 200000),
        random_seed INTEGER NOT NULL,
        model_version TEXT NOT NULL,
        input_snapshot_json TEXT NOT NULL,
        distribution_json TEXT NOT NULL,
        uncertainty_json TEXT NOT NULL,
        convergence_json TEXT NOT NULL,
        disclaimer TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS mc_sim_sport_idx ON monte_carlo_simulations(sport_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS mc_sim_match_idx ON monte_carlo_simulations(match_id, created_at DESC);

      CREATE TRIGGER IF NOT EXISTS mc_sim_no_update
      BEFORE UPDATE ON monte_carlo_simulations
      BEGIN
        SELECT RAISE(ABORT, 'monte_carlo_simulations are strictly immutable and cannot be modified');
      END;

      CREATE TRIGGER IF NOT EXISTS mc_sim_no_delete
      BEFORE DELETE ON monte_carlo_simulations
      BEGIN
        SELECT RAISE(ABORT, 'monte_carlo_simulations are strictly immutable and cannot be deleted');
      END;

      -- Leakage-free Feature Engineering Snapshots (strict as_of_time cutoff + provenance)
      CREATE TABLE IF NOT EXISTS feature_snapshots (
        id TEXT PRIMARY KEY,
        match_id TEXT,
        sport_id TEXT NOT NULL,
        home_team TEXT NOT NULL,
        away_team TEXT NOT NULL,
        as_of_time TEXT NOT NULL,
        features_json TEXT NOT NULL,
        provenance_json TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS feat_snap_sport_idx ON feature_snapshots(sport_id, as_of_time DESC);

      -- Immutable Model Tournament Runs (walk-forward + holdout + significance + overfitting guard)
      CREATE TABLE IF NOT EXISTS model_tournament_runs (
        id TEXT PRIMARY KEY,
        sport_id TEXT NOT NULL,
        market_type TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('completed', 'insufficient_data')),
        sample_size INTEGER NOT NULL,
        train_size INTEGER NOT NULL,
        val_size INTEGER NOT NULL,
        holdout_size INTEGER NOT NULL,
        candidates_json TEXT NOT NULL,
        best_model TEXT,
        ensemble_json TEXT NOT NULL,
        ensemble_promoted INTEGER NOT NULL DEFAULT 0 CHECK(ensemble_promoted IN (0, 1)),
        ensemble_reason TEXT NOT NULL,
        holdout_summary_json TEXT NOT NULL,
        warnings_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS tourn_sport_idx ON model_tournament_runs(sport_id, market_type, created_at DESC);

      CREATE TRIGGER IF NOT EXISTS tourn_no_update
      BEFORE UPDATE ON model_tournament_runs
      BEGIN
        SELECT RAISE(ABORT, 'model_tournament_runs are strictly immutable and cannot be modified');
      END;

      CREATE TRIGGER IF NOT EXISTS tourn_no_delete
      BEFORE DELETE ON model_tournament_runs
      BEGIN
        SELECT RAISE(ABORT, 'model_tournament_runs are strictly immutable and cannot be deleted');
      END;

      -- Stage 3 Calibration Evaluation History (Platt, Isotonic, Beta, Hierarchical + Reliability Diagram + Drift)
      CREATE TABLE IF NOT EXISTS calibration_evaluations (
        id TEXT PRIMARY KEY,
        sport_id TEXT NOT NULL,
        market_type TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('evaluated', 'insufficient_data')),
        sample_size INTEGER NOT NULL,
        selected_method TEXT,
        methods_json TEXT NOT NULL,
        reliability_diagram_json TEXT NOT NULL,
        drift_json TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS cal_eval_sport_idx ON calibration_evaluations(sport_id, market_type, created_at DESC);
    `,
  },
  {
    version: 12,
    name: 'stage3_1_point_in_time_and_immutability_v1',
    sql: `
      -- Point-in-time observation/ingestion timestamps for injury & optional stats provenance
      ALTER TABLE historical_matches ADD COLUMN injuries_observed_at TEXT;

      ALTER TABLE historical_team_statistics ADD COLUMN observed_at TEXT;
      ALTER TABLE historical_team_statistics ADD COLUMN imported_at TEXT;

      ALTER TABLE historical_player_statistics ADD COLUMN observed_at TEXT;
      ALTER TABLE historical_player_statistics ADD COLUMN imported_at TEXT;

      -- Distinguish promotion eligibility from actual deployed active model
      ALTER TABLE model_tournament_runs ADD COLUMN promotion_eligible INTEGER NOT NULL DEFAULT 0 CHECK(promotion_eligible IN (0, 1));
      ALTER TABLE model_tournament_runs ADD COLUMN deployment_status TEXT NOT NULL DEFAULT 'not_deployed' CHECK(deployment_status IN ('not_deployed', 'shadow_candidate', 'deployed'));

      -- Safe backfill of NULL provenance timestamps only (never alters scores or historical records)
      UPDATE historical_matches
      SET injuries_observed_at = COALESCE(observed_at, imported_at, created_at)
      WHERE injuries_json IS NOT NULL AND injuries_observed_at IS NULL;

      UPDATE historical_team_statistics
      SET imported_at = created_at
      WHERE imported_at IS NULL;

      UPDATE historical_team_statistics
      SET observed_at = COALESCE(updated_at, created_at)
      WHERE observed_at IS NULL;

      UPDATE historical_player_statistics
      SET imported_at = created_at
      WHERE imported_at IS NULL;

      UPDATE historical_player_statistics
      SET observed_at = created_at
      WHERE observed_at IS NULL;

      CREATE INDEX IF NOT EXISTS hist_matches_pit_idx ON historical_matches(sport_id, kickoff_at, observed_at);
      CREATE INDEX IF NOT EXISTS hist_team_stats_pit_idx ON historical_team_statistics(match_id, observed_at);
      CREATE INDEX IF NOT EXISTS hist_player_stats_pit_idx ON historical_player_statistics(match_id, observed_at);

      -- Ensure ALL 4 Stage 3 tables have immutable UPDATE/DELETE SQL ABORT triggers
      CREATE TRIGGER IF NOT EXISTS mc_sim_no_update
      BEFORE UPDATE ON monte_carlo_simulations
      BEGIN
        SELECT RAISE(ABORT, 'monte_carlo_simulations are strictly immutable and cannot be modified');
      END;

      CREATE TRIGGER IF NOT EXISTS mc_sim_no_delete
      BEFORE DELETE ON monte_carlo_simulations
      BEGIN
        SELECT RAISE(ABORT, 'monte_carlo_simulations are strictly immutable and cannot be deleted');
      END;

      CREATE TRIGGER IF NOT EXISTS feat_snap_no_update
      BEFORE UPDATE ON feature_snapshots
      BEGIN
        SELECT RAISE(ABORT, 'feature_snapshots are strictly immutable and cannot be modified');
      END;

      CREATE TRIGGER IF NOT EXISTS feat_snap_no_delete
      BEFORE DELETE ON feature_snapshots
      BEGIN
        SELECT RAISE(ABORT, 'feature_snapshots are strictly immutable and cannot be deleted');
      END;

      CREATE TRIGGER IF NOT EXISTS tourn_no_update
      BEFORE UPDATE ON model_tournament_runs
      BEGIN
        SELECT RAISE(ABORT, 'model_tournament_runs are strictly immutable and cannot be modified');
      END;

      CREATE TRIGGER IF NOT EXISTS tourn_no_delete
      BEFORE DELETE ON model_tournament_runs
      BEGIN
        SELECT RAISE(ABORT, 'model_tournament_runs are strictly immutable and cannot be deleted');
      END;

      CREATE TRIGGER IF NOT EXISTS cal_eval_no_update
      BEFORE UPDATE ON calibration_evaluations
      BEGIN
        SELECT RAISE(ABORT, 'calibration_evaluations are strictly immutable and cannot be modified');
      END;

      CREATE TRIGGER IF NOT EXISTS cal_eval_no_delete
      BEFORE DELETE ON calibration_evaluations
      BEGIN
        SELECT RAISE(ABORT, 'calibration_evaluations are strictly immutable and cannot be deleted');
      END;
    `,
  },
];

const DEFAULT_SPORTS: Array<[string, string]> = [
  ['football', 'Football'],
  ['basketball', 'Basketball'],
  ['tennis', 'Tennis'],
  ['volleyball', 'Volleyball'],
  ['ice-hockey', 'Ice Hockey'],
  ['hockey', 'Hockey'],
  ['baseball', 'Baseball'],
  ['rugby', 'Rugby'],
  ['handball', 'Handball'],
  ['cricket', 'Cricket'],
  ['mma', 'MMA'],
  ['boxing', 'Boxing'],
  ['esports', 'Esports'],
  ['other', 'Other'],
];

const DEFAULT_BOOKMAKERS: Array<[string, string, number, string, string]> = [
  [
    'crystalbet',
    'Crystalbet',
    1,
    'GE',
    'Primary tracked bookmaker. Always stored separately from external benchmark bookmakers.',
  ],
  ['pinnacle', 'Pinnacle', 0, 'INT', 'Sharp low-margin market reference benchmark.'],
  ['bet365', 'Bet365', 0, 'INT', 'Global retail bookmaker reference.'],
  ['market-avg', 'Market Average', 0, 'INT', 'Aggregated market consensus benchmark.'],
  ['market-max', 'Market Maximum', 0, 'INT', 'Best available price across non-Crystalbet benchmarks.'],
  ['1xbet', '1xBet', 0, 'INT', 'International comparison bookmaker.'],
  ['adjarabet', 'Adjarabet', 0, 'GE', 'Regional Georgian comparison bookmaker.'],
  ['crocobet', 'Crocobet', 0, 'GE', 'Regional Georgian comparison bookmaker.'],
];

const DEFAULT_PROVIDERS: Array<{
  id: string;
  name: string;
  category: 'matches' | 'odds' | 'multi' | 'crystalbet' | 'import';
  sports: string[];
  requiresKey: number;
  envVar: string | null;
  docsUrl: string;
  rateLimit: number;
  supportsSchedule: number;
  tier: 'official_api' | 'open_community' | 'authorized_partner' | 'manual_import' | 'unverified';
  notes: string;
}> = [
  {
    id: 'openliga-db',
    name: 'OpenLigaDB (Public German Football API)',
    category: 'matches',
    sports: ['football'],
    requiresKey: 0,
    envVar: null,
    docsUrl: 'https://api.openligadb.de',
    rateLimit: 20,
    supportsSchedule: 1,
    tier: 'open_community',
    notes:
      'Public, legal community API requiring no API key. Supplies verifiable Bundesliga (bl1) and 2. Bundesliga (bl2) match results, kickoff timestamps, half-time scores, and rounds.',
  },
  {
    id: 'football-data-org',
    name: 'football-data.org (REST v4)',
    category: 'matches',
    sports: ['football'],
    requiresKey: 1,
    envVar: 'FOOTBALL_DATA_API_KEY',
    docsUrl: 'https://www.football-data.org/documentation/quickstart',
    rateLimit: 10,
    supportsSchedule: 1,
    tier: 'official_api',
    notes:
      'Official football competitions API covering Premier League, LaLiga, Serie A, Bundesliga, Champions League, and standings with an API key.',
  },
  {
    id: 'the-odds-api',
    name: 'The Odds API (Licensed Multi-Bookmaker Odds)',
    category: 'odds',
    sports: ['football', 'basketball', 'tennis', 'hockey', 'baseball', 'rugby', 'cricket', 'mma'],
    requiresKey: 1,
    envVar: 'THE_ODDS_API_KEY',
    docsUrl: 'https://the-odds-api.com/liveapi/guides/v4/',
    rateLimit: 20,
    supportsSchedule: 1,
    tier: 'official_api',
    notes:
      'Licensed multi-sport odds provider supporting current and historical bookmaker snapshots (1X2, h2h, totals, spreads).',
  },
  {
    id: 'api-sports',
    name: 'API-Sports (Multi-Sport Historical & Stats)',
    category: 'multi',
    sports: ['football', 'basketball', 'volleyball', 'hockey', 'baseball', 'handball', 'rugby', 'mma'],
    requiresKey: 1,
    envVar: 'API_SPORTS_KEY',
    docsUrl: 'https://api-sports.io/documentation',
    rateLimit: 30,
    supportsSchedule: 1,
    tier: 'official_api',
    notes:
      'Licensed multi-sport API providing historical fixtures, team/player statistics, standings, and injury reports across major global leagues.',
  },
  {
    id: 'crystalbet-connector',
    name: 'Crystalbet Dedicated Odds Connector',
    category: 'crystalbet',
    sports: [
      'football',
      'basketball',
      'tennis',
      'volleyball',
      'hockey',
      'baseball',
      'handball',
      'rugby',
      'cricket',
      'esports',
    ],
    requiresKey: 1,
    envVar: 'CRYSTALBET_FEED_URL',
    docsUrl: 'https://crystalbet.com',
    rateLimit: 12,
    supportsSchedule: 1,
    tier: 'authorized_partner',
    notes:
      'Dedicated Crystalbet odds adapter. No public/official Crystalbet historical API is open without partner authorization; scraping and anti-bot bypass are intentionally disabled. Configure CRYSTALBET_FEED_URL + CRYSTALBET_API_KEY when authorized, or import Crystalbet CSV/Excel files.',
  },
  {
    id: 'manual-csv-excel',
    name: 'CSV / Excel & Manual Verified Import',
    category: 'import',
    sports: [
      'football',
      'basketball',
      'tennis',
      'volleyball',
      'hockey',
      'baseball',
      'handball',
      'rugby',
      'cricket',
      'esports',
      'other',
    ],
    requiresKey: 0,
    envVar: null,
    docsUrl: '',
    rateLimit: 60,
    supportsSchedule: 0,
    tier: 'manual_import',
    notes:
      'First-class validated CSV and Excel (.xlsx) ingestion with column mapping, duplicate detection, and full audit trail for matches, stats, bookmaker odds, and Crystalbet odds.',
  },
  {
    id: 'balldontlie-basketball',
    name: 'BALLDONTLIE (Official Basketball API v1)',
    category: 'matches',
    sports: ['basketball'],
    requiresKey: 1,
    envVar: 'BALLDONTLIE_API_KEY',
    docsUrl: 'https://docs.balldontlie.io',
    rateLimit: 30,
    supportsSchedule: 1,
    tier: 'official_api',
    notes:
      'Official documented Basketball REST API providing NBA games, historical scores, schedules, and team/player statistics. Requires BALLDONTLIE_API_KEY on server.',
  },
  {
    id: 'tennis-authorized-feed',
    name: 'Tennis Authorized Data Feed Adapter',
    category: 'matches',
    sports: ['tennis'],
    requiresKey: 1,
    envVar: 'TENNIS_FEED_URL',
    docsUrl: '',
    rateLimit: 20,
    supportsSchedule: 1,
    tier: 'authorized_partner',
    notes:
      'Authorized HTTPS Tennis results & odds adapter (no scraping or unverified endpoints). Configure TENNIS_FEED_URL + TENNIS_API_KEY on server, or import verified Tennis CSV/Excel files.',
  },
];

export function runMigrations(options?: { maxVersion?: number }): { applied: number[]; currentVersion: number } {
  const maxVersion = options?.maxVersion;
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);

  const appliedRows = db
    .prepare('SELECT version FROM schema_migrations ORDER BY version ASC')
    .all() as Array<{ version: number }>;
  const existing = new Set(appliedRows.map((r) => r.version));
  const newlyApplied: number[] = [];

  for (const mig of MIGRATIONS) {
    if (existing.has(mig.version)) continue;
    if (maxVersion !== undefined && mig.version > maxVersion) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(mig.sql);
      db.prepare('INSERT INTO schema_migrations(version, name) VALUES(?, ?)').run(
        mig.version,
        mig.name
      );
      db.exec('COMMIT');
      newlyApplied.push(mig.version);
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // Seed deterministic reference rows (sports, bookmakers, provider adapters — zero fake matches!)
  const insertSport = db.prepare('INSERT OR IGNORE INTO sports(id, name) VALUES(?, ?)');
  for (const [id, name] of DEFAULT_SPORTS) {
    insertSport.run(id, name);
  }

  const insertBookmaker = db.prepare(
    'INSERT OR IGNORE INTO bookmakers(id, name, is_crystalbet, region, notes) VALUES(?, ?, ?, ?, ?)'
  );
  for (const row of DEFAULT_BOOKMAKERS) {
    insertBookmaker.run(...row);
  }

  const insertProvider = db.prepare(`
    INSERT OR IGNORE INTO data_providers(
      id, name, category, supported_sports_json, requires_api_key, env_var_name,
      docs_url, rate_limit_per_min, supports_scheduled_sync, reliability_tier, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertStatus = db.prepare(`
    INSERT OR IGNORE INTO data_source_status(
      provider_id, health_status, configured, coverage_summary
    ) VALUES (?, ?, ?, ?)
  `);

  for (const p of DEFAULT_PROVIDERS) {
    insertProvider.run(
      p.id,
      p.name,
      p.category,
      JSON.stringify(p.sports),
      p.requiresKey,
      p.envVar,
      p.docsUrl,
      p.rateLimit,
      p.supportsSchedule,
      p.tier,
      p.notes
    );

    const configured =
      p.requiresKey === 0
        ? 1
        : p.envVar && process.env[p.envVar]?.trim()
        ? 1
        : 0;
    const initialHealth =
      p.id === 'crystalbet-connector' && !configured
        ? 'unavailable'
        : configured
        ? 'healthy'
        : 'unconfigured';
    const coverage =
      p.id === 'openliga-db'
        ? 'Ready for live sync (Bundesliga bl1/bl2 historical seasons)'
        : p.id === 'manual-csv-excel'
        ? 'Always available for validated CSV & Excel (.xlsx) imports'
        : p.id === 'crystalbet-connector' && !configured
        ? 'No official public Crystalbet historical API configured; use CSV/Excel import or set authorized CRYSTALBET_FEED_URL'
        : configured
        ? 'API credentials present'
        : `Set ${p.envVar} on server to enable`;

    insertStatus.run(p.id, initialHealth, configured, coverage);
  }

  const maxRow = db
    .prepare('SELECT MAX(version) AS v FROM schema_migrations')
    .get() as { v: number | null };

  return { applied: newlyApplied, currentVersion: maxRow.v ?? 0 };
}

export function getAppliedMigrations() {
  return db
    .prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC')
    .all() as Array<{ version: number; name: string; applied_at: string }>;
}
