import { useEffect, useMemo, useRef, useState } from 'react';
import { Search, X, ChevronRight } from 'lucide-react';
import type { Language, MatchRecord } from '../types';
import { TRANSLATIONS } from '../i18n/translations';
import { LeagueFlag, TeamCrest } from './BrandMark';

interface SearchModalProps {
  open: boolean;
  matches: MatchRecord[];
  language: Language;
  onClose: () => void;
  onSelectMatch: (matchId: string) => void;
}

export function SearchModal({
  open,
  matches,
  language,
  onClose,
  onSelectMatch,
}: SearchModalProps) {
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const t = TRANSLATIONS[language];

  useEffect(() => {
    if (open) {
      setTimeout(() => inputRef.current?.focus(), 40);
    } else {
      setQuery('');
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleEsc);
    return () => window.removeEventListener('keydown', handleEsc);
  }, [open, onClose]);

  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return matches.slice(0, 6);
    return matches.filter(
      (m) =>
        m.homeTeam.name.toLowerCase().includes(q) ||
        m.awayTeam.name.toLowerCase().includes(q) ||
        m.leagueName.toLowerCase().includes(q) ||
        m.sport.toLowerCase().includes(q)
    );
  }, [matches, query]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-16 sm:pt-24 px-4 bg-[#02040A]/80 backdrop-blur-md"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={t.searchPlaceholder}
    >
      <div
        className="w-full max-w-xl rounded-2xl overflow-hidden bg-[#0A1122] border border-slate-700/70 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-3 px-4 py-3.5 border-b border-slate-800">
          <Search className="w-4 h-4 text-sky-400 shrink-0" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t.searchPlaceholder}
            className="flex-1 bg-transparent text-sm text-white placeholder:text-slate-500 focus:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            aria-label="Close search"
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800/70 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="max-h-[60vh] overflow-y-auto divide-y divide-slate-800/60">
          {results.length === 0 ? (
            <div className="p-8 text-center text-sm text-slate-400">
              {t.noMatchesFound}
            </div>
          ) : (
            results.map((match) => (
              <button
                key={match.id}
                type="button"
                onClick={() => {
                  onSelectMatch(match.id);
                  onClose();
                }}
                className="w-full px-4 py-3 flex items-center justify-between gap-3 hover:bg-[#101C36] text-left transition-colors"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className="flex items-center -space-x-2 shrink-0">
                    <TeamCrest
                      shortName={match.homeTeam.shortName}
                      primaryColor={match.homeTeam.primaryColor}
                      secondaryColor={match.homeTeam.secondaryColor}
                      size="sm"
                    />
                    <TeamCrest
                      shortName={match.awayTeam.shortName}
                      primaryColor={match.awayTeam.primaryColor}
                      secondaryColor={match.awayTeam.secondaryColor}
                      size="sm"
                    />
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-white truncate">
                      {match.homeTeam.name} vs {match.awayTeam.name}
                    </div>
                    <div className="flex items-center gap-1.5 text-xs text-slate-400 mt-0.5">
                      <LeagueFlag code={match.leagueCountryCode} />
                      <span className="truncate">{match.leagueName}</span>
                      <span>·</span>
                      <span className="font-mono-num">
                        {match.status === 'live' ? match.minuteOrPeriod : match.kickoffTime}
                      </span>
                    </div>
                  </div>
                </div>
                <ChevronRight className="w-4 h-4 text-slate-500 shrink-0" />
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
