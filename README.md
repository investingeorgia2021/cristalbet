# Crystal Sports Analytics — Historical Sports Data Intelligence Engine

Crystal Sports Analytics is a sports-data research, odds-comparison, and quantitative modeling platform. It does **not** accept bets, process deposits or withdrawals, or execute gambling transactions.

## Runtime & Local Development

- **Node.js 22.13+** (required for built-in `node:sqlite`)
- `npm install`
- Copy `.env.example` to `.env` and configure secrets (`GEMINI_API_KEY`, `SPORTS_ADMIN_TOKEN`, and optional licensed sports-data API keys).
- `npm run dev` — starts Express + Vite on port `3000`
- `npm run lint` — TypeScript verification (`tsc --noEmit`)
- `npm run build` — production Vite bundle
- `npx tsx scripts/verify-historical-engine.ts` — automated database migration, CSV/Excel import, deduplication, backtesting, and API test suite

## Persistent SQLite Database & Migrations

All historical data is stored in local SQLite (`DATA_DIR/crystal-sports.sqlite`, overrideable via `SQLITE_PATH`) in WAL mode with foreign keys enabled and versioned idempotent migrations (`src/server/migrations.ts`):

- **Base tables**: `sports`, `leagues`, `teams`, `matches`, `odds`, `import_runs`, `predictions`, `audit_log`, `admin_auth`
- **Historical Intelligence tables**: `historical_matches`, `historical_team_statistics`, `historical_player_statistics`, `historical_odds`, `odds_snapshots`, `bookmakers`, `data_providers`, `data_source_status`, `data_import_jobs`, `historical_predictions`, `model_evaluations`

> **Storage warning**: SQLite is persistent **only** when `DATA_DIR` / `SQLITE_PATH` is mounted on persistent storage. Ephemeral container filesystems lose local SQLite files when instances restart.

## Supported Data Providers & Crystalbet Limitations

| Provider | Type | Credentials | Status |
| --- | --- | --- | --- |
| **OpenLigaDB** | Public German Football API (`bl1`, `bl2`) | None required | Ready out of the box |
| **football-data.org v4** | Official football competitions & results | `FOOTBALL_DATA_API_KEY` | Optional licensed key |
| **The Odds API v4** | Multi-sport licensed bookmaker odds | `THE_ODDS_API_KEY` | Optional licensed key |
| **API-Sports** | Multi-sport fixtures, stats, standings | `API_SPORTS_KEY` | Optional licensed key |
| **Crystalbet Connector** | Dedicated Crystalbet opening/update/closing & Prematch/LIVE ledger | `CRYSTALBET_FEED_URL` + `CRYSTALBET_API_KEY` | Compliant adapter only (no scraping) |
| **CSV / Excel (.xlsx) Importer** | Matches, team stats, player stats, generic odds, dedicated Crystalbet odds | Admin unlock | Always available |

Crystalbet does not provide an open unauthenticated historical odds API. This platform strictly avoids scraping, geo-bypass, or anti-bot circumvention. Crystalbet odds are always isolated from external bookmakers (`is_crystalbet = 1`) and can be ingested via authorized partner feeds, CSV/Excel imports, or timestamped manual snapshots.

## Quantitative Analytics & Leakage-Free Backtesting

- **Team Strength & Elo**: Chronological Elo with home-advantage adjustment, goal-difference scaling, home/away splits, and rolling momentum.
- **Poisson Football Model**: Chronological attack/defense estimates producing 1X2, Over/Under 2.5, and BTTS distributions.
- **Walk-Forward & 60/20/20 Evaluation**: Updates ratings strictly *after* scoring each fixture to eliminate future-data leakage. Reports Brier Score, Log Loss, Accuracy with 95% Wilson CI, and Calibration curves.
- **ROI Guardrail**: Simulated ROI, equity curve, max drawdown, and standard deviation are **strictly omitted** (`null`) whenever fewer than 10 evaluated fixtures have verified historical odds.
