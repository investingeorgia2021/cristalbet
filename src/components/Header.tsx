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

  return (
    <>
      <header className="sticky top-0 z-40 glass-surface-strong">
        <div className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-4">
          {/* Brand Logo */}
          <button
            type="button"
            onClick={() => {
              onNavigateHome();
              setMobileMenuOpen(false);
            }}
            className="flex items-center gap-2.5 text-left shrink-0 whitespace-nowrap group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded-lg"
            aria-label="Crystal Sports Analytics Home"
          >
            <CrystalLogoMark className="w-8 h-8 transition-transform duration-200 group-hover:scale-105" />
            <div className="flex flex-col leading-none">
              <span className="font-display font-extrabold text-[15px] tracking-[0.06em] text-white">
                {t.brandTop}
              </span>
              <span className="font-mono-num text-[9px] font-medium tracking-[0.18em] text-sky-400/90 mt-0.5">
                {t.brandBottom}
              </span>
            </div>
          </button>

          {/* Desktop Primary Sport Navigation */}
          <nav
            className="hidden xl:flex items-center gap-5 min-w-0"
            aria-label="Sports categories"
          >
            {sports.map((sport) => {
              const isActive =
                (activeView === 'matches' || activeView === 'home') &&
                activeSport === sport.id;
              return (
                <button
                  key={sport.id}
                  type="button"
                  onClick={() => handleSportClick(sport.id)}
                  className={`relative py-2 text-[13px] font-medium whitespace-nowrap shrink-0 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded ${
                    isActive
                      ? 'text-white'
                      : 'text-slate-300 hover:text-white'
                  }`}
                >
                  {sport.label}
                  {isActive && (
                    <span className="absolute inset-x-0 -bottom-[17px] h-[2px] bg-gradient-to-r from-blue-500 to-sky-400 rounded-full" />
                  )}
                </button>
              );
            })}
            <button type="button" onClick={onOpenData} className={`relative py-2 text-[13px] font-medium whitespace-nowrap shrink-0 flex items-center gap-1.5 transition-colors duration-150 ${activeView === 'data' ? 'text-sky-300' : 'text-slate-300 hover:text-white'}`}><Database className="w-3.5 h-3.5" aria-hidden="true" />{language === 'ka' ? 'მონაცემები' : 'Data'}{activeView === 'data' && <span className="absolute inset-x-0 -bottom-[17px] h-[2px] bg-gradient-to-r from-sky-400 to-violet-500 rounded-full" />}</button>
            <span className="w-px h-4 bg-slate-700/80 shrink-0" aria-hidden="true" />
            <button
              type="button"
              onClick={onOpenAnalytics}
              className={`relative py-2 text-[13px] font-medium whitespace-nowrap shrink-0 flex items-center gap-1.5 transition-colors duration-150 ${
                activeView === 'analytics'
                  ? 'text-sky-300'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              <BarChart3 className="w-3.5 h-3.5" aria-hidden="true" />
              {t.navAnalytics}
              {activeView === 'analytics' && (
                <span className="absolute inset-x-0 -bottom-[17px] h-[2px] bg-gradient-to-r from-sky-400 to-violet-500 rounded-full" />
              )}
            </button>
          </nav>

          {/* Right Utility Controls */}
          <div className="flex items-center gap-2 shrink-0">
            {/* Prematch / LIVE quick switch */}
            <div className="hidden md:flex items-center p-0.5 rounded-lg bg-[#0A1120] border border-slate-700/60">
              <button
                type="button"
                onClick={() => onSelectStatusMode('prematch')}
                className={`px-2.5 py-1.5 text-xs font-medium rounded-md whitespace-nowrap transition-colors duration-150 ${
                  activeView === 'matches' && activeStatusFilter === 'prematch'
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                {t.navPrematch}
              </button>
              <button
                type="button"
                onClick={() => onSelectStatusMode('live')}
                className={`px-2.5 py-1.5 text-xs font-semibold rounded-md whitespace-nowrap flex items-center gap-1.5 transition-colors duration-150 ${
                  activeView === 'matches' && activeStatusFilter === 'live'
                    ? 'bg-sky-500/20 text-sky-300 border border-sky-400/40'
                    : 'text-slate-300 hover:text-sky-300'
                }`}
              >
                <span className="relative flex h-2 w-2" aria-hidden="true">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-rose-400 opacity-75" />
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-rose-500" />
                </span>
                {t.navLive}
                <span className="font-mono-num text-[11px] opacity-80">
                  {liveCount}
                </span>
              </button>
            </div>

            {/* Search button */}
            <button
              type="button"
              onClick={onOpenSearch}
              className="h-9 px-2.5 lg:px-3 inline-flex items-center gap-2 rounded-lg bg-[#0C1426] hover:bg-[#13203B] border border-slate-700/60 text-slate-300 hover:text-white transition-colors duration-150 whitespace-nowrap"
              aria-label={t.searchPlaceholder}
            >
              <Search className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span className="hidden lg:inline text-xs text-slate-400">
                {language === 'ka' ? 'ძებნა' : 'Search'}
              </span>
            </button>

            {/* Saved Watchlist */}
            <button
              type="button"
              onClick={onOpenSaved}
              className={`h-9 px-2.5 inline-flex items-center gap-1.5 rounded-lg border text-xs font-medium transition-colors duration-150 whitespace-nowrap ${
                activeView === 'saved'
                  ? 'bg-blue-600/20 border-blue-500/50 text-sky-300'
                  : 'bg-[#0C1426] hover:bg-[#13203B] border-slate-700/60 text-slate-300 hover:text-white'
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
              className="h-9 px-2.5 inline-flex items-center gap-1.5 rounded-lg bg-[#0C1426] hover:bg-[#13203B] border border-slate-700/60 text-xs font-medium text-slate-200 hover:text-white transition-colors duration-150 whitespace-nowrap"
              aria-label="Switch language"
            >
              <Globe className="w-3.5 h-3.5 text-sky-400 shrink-0" aria-hidden="true" />
              <span>{language === 'en' ? 'ქართული' : 'EN'}</span>
            </button>

            {/* Mobile / Tablet Drawer Trigger */}
            <button
              type="button"
              onClick={() => setMobileMenuOpen((v) => !v)}
              className="xl:hidden h-9 w-9 inline-flex items-center justify-center rounded-lg bg-[#0C1426] hover:bg-[#13203B] border border-slate-700/60 text-slate-200"
              aria-label="Toggle menu"
              aria-expanded={mobileMenuOpen}
            >
              {mobileMenuOpen ? <X className="w-4 h-4" /> : <Menu className="w-4 h-4" />}
            </button>
          </div>
        </div>
      </header>

      {/* Mobile & Tablet Navigation Drawer */}
      {mobileMenuOpen && (
        <div className="xl:hidden fixed inset-x-0 top-16 z-30 bg-[#060B16]/98 backdrop-blur-xl border-b border-slate-800 shadow-2xl max-h-[calc(100vh-4rem)] overflow-y-auto">
          <div className="p-4 sm:p-6 space-y-5">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  onSelectStatusMode('prematch');
                  setMobileMenuOpen(false);
                }}
                className="flex-1 h-11 rounded-lg bg-[#0E1629] border border-slate-700/60 text-sm font-medium text-slate-200 hover:text-white"
              >
                {t.navPrematch}
              </button>
              <button
                type="button"
                onClick={() => {
                  onSelectStatusMode('live');
                  setMobileMenuOpen(false);
                }}
                className="flex-1 h-11 rounded-lg bg-rose-500/15 border border-rose-500/40 text-sm font-semibold text-rose-300 flex items-center justify-center gap-2"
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
                  activeSport === 'all' && activeView === 'matches'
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
                    activeSport === sport.id
                      ? 'bg-blue-600/20 border-blue-500/50 text-white'
                      : 'bg-[#0C1426] border-slate-800 text-slate-300'
                  }`}
                >
                  {sport.label}
                </button>
              ))}
            </div>

            <div className="pt-3 border-t border-slate-800/80 flex items-center gap-2">
              <button type="button" onClick={() => { onOpenData(); setMobileMenuOpen(false); }} className="flex-1 h-11 rounded-lg bg-[#0C1426] border border-slate-700/60 text-slate-200 text-sm font-medium flex items-center justify-center gap-2"><Database className="w-4 h-4" />{language === 'ka' ? 'მონაცემები' : 'Data'}</button>
              <button
                type="button"
                onClick={() => {
                  onOpenAnalytics();
                  setMobileMenuOpen(false);
                }}
                className="flex-1 h-11 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-sm font-semibold flex items-center justify-center gap-2"
              >
                <BarChart3 className="w-4 h-4" aria-hidden="true" />
                {t.navAnalytics}
              </button>
              <button
                type="button"
                onClick={() => {
                  onOpenSaved();
                  setMobileMenuOpen(false);
                }}
                className="h-11 px-4 rounded-lg bg-[#0C1426] border border-slate-700/60 text-slate-200 text-sm font-medium flex items-center gap-2"
              >
                <Bookmark className="w-4 h-4" aria-hidden="true" />
                {t.navSaved} ({savedCount})
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
