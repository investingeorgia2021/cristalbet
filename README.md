# Crystal Sports Analytics

Crystal Sports Analytics is a sports-data research and analytics application. It does not accept bets, process deposits or withdrawals, or execute wagers.

## Local development

- Node.js 22.13+ (22 LTS recommended)
- `npm install`
- Copy `.env.example` to `.env` and set `GEMINI_API_KEY` to enable AI match analysis.
- `npm run dev`
- `npm run build`
- `npm run lint`

## Persistent sports database

The Express API uses the built-in `node:sqlite` module (no external database package) at `DATA_DIR/crystal-sports.sqlite` (default: `./data/crystal-sports.sqlite`). Set `DATA_DIR` or `SQLITE_PATH` to a mounted persistent directory in production. The database uses WAL mode and creates its schema automatically at startup. Do not use an ephemeral serverless filesystem for production data: records will be lost when the instance is replaced.

The database tracks sports, leagues, teams, matches, bookmaker odds snapshots, imports, predictions, settlement outcomes, and audit events. Initial sport categories are created automatically; no fake fixtures or results are seeded into the database.

## API

- `GET /api/health` — process health.
- `GET /api/data-status` — database location and data/provider status.
- `GET /api/sports`, `GET/POST /api/leagues`, `GET/POST /api/teams`.
- `GET/POST /api/matches`, `PATCH/DELETE /api/matches/:id`. Match filters: `sport_id`, `league_id`, `status`, `from`, `to`, `q`.
- `GET/POST /api/matches/:id/odds` — bookmaker odds and timestamped snapshots. Keep Crystalbet and comparison bookmakers as separate `bookmaker` values.
- `POST /api/import/csv` — JSON body: `{ "filename": "fixtures.csv", "csv": "sport,home,away,kickoff_at\\nfootball,Home,Away,2026-12-22T18:00:00Z" }`. Duplicate fixtures are skipped and import history is retained.
- `GET /api/import/history`.
- `POST /api/predictions`, `GET /api/predictions`, `PATCH /api/predictions/:id/settle`.
- `POST /api/predictions/estimate` — transparent independent-Poisson 1X2 and over-2.5 estimates from supplied expected-goals inputs; this is exploratory, not a trained/calibrated model.\n- `GET /api/analytics/backtest` — Brier score, log loss and accuracy from settled non-demo predictions only; ROI is deliberately omitted until a documented evaluation policy and closing-odds data exist.

All records carry provenance (`manual`, `imported`, `provider`, or `demo`). Demo records must not be mixed into production model evaluation.

## Data providers

No live sports-data provider is configured by default. Manual entry and CSV import are available. Connect only a licensed provider using its documented API and credentials; do not scrape bookmaker sites or assume undocumented Crystalbet endpoints. Provider integration should persist provider name, external event ID, retrieval time, and raw-source provenance.

## Deployment

Run the Express server as a persistent Node.js service, not as a static-only Vite deployment. Attach a persistent disk and set `DATA_DIR` to its mount path. Set `GEMINI_API_KEY` and `SPORTS_ADMIN_TOKEN` only as server-side secrets. The Data Hub requires the admin token for all write operations; keep it private and never commit it. Keep the existing UI's demo-data notice visible until verified provider data is connected.
