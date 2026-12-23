import ExcelJS from 'exceljs';
import { randomUUID } from 'node:crypto';
import { db, isValidIsoDate, normalizeName, safeText } from './db.ts';
import { upsertHistoricalMatch, upsertOddsWithSnapshot } from './providers.ts';

export type ImportTargetType =
  | 'historical_matches'
  | 'historical_team_statistics'
  | 'historical_player_statistics'
  | 'historical_odds'
  | 'crystalbet_odds';

export interface ParsedSheet {
  headers: string[];
  rows: string[][];
  format: 'csv' | 'excel';
}

export interface ImportPreviewResult {
  format: 'csv' | 'excel';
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
}

export interface ImportExecuteResult {
  jobId: string;
  status: 'completed' | 'partial' | 'failed';
  rowsTotal: number;
  rowsImported: number;
  rowsUpdated: number;
  rowsSkipped: number;
  errors: string[];
  durationMs: number;
}

const TARGET_SCHEMAS: Record<
  ImportTargetType,
  { required: string[]; optional: string[]; aliases: Record<string, string[]> }
> = {
  historical_matches: {
    required: ['sport', 'home_team', 'away_team', 'kickoff_at'],
    optional: [
      'league',
      'country',
      'season',
      'round',
      'status',
      'home_score',
      'away_score',
      'ht_home_score',
      'ht_away_score',
      'venue',
      'home_rank',
      'away_rank',
    ],
    aliases: {
      sport: ['sport', 'sport_id', 'discipline'],
      league: ['league', 'league_name', 'competition', 'div', 'division'],
      country: ['country', 'nation'],
      season: ['season', 'year'],
      round: ['round', 'matchday', 'week'],
      kickoff_at: ['kickoff_at', 'kickoff', 'date', 'datetime', 'match_date', 'utc_date'],
      home_team: ['home_team', 'home', 'hometeam', 'home_name', 'team1'],
      away_team: ['away_team', 'away', 'awayteam', 'away_name', 'team2'],
      status: ['status', 'match_status', 'state'],
      home_score: ['home_score', 'fthg', 'hg', 'home_goals', 'score_home'],
      away_score: ['away_score', 'ftag', 'ag', 'away_goals', 'score_away'],
      ht_home_score: ['ht_home_score', 'hthg', 'half_home'],
      ht_away_score: ['ht_away_score', 'htag', 'half_away'],
      venue: ['venue', 'stadium'],
      home_rank: ['home_rank', 'home_pos'],
      away_rank: ['away_rank', 'away_pos'],
    },
  },
  historical_team_statistics: {
    required: ['sport', 'home_team', 'away_team', 'kickoff_at', 'team_side'],
    optional: [
      'team_name',
      'possession',
      'shots',
      'shots_on_target',
      'expected_goals',
      'corners',
      'fouls',
      'yellow_cards',
      'red_cards',
      'pass_accuracy',
    ],
    aliases: {
      sport: ['sport', 'sport_id'],
      home_team: ['home_team', 'home', 'hometeam'],
      away_team: ['away_team', 'away', 'awayteam'],
      kickoff_at: ['kickoff_at', 'date', 'datetime', 'match_date'],
      team_side: ['team_side', 'side'],
      team_name: ['team_name', 'team'],
      possession: ['possession', 'poss'],
      shots: ['shots', 'total_shots', 'hs', 'as'],
      shots_on_target: ['shots_on_target', 'sot', 'hst', 'ast'],
      expected_goals: ['expected_goals', 'xg'],
      corners: ['corners', 'hc', 'ac'],
      fouls: ['fouls', 'hf', 'af'],
      yellow_cards: ['yellow_cards', 'hy', 'ay'],
      red_cards: ['red_cards', 'hr', 'ar'],
      pass_accuracy: ['pass_accuracy', 'pass_pct'],
    },
  },
  historical_player_statistics: {
    required: ['sport', 'home_team', 'away_team', 'kickoff_at', 'team_side', 'player_name'],
    optional: ['team_name', 'position', 'minutes_played', 'goals_or_points', 'assists', 'rating', 'absence_status'],
    aliases: {
      sport: ['sport', 'sport_id'],
      home_team: ['home_team', 'home'],
      away_team: ['away_team', 'away'],
      kickoff_at: ['kickoff_at', 'date', 'match_date'],
      team_side: ['team_side', 'side'],
      team_name: ['team_name', 'team'],
      player_name: ['player_name', 'player', 'name'],
      position: ['position', 'pos'],
      minutes_played: ['minutes_played', 'minutes', 'min'],
      goals_or_points: ['goals_or_points', 'goals', 'points', 'pts'],
      assists: ['assists', 'ast'],
      rating: ['rating', 'match_rating'],
      absence_status: ['absence_status', 'injury_status', 'availability'],
    },
  },
  historical_odds: {
    required: ['sport', 'home_team', 'away_team', 'kickoff_at', 'bookmaker', 'home_odds', 'away_odds'],
    optional: ['league', 'draw_odds', 'odds_phase', 'snapshot_type', 'market_type', 'line', 'captured_at'],
    aliases: {
      sport: ['sport', 'sport_id'],
      league: ['league', 'league_name', 'competition'],
      home_team: ['home_team', 'home', 'hometeam'],
      away_team: ['away_team', 'away', 'awayteam'],
      kickoff_at: ['kickoff_at', 'date', 'datetime', 'match_date'],
      bookmaker: ['bookmaker', 'book', 'sportsbook', 'source_bookmaker'],
      odds_phase: ['odds_phase', 'phase', 'mode'],
      snapshot_type: ['snapshot_type', 'stage', 'timing'],
      market_type: ['market_type', 'market'],
      line: ['line', 'handicap', 'total_line'],
      home_odds: ['home_odds', 'odds_home', 'odd_1', '1', 'b365h', 'psh', 'avgh'],
      draw_odds: ['draw_odds', 'odds_draw', 'odd_x', 'x', 'b365d', 'psd', 'avgd'],
      away_odds: ['away_odds', 'odds_away', 'odd_2', '2', 'b365a', 'psa', 'avga'],
      captured_at: ['captured_at', 'timestamp', 'recorded_at', 'odds_time'],
    },
  },
  crystalbet_odds: {
    required: ['sport', 'home_team', 'away_team', 'kickoff_at', 'home_odds', 'away_odds'],
    optional: ['league', 'draw_odds', 'odds_phase', 'snapshot_type', 'market_type', 'line', 'captured_at'],
    aliases: {
      sport: ['sport', 'sport_id'],
      league: ['league', 'league_name', 'competition'],
      home_team: ['home_team', 'home', 'hometeam'],
      away_team: ['away_team', 'away', 'awayteam'],
      kickoff_at: ['kickoff_at', 'date', 'datetime', 'match_date'],
      odds_phase: ['odds_phase', 'phase', 'mode'],
      snapshot_type: ['snapshot_type', 'stage', 'timing'],
      market_type: ['market_type', 'market'],
      line: ['line', 'handicap', 'total_line'],
      home_odds: ['home_odds', 'crystal_home', 'cb_1', '1', 'odd_1'],
      draw_odds: ['draw_odds', 'crystal_draw', 'cb_x', 'x', 'odd_x'],
      away_odds: ['away_odds', 'crystal_away', 'cb_2', '2', 'odd_2'],
      captured_at: ['captured_at', 'timestamp', 'recorded_at', 'odds_time'],
    },
  },
};

