export type SportId =
  | 'all'
  | 'football'
  | 'basketball'
  | 'tennis'
  | 'volleyball'
  | 'hockey'
  | 'other';

export type MatchStatus = 'live' | 'prematch' | 'finished';

export type MarketType = '1x2' | 'totals' | 'btts';

export type Language = 'en' | 'ka';

export type PageView = 'home' | 'matches' | 'match-detail' | 'analytics' | 'saved' | 'data' | 'intelligence';

export interface OddsTriple {
  home: number;
  draw?: number;
  away: number;
}

export interface BookmakerOdds {
  bookmaker: string;
  isCrystalbet: boolean;
  odds: OddsTriple;
  totalsLine?: string;
  over?: number;
  under?: number;
  bttsYes?: number;
  bttsNo?: number;
}

export interface OddsMovementPoint {
  time: string;
  crystalHome: number;
  crystalDraw?: number;
  crystalAway: number;
  marketHome: number;
}

export interface MatchStatRow {
  labelEn: string;
  labelKa: string;
  home: number;
  away: number;
  unit?: string;
  isPercentage?: boolean;
}

export interface H2HRecord {
  date: string;
  competition: string;
  home: string;
  away: string;
  score: string;
}

export interface PredictionHistoryItem {
  date: string;
  modelPick: string;
  probability: number;
  confidence: 'High' | 'Moderate' | 'Low';
  closingCrystalOdds: number;
  outcome: 'Hit' | 'Miss' | 'Push';
}

export interface TeamInfo {
  id: string;
  name: string;
  shortName: string;
  primaryColor: string;
  secondaryColor: string;
  form: Array<'W' | 'D' | 'L'>;
  rating: number;
}

export interface MatchRecord {
  id: string;
  sport: Exclude<SportId, 'all'>;
  leagueId: string;
  leagueName: string;
  leagueCountryCode: 'EU' | 'GB' | 'ES' | 'IT' | 'DE' | 'GE' | 'US' | 'INT';
  dateIso: string; // e.g. '2026-12-22'
  displayDateEn: string;
  displayDateKa: string;
  kickoffTime: string;
  venue: string;
  status: MatchStatus;
  minuteOrPeriod?: string;
  homeScore?: number;
  awayScore?: number;
  featured?: boolean;
  featuredImage?: string;
  homeTeam: TeamInfo;
  awayTeam: TeamInfo;
  bookmakers: BookmakerOdds[];
  modelProbability: {
    home: number;
    draw?: number;
    away: number;
    confidence: 'High' | 'Moderate' | 'Low';
    uncertaintyMargin: number; // +/- percentage points
  };
  stats: MatchStatRow[];
  h2h: H2HRecord[];
  oddsMovement: OddsMovementPoint[];
  predictionHistory: PredictionHistoryItem[];
  expectedGoals?: {
    home: number;
    away: number;
  };
}

export interface AIAnalysisFactor {
  title: string;
  detail: string;
  edge: 'home' | 'away' | 'balanced';
}

export interface AIAnalysisResult {
  headline: string;
  executiveSummary: string;
  tacticalFactors: AIAnalysisFactor[];
  marketEfficiencyNote: string;
  uncertaintyDrivers: string[];
  confidenceRating: 'High' | 'Moderate' | 'Low';
  confidenceRationale: string;
}

export interface SavedAnalysisNote {
  matchId: string;
  text: string;
  updatedAt: string;
}
