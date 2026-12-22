import { ShieldCheck } from 'lucide-react';
import type { Language, PageView } from '../types';
import { TRANSLATIONS } from '../i18n/translations';
import { CrystalLogoMark } from './BrandMark';

interface FooterProps {
  language: Language;
  onNavigate: (view: PageView) => void;
  onToggleLanguage: () => void;
}

export function Footer({ language, onNavigate, onToggleLanguage }: FooterProps) {
  const t = TRANSLATIONS[language];

  return (
    <footer className="mt-20 border-t border-slate-800/80 bg-[#050914]">
      <div className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-10">
        <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-8">
          <div className="max-w-lg space-y-3">
            <div className="flex items-center gap-2.5">
              <CrystalLogoMark className="w-7 h-7" />
              <div className="flex flex-col leading-none">
                <span className="font-display font-bold text-sm tracking-[0.06em] text-white">
                  {t.brandTop}
                </span>
                <span className="font-mono-num text-[9px] tracking-[0.18em] text-sky-400/80 mt-0.5">
                  {t.brandBottom}
                </span>
              </div>
            </div>
            <p className="text-sm text-slate-400 leading-relaxed">
              {t.footerBrandNote}
            </p>
            <div className="flex items-start gap-2 text-xs text-slate-400 pt-1">
              <ShieldCheck className="w-4 h-4 text-sky-400 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{t.footerDisclaimer}</span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-6 text-sm text-slate-300">
            <button
              type="button"
              onClick={() => onNavigate('home')}
              className="hover:text-white transition-colors"
            >
              {t.brandTop}
            </button>
            <button
              type="button"
              onClick={() => onNavigate('matches')}
              className="hover:text-white transition-colors"
            >
              {t.matchCenterTitle}
            </button>
            <button
              type="button"
              onClick={() => onNavigate('analytics')}
              className="hover:text-white transition-colors"
            >
              {t.navAnalytics}
            </button>
            <button
              type="button"
              onClick={() => onNavigate('saved')}
              className="hover:text-white transition-colors"
            >
              {t.navSaved}
            </button>
            <button
              type="button"
              onClick={onToggleLanguage}
              className="text-sky-400 hover:text-sky-300 transition-colors"
            >
              {language === 'en' ? 'ქართული' : 'English'}
            </button>
          </div>
        </div>

        <div className="mt-8 pt-6 border-t border-slate-800/70 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-slate-500">
          <span>© 2026 Crystal Sports Analytics. {t.demoLabel}.</span>
          <span>{t.demoNotice}</span>
        </div>
      </div>
    </footer>
  );
}
