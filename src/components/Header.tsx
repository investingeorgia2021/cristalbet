import { useState } from 'react';
import {
  Search,
  Globe,
  Menu,
  X,
  Bookmark,
  BarChart3,
  Radio,
  Database,
  Cpu,
  LayoutGrid,
} from 'lucide-react';
import type { Language, MatchStatus, PageView, SportId } from '../types';
import { TRANSLATIONS } from '../i18n/translations';
import { CrystalLogoMark } from './BrandMark';

interface HeaderProps {
  activeView: PageView;
  activeSport: SportId;
  activeStatusFilter: 'all' | MatchStatus;
  language: Language;
  savedCount: number;
  liveCount: number;
  onNavigateHome: () => void;
  onSelectSport: (sport: SportId) => void;
  onSelectStatusMode: (mode: 'prematch' | 'live') => void;
  onOpenAnalytics: () => void;
  onOpenData: () => void;
  onOpenIntelligence: () => void;
  onOpenSaved: () => void;
  onOpenSearch: () => void;
  onToggleLanguage: () => void;
}

export function Header({
  activeView,
  activeSport,
  activeStatusFilter,
  language,
  savedCount,
  liveCount,
  onNavigateHome,
  onSelectSport,
  onSelectStatusMode,
  onOpenAnalytics,
  onOpenData,
  onOpenIntelligence,
  onOpenSaved,
  onOpenSearch,
  onToggleLanguage,
}: HeaderProps) {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const t = TRANSLATIONS[language];

  const sports: Array<{ id: Exclude<SportId, 'all'>; label: string }> = [
    { id: 'football', label: t.navFootball },
    { id: 'basketball', label: t.navBasketball },
    { id: 'tennis', label: t.navTennis },
    { id: 'volleyball', label: t.navVolleyball },
    { id: 'hockey', label: t.navHockey },
    { id: 'other', label: t.navOther },
  ];

  const handleSportClick = (id: SportId) => {
    onSelectSport(id);
    setMobileMenuOpen(false);
  };

  const isMatchesGroup =
    activeView === 'home' || activeView === 'matches' || activeView === 'match-detail';

  return (
    <header className="sticky top-0 z-40 glass-surface-strong shadow-[0_8px_30px_rgba(2,6,18,0.55)]">
      {/* Row 1: Symmetrical 3-Column Platform Bar */}
      <div className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between lg:grid lg:grid-cols-[1fr_auto_1fr] gap-4">
        {/* Left: Brand Logo */}
        <div className="flex items-center justify-self-start shrink-0">
          <button
            type="button"
            onClick={() => {
              onNavigateHome();
              setMobileMenuOpen(false);
            }}
            className="flex items-center gap-2.5 text-left whitespace-nowrap group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded-lg"
            aria-label="Crystal Sports Analytics Home"
          >
            <CrystalLogoMark className="w-8 h-8 transition-transform duration-200 group-hover:scale-105" />
            <div className="flex flex-col leading-none">
              <span className="font-display font-extrabold text-[15px] tracking-[0.08em] text-white">
                {t.brandTop}
              </span>
              <span className="font-mono-num text-[9px] font-medium tracking-[0.2em] text-sky-400/90 mt-0.5">
                {t.brandBottom}
              </span>
            </div>
          </button>
        </div>

        {/* Center: Dead-Center Segmented Primary Navigation Rail */}
        <nav
          className="hidden lg:inline-flex items-center justify-self-center p-1 rounded-xl bg-[#070E1E]/95 border border-slate-800/90 shadow-inner gap-1"
          aria-label="Primary sections"
        >
          <button
            type="button"
            onClick={() => {
              onNavigateHome();
              setMobileMenuOpen(false);
            }}
            className={`h-8 px-3.5 rounded-lg text-[13px] font-medium whitespace-nowrap shrink-0 transition-all duration-150 ${
              isMatchesGroup
                ? 'bg-gradient-to-r from-blue-600 to-sky-500 text-white shadow-[0_2px_14px_rgba(37,99,235,0.4)]'
                : 'text-slate-300 hover:text-white hover:bg-slate-800/70'
            }`}
          >
            {language === 'ka' ? 'მატჩები' : 'Matches'}
          </button>

          <button
            type="button"
            onClick={onOpenIntelligence}
            className={`h-8 px-3.5 rounded-lg text-[13px] font-medium whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 transition-all duration-150 ${
              activeView === 'intelligence'
                ? 'bg-gradient-to-r from-blue-600 to-sky-500 text-white shadow-[0_2px_14px_rgba(37,99,235,0.4)]'
                : 'text-slate-300 hover:text-white hover:bg-slate-800/70'
            }`}
          >
            <Cpu className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            {language === 'ka' ? 'ისტორიული ძრავი' : 'Engine'}
          </button>

          <button
            type="button"
            onClick={onOpenData}
            className={`h-8 px-3.5 rounded-lg text-[13px] font-medium whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 transition-all duration-150 ${
              activeView === 'data'
                ? 'bg-gradient-to-r from-blue-600 to-sky-500 text-white shadow-[0_2px_14px_rgba(37,99,235,0.4)]'
                : 'text-slate-300 hover:text-white hover:bg-slate-800/70'
            }`}
          >
            <Database className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            {language === 'ka' ? 'მონაცემები' : 'Data'}
          </button>

          <button
            type="button"
            onClick={onOpenAnalytics}
            className={`h-8 px-3.5 rounded-lg text-[13px] font-medium whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 transition-all duration-150 ${
              activeView === 'analytics'
                ? 'bg-gradient-to-r from-blue-600 to-sky-500 text-white shadow-[0_2px_14px_rgba(37,99,235,0.4)]'
                : 'text-slate-300 hover:text-white hover:bg-slate-800/70'
            }`}
          >
            <BarChart3 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            {t.navAnalytics}
          </button>
        </nav>

        {/* Right: Balanced Utility Controls */}
        <div className="flex items-center justify-self-end gap-2 shrink-0">
          {/* Search button */}
          <button
            type="button"
            onClick={onOpenSearch}
            className="h-9 px-2.5 xl:px-3 inline-flex items-center justify-center gap-2 rounded-lg bg-[#0A1326] hover:bg-[#12203B] border border-slate-800 hover:border-slate-700 text-slate-300 hover:text-white transition-colors duration-150 whitespace-nowrap"
            aria-label={t.searchPlaceholder}
          >
            <Search className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span className="hidden xl:inline text-xs text-slate-400">
              {language === 'ka' ? 'ძებნა' : 'Search'}
            </span>
          </button>

          {/* Saved Watchlist */}
          <button
            type="button"
            onClick={onOpenSaved}
            className={`h-9 px-2.5 inline-flex items-center justify-center gap-1.5 rounded-lg border text-xs font-medium transition-colors duration-150 whitespace-nowrap ${
              activeView === 'saved'
                ? 'bg-blue-600/20 border-blue-500/50 text-sky-300'
                : 'bg-[#0A1326] hover:bg-[#12203B] border-slate-800 hover:border-slate-700 text-slate-300 hover:text-white'
            }`}
            aria-label={t.navSaved}
          >
            <Bookmark className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span className="font-mono-num hidden sm:inline">{savedCount}</span>
          </button>

          {/* Language Toggle */}
          <button
            type="button"
            onClick={onToggleLanguage}
            className="h-9 px-2.5 inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#0A1326] hover:bg-[#12203B] border border-slate-800 hover:border-slate-700 text-xs font-medium text-slate-200 hover:text-white transition-colors duration-150 whitespace-nowrap"
            aria-label="Switch language"
          >
            <Globe className="w-3.5 h-3.5 text-sky-400 shrink-0" aria-hidden="true" />
            <span>{language === 'en' ? 'ქართული' : 'EN'}</span>
          </button>

          {/* Mobile / Tablet Drawer Trigger */}
          <button
            type="button"
            onClick={() => setMobileMenuOpen((v) => !v)}
            className="lg:hidden h-9 w-9 inline-flex items-center justify-center rounded-lg bg-[#0A1326] hover:bg-[#12203B] border border-slate-800 text-slate-200"
            aria-label="Toggle menu"
            aria-expanded={mobileMenuOpen}
          >
            {mobileMenuOpen ? <X className="w-4 h-4" /> : <Menu className="w-4 h-4" />}
          </button>
        </div>
      </div>

      {/* Row 2: Symmetrical Sports Category & Live Mode Bar */}
      <div className="border-t border-slate-800/75 bg-gradient-to-b from-[#060C1A]/95 to-[#040812]/95">
        <div className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 h-11 flex items-center justify-between lg:grid lg:grid-cols-[1fr_auto_1fr] gap-3">
          {/* Left Anchor: All Sports */}
          <div className="hidden lg:flex items-center justify-self-start">
            <button
              type="button"
              onClick={() => handleSportClick('all')}
              className={`h-8 px-3 rounded-lg text-[12.5px] font-medium whitespace-nowrap inline-flex items-center gap-1.5 transition-colors duration-150 ${
                isMatchesGroup && activeSport === 'all'
                  ? 'bg-blue-600/15 text-sky-300 border border-blue-500/35'
                  : 'text-slate-300 hover:text-white hover:bg-slate-800/60 border border-transparent'
              }`}
            >
              <LayoutGrid className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              {t.navAllSports}
            </button>
          </div>

          {/* Center: Symmetrical Sport Tabs (Scrollable on Mobile/Tablet, Dead-Center on Desktop) */}
          <nav
            className="flex-1 lg:flex-none min-w-0 flex items-center lg:justify-center justify-self-center gap-1 sm:gap-1.5 overflow-x-auto no-scrollbar h-full"
            aria-label="Sports categories"
          >
            {/* All Sports inside scroll rail on <lg */}
            <button
              type="button"
              onClick={() => handleSportClick('all')}
              className={`lg:hidden relative h-full px-2.5 text-[12.5px] font-medium whitespace-nowrap shrink-0 inline-flex items-center transition-colors duration-150 ${
                isMatchesGroup && activeSport === 'all'
                  ? 'text-white'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              {t.navAllSports}
              {isMatchesGroup && activeSport === 'all' && (
                <span className="absolute inset-x-1.5 bottom-0 h-[2px] bg-gradient-to-r from-blue-500 to-sky-400 rounded-full" />
              )}
            </button>

            {sports.map((sport) => {
              const isActive = isMatchesGroup && activeSport === sport.id;
              return (
                <button
                  key={sport.id}
                  type="button"
                  onClick={() => handleSportClick(sport.id)}
                  className={`relative h-full px-2.5 xl:px-3.5 text-[12.5px] font-medium whitespace-nowrap shrink-0 inline-flex items-center transition-colors duration-150 ${
                    isActive
                      ? 'text-white'
                      : 'text-slate-400 hover:text-slate-100'
                  }`}
                >
                  {sport.label}
                  {isActive && (
                    <span className="absolute inset-x-2 bottom-0 h-[2px] bg-gradient-to-r from-blue-500 via-sky-400 to-blue-500 rounded-full shadow-[0_0_10px_rgba(56,189,248,0.65)]" />
                  )}
                </button>
              );
            })}
          </nav>

          {/* Right Anchor: Prematch / LIVE Switch */}
          <div className="hidden sm:flex items-center justify-self-end shrink-0">
            <div className="flex items-center p-0.5 rounded-lg bg-[#081022] border border-slate-800/90">
              <button
                type="button"
                onClick={() => onSelectStatusMode('prematch')}
                className={`h-7 px-2.5 text-xs font-medium rounded-md whitespace-nowrap transition-colors duration-150 ${
                  activeView === 'matches' && activeStatusFilter === 'prematch'
                    ? 'bg-blue-600 text-white shadow-sm'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                {t.navPrematch}
              </button>
              <button
                type="button"
                onClick={() => onSelectStatusMode('live')}
                className={`h-7 px-2.5 text-xs font-semibold rounded-md whitespace-nowrap inline-flex items-center gap-1.5 transition-colors duration-150 ${
                  activeView === 'matches' && activeStatusFilter === 'live'
                    ? 'bg-rose-500/20 text-rose-200 border border-rose-500/40'
                    : 'text-slate-300 hover:text-sky-300'
                }`}
              >
                <span className="relative flex h-2 w-2" aria-hidden="true">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-rose-400 opacity-75" />
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-rose-500" />
                </span>
                {t.navLive}
                <span className="font-mono-num text-[11px] opacity-80">{liveCount}</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Mobile & Tablet Navigation Drawer */}
      {mobileMenuOpen && (
        <div className="lg:hidden absolute inset-x-0 top-full z-40 bg-[#060B16]/98 backdrop-blur-xl border-b border-slate-800 shadow-2xl max-h-[calc(100vh-6.75rem)] overflow-y-auto">
          <div className="p-4 sm:p-6 space-y-5">
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => {
                  onSelectStatusMode('prematch');
                  setMobileMenuOpen(false);
                }}
                className="h-11 rounded-lg bg-[#0E1629] border border-slate-700/60 text-sm font-medium text-slate-200 hover:text-white"
              >
                {t.navPrematch}
              </button>
              <button
                type="button"
                onClick={() => {
                  onSelectStatusMode('live');
                  setMobileMenuOpen(false);
                }}
                className="h-11 rounded-lg bg-rose-500/15 border border-rose-500/40 text-sm font-semibold text-rose-300 flex items-center justify-center gap-2"
              >
                <Radio className="w-4 h-4" aria-hidden="true" />
                {t.navLive} ({liveCount})
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => handleSportClick('all')}
                className={`h-11 px-3 rounded-lg text-left text-sm font-medium border transition-colors ${
                  activeSport === 'all' && isMatchesGroup
                    ? 'bg-blue-600/20 border-blue-500/50 text-white'
                    : 'bg-[#0C1426] border-slate-800 text-slate-300'
                }`}
              >
                {t.navAllSports}
              </button>
              {sports.map((sport) => (
                <button
                  key={sport.id}
                  type="button"
                  onClick={() => handleSportClick(sport.id)}
                  className={`h-11 px-3 rounded-lg text-left text-sm font-medium border transition-colors ${
                    activeSport === sport.id && isMatchesGroup
                      ? 'bg-blue-600/20 border-blue-500/50 text-white'
                      : 'bg-[#0C1426] border-slate-800 text-slate-300'
                  }`}
                >
                  {sport.label}
                </button>
              ))}
            </div>

            <div className="pt-3 border-t border-slate-800/80 grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => {
                  onOpenIntelligence();
                  setMobileMenuOpen(false);
                }}
                className="h-11 px-3 rounded-lg bg-sky-500/15 border border-sky-500/40 text-sky-200 text-sm font-semibold flex items-center justify-center gap-2"
              >
                <Cpu className="w-4 h-4 shrink-0" />
                {language === 'ka' ? 'ისტორიული ძრავი' : 'Engine'}
              </button>
              <button
                type="button"
                onClick={() => {
                  onOpenData();
                  setMobileMenuOpen(false);
                }}
                className="h-11 px-3 rounded-lg bg-[#0C1426] border border-slate-700/60 text-slate-200 text-sm font-medium flex items-center justify-center gap-2"
              >
                <Database className="w-4 h-4 shrink-0" />
                {language === 'ka' ? 'მონაცემები' : 'Data'}
              </button>
              <button
                type="button"
                onClick={() => {
                  onOpenAnalytics();
                  setMobileMenuOpen(false);
                }}
                className="h-11 px-3 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-sm font-semibold flex items-center justify-center gap-2"
              >
                <BarChart3 className="w-4 h-4 shrink-0" aria-hidden="true" />
                {t.navAnalytics}
              </button>
              <button
                type="button"
                onClick={() => {
                  onOpenSaved();
                  setMobileMenuOpen(false);
                }}
                className="h-11 px-3 rounded-lg bg-[#0C1426] border border-slate-700/60 text-slate-200 text-sm font-medium flex items-center justify-center gap-2"
              >
                <Bookmark className="w-4 h-4 shrink-0" aria-hidden="true" />
                {t.navSaved} ({savedCount})
              </button>
            </div>
          </div>
        </div>
      )}
    </header>
  );
}
