import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Database, RefreshCw, Plus, Upload, Activity, AlertCircle, CheckCircle2, Trash2 } from 'lucide-react';

type MatchRow = {
 id:string; sport_id:string; league_name?:string|null; home_name:string; away_name:string;
 kickoff_at:string; status:string; home_score?:number|null; away_score?:number|null; source:string;
};
type DataStatus = {database:string;path:string;storage:string;sportsCount:number;matchCount:number;providersConfigured:boolean;providerNote:string};
type OddsRow = {id:string;bookmaker:string;market:string;selection:string;odds:number;captured_at:string;source:string};
type ImportRun = {id:string;filename:string;rows_total:number;rows_imported:number;rows_skipped:number;created_at:string};
type Backtest = {sampleSize:number;brierScore:number|null;logLoss:number|null;accuracy:number|null;roi:number|null;note:string};

const panel='rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 sm:p-6';
const field='w-full h-10 px-3 rounded-lg bg-[#070D19] border border-slate-700 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-500';
const button='h-10 px-4 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors';

export function DataHub({ language }: { language:'en'|'ka' }) {
 const ka=language==='ka';
 const [status,setStatus]=useState<DataStatus|null>(null);
 const [matches,setMatches]=useState<MatchRow[]>([]);
 const [loading,setLoading]=useState(true);
 const [busy,setBusy]=useState(false);
 const [notice,setNotice]=useState('');
 const [error,setError]=useState('');
 const [sport,setSport]=useState('football');
 const [home,setHome]=useState('');
 const [away,setAway]=useState('');
 const [kickoff,setKickoff]=useState('');
 const [mode,setMode]=useState('prematch');
 const [csv,setCsv]=useState('');
 const [filename,setFilename]=useState('fixtures.csv');
 const [adminToken,setAdminToken]=useState('');
 const [selectedMatchId,setSelectedMatchId]=useState('');
 const [bookmaker,setBookmaker]=useState('Crystalbet');
 const [oddsMarket,setOddsMarket]=useState('1X2');
 const [selection,setSelection]=useState('Home');
 const [oddsValue,setOddsValue]=useState('2.00');
 const [oddsRows,setOddsRows]=useState<OddsRow[]>([]);
 const [imports,setImports]=useState<ImportRun[]>([]);
 const [backtest,setBacktest]=useState<Backtest|null>(null);
 const writeHeaders={'Content-Type':'application/json','Authorization':'Bearer '+adminToken};

 const load=useCallback(async()=>{
  setLoading(true);setError('');
  try{
   const [s,m,i,b]=await Promise.all([fetch('/api/data-status'),fetch('/api/matches'),fetch('/api/import/history'),fetch('/api/analytics/backtest')]);
   if(!s.ok||!m.ok) throw new Error('API unavailable');
   setStatus(await s.json());setMatches(await m.json());if(i.ok)setImports(await i.json());if(b.ok)setBacktest(await b.json());
  }catch(e){setError(e instanceof Error?e.message:'Failed to load API data');}
  finally{setLoading(false);}
 },[]);
 useEffect(()=>{void load();},[load]);
 useEffect(()=>{if(!selectedMatchId){setOddsRows([]);return;} fetch('/api/matches/'+encodeURIComponent(selectedMatchId)+'/odds').then(r=>r.ok?r.json():[]).then(setOddsRows).catch(()=>setOddsRows([]));},[selectedMatchId,matches.length]);
 const saveOdds=async(e:FormEvent)=>{
  e.preventDefault();setBusy(true);setNotice('');setError('');
  try{
   const r=await fetch('/api/matches/'+encodeURIComponent(selectedMatchId)+'/odds',{method:'POST',headers:writeHeaders,body:JSON.stringify({bookmaker,market:oddsMarket,selection,odds:Number(oddsValue),source:'manual'})});
   const data=await r.json();if(!r.ok)throw new Error(data.error||'Could not save odds');
   setNotice(ka?'კოეფიციენტი შენახულია.':'Odds snapshot saved.');setOddsRows(await (await fetch('/api/matches/'+encodeURIComponent(selectedMatchId)+'/odds')).json());
  }catch(e){setError(e instanceof Error?e.message:'Odds save failed');}
  finally{setBusy(false);}
 };

 const createMatch=async(e:FormEvent)=>{
  e.preventDefault();setBusy(true);setNotice('');setError('');
  try{
   const r=await fetch('/api/matches',{method:'POST',headers:writeHeaders,body:JSON.stringify({sportId:sport,homeName:home,awayName:away,kickoffAt:new Date(kickoff).toISOString(),status:mode,source:'manual'})});
   const data=await r.json();if(!r.ok)throw new Error(data.error||'Could not save match');
   setHome('');setAway('');setNotice(ka?'მატჩი წარმატებით დაემატა':'Match saved successfully.');await load();
  }catch(e){setError(e instanceof Error?e.message:'Save failed');}
  finally{setBusy(false);}
 };
 const updateStatus=async(id:string,status:string)=>{
  setBusy(true);setError('');setNotice('');
  try{const r=await fetch('/api/matches/'+encodeURIComponent(id),{method:'PATCH',headers:writeHeaders,body:JSON.stringify({status})});const d=await r.json();if(!r.ok)throw new Error(d.error||'Update failed');setNotice(ka?'მატჩის სტატუსი განახლდა.':'Fixture status updated.');await load();}
  catch(e){setError(e instanceof Error?e.message:'Update failed');}finally{setBusy(false);}
 };
 const deleteMatch=async(id:string)=>{
  if(!window.confirm(ka?'ნამდვილად გსურს მატჩის წაშლა?':'Delete this fixture permanently?'))return;
  setBusy(true);setError('');setNotice('');
  try{const r=await fetch('/api/matches/'+encodeURIComponent(id),{method:'DELETE',headers:writeHeaders});if(!r.ok){const d=await r.json();throw new Error(d.error||'Delete failed');}setNotice(ka?'მატჩი წაიშალა.':'Fixture deleted.');if(selectedMatchId===id)setSelectedMatchId('');await load();}
  catch(e){setError(e instanceof Error?e.message:'Delete failed');}finally{setBusy(false);}
 };
 const importCsv=async()=>{
  setBusy(true);setNotice('');setError('');
  try{
   const r=await fetch('/api/import/csv',{method:'POST',headers:writeHeaders,body:JSON.stringify({filename,csv})});
   const data=await r.json();if(!r.ok)throw new Error(data.error||'Import failed');
   setNotice((ka?'იმპორტი დასრულდა: ':'Import complete: ')+data.rowsImported+' / '+data.rowsTotal+(ka?' ჩანაწერი':' rows imported'));
   setCsv('');await load();
  }catch(e){setError(e instanceof Error?e.message:'Import failed');}
  finally{setBusy(false);}
 };

 return <div className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-8 space-y-6">
  <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
   <div><div className="flex items-center gap-2 text-sky-400 text-xs font-semibold uppercase tracking-wider"><Database className="w-4 h-4"/> {ka?'მონაცემთა ცენტრი':'Data operations'}</div>
    <h1 className="font-display font-bold text-2xl sm:text-3xl text-white mt-2">{ka?'მონაცემთა მართვა':'Data Management'}</h1>
    <p className="text-sm text-slate-400 mt-2">{ka?'მატჩები, იმპორტი და მონაცემთა წყაროების კონტროლი.':'Manage fixtures, imports, and data provenance.'}</p></div>
   <button className={button} onClick={()=>void load()} disabled={loading}><RefreshCw className={`w-4 h-4 ${loading?'animate-spin':''}`}/>{ka?'განახლება':'Refresh'}</button>
  </div>
  {error&&<div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-sm text-rose-200 flex gap-2"><AlertCircle className="w-4 h-4 shrink-0 mt-0.5"/>{error}</div>}
  {notice&&<div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-sm text-emerald-200 flex gap-2"><CheckCircle2 className="w-4 h-4 shrink-0"/>{notice}</div>}
  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
   <div className={panel}><div className="text-xs text-slate-400">{ka?'სპორტების კატეგორიები':'Sport categories'}</div><div className="text-3xl font-bold text-white mt-2">{status?.sportsCount??'—'}</div></div>
   <div className={panel}><div className="text-xs text-slate-400">{ka?'შენახული მატჩები':'Stored fixtures'}</div><div className="text-3xl font-bold text-white mt-2">{status?.matchCount??'—'}</div></div>
   <div className={panel}><div className="text-xs text-slate-400">{ka?'მონაცემთა პროვაიდერი':'Live data provider'}</div><div className="flex items-center gap-2 mt-3 text-sm font-semibold text-amber-300"><Activity className="w-4 h-4"/>{status?.providersConfigured?(ka?'დაკავშირებულია':'Connected'):(ka?'არ არის დაკავშირებული':'Not connected')}</div></div>
  </div>
  <section className={panel+' space-y-3'}>
   <div><h2 className="font-semibold text-white">{ka?'ადმინისტრატორის წვდომა':'Administrator access'}</h2><p className="text-xs text-slate-400 mt-1">{ka?'სერვერზე SPORTS_ADMIN_TOKEN-ის დაყენების შემდეგ შეიყვანე იგივე გასაღები. იგი მხოლოდ ამ გვერდის მეხსიერებაში რჩება.':'Set SPORTS_ADMIN_TOKEN on the server, then enter the same token here. It is kept only in this page state.'}</p></div>
   <input type="password" autoComplete="off" className={field} value={adminToken} onChange={e=>setAdminToken(e.target.value)} placeholder={ka?'ადმინისტრატორის გასაღები':'Admin token'} />
  </section>
  <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
   <form onSubmit={createMatch} className={panel+' space-y-4'}>
    <div><h2 className="font-semibold text-white">{ka?'მატჩის ხელით დამატება':'Add fixture manually'}</h2><p className="text-xs text-slate-400 mt-1">{ka?'ჩანაწერი შეინახება ლოკალურ SQLite ბაზაში.':'Saved directly to the SQLite database.'}</p></div>
    <div className="grid grid-cols-2 gap-3"><label className="text-xs text-slate-400">{ka?'სპორტი':'Sport'}<select className={field+' mt-1'} value={sport} onChange={e=>setSport(e.target.value)}>{[['football','Football'],['basketball','Basketball'],['tennis','Tennis'],['volleyball','Volleyball'],['ice-hockey','Ice Hockey'],['baseball','Baseball'],['rugby','Rugby'],['handball','Handball'],['cricket','Cricket'],['mma','MMA'],['boxing','Boxing'],['esports','Esports'],['other','Other']].map(([v,l])=><option key={v} value={v}>{l}</option>)}</select></label>
    <label className="text-xs text-slate-400">{ka?'სტატუსი':'Status'}<select className={field+' mt-1'} value={mode} onChange={e=>setMode(e.target.value)}><option value="prematch">Prematch</option><option value="live">LIVE</option><option value="finished">Finished</option></select></label></div>
    <div className="grid grid-cols-2 gap-3"><label className="text-xs text-slate-400">{ka?'მასპინძელი':'Home team'}<input required className={field+' mt-1'} value={home} onChange={e=>setHome(e.target.value)} placeholder="Home team"/></label><label className="text-xs text-slate-400">{ka?'სტუმარი':'Away team'}<input required className={field+' mt-1'} value={away} onChange={e=>setAway(e.target.value)} placeholder="Away team"/></label></div>
    <label className="block text-xs text-slate-400">{ka?'დაწყების დრო':'Kickoff time'}<input required type="datetime-local" className={field+' mt-1'} value={kickoff} onChange={e=>setKickoff(e.target.value)}/></label>
    <button className={button} disabled={busy||!kickoff}><Plus className="w-4 h-4"/>{ka?'მატჩის შენახვა':'Save fixture'}</button>
   </form>
   <div className={panel+' space-y-4'}>
    <div><h2 className="font-semibold text-white">{ka?'CSV იმპორტი':'CSV import'}</h2><p className="text-xs text-slate-400 mt-1">{ka?'სავალდებულო სვეტები: sport, home, away, kickoff_at.':'Required columns: sport, home, away, kickoff_at.'}</p></div>
    <input className={field} value={filename} onChange={e=>setFilename(e.target.value)} aria-label="Filename"/>
    <label className="block text-xs text-slate-400">{ka?'CSV ფაილის არჩევა':'Choose a CSV file'}<input className={field+' mt-1'} type="file" accept=".csv,text/csv" onChange={async e=>{const file=e.target.files?.[0];if(!file)return;setFilename(file.name);setCsv(await file.text());}} /></label>
    <textarea className={field+' h-36 py-2 resize-y font-mono text-xs'} value={csv} onChange={e=>setCsv(e.target.value)} placeholder={'sport,home,away,kickoff_at\nfootball,Team A,Team B,2026-12-24T18:00:00Z'}/>
    <button className={button} onClick={()=>void importCsv()} disabled={busy||!csv.trim()}><Upload className="w-4 h-4"/>{ka?'CSV-ის იმპორტი':'Import CSV'}</button>
    <div className="text-[11px] text-slate-500">{ka?'დუბლიკატები ავტომატურად გამოირიცხება.':'Duplicate fixtures are skipped automatically.'}</div>
   </div>
  </div>


  <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
   <section className={panel}>
    <h2 className="font-semibold text-white">{ka?'იმპორტის ისტორია':'Import history'}</h2>
    <div className="mt-3 space-y-2">{imports.length?imports.slice(0,6).map(run=><div key={run.id} className="flex items-center justify-between gap-3 border-b border-slate-800/70 py-2 text-xs"><div className="min-w-0"><div className="text-slate-200 truncate">{run.filename}</div><div className="text-slate-500 mt-1">{new Date(run.created_at).toLocaleString(ka?'ka-GE':'en-GB')}</div></div><div className="text-right shrink-0"><div className="text-emerald-300">{run.rows_imported} {ka?'დამატებული':'imported'}</div><div className="text-slate-500">{run.rows_skipped} {ka?'გამოტოვებული':'skipped'}</div></div></div>):<p className="text-xs text-slate-500 py-5">{ka?'იმპორტები ჯერ არ არის.':'No imports recorded yet.'}</p>}</div>
   </section>
   <section className={panel}>
    <h2 className="font-semibold text-white">{ka?'პროგნოზების შეფასება':'Prediction evaluation'}</h2>
    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-4">{[['N',backtest?.sampleSize??0],['Brier',backtest?.brierScore==null?'—':backtest.brierScore.toFixed(3)],['Log loss',backtest?.logLoss==null?'—':backtest.logLoss.toFixed(3)],['Accuracy',backtest?.accuracy==null?'—':(backtest.accuracy*100).toFixed(1)+'%']].map(([label,value])=><div key={String(label)} className="rounded-xl bg-[#070D19] border border-slate-800 p-3"><div className="text-[10px] text-slate-500">{label}</div><div className="text-lg font-semibold text-white mt-1">{value}</div></div>)}</div>
    <p className="text-xs text-slate-500 mt-3">{backtest?.note??'No evaluation data available.'}</p>
   </section>
  </div>

  <section className={panel+' space-y-4'}>
   <div><h2 className="font-semibold text-white">{ka?'კოეფიციენტების ისტორია':'Bookmaker odds snapshots'}</h2><p className="text-xs text-slate-400 mt-1">{ka?'Crystalbet და სხვა ბუკმეკერები ინახება ცალ-ცალკე, დროის ნიშნულით.':'Crystalbet and benchmark bookmakers are stored separately with timestamps.'}</p></div>
   <form onSubmit={saveOdds} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
    <select className={field} value={selectedMatchId} onChange={e=>setSelectedMatchId(e.target.value)} required><option value="">{ka?'აირჩიე მატჩი':'Select fixture'}</option>{matches.map(m=><option key={m.id} value={m.id}>{m.home_name} vs {m.away_name}</option>)}</select>
    <input className={field} value={bookmaker} onChange={e=>setBookmaker(e.target.value)} placeholder="Bookmaker" required/>
    <select className={field} value={oddsMarket} onChange={e=>setOddsMarket(e.target.value)}><option>1X2</option><option>Totals</option><option>BTTS</option><option>Handicap</option><option>Moneyline</option></select>
    <input className={field} value={selection} onChange={e=>setSelection(e.target.value)} placeholder="Selection (Home/Draw/Away)" required/>
    <div className="flex gap-2"><input className={field} type="number" min="1.01" step="0.01" value={oddsValue} onChange={e=>setOddsValue(e.target.value)} required/><button className={button} disabled={busy||!selectedMatchId}><Plus className="w-4 h-4"/>{ka?'შენახვა':'Save'}</button></div>
   </form>
   {oddsRows.length>0?<div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="text-left text-xs text-slate-500 border-b border-slate-800"><th className="py-2 pr-3">Bookmaker</th><th className="py-2 px-3">Market</th><th className="py-2 px-3">Selection</th><th className="py-2 px-3">Odds</th><th className="py-2 pl-3">Captured</th></tr></thead><tbody>{oddsRows.map(o=><tr key={o.id} className="border-b border-slate-800/60"><td className="py-2 pr-3 text-white">{o.bookmaker}</td><td className="py-2 px-3 text-slate-300">{o.market}</td><td className="py-2 px-3 text-slate-300">{o.selection}</td><td className="py-2 px-3 font-mono text-sky-300">{o.odds.toFixed(2)}</td><td className="py-2 pl-3 text-xs text-slate-400">{new Date(o.captured_at).toLocaleString(ka?'ka-GE':'en-GB')}</td></tr>)}</tbody></table></div>:<p className="text-xs text-slate-500">{ka?'ამ მატჩისთვის კოეფიციენტების ისტორია ჯერ არ არის.':'No odds snapshots recorded for this fixture yet.'}</p>}
  </section>

  <section className={panel}>
   <div className="flex items-center justify-between gap-3 mb-4"><div><h2 className="font-semibold text-white">{ka?'ბაზაში არსებული მატჩები':'Database fixtures'}</h2><p className="text-xs text-slate-400 mt-1">{ka?'ბოლო 500 ჩანაწერი':'Latest 500 records'}</p></div><span className="text-xs text-slate-400">{matches.length} {ka?'მატჩი':'fixtures'}</span></div>
   {loading?<div className="text-sm text-slate-400 py-8 text-center">{ka?'იტვირთება...':'Loading...'}</div>:matches.length===0?<div className="text-sm text-slate-400 py-8 text-center">{ka?'ბაზაში მატჩები ჯერ არ არის. დაამატე ხელით ან CSV-ით.':'No fixtures in the database yet. Add one manually or import a CSV.'}</div>:
    <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="text-left text-xs text-slate-500 border-b border-slate-800"><th className="py-3 pr-3">Fixture</th><th className="py-3 px-3">Sport</th><th className="py-3 px-3">Kickoff</th><th className="py-3 px-3">Status</th><th className="py-3 pl-3">Source</th><th className="py-3 pl-3">Manage</th></tr></thead><tbody>{matches.map(m=><tr key={m.id} className="border-b border-slate-800/60"><td className="py-3 pr-3 text-white font-medium">{m.home_name} <span className="text-slate-500">vs</span> {m.away_name}</td><td className="py-3 px-3 text-slate-300 capitalize">{m.sport_id}</td><td className="py-3 px-3 text-slate-400 whitespace-nowrap">{new Date(m.kickoff_at).toLocaleString(ka?'ka-GE':'en-GB')}</td><td className="py-3 px-3"><span className="text-xs rounded-full px-2 py-1 bg-slate-800 text-slate-300">{m.status}</span></td><td className="py-3 pl-3 text-xs text-slate-400">{m.source}</td><td className="py-2 pl-3"><div className="flex items-center gap-2"><select aria-label="Update match status" disabled={busy} className="bg-[#070D19] border border-slate-700 rounded-md px-2 py-1 text-xs text-slate-200" value={m.status} onChange={e=>void updateStatus(m.id,e.target.value)}><option value="prematch">Prematch</option><option value="live">LIVE</option><option value="finished">Finished</option><option value="postponed">Postponed</option><option value="cancelled">Cancelled</option></select><button type="button" aria-label="Delete fixture" disabled={busy} onClick={()=>void deleteMatch(m.id)} className="p-2 rounded-md text-rose-300 hover:bg-rose-500/10 disabled:opacity-40"><Trash2 className="w-4 h-4"/></button></div></td></tr>)}</tbody></table></div>}
  </section>
  <div className="text-xs text-slate-500 border-t border-slate-800 pt-4">{status?.providerNote??'SQLite status unavailable.'} {status?.path&&<span className="block mt-1 font-mono">{status.path}</span>}</div>
 </div>;
}
