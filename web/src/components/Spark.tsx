// Inline SVG sparkline from real closes; colour follows first→last direction.
export function Spark({ data, w = 90, h = 22, fill = true }: { data: number[]; w?: number; h?: number; fill?: boolean }) {
  const v = data.filter((x) => Number.isFinite(x));
  if (v.length < 2) return <svg width={w} height={h} />;
  const lo = Math.min(...v), hi = Math.max(...v), span = hi - lo || 1;
  const pts = v.map((x, i) => [(i / (v.length - 1)) * (w - 2) + 1, h - 2 - ((x - lo) / span) * (h - 4)] as const);
  const up = v[v.length - 1] >= v[0];
  const c = up ? 'var(--up)' : 'var(--dn)';
  const d = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('');
  const gid = `sg${up ? 'u' : 'd'}`;
  return (
    <svg width={w} height={h} style={{ display: 'block' }}>
      <defs><linearGradient id={gid} x1="0" x2="0" y1="0" y2="1"><stop offset="0" stopColor={up ? '#19d68e' : '#ff4d61'} stopOpacity=".35" /><stop offset="1" stopColor={up ? '#19d68e' : '#ff4d61'} stopOpacity="0" /></linearGradient></defs>
      {fill && <path d={`${d}L${pts[pts.length - 1][0]},${h}L${pts[0][0]},${h}Z`} fill={`url(#${gid})`} />}
      <path d={d} fill="none" stroke={c} strokeWidth="1.4" />
      <circle cx={pts[pts.length - 1][0]} cy={pts[pts.length - 1][1]} r="1.8" fill={c} />
    </svg>
  );
}

/** SVG donut. Segments are drawn in order; labels live outside the component. */
export function Donut({ parts, size = 92, thick = 14, center }: { parts: { v: number; c: string; label?: string }[]; size?: number; thick?: number; center?: React.ReactNode }) {
  const tot = parts.reduce((a, p) => a + Math.max(0, p.v), 0) || 1;
  const r = (size - thick) / 2, C = 2 * Math.PI * r;
  let off = 0;
  return (
    <div style={{ position: 'relative', width: size, height: size, flex: 'none' }}>
      <svg width={size} height={size} style={{ transform: 'rotate(-90deg)' }}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="#111821" strokeWidth={thick} />
        {parts.map((p, i) => { const len = (Math.max(0, p.v) / tot) * C; const el = <circle key={i} cx={size / 2} cy={size / 2} r={r} fill="none" stroke={p.c} strokeWidth={thick} strokeDasharray={`${Math.max(0, len - 1.5)} ${C}`} strokeDashoffset={-off}><title>{p.label}</title></circle>; off += len; return el; })}
      </svg>
      {center && <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', textAlign: 'center' }}>{center}</div>}
    </div>
  );
}
