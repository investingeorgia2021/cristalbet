import type { MatchRecord } from '../types';

export function CrystalLogoMark({ className = 'w-8 h-8' }: { className?: string }) {
  return (
    <svg viewBox="0 0 36 36" fill="none" className={className} aria-hidden="true">
      <defs>
        <linearGradient id="crystalFacetA" x1="4" y1="4" x2="32" y2="32" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#38BDF8" />
          <stop offset="55%" stopColor="#2563EB" />
          <stop offset="100%" stopColor="#7C3AED" />
        </linearGradient>
        <linearGradient id="crystalFacetB" x1="18" y1="2" x2="18" y2="34" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#E0F2FE" stopOpacity="0.9" />
          <stop offset="100%" stopColor="#1D4ED8" stopOpacity="0.2" />
        </linearGradient>
      </defs>
      <path d="M18 2L32 14L18 34L4 14L18 2Z" fill="url(#crystalFacetA)" />
      <path d="M18 2L25 14L18 34L11 14L18 2Z" fill="url(#crystalFacetB)" />
      <path d="M4 14H32" stroke="#BAE6FD" strokeOpacity="0.55" strokeWidth="1" />
      <path d="M18 2L32 14L18 34L4 14L18 2Z" stroke="#93C5FD" strokeOpacity="0.45" strokeWidth="1" />
    </svg>
  );
}

export function TeamCrest({
  shortName,
  primaryColor,
  secondaryColor,
  size = 'md',
}: {
  shortName: string;
  primaryColor: string;
  secondaryColor: string;
  size?: 'sm' | 'md' | 'lg' | 'xl';
}) {
  const sizeClass =
    size === 'sm'
      ? 'w-7 h-7 text-[10px]'
      : size === 'md'
      ? 'w-9 h-9 text-[11px]'
      : size === 'lg'
      ? 'w-12 h-12 text-xs'
      : 'w-16 h-16 md:w-20 md:h-20 text-base md:text-lg';

  return (
    <div
      className={`relative inline-flex items-center justify-center rounded-xl shrink-0 font-display font-bold tracking-tight select-none ${sizeClass}`}
      style={{
        background: `linear-gradient(145deg, ${primaryColor}2E 0%, ${secondaryColor}22 100%)`,
        border: `1px solid ${primaryColor}66`,
        boxShadow: `inset 0 1px 0 rgba(255,255,255,0.14)`,
        color: '#F8FAFC',
      }}
    >
      <span
        className="w-1.5 h-1.5 rounded-full absolute top-1.5 right-1.5 opacity-80"
        style={{ backgroundColor: primaryColor }}
        aria-hidden="true"
      />
      {shortName.slice(0, 3)}
    </div>
  );
}

export function LeagueFlag({ code }: { code: MatchRecord['leagueCountryCode'] }) {
  const styles: Record<MatchRecord['leagueCountryCode'], { bg: string; fg: string; label: string }> = {
    EU: { bg: '#1D4ED8', fg: '#FDE047', label: 'EU' },
    GB: { bg: '#1E3A8A', fg: '#F8FAFC', label: 'UK' },
    ES: { bg: '#B91C1C', fg: '#FDE047', label: 'ES' },
    IT: { bg: '#047857', fg: '#F8FAFC', label: 'IT' },
    DE: { bg: '#0F172A', fg: '#FBBF24', label: 'DE' },
    GE: { bg: '#FFFFFF', fg: '#DC2626', label: 'GE' },
    US: { bg: '#1E3A8A', fg: '#F8FAFC', label: 'US' },
    INT: { bg: '#0E7490', fg: '#E0F2FE', label: 'INT' },
  };

  const s = styles[code] ?? styles.INT;

  return (
    <span
      className="inline-flex items-center justify-center w-6 h-4 rounded-[3px] text-[9px] font-mono-num font-bold tracking-tighter shrink-0 border border-white/15"
      style={{ backgroundColor: s.bg, color: s.fg }}
      aria-label={code}
    >
      {code === 'GE' ? (
        <span className="relative w-full h-full flex items-center justify-center">
          <span className="absolute inset-x-0 h-[3px] bg-red-600" />
          <span className="absolute inset-y-0 w-[3px] bg-red-600" />
        </span>
      ) : (
        s.label
      )}
    </span>
  );
}

export function impliedProbability(decimalOdds: number): number {
  if (!decimalOdds || decimalOdds <= 1) return 0;
  return (1 / decimalOdds) * 100;
}
