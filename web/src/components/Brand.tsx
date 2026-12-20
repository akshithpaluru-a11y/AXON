// AXON brand mark: an ascending axis that ends in a live node (an axon carries the signal).
export function AxonMark({ size = 18, glow = false, className = 'mark' }: { size?: number; glow?: boolean; className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
      <defs>
        <linearGradient id="axg" x1="3" y1="21" x2="21" y2="3" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#ff6a00" /><stop offset="1" stopColor="#ffb25e" />
        </linearGradient>
      </defs>
      <path d="M3.5 20.5 12 4.5l8.5 16" stroke="url(#axg)" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M8 20.5 12 13l4 7.5" stroke="#fff" strokeOpacity=".32" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="12" cy="4.5" r="2.4" fill="#ff8f1f" style={glow ? { filter: 'drop-shadow(0 0 4px #ff8f1f)' } : undefined} />
    </svg>
  );
}

/** Function-row groups (Bloomberg-style): each tab belongs to one desk. */
export const NAV_GROUPS: { k: string; color: string; codes: string[] }[] = [
  { k: 'MKTS', color: '#3a8dff', codes: ['MKT', 'CHART', 'FLOW', 'LIQ', 'DERIV', 'XVEN', 'HEAT', 'CAP'] },
  { k: 'SGNL', color: '#a68bff', codes: ['RADAR', 'REGIME', 'ALPHA', 'AGENT'] },
  { k: 'TRADE', color: '#ff8f1f', codes: ['BOT', 'TRADES', 'STOCK', 'COPY', 'SPX', 'EXEC', 'RISK', 'PORT', 'LAB'] },
  { k: 'INTEL', color: '#2fd4f0', codes: ['MEM', 'ORACLE', 'NEWS', 'FUND', 'WHALE', 'OPT', 'CAL'] },
  { k: 'SYS', color: '#566272', codes: ['GUIDE', 'SYS'] },
];
