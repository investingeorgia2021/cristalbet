import { useEffect, useMemo, useState } from 'react';
import { ArrowRight, BarChart3 } from 'lucide-react';
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
} from 'recharts';
import type {
  Language,
  MarketType,
  MatchStatus,
  PageView,
  SportId,
} from './types';
import { BACKTEST_ROI_DATA, DEMO_MATCHES } from './data/demoData';
import { TRANSLATIONS } from './i18n/translations';
import { Header } from './components/Header';
import { HeroSection } from './components/HeroSection';
import { MatchCenter } from './components/MatchCenter';
import { MatchDetailView } from './components/MatchDetailView';
import { AnalyticsDashboard } from './components/AnalyticsDashboard';
import { SavedView } from './components/SavedView';
import { SearchModal } from './components/SearchModal';
import { Footer } from './components/Footer';
import { DataHub } from './components/DataHub';
import { HistoricalShell } from './components/historical/HistoricalShell';

const STORAGE_LANG = 'crystal_sports_lang';
const STORAGE_SAVED = 'crystal_sports_saved_ids';
const STORAGE_NOTES = 'crystal_sports_notes';

export default function App() {
  const [language, setLanguage] = useState<Language>(() => {
    try {
      const v = localStorage.getItem(STORAGE_LANG);
      return v === 'ka' ? 'ka' : 'en';
    } catch {
      return 'en';
    }
  });

  const [activeView, setActiveView] = useState<PageView>('home');
  const [selectedMatchId, setSelectedMatchId] = useState<string | null>(null);
  const [activeSport, setActiveSport] = useState<SportId>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | MatchStatus>('all');
  const [leagueFilter, setLeagueFilter] = useState<string>('all');
  const [dateFilter, setDateFilter] = useState<string>('all');
  const [market, setMarket] = useState<MarketType>('1x2');
  const [searchOpen, setSearchOpen] = useState(false);

  const [savedIds, setSavedIds] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem(STORAGE_SAVED);
      return raw ? JSON.parse(raw) : ['ucl-ars-int'];
    } catch {
      return ['ucl-ars-int'];
    }
  });

  const [notes, setNotes] = useState<Record<string, string>>(() => {
    try {
      const raw = localStorage.getItem(STORAGE_NOTES);
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_LANG, language);
    } catch {
      // ignore storage quota errors
    }
  }, [language]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_SAVED, JSON.stringify(savedIds));
    } catch {
      // ignore
    }
  }, [savedIds]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_NOTES, JSON.stringify(notes));
    } catch {
      // ignore
    }
  }, [notes]);

  const featuredMatches = useMemo(
    () => DEMO_MATCHES.filter((m) => m.featured).slice(0, 3),
    []
  );

  const liveCount = useMemo(
    () => DEMO_MATCHES.filter((m) => m.status === 'live').length,
    []
  );

  const selectedMatch = useMemo(
    () => DEMO_MATCHES.find((m) => m.id === selectedMatchId) ?? DEMO_MATCHES[0],
    [selectedMatchId]
  );

  const t = TRANSLATIONS[language];

  const scrollToTop = () => window.scrollTo({ top: 0, behavior: 'smooth' });

  const handleNavigateHome = () => {
    setActiveView('home');
    setActiveSport('all');
    setStatusFilter('all');
    setLeagueFilter('all');
    scrollToTop();
  };

  const handleSelectSport = (sport: SportId) => {
    setActiveSport(sport);
    setLeagueFilter('all');
    setActiveView('matches');
    scrollToTop();
  };

  const handleSelectStatusMode = (mode: 'prematch' | 'live') => {
    setStatusFilter(mode);
    setActiveView('matches');
    scrollToTop();
  };

  const handleSelectMatch = (matchId: string) => {
    setSelectedMatchId(matchId);
    setActiveView('match-detail');
    scrollToTop();
  };

  const handleToggleSave = (matchId: string) => {
    setSavedIds((prev) =>
      prev.includes(matchId) ? prev.filter((id) => id !== matchId) : [...prev, matchId]
    );
  };

  const handleSaveNote = (matchId: string, text: string) => {
    setNotes((prev) => ({ ...prev, [matchId]: text }));
    if (!savedIds.includes(matchId) && text.trim()) {
      setSavedIds((prev) => [...prev, matchId]);
    }
  };

  const handleResetFilters = () => {
    setActiveSport('all');
    setStatusFilter('all');
    setLeagueFilter('all');
    setDateFilter('all');
  };

  return (
    <div className="min-h-screen flex flex-col bg-[#04070F] text-[#F1F5F9]">
      <Header
        activeView={activeView}
        activeSport={activeSport}
        activeStatusFilter={statusFilter}
        language={language}
        savedCount={savedIds.length}
        liveCount={liveCount}
        onNavigateHome={handleNavigateHome}
        onSelectSport={handleSelectSport}
        onSelectStatusMode={handleSelectStatusMode}
        onOpenData={() => { setActiveView('data'); scrollToTop(); }}
        onOpenIntelligence={() => { setActiveView('intelligence'); scrollToTop(); }}
        onOpenAnalytics={() => {
          setActiveView('analytics');
          scrollToTop();
        }}
        onOpenSaved={() => {
          setActiveView('saved');
          scrollToTop();
        }}
        onOpenSearch={() => setSearchOpen(true)}
        onToggleLanguage={() => setLanguage((l) => (l === 'en' ? 'ka' : 'en'))}
      />

      <main className="flex-1">
        {activeView === 'home' && (
          <>
            <HeroSection
              language={language}
              featuredMatches={featuredMatches}
              liveCount={liveCount}
              onExploreMatches={() => {
                const el = document.getElementById('match-center');
                el?.scrollIntoView({ behavior: 'smooth' });
              }}
              onOpenAnalytics={() => {
                setActiveView('analytics');
                scrollToTop();
              }}
              onSelectMatch={handleSelectMatch}
            />

            <MatchCenter
              matches={DEMO_MATCHES}
              language={language}
              activeSport={activeSport}
              statusFilter={statusFilter}
              leagueFilter={leagueFilter}
              dateFilter={dateFilter}
              market={market}
              savedIds={savedIds}
              onSportChange={setActiveSport}
              onStatusChange={setStatusFilter}
              onLeagueChange={setLeagueFilter}
              onDateChange={setDateFilter}
              onMarketChange={setMarket}
              onResetFilters={handleResetFilters}
              onToggleSave={handleToggleSave}
              onSelectMatch={handleSelectMatch}
            />

            {/* Compact Analytics Preview Band */}
            <section className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 pt-4 pb-8">
              <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-6 sm:p-8 grid grid-cols-1 lg:grid-cols-12 gap-8 items-center">
                <div className="lg:col-span-5 space-y-4">
                  <div className="inline-flex items-center gap-2 text-xs font-medium text-sky-400">
                    <BarChart3 className="w-4 h-4" aria-hidden="true" />
                    {t.demoLabel}
                  </div>
                  <h2 className="font-display font-bold text-2xl sm:text-3xl text-white tracking-tight">
                    {t.analyticsPreviewTitle}
                  </h2>
                  <p className="text-sm text-slate-400 leading-relaxed">
                    {t.analyticsPreviewSubtitle}
                  </p>
                  <div className="grid grid-cols-2 gap-4 pt-2">
                    <div>
                      <div className="font-mono-num text-2xl font-bold text-white">62.4%</div>
                      <div className="text-xs text-slate-400">{t.kpiAccuracy}</div>
                    </div>
                    <div>
                      <div className="font-mono-num text-2xl font-bold text-sky-300">+2.08%</div>
                      <div className="text-xs text-slate-400">{t.kpiAvgClv}</div>
                    </div>
                  </div>
                  <div className="pt-2">
                    <button
                      type="button"
                      onClick={() => {
                        setActiveView('analytics');
                        scrollToTop();
                      }}
                      className="h-10 px-5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-sm font-semibold inline-flex items-center gap-2 transition-colors"
                    >
                      {t.analyticsPreviewCta}
                      <ArrowRight className="w-4 h-4" aria-hidden="true" />
                    </button>
                  </div>
                </div>

                <div className="lg:col-span-7 h-56 sm:h-64 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={BACKTEST_ROI_DATA} margin={{ top: 10, right: 12, left: -16, bottom: 0 }}>
                      <defs>
                        <linearGradient id="homeRoiGrad" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="#38BDF8" stopOpacity={0.35} />
                          <stop offset="95%" stopColor="#2563EB" stopOpacity={0.02} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid stroke="rgba(148,163,184,0.1)" strokeDasharray="3 3" />
                      <XAxis dataKey="month" stroke="#94A3B8" fontSize={12} tickLine={false} axisLine={false} />
                      <YAxis stroke="#94A3B8" fontSize={12} tickLine={false} axisLine={false} unit="u" />
                      <Tooltip
                        contentStyle={{
                          backgroundColor: '#0A1122',
                          borderColor: 'rgba(56,189,248,0.35)',
                          borderRadius: '10px',
                          color: '#F1F5F9',
                          fontSize: '12px',
                        }}
                      />
                      <Area
                        type="monotone"
                        dataKey="cumUnits"
                        name="Demo Cumulative Units"
                        stroke="#38BDF8"
                        strokeWidth={2.5}
                        fill="url(#homeRoiGrad)"
                      />
                    </AreaChart>
                  </ResponsiveContainer>
                </div>
              </div>
            </section>
          </>
        )}

        {activeView === 'matches' && (
          <MatchCenter
            matches={DEMO_MATCHES}
            language={language}
            activeSport={activeSport}
            statusFilter={statusFilter}
            leagueFilter={leagueFilter}
            dateFilter={dateFilter}
            market={market}
            savedIds={savedIds}
            onSportChange={setActiveSport}
            onStatusChange={setStatusFilter}
            onLeagueChange={setLeagueFilter}
            onDateChange={setDateFilter}
            onMarketChange={setMarket}
            onResetFilters={handleResetFilters}
            onToggleSave={handleToggleSave}
            onSelectMatch={handleSelectMatch}
          />
        )}

        {activeView === 'match-detail' && (
          <MatchDetailView
            match={selectedMatch}
            language={language}
            isSaved={savedIds.includes(selectedMatch.id)}
            savedNote={notes[selectedMatch.id] ?? ''}
            onBack={() => {
              setActiveView('matches');
              scrollToTop();
            }}
            onToggleSave={handleToggleSave}
            onSaveNote={handleSaveNote}
          />
        )}

        {activeView === 'analytics' && <AnalyticsDashboard language={language} />}
        {activeView === 'data' && <DataHub language={language} />}
        {activeView === 'intelligence' && <HistoricalShell language={language} />}

        {activeView === 'saved' && (
          <SavedView
            language={language}
            matches={DEMO_MATCHES}
            savedIds={savedIds}
            notes={notes}
            onSelectMatch={handleSelectMatch}
            onRemoveSaved={handleToggleSave}
            onBrowseMatches={() => {
              setActiveView('matches');
              scrollToTop();
            }}
          />
        )}
      </main>

      <Footer
        language={language}
        onNavigate={(view) => {
          setActiveView(view);
          scrollToTop();
        }}
        onToggleLanguage={() => setLanguage((l) => (l === 'en' ? 'ka' : 'en'))}
      />

      <SearchModal
        open={searchOpen}
        matches={DEMO_MATCHES}
        language={language}
        onClose={() => setSearchOpen(false)}
        onSelectMatch={handleSelectMatch}
      />
    </div>
  );
}
