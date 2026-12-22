import { Bookmark, ChevronRight, Trash2 } from 'lucide-react';
import type { Language, MatchRecord } from '../types';
import { TRANSLATIONS } from '../i18n/translations';
import { LeagueFlag, TeamCrest } from './BrandMark';

interface SavedViewProps {
  language: Language;
  matches: MatchRecord[];
  savedIds: string[];
  notes: Record<string, string>;
  onSelectMatch: (matchId: string) => void;
  onRemoveSaved: (matchId: string) => void;
  onBrowseMatches: () => void;
}

export function SavedView({
  language,
  matches,
  savedIds,
  notes,
  onSelectMatch,
  onRemoveSaved,
  onBrowseMatches,
}: SavedViewProps) {
  const t = TRANSLATIONS[language];
  const savedMatches = matches.filter((m) => savedIds.includes(m.id));

  return (
    <div className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-10">
      <div className="mb-8">
        <h1 className="font-display font-bold text-2xl sm:text-3xl text-white tracking-tight">
          {t.savedTitle}
        </h1>
        <p className="text-sm text-slate-400 mt-1.5">{t.savedSubtitle}</p>
      </div>

      {savedMatches.length === 0 ? (
        <div className="rounded-2xl bg-[#080E1C] border border-slate-800 p-12 text-center space-y-4">
          <Bookmark className="w-8 h-8 text-slate-600 mx-auto" aria-hidden="true" />
          <p className="text-sm text-slate-300">{t.savedEmpty}</p>
          <button
            type="button"
            onClick={onBrowseMatches}
            className="h-10 px-5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-sm font-semibold transition-colors"
          >
            {t.browseMatches}
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {savedMatches.map((match) => {
            const note = notes[match.id];
            return (
              <div
                key={match.id}
                className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 flex flex-col justify-between gap-4 hover:border-sky-500/40 transition-colors"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-2 text-xs text-slate-400">
                    <LeagueFlag code={match.leagueCountryCode} />
                    <span>{match.leagueName}</span>
                    <span>·</span>
                    <span className="font-mono-num">{match.kickoffTime}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => onRemoveSaved(match.id)}
                    aria-label="Remove saved match"
                    className="p-1.5 rounded-lg text-slate-500 hover:text-rose-300 hover:bg-rose-500/10 transition-colors"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>

                <div className="flex items-center justify-between gap-3">
                  <div className="space-y-2 min-w-0">
                    <div className="flex items-center gap-2.5">
                      <TeamCrest
                        shortName={match.homeTeam.shortName}
                        primaryColor={match.homeTeam.primaryColor}
                        secondaryColor={match.homeTeam.secondaryColor}
                        size="sm"
                      />
                      <span className="text-sm font-semibold text-white truncate">
                        {match.homeTeam.name}
                      </span>
                    </div>
                    <div className="flex items-center gap-2.5">
                      <TeamCrest
                        shortName={match.awayTeam.shortName}
                        primaryColor={match.awayTeam.primaryColor}
                        secondaryColor={match.awayTeam.secondaryColor}
                        size="sm"
                      />
                      <span className="text-sm font-semibold text-white truncate">
                        {match.awayTeam.name}
                      </span>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => onSelectMatch(match.id)}
                    className="h-9 px-3.5 rounded-lg bg-blue-600/20 hover:bg-blue-600/30 border border-blue-500/40 text-sky-200 text-xs font-semibold inline-flex items-center gap-1 shrink-0"
                  >
                    {t.openDetail}
                    <ChevronRight className="w-3.5 h-3.5" />
                  </button>
                </div>

                {note && (
                  <p className="text-xs text-slate-400 border-t border-slate-800 pt-3 line-clamp-2">
                    {note}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
