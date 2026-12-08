// Left watchlist: live last/24h change/spread per instrument, venue switcher, stale markers.
import { useMemo, useState } from 'react';
import { useStore, select } from '../lib/store';
import { px, pct, ago, heat } from '../lib/fmt';
import { Panel } from './Layout';

const EMPTY: any[] = [];

const VENUES = [['coinbase', 'CB'], ['kraken', 'KR'], ['binanceus', 'BNUS']] as const;
const idFor = (v: string, a: string) => (v === 'coinbase' ? `coinbase:${a}-USD` : v === 'kraken' ? `kraken:${a}/USD` : `binanceus:${a}USD`);

export function Watchlist() {
  const [venue, setVenue] = useState<string>(() => localStorage.getItem('axon.wlv') ?? 'coinbase');
  const [filter, setFilter] = useState('');
  const assets = useStore((s) => s.instruments?.assets) ?? EMPTY;
  const tickers = useStore((s) => s.tickers);
  const selected = useStore((s) => s.selected);
  const market = useStore((s) => s.market);
  const regime = useMemo(() => Object.fromEntries((market?.assets ?? []).map((a: any) => [a.id, a.regime?.trend])), [market]);
  const rows = assets.filter((a: any) => !filter || a.id.includes(filter.toUpperCase()) || a.name.toLowerCase().includes(filter.toLowerCase()));
  return (
    <Panel title="Watchlist" right={<>{VENUES.map(([v, l]) => <button key={v} className={venue === v ? 'on' : ''} onClick={() => { setVenue(v); localStorage.setItem('axon.wlv', v); }}>{l}</button>)}</>}>
      <div style={{ padding: 4, borderBottom: '1px solid var(--line)' }}><input placeholder="filter…" value={filter} onChange={(e) => setFilter(e.target.value)} style={{ width: '100%' }} /></div>
      <table className="t">
        <thead><tr><th>Sym</th><th className="r">Last</th><th className="r">24h</th><th className="r">Sprd</th><th>Rg</th></tr></thead>
        <tbody>
          {rows.map((a: any) => {
            const id = idFor(venue, a.id);
            const t = tickers[id];
            const ch = t?.last && t.open24h ? t.last / t.open24h - 1 : null;
            const spr = t?.bid && t?.ask ? ((t.ask - t.bid) / ((t.ask + t.bid) / 2)) * 1e4 : null;
            const stale = !t || Date.now() - t.ts > 30_000;
            const rg = regime[a.id];
            return (
              <tr key={id} className={selected === id ? 'sel' : ''} onClick={() => select(id)} style={{ cursor: 'pointer' }} title={t ? `${t.source} · updated ${ago(t.ts)} ago` : 'no data from this venue'}>
                <td><b className="amb">{a.id}</b></td>
                <td className={`r ${stale ? 'warn' : ''}`} style={stale ? undefined : { color: '#fff' }}>{t ? px(t.last) : <span className="dim2">n/a</span>}{stale && t ? ' ⚠' : ''}</td>
                <td className="r"><span className="hc" style={{ ...heat(ch, 0.06), minWidth: 56 }}>{pct(ch)}</span></td>
                <td className="r dim">{spr !== null ? spr.toFixed(1) : '—'}</td>
                <td className="dim" title={rg ?? 'unknown'}>{rg === 'trending_up' ? <span className="up">▲</span> : rg === 'trending_down' ? <span className="dn">▼</span> : rg === 'range' ? '↔' : '·'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="note" style={{ padding: 6 }}>Prices: live venue WebSocket tickers. ⚠ = no update for 30s+. Regime from Coinbase bars (rules-v1).</div>
    </Panel>
  );
}