export function parseCsvMatrix(input: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const cleaned = input.replace(/^\uFEFF/, '');
  for (let i = 0; i < cleaned.length; i++) {
    const c = cleaned[i];
    if (c === '"') {
      if (quoted && cleaned[i + 1] === '"') {
        cell += '"';
        i++;
      } else {
        quoted = !quoted;
      }
    } else if (c === ',' && !quoted) {
      row.push(cell.trim());
      cell = '';
    } else if ((c === '\n' || c === '\r') && !quoted) {
      if (c === '\r' && cleaned[i + 1] === '\n') i++;
      row.push(cell.trim());
      if (row.some(Boolean)) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += c;
    }
  }
  row.push(cell.trim());
  if (row.some(Boolean)) rows.push(row);
  return rows;
}

export async function parseSpreadsheetInput(params: {
  csv?: string;
  excelBase64?: string;
}): Promise<ParsedSheet> {
  if (params.excelBase64 && typeof params.excelBase64 === 'string') {
    const buffer = Buffer.from(params.excelBase64, 'base64');
    if (buffer.byteLength > 5_000_000) {
      throw new Error('Excel file exceeds the 5 MB limit.');
    }
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
    const worksheet = workbook.worksheets[0];
    if (!worksheet) {
      throw new Error('Excel workbook contains no worksheets.');
    }
    const matrix: string[][] = [];
    worksheet.eachRow({ includeEmpty: false }, (row) => {
      const vals: string[] = [];
      row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
        let textVal = '';
        const v = cell.value;
        if (v instanceof Date) {
          textVal = v.toISOString();
        } else if (v && typeof v === 'object' && 'text' in v) {
          textVal = String((v as { text: unknown }).text ?? '');
        } else if (v && typeof v === 'object' && 'result' in v) {
          textVal = String((v as { result: unknown }).result ?? '');
        } else if (v !== null && v !== undefined) {
          textVal = String(v);
        }
        vals[colNumber - 1] = textVal.trim();
      });
      if (vals.some(Boolean)) matrix.push(vals);
    });
    if (matrix.length < 2) {
      throw new Error('Excel sheet must include a header row and at least one data row.');
    }
    return {
      format: 'excel',
      headers: matrix[0].map((h, i) => h || `column_${i + 1}`),
      rows: matrix.slice(1),
    };
  }

  if (!params.csv || typeof params.csv !== 'string') {
    throw new Error('Provide either CSV text or an Excel (.xlsx) file.');
  }
  if (params.csv.length > 5_000_000) {
    throw new Error('CSV payload exceeds the 5 MB limit.');
  }
  const matrix = parseCsvMatrix(params.csv);
  if (matrix.length < 2) {
    throw new Error('CSV must include a header row and at least one data row.');
  }
  return {
    format: 'csv',
    headers: matrix[0].map((h, i) => h || `column_${i + 1}`),
    rows: matrix.slice(1),
  };
}

