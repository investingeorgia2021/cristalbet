import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import type { Express, Request, Response } from 'express';
import { randomUUID, timingSafeEqual } from 'node:crypto';

const dataDir = path.resolve(process.env.DATA_DIR || './data');
fs.mkdirSync(dataDir, { recursive: true });
const dbPath = path.resolve(process.env.SQLITE_PATH || path.join(dataDir, 'crystal-sports.sqlite'));
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

db.exec(`
CREATE TABLE IF NOT EXISTS sports (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS leagues (id TEXT PRIMARY KEY, sport_id TEXT NOT NULL REFERENCES sports(id), name TEXT NOT NULL, country TEXT, UNIQUE(sport_id,name));
CREATE TABLE IF NOT EXISTS teams (id TEXT PRIMARY KEY, sport_id TEXT NOT NULL REFERENCES sports(id), name TEXT NOT NULL, short_name TEXT, UNIQUE(sport_id,name));
CREATE TABLE IF NOT EXISTS matches (
 id TEXT PRIMARY KEY, sport_id TEXT NOT NULL REFERENCES sports(id), league_id TEXT REFERENCES leagues(id),
 home_team_id TEXT REFERENCES teams(id), away_team_id TEXT REFERENCES teams(id),
 home_name TEXT NOT NULL, away_name TEXT NOT NULL, kickoff_at TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'prematch' CHECK(status IN ('prematch','live','finished','postponed','cancelled')),
 home_score INTEGER, away_score INTEGER, venue TEXT, round TEXT, source TEXT NOT NULL DEFAULT 'manual'
 CHECK(source IN ('manual','imported','provider','demo')),
 source_ref TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS matches_kickoff_idx ON matches(kickoff_at);
CREATE INDEX IF NOT EXISTS matches_status_idx ON matches(status);
CREATE INDEX IF NOT EXISTS matches_sport_idx ON matches(sport_id);
CREATE TABLE IF NOT EXISTS odds (
 id TEXT PRIMARY KEY, match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
 bookmaker TEXT NOT NULL, market TEXT NOT NULL, selection TEXT NOT NULL,
 odds REAL NOT NULL CHECK(odds > 1), captured_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 source TEXT NOT NULL DEFAULT 'manual' CHECK(source IN ('manual','imported','provider','demo'))
);
CREATE INDEX IF NOT EXISTS odds_match_time_idx ON odds(match_id,captured_at);
CREATE TABLE IF NOT EXISTS import_runs (
 id TEXT PRIMARY KEY, filename TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'imported',
 rows_total INTEGER NOT NULL, rows_imported INTEGER NOT NULL, rows_skipped INTEGER NOT NULL,
 errors_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS predictions (
 id TEXT PRIMARY KEY, match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
 model TEXT NOT NULL, market TEXT NOT NULL, selection TEXT NOT NULL,
 probability REAL NOT NULL CHECK(probability >= 0 AND probability <= 1),
 confidence TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 settled_outcome TEXT, settled_at TEXT, source TEXT NOT NULL DEFAULT 'provider'
);
CREATE TABLE IF NOT EXISTS audit_log (
 id TEXT PRIMARY KEY, entity TEXT NOT NULL, entity_id TEXT NOT NULL, action TEXT NOT NULL,
 details_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`);

const sports = [
 ['football','Football'],['basketball','Basketball'],['tennis','Tennis'],['volleyball','Volleyball'],
 ['ice-hockey','Ice Hockey'],['baseball','Baseball'],['rugby','Rugby'],['handball','Handball'],
 ['cricket','Cricket'],['mma','MMA'],['boxing','Boxing'],['esports','Esports'],['other','Other']
];
const insertSport = db.prepare('INSERT OR IGNORE INTO sports(id,name) VALUES(?,?)');
sports.forEach((s) => insertSport.run(...s));

const json = (res: Response, status: number, body: unknown) => res.status(status).json(body);
const text = (v: unknown, max = 200) => typeof v === 'string' ? v.trim().slice(0,max) : '';
const validDate = (v: string) => !Number.isNaN(Date.parse(v));
const audit = db.prepare('INSERT INTO audit_log(id,entity,entity_id,action,details_json) VALUES(?,?,?,?,?)');
function requireAdmin(req: Request, res: Response, next: () => void) {
 const expected = process.env.SPORTS_ADMIN_TOKEN;
 if (!expected) return json(res, 503, { error: 'Write access is disabled. Configure SPORTS_ADMIN_TOKEN on the server.' });
 const supplied = req.header('authorization')?.replace(/^Bearer\\s+/i, '') ?? '';
 const a = Buffer.from(supplied), b = Buffer.from(expected);
 if (a.length !== b.length || !timingSafeEqual(a, b)) return json(res, 401, { error: 'Valid admin token required for data changes.' });
 next();
}