export function suggestColumnMapping(
  headers: string[],
  targetType: ImportTargetType
): Record<string, string> {
  const schema = TARGET_SCHEMAS[targetType];
  const normalizedHeaders = headers.map((h) => ({
    raw: h,
    norm: h.toLowerCase().replace(/[\s-]+/g, '_').trim(),
  }));
  const mapping: Record<string, string> = {};
  for (const [field, aliases] of Object.entries(schema.aliases)) {
    const match = normalizedHeaders.find((h) => aliases.includes(h.norm));
    if (match) {
      mapping[field] = match.raw;
    }
  }
  return mapping;
}

function getMappedCell(
  row: string[],
  headerIndex: Map<string, number>,
  mapping: Record<string, string>,
  field: string
): string {
  const colName = mapping[field];
  if (!colName) return '';
  const idx = headerIndex.get(colName);
  if (idx === undefined) return '';
  return safeText(row[idx] ?? '', 180);
}

function parseOptionalInt(v: string): number | null {
  if (!v) return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

function parseOptionalFloat(v: string): number | null {
  if (!v) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function findMatchByKey(sport: string, home: string, away: string, kickoff: string): string | null {
  const s = sport.toLowerCase() === 'ice-hockey' ? 'hockey' : sport.toLowerCase();
  const iso = new Date(kickoff).toISOString();
  const row = db
    .prepare(
      'SELECT id FROM historical_matches WHERE sport_id = ? AND home_team_norm = ? AND away_team_norm = ? AND kickoff_at = ?'
    )
    .get(s, normalizeName(home), normalizeName(away), iso) as { id: string } | undefined;
  return row?.id ?? null;
}

export async function previewHistoricalImport(params: {
  targetType: ImportTargetType;
  csv?: string;
  excelBase64?: string;
  customMapping?: Record<string, string>;
}): Promise<ImportPreviewResult> {
  const sheet = await parseSpreadsheetInput(params);
  const schema = TARGET_SCHEMAS[params.targetType];
  const suggestedMapping = {
    ...suggestColumnMapping(sheet.headers, params.targetType),
    ...(params.customMapping ?? {}),
  };

  const headerIndex = new Map<string, number>();
  sheet.headers.forEach((h, i) => headerIndex.set(h, i));

  let estimatedValid = 0;
  let estimatedDuplicates = 0;
  let estimatedInvalid = 0;
  const sampleErrors: string[] = [];

  const checkLimit = Math.min(sheet.rows.length, 500);
  const seenKeys = new Set<string>();

  for (let i = 0; i < checkLimit; i++) {
    const row = sheet.rows[i];
    const get = (f: string) => getMappedCell(row, headerIndex, suggestedMapping, f);

    const missingReq = schema.required.filter((r) => !get(r));
    if (missingReq.length > 0) {
      estimatedInvalid++;
      if (sampleErrors.length < 15) {
        sampleErrors.push(`Row ${i + 2}: missing required field(s): ${missingReq.join(', ')}`);
      }
      continue;
    }

    const kickoff = get('kickoff_at');
    if (!isValidIsoDate(kickoff)) {
      estimatedInvalid++;
      if (sampleErrors.length < 15) {
        sampleErrors.push(`Row ${i + 2}: invalid kickoff_at date "${kickoff}"`);
      }
      continue;
    }

    const sport = get('sport').toLowerCase();
    const home = get('home_team');
    const away = get('away_team');
    const iso = new Date(kickoff).toISOString();

    if (params.targetType === 'historical_matches') {
      const key = `${sport}|${normalizeName(home)}|${normalizeName(away)}|${iso}`;
      const existsInDb = findMatchByKey(sport, home, away, iso) !== null;
      if (seenKeys.has(key) || existsInDb) {
        estimatedDuplicates++;
      } else {
        seenKeys.add(key);
        estimatedValid++;
      }
    } else if (params.targetType === 'historical_odds' || params.targetType === 'crystalbet_odds') {
      const ho = Number(get('home_odds'));
      const ao = Number(get('away_odds'));
      if (!Number.isFinite(ho) || ho <= 1 || !Number.isFinite(ao) || ao <= 1) {
        estimatedInvalid++;
        if (sampleErrors.length < 15) {
          sampleErrors.push(`Row ${i + 2}: home_odds and away_odds must be numbers > 1.00`);
        }
        continue;
      }
      const bk = params.targetType === 'crystalbet_odds' ? 'crystalbet' : get('bookmaker').toLowerCase();
      const cap = get('captured_at') || iso;
      const key = `${sport}|${normalizeName(home)}|${normalizeName(away)}|${iso}|${bk}|${cap}`;
      if (seenKeys.has(key)) estimatedDuplicates++;
      else {
        seenKeys.add(key);
        estimatedValid++;
      }
    } else {
      estimatedValid++;
    }
  }

  const sampleRows = sheet.rows.slice(0, 8).map((r) => {
    const obj: Record<string, string> = {};
    sheet.headers.forEach((h, idx) => {
      obj[h] = r[idx] ?? '';
    });
    return obj;
  });

  return {
    format: sheet.format,
    headers: sheet.headers,
    totalRows: sheet.rows.length,
    suggestedMapping,
    requiredFields: schema.required,
    optionalFields: schema.optional,
    sampleRows,
    estimatedValid,
    estimatedDuplicates,
    estimatedInvalid,
    sampleErrors,
  };
}

export async function executeHistoricalImport(params: {
  targetType: ImportTargetType;
  filename: string;
  csv?: string;
  excelBase64?: string;
  columnMapping?: Record<string, string>;
}): Promise<ImportExecuteResult> {
  const started = Date.now();
  const sheet = await parseSpreadsheetInput(params);
  const schema = TARGET_SCHEMAS[params.targetType];
  const mapping = {
    ...suggestColumnMapping(sheet.headers, params.targetType),
    ...(params.columnMapping ?? {}),
  };

  const headerIndex = new Map<string, number>();
  sheet.headers.forEach((h, i) => headerIndex.set(h, i));

  let rowsImported = 0;
  let rowsUpdated = 0;
  let rowsSkipped = 0;
  const errors: string[] = [];

  const validSports = new Set(
    (db.prepare('SELECT id FROM sports').all() as Array<{ id: string }>).map((s) => s.id)
  );

  db.exec('BEGIN IMMEDIATE');
  try {
    for (let i = 0; i < sheet.rows.length; i++) {
      const row = sheet.rows[i];
      const get = (f: string) => getMappedCell(row, headerIndex, mapping, f);

      const missing = schema.required.filter((r) => !get(r));
      if (missing.length > 0) {
        rowsSkipped++;
        if (errors.length < 100) errors.push(`Row ${i + 2}: missing ${missing.join(', ')}`);
        continue;
      }

      const rawSport = get('sport').toLowerCase();
      const sport = rawSport === 'ice-hockey' ? 'hockey' : rawSport;
      if (!validSports.has(sport)) {
        rowsSkipped++;
        if (errors.length < 100) errors.push(`Row ${i + 2}: unknown sport "${rawSport}"`);
        continue;
      }

      const kickoffRaw = get('kickoff_at');
      if (!isValidIsoDate(kickoffRaw)) {
        rowsSkipped++;
        if (errors.length < 100) errors.push(`Row ${i + 2}: invalid date "${kickoffRaw}"`);
        continue;
      }

      const home = get('home_team');
      const away = get('away_team');

      if (params.targetType === 'historical_matches') {
        const statusRaw = get('status').toLowerCase();
        const homeScore = parseOptionalInt(get('home_score'));
        const awayScore = parseOptionalInt(get('away_score'));
        const inferredStatus =
          statusRaw && ['prematch', 'live', 'finished', 'postponed', 'cancelled'].includes(statusRaw)
            ? (statusRaw as 'prematch' | 'live' | 'finished' | 'postponed' | 'cancelled')
            : homeScore !== null && awayScore !== null
            ? 'finished'
            : 'prematch';

        const r = upsertHistoricalMatch({
          sportId: sport,
          leagueName: get('league') || 'Imported League',
          country: get('country') || null,
          season: get('season') || null,
          round: get('round') || null,
          kickoffAt: kickoffRaw,
          homeTeam: home,
          awayTeam: away,
          status: inferredStatus,
          homeScore,
          awayScore,
          htHomeScore: parseOptionalInt(get('ht_home_score')),
          htAwayScore: parseOptionalInt(get('ht_away_score')),
          venue: get('venue') || null,
          homeRank: parseOptionalInt(get('home_rank')),
          awayRank: parseOptionalInt(get('away_rank')),
          sourceType: 'imported',
          providerId: 'manual-csv-excel',
        });
        if (r.action === 'inserted') rowsImported++;
        else if (r.action === 'updated') rowsUpdated++;
        else rowsSkipped++;
      } else if (params.targetType === 'historical_odds' || params.targetType === 'crystalbet_odds') {
        const ho = parseOptionalFloat(get('home_odds'));
        const doVal = parseOptionalFloat(get('draw_odds'));
        const ao = parseOptionalFloat(get('away_odds'));
        if (ho === null || ho <= 1 || ao === null || ao <= 1) {
          rowsSkipped++;
          if (errors.length < 100) errors.push(`Row ${i + 2}: home_odds and away_odds must be > 1`);
          continue;
        }
        let matchId = findMatchByKey(sport, home, away, kickoffRaw);
        if (!matchId) {
          const created = upsertHistoricalMatch({
            sportId: sport,
            leagueName: get('league') || 'Imported Odds League',
            kickoffAt: kickoffRaw,
            homeTeam: home,
            awayTeam: away,
            status: 'prematch',
            sourceType: 'imported',
            providerId: 'manual-csv-excel',
          });
          matchId = created.id;
        }
        const phaseRaw = get('odds_phase').toLowerCase();
        const phase: 'prematch' | 'live' = phaseRaw === 'live' ? 'live' : 'prematch';
        const snapRaw = get('snapshot_type').toLowerCase();
        const snapshotType: 'opening' | 'update' | 'closing' =
          snapRaw === 'opening' || snapRaw === 'closing' ? snapRaw : 'update';
        const capturedAt = isValidIsoDate(get('captured_at'))
          ? get('captured_at')
          : new Date(kickoffRaw).toISOString();
        const bookmakerName =
          params.targetType === 'crystalbet_odds' ? 'Crystalbet' : get('bookmaker');

        const res = upsertOddsWithSnapshot({
          matchId,
          bookmakerName,
          oddsPhase: phase,
          snapshotType,
          marketType: get('market_type') || '1X2',
          line: get('line') || '',
          homeOdds: ho,
          drawOdds: doVal !== null && doVal > 1 ? doVal : null,
          awayOdds: ao,
          capturedAt,
          sourceType: 'imported',
          providerId:
            params.targetType === 'crystalbet_odds' ? 'crystalbet-connector' : 'manual-csv-excel',
        });
        if (res.snapshotsInserted > 0) rowsImported++;
        else rowsSkipped++;
      } else if (params.targetType === 'historical_team_statistics') {
        const sideRaw = get('team_side').toLowerCase();
        if (sideRaw !== 'home' && sideRaw !== 'away') {
          rowsSkipped++;
          if (errors.length < 100) errors.push(`Row ${i + 2}: team_side must be "home" or "away"`);
          continue;
        }
        const matchId = findMatchByKey(sport, home, away, kickoffRaw);
        if (!matchId) {
          rowsSkipped++;
          if (errors.length < 100) {
            errors.push(`Row ${i + 2}: matching fixture not found in historical_matches (import matches first)`);
          }
          continue;
        }
        const nowIso = new Date().toISOString();
        const obsRaw = get('observed_at') || nowIso;
        const info = db
          .prepare(`
            INSERT OR IGNORE INTO historical_team_statistics(
              id, match_id, team_side, team_name, possession, shots, shots_on_target,
              expected_goals, corners, fouls, yellow_cards, red_cards, pass_accuracy,
              source_type, provider_id, observed_at, imported_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'imported', 'manual-csv-excel', ?, ?)
          `)
          .run(
            randomUUID(),
            matchId,
            sideRaw,
            get('team_name') || (sideRaw === 'home' ? home : away),
            parseOptionalFloat(get('possession')),
            parseOptionalInt(get('shots')),
            parseOptionalInt(get('shots_on_target')),
            parseOptionalFloat(get('expected_goals')),
            parseOptionalInt(get('corners')),
            parseOptionalInt(get('fouls')),
            parseOptionalInt(get('yellow_cards')),
            parseOptionalInt(get('red_cards')),
            parseOptionalFloat(get('pass_accuracy')),
            obsRaw,
            nowIso
          );
        if (info.changes > 0) rowsImported++;
        else rowsSkipped++;
      } else if (params.targetType === 'historical_player_statistics') {
        const sideRaw = get('team_side').toLowerCase();
        if (sideRaw !== 'home' && sideRaw !== 'away') {
          rowsSkipped++;
          if (errors.length < 100) errors.push(`Row ${i + 2}: team_side must be "home" or "away"`);
          continue;
        }
        const matchId = findMatchByKey(sport, home, away, kickoffRaw);
        if (!matchId) {
          rowsSkipped++;
          if (errors.length < 100) errors.push(`Row ${i + 2}: matching fixture not found in historical_matches`);
          continue;
        }
        const playerName = get('player_name');
        const absRaw = get('absence_status').toLowerCase();
        const absence = ['available', 'injured', 'suspended', 'doubtful', 'rested'].includes(absRaw)
          ? absRaw
          : null;
        const nowIso = new Date().toISOString();
        const obsRaw = get('observed_at') || nowIso;
        const info = db
          .prepare(`
            INSERT OR IGNORE INTO historical_player_statistics(
              id, match_id, team_side, team_name, player_name, player_name_norm, position,
              minutes_played, goals_or_points, assists, rating, absence_status, source_type, provider_id,
              observed_at, imported_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'imported', 'manual-csv-excel', ?, ?)
          `)
          .run(
            randomUUID(),
            matchId,
            sideRaw,
            get('team_name') || (sideRaw === 'home' ? home : away),
            playerName,
            normalizeName(playerName),
            get('position') || null,
            parseOptionalInt(get('minutes_played')),
            parseOptionalFloat(get('goals_or_points')),
            parseOptionalFloat(get('assists')),
            parseOptionalFloat(get('rating')),
            absence,
            obsRaw,
            nowIso
          );
        if (info.changes > 0) rowsImported++;
        else rowsSkipped++;
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const durationMs = Date.now() - started;
  const jobId = randomUUID();
  const status: 'completed' | 'partial' | 'failed' =
    rowsImported + rowsUpdated === 0 && errors.length > 0
      ? 'failed'
      : errors.length > 0
      ? 'partial'
      : 'completed';

  const jobType =
    params.targetType === 'crystalbet_odds'
      ? 'crystalbet_import'
      : sheet.format === 'excel'
      ? 'excel_import'
      : 'csv_import';

  db.prepare(`
    INSERT INTO data_import_jobs(
      id, job_type, target_table, source_label, provider_id, status,
      rows_total, rows_imported, rows_updated, rows_skipped, column_mapping_json, errors_json, duration_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    jobId,
    jobType,
    params.targetType,
    safeText(params.filename, 180) || 'upload',
    params.targetType === 'crystalbet_odds' ? 'crystalbet-connector' : 'manual-csv-excel',
    status,
    sheet.rows.length,
    rowsImported,
    rowsUpdated,
    rowsSkipped,
    JSON.stringify(mapping),
    JSON.stringify(errors.slice(0, 100)),
    durationMs
  );

  db.prepare(`
    UPDATE data_source_status
    SET last_sync_at = ?, last_success_at = CASE WHEN ? != 'failed' THEN ? ELSE last_success_at END,
        records_synced = records_synced + ?, updated_at = CURRENT_TIMESTAMP
    WHERE provider_id = ?
  `).run(
    new Date().toISOString(),
    status,
    new Date().toISOString(),
    rowsImported,
    params.targetType === 'crystalbet_odds' ? 'crystalbet-connector' : 'manual-csv-excel'
  );

  return {
    jobId,
    status,
    rowsTotal: sheet.rows.length,
    rowsImported,
    rowsUpdated,
    rowsSkipped,
    errors: errors.slice(0, 100),
    durationMs,
  };
}