function parseCsv(input: string): string[][] {
 const rows: string[][] = []; let row: string[] = []; let cell = ''; let quoted = false;
 for (let i=0;i<input.length;i++) {
  const c=input[i];
  if (c === '"') { if (quoted && input[i+1] === '"') { cell+='"'; i++; } else quoted=!quoted; }
  else if (c === ',' && !quoted) { row.push(cell.trim()); cell=''; }
  else if ((c === '\n' || c === '\r') && !quoted) { if (c==='\r' && input[i+1]==='\n') i++; row.push(cell.trim()); if(row.some(Boolean)) rows.push(row); row=[]; cell=''; }
  else cell+=c;
 }
 row.push(cell.trim()); if(row.some(Boolean)) rows.push(row);
 return rows;
}

export function registerSportsApi(app: Express) {
 app.get('/api/sports', (_req,res) => res.json(db.prepare('SELECT id,name FROM sports ORDER BY name').all()));
 app.get('/api/leagues', (req,res) => {
  const sport = text(req.query.sport,60);
  res.json(sport ? db.prepare('SELECT * FROM leagues WHERE sport_id=? ORDER BY name').all(sport) : db.prepare('SELECT * FROM leagues ORDER BY name').all());
 });
 app.post('/api/leagues', requireAdmin, (req,res) => {
  const sport=text(req.body?.sportId,60), name=text(req.body?.name,120), country=text(req.body?.country,80);
  if(!sport || !name || !db.prepare('SELECT 1 FROM sports WHERE id=?').get(sport)) return json(res,400,{error:'Valid sportId and league name are required.'});
  const id=randomUUID(); try { db.prepare('INSERT INTO leagues(id,sport_id,name,country) VALUES(?,?,?,?)').run(id,sport,name,country||null); audit.run(randomUUID(),'league',id,'create',JSON.stringify({name})); return json(res,201,{id,sportId:sport,name,country}); } catch { return json(res,409,{error:'League already exists for this sport.'}); }
 });
 app.get('/api/teams', (req,res) => {
  const sport=text(req.query.sport,60);
  res.json(sport ? db.prepare('SELECT * FROM teams WHERE sport_id=? ORDER BY name').all(sport) : db.prepare('SELECT * FROM teams ORDER BY name').all());
 });
 app.post('/api/teams', requireAdmin, (req,res) => {
  const sport=text(req.body?.sportId,60), name=text(req.body?.name,120), short=text(req.body?.shortName,30);
  if(!sport || !name || !db.prepare('SELECT 1 FROM sports WHERE id=?').get(sport)) return json(res,400,{error:'Valid sportId and team name are required.'});
  const id=randomUUID(); try { db.prepare('INSERT INTO teams(id,sport_id,name,short_name) VALUES(?,?,?,?)').run(id,sport,name,short||null); audit.run(randomUUID(),'team',id,'create',JSON.stringify({name})); return json(res,201,{id,sportId:sport,name,shortName:short}); } catch { return json(res,409,{error:'Team already exists for this sport.'}); }
 });
 app.get('/api/matches', (req,res) => {
  const clauses:string[]=[]; const args:any[]=[];
  for (const key of ['sport_id','league_id','status'] as const) { const v=text(req.query[key],80); if(v){clauses.push(key+'=?');args.push(v);} }
  const from=text(req.query.from,40),to=text(req.query.to,40);
  if(from&&validDate(from)){clauses.push('kickoff_at>=?');args.push(from);}
  if(to&&validDate(to)){clauses.push('kickoff_at<=?');args.push(to);}
  const q=text(req.query.q,120); if(q){clauses.push('(home_name LIKE ? OR away_name LIKE ?)');args.push('%'+q+'%','%'+q+'%');}
  const sql='SELECT m.*, l.name AS league_name, s.name AS sport_name FROM matches m LEFT JOIN leagues l ON l.id=m.league_id LEFT JOIN sports s ON s.id=m.sport_id '+(clauses.length?'WHERE '+clauses.join(' AND '):'')+' ORDER BY kickoff_at DESC LIMIT 500';
  res.json(db.prepare(sql).all(...args));
 });
 app.post('/api/matches', requireAdmin, (req,res) => {
  const b=req.body??{}, sport=text(b.sportId,60), home=text(b.homeName,120), away=text(b.awayName,120), kickoff=text(b.kickoffAt,40), status=text(b.status,20)||'prematch';
  if(!sport||!home||!away||!validDate(kickoff)||!db.prepare('SELECT 1 FROM sports WHERE id=?').get(sport)) return json(res,400,{error:'sportId, homeName, awayName and valid kickoffAt are required.'});
  if(!['prematch','live','finished','postponed','cancelled'].includes(status)) return json(res,400,{error:'Invalid match status.'});
  const id=randomUUID();
  db.prepare('INSERT INTO matches(id,sport_id,league_id,home_name,away_name,kickoff_at,status,home_score,away_score,venue,round,source,source_ref) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
   .run(id,sport,text(b.leagueId,80)||null,home,away,kickoff,status,Number.isInteger(b.homeScore)?b.homeScore:null,Number.isInteger(b.awayScore)?b.awayScore:null,text(b.venue,160)||null,text(b.round,80)||null,['manual','imported','provider','demo'].includes(b.source)?b.source:'manual',text(b.sourceRef,160)||null);
  audit.run(randomUUID(),'match',id,'create',JSON.stringify({home,away})); return json(res,201,db.prepare('SELECT * FROM matches WHERE id=?').get(id));
 });
 app.patch('/api/matches/:id', requireAdmin, (req,res) => {
  const current=db.prepare('SELECT * FROM matches WHERE id=?').get(req.params.id) as Record<string,unknown>|undefined;
  if(!current) return json(res,404,{error:'Match not found.'});
  const b=req.body??{}, fields:Record<string,string>={homeName:'home_name',awayName:'away_name',kickoffAt:'kickoff_at',status:'status',venue:'venue',round:'round',homeScore:'home_score',awayScore:'away_score',leagueId:'league_id'};
  const sets:string[]=[], vals:any[]=[];
  for(const [key,col] of Object.entries(fields)) if(Object.hasOwn(b,key)){
   const value=b[key]; if((key==='homeScore'||key==='awayScore') && value!==null && (!Number.isInteger(value)||value<0)) return json(res,400,{error:'Scores must be non-negative integers.'});
   if(key==='status'&&!['prematch','live','finished','postponed','cancelled'].includes(value)) return json(res,400,{error:'Invalid match status.'});
   if(key==='kickoffAt'&&!validDate(text(value,40))) return json(res,400,{error:'Invalid kickoffAt.'});
   sets.push(col+'=?'); vals.push(value);
  }
  if(!sets.length) return json(res,400,{error:'No editable fields provided.'});
  sets.push('updated_at=CURRENT_TIMESTAMP'); vals.push(req.params.id);
  db.prepare('UPDATE matches SET '+sets.join(',')+' WHERE id=?').run(...vals);
  audit.run(randomUUID(),'match',req.params.id,'update',JSON.stringify(b));
  return res.json(db.prepare('SELECT * FROM matches WHERE id=?').get(req.params.id));
 });
 app.delete('/api/matches/:id', requireAdmin, (req,res) => {
  const info=db.prepare('DELETE FROM matches WHERE id=?').run(req.params.id);
  if(!info.changes) return json(res,404,{error:'Match not found.'});
  audit.run(randomUUID(),'match',req.params.id,'delete','{}'); return res.status(204).end();
 });
 app.get('/api/matches/:id/odds', (req,res) => res.json(db.prepare('SELECT * FROM odds WHERE match_id=? ORDER BY captured_at DESC').all(req.params.id)));
 app.post('/api/matches/:id/odds', requireAdmin, (req,res) => {
  if(!db.prepare('SELECT 1 FROM matches WHERE id=?').get(req.params.id)) return json(res,404,{error:'Match not found.'});
  const b=req.body??{}, bookmaker=text(b.bookmaker,80),market=text(b.market,50),selection=text(b.selection,80),value=Number(b.odds);
  if(!bookmaker||!market||!selection||!Number.isFinite(value)||value<=1) return json(res,400,{error:'bookmaker, market, selection and odds > 1 are required.'});
  const id=randomUUID(), source=['manual','imported','provider','demo'].includes(b.source)?b.source:'manual';
  db.prepare('INSERT INTO odds(id,match_id,bookmaker,market,selection,odds,source) VALUES(?,?,?,?,?,?,?)').run(id,req.params.id,bookmaker,market,selection,value,source);
  return json(res,201,{id,matchId:req.params.id,bookmaker,market,selection,odds:value,source});
 });
 app.post('/api/import/csv', requireAdmin, (req,res) => {
  const csv=typeof req.body?.csv==='string'?req.body.csv:'';
  const filename=text(req.body?.filename,180)||'upload.csv';
  if(!csv||csv.length>5_000_000) return json(res,400,{error:'CSV content is required (maximum 5 MB).'});
  const rows=parseCsv(csv); if(rows.length<2) return json(res,400,{error:'CSV must include a header and at least one data row.'});
  const headers=rows[0].map(h=>h.toLowerCase().replace(/[\s-]+/g,'_'));
  const idx=(...names:string[])=>headers.findIndex(h=>names.includes(h));
  const hi=idx('home','home_name','hometeam'), ai=idx('away','away_name','awayteam'), si=idx('sport','sport_id'), ki=idx('kickoff_at','date','datetime','kickoff');
  if([hi,ai,si,ki].some(i=>i<0)) return json(res,400,{error:'Required CSV columns: sport, home, away, kickoff_at.'});
  const li=idx('league','league_name'), sti=idx('status'), hsi=idx('home_score'), asi=idx('away_score');
  const errors:string[]=[]; let imported=0, skipped=0;
  db.exec('BEGIN IMMEDIATE');
  try {
   for(let n=1;n<rows.length;n++){
    const row=rows[n], get=(i:number)=>i>=0?text(row[i],160):'';
    const sport=get(si).toLowerCase(),home=get(hi),away=get(ai),kickoff=get(ki);
    if(!sport||!home||!away||!validDate(kickoff)||!db.prepare('SELECT 1 FROM sports WHERE id=?').get(sport)){skipped++;errors.push('Row '+(n+1)+': invalid required field or unknown sport.');continue;}
    if(db.prepare('SELECT 1 FROM matches WHERE sport_id=? AND home_name=? AND away_name=? AND kickoff_at=?').get(sport,home,away,kickoff)){skipped++;errors.push('Row '+(n+1)+': duplicate fixture.');continue;}
    const leagueName=get(li); let leagueId:string|null=null;
    if(leagueName){const found=db.prepare('SELECT id FROM leagues WHERE sport_id=? AND name=?').get(sport,leagueName) as {id:string}|undefined; leagueId=found?.id??null;}
    const status=get(sti)||'prematch'; if(!['prematch','live','finished','postponed','cancelled'].includes(status)){skipped++;errors.push('Row '+(n+1)+': invalid status.');continue;}
    const homeScore=get(hsi)===''?null:Number(get(hsi)), awayScore=get(asi)===''?null:Number(get(asi));
    if ((homeScore!==null && (!Number.isInteger(homeScore)||homeScore<0)) || (awayScore!==null && (!Number.isInteger(awayScore)||awayScore<0))) { skipped++; errors.push('Row '+(n+1)+': scores must be non-negative integers.'); continue; }
    db.prepare('INSERT INTO matches(id,sport_id,league_id,home_name,away_name,kickoff_at,status,home_score,away_score,source) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(randomUUID(),sport,leagueId,home,away,kickoff,status,homeScore,awayScore,'imported'); imported++;
   }
   db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  const id=randomUUID(); db.prepare('INSERT INTO import_runs(id,filename,rows_total,rows_imported,rows_skipped,errors_json) VALUES(?,?,?,?,?,?)').run(id,filename,rows.length-1,imported,skipped,JSON.stringify(errors.slice(0,100)));
  return json(res,200,{importId:id,rowsTotal:rows.length-1,rowsImported:imported,rowsSkipped:skipped,errors:errors.slice(0,100)});
 });
 app.get('/api/import/history', (_req,res)=>res.json(db.prepare('SELECT * FROM import_runs ORDER BY created_at DESC LIMIT 100').all()));
 app.post('/api/predictions/estimate', requireAdmin, (req,res) => {
  const home=Number(req.body?.homeExpectedGoals), away=Number(req.body?.awayExpectedGoals);
  const maxGoals=Math.max(6,Math.min(15,Math.floor(Number(req.body?.maxGoals)||10)));
  if(!Number.isFinite(home)||!Number.isFinite(away)||home<0||away<0||home>8||away>8) return json(res,400,{error:'homeExpectedGoals and awayExpectedGoals must be between 0 and 8.'});
  const pmf=(lambda:number)=>{const values=[Math.exp(-lambda)];for(let k=1;k<=maxGoals;k++)values[k]=values[k-1]*lambda/k;return values;};
  const hp=pmf(home),ap=pmf(away);let h=0,d=0,a=0,over25=0;
  for(let i=0;i<=maxGoals;i++) for(let j=0;j<=maxGoals;j++){const p=hp[i]*ap[j];if(i>j)h+=p;else if(i===j)d+=p;else a+=p;if(i+j>2.5)over25+=p;}
  const total=h+d+a;
  return res.json({method:'independent-poisson',input:{homeExpectedGoals:home,awayExpectedGoals:away,maxGoals},probabilities:{homeWin:h/total,draw:d/total,awayWin:a/total,over2_5:over25/total},caveat:'Exploratory estimate only. Expected-goals inputs must come from verified data; this endpoint is not trained or calibrated until sufficient historical provider data is available.'});
 });
 app.post('/api/predictions', requireAdmin, (req,res) => {
  const b=req.body??{}, matchId=text(b.matchId,80), model=text(b.model,80), market=text(b.market,50), selection=text(b.selection,80), probability=Number(b.probability);
  if(!matchId||!model||!market||!selection||!Number.isFinite(probability)||probability<0||probability>1) return json(res,400,{error:'matchId, model, market, selection and probability (0..1) are required.'});
  if(!db.prepare('SELECT 1 FROM matches WHERE id=?').get(matchId)) return json(res,404,{error:'Match not found.'});
  const id=randomUUID(); db.prepare('INSERT INTO predictions(id,match_id,model,market,selection,probability,confidence,source) VALUES(?,?,?,?,?,?,?,?)')
   .run(id,matchId,model,market,selection,probability,text(b.confidence,20)||null,['manual','imported','provider','demo'].includes(b.source)?b.source:'manual');
  return json(res,201,{id,matchId,model,market,selection,probability});
 });
 app.patch('/api/predictions/:id/settle', requireAdmin, (req,res) => {
  const outcome=text(req.body?.outcome,20).toLowerCase();
  if(!['hit','miss','push'].includes(outcome)) return json(res,400,{error:'outcome must be hit, miss or push.'});
  const result=db.prepare('UPDATE predictions SET settled_outcome=?,settled_at=CURRENT_TIMESTAMP WHERE id=?').run(outcome,req.params.id);
  if(!result.changes) return json(res,404,{error:'Prediction not found.'});
  return res.json({ok:true,id:req.params.id,outcome});
 });
 app.get('/api/predictions', (req,res) => {
  const matchId=text(req.query.matchId,80);
  res.json(matchId?db.prepare('SELECT * FROM predictions WHERE match_id=? ORDER BY created_at DESC').all(matchId):db.prepare('SELECT * FROM predictions ORDER BY created_at DESC LIMIT 500').all());
 });
 app.get('/api/analytics/backtest', (_req,res)=>{
  const settled=db.prepare("SELECT probability, settled_outcome FROM predictions WHERE settled_outcome IN ('hit','miss') AND source != 'demo'").all() as {probability:number;settled_outcome:string}[];
  if(!settled.length) return res.json({sampleSize:0,brierScore:null,logLoss:null,accuracy:null,roi:null,note:'No settled real predictions yet. Demo and unsettled records are excluded.'});
  const brier=settled.reduce((s,p)=>s+(p.probability-(p.settled_outcome==='hit'?1:0))**2,0)/settled.length;
  const logLoss=settled.reduce((s,p)=>s-Math.log(Math.max(1e-12,Math.min(1-1e-12,p.settled_outcome==='hit'?p.probability:1-p.probability)),0)/settled.length;
  const hits=settled.filter(p=>p.settled_outcome==='hit').length;
  return res.json({sampleSize:settled.length,brierScore:brier,logLoss,accuracy:hits/settled.length,roi:null,note:'ROI is unavailable until closing odds and a declared evaluation policy are recorded.'});
 });
 app.get('/api/data-status', (_req,res)=>res.json({database:'sqlite',path:dbPath,storage:'local-file',sportsCount:(db.prepare('SELECT COUNT(*) n FROM sports').get() as {n:number}).n,matchCount:(db.prepare('SELECT COUNT(*) n FROM matches').get() as {n:number}).n,providersConfigured:false,providerNote:'No licensed sports-data provider is configured. Use manual entry or CSV import; no live data is fabricated.'}));
}
