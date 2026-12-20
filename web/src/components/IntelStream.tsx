// Right intelligence stream: news, scanner findings, large prints, liquidations, risk and alerts.
// Every item shows its source and whether it is observed, computed or inferred. Routine scanner readings (venue
// gaps, funding, spreads, open interest) fold into one digest row per family so real events are not buried.
import { useMemo, useState } from 'react';
import { useStore, select } from '../lib/store';
import type { Intel } from '../lib/store';
import { tUtc } from '../lib/fmt';
import { splitFeed, magnitude, type Digest } from '../lib/intel';
import { Panel, KindBadge } from './Layout';

const TYPES = ['all', 'news', 'scanner', 'large_trade', 'liquidation', 'risk', 'alert'];
const span = (ms: number) => ms < 90 * 60_000 ? `${Math.max(1, Math.round(ms / 60_000))}m` : `${(ms / 3_600_000).toFixed(1)}h`;
const fmtMag = (v: number, unit: string) => `${v > 0 && unit === 'bps' ? '+' : ''}${Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1)}${unit === 'bps' ? '' : '%'}`;
const Asset = ({ a }: { a: string }) => <span className="ix-asset" onClick={(e) => { e.stopPropagation(); select(`coinbase:${a}-USD`); }}>{a}</span>;

function DigestRow({ d, open, toggle }: { d: Digest; open: boolean; toggle: () => void }) {
  const unit = d.top[0]?.unit;
  return (
    <div className={`ix-dig${open ? ' open' : ''}`}>
      <button className="ix-dig-h" onClick={toggle} aria-expanded={open}>
        <span className="ix-car">{open ? '▾' : '▸'}</span>
        <span className="ix-dig-l">{d.family.label}</span>
        <span className="ix-dig-n">{d.items.length}</span>
        <span className="ix-dig-t" title={`${tUtc(d.from)} to ${tUtc(d.to)}`}>{d.assets} coins, {span(d.to - d.from)}</span>
        {d.top.length > 0 && (
          <span className="ix-dig-top">
            <span className="ix-u">biggest</span>
            {d.top.map((t) => <span key={t.asset}><b>{t.asset}</b> <i className={t.v < 0 ? 'dn' : 'up'}>{fmtMag(t.v, t.unit)}</i></span>)}
            {unit === 'bps' && <span className="ix-u">bps</span>}
          </span>
        )}
      </button>
      {open && (
        <div className="ix-dig-b">
          {d.items.slice(0, 40).map((i) => {
            const m = magnitude(i.title);
            return (
              <div key={i.id} className="ix-line" title={`${i.title}\n${i.body ?? ''}\n${i.source}`}>
                <span className="ix-t">{tUtc(i.ts)}</span>
                {i.assets[0] ? <Asset a={i.assets[0]} /> : <span />}
                <span className="ell">{d.family.detail(i.title)}</span>
                <span className={`ix-m ${m && m.v < 0 ? 'dn' : ''}`}>{m ? fmtMag(m.v, m.unit) : ''}</span>
              </div>
            );
          })}
          {d.items.length > 40 && <div className="ix-more">{d.items.length - 40} older not shown</div>}
        </div>
      )}
    </div>
  );
}

function Headline({ i }: { i: Intel }) {
  return (
    <div className={`intel-item ix-h sev-${i.severity}`}>
      <div className="meta">
        <span className="ix-t">{tUtc(i.ts)}</span>
        <span className="ix-type">{i.type.replace('_', ' ')}</span>
        <KindBadge k={i.kind} />
        {i.assets.slice(0, 4).map((a) => <Asset key={a} a={a} />)}
        <span className="ell ix-src" title={i.source}>{i.source}</span>
      </div>
      <div className="title">{i.url ? <a href={i.url} target="_blank" rel="noopener noreferrer nofollow">{i.title}</a> : i.title}</div>
      {i.body && <div className="body">{i.body}</div>}
    </div>
  );
}

export function IntelStream() {
  const [type, setType] = useState('all');
  const [asset, setAsset] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const intel = useStore((s) => s.intel);
  const brief = useStore((s) => s.market?.brief);
  const items = useMemo(() => intel.filter((i) => (type === 'all' || i.type === type) && (!asset || i.assets.includes(asset))).slice(0, 400), [intel, type, asset]);
  const { headlines, digests } = useMemo(() => splitFeed(items), [items]);
  return (
    <Panel title="Intelligence" right={<select value={type} onChange={(e) => setType(e.target.value)}>{TYPES.map((t) => <option key={t}>{t}</option>)}</select>}>
      {brief && (
        <div className="ix-brief">
          <div className="meta"><span className="ix-type">brief</span><span>{brief.source === 'llm' ? `LLM (${brief.model}) from computed facts` : 'deterministic summary'}</span><span className="ix-t">{tUtc(brief.asOf)}</span></div>
          <div className="title">{brief.text}</div>
        </div>
      )}
      <div className="ix-bar">
        <input placeholder="filter by coin (e.g. BTC)" value={asset} onChange={(e) => setAsset(e.target.value.toUpperCase().trim())} />
        <span className="dim2">{headlines.length} events · {items.length - headlines.length} routine</span>
      </div>
      {items.length === 0 && <div className="empty">No items yet. Items appear only when a real event is observed or computed.</div>}
      {digests.length > 0 && (
        <div className="ix-digs">
          {digests.map((d) => <DigestRow key={d.family.key} d={d} open={open === d.family.key} toggle={() => setOpen(open === d.family.key ? null : d.family.key)} />)}
        </div>
      )}
      {items.length > 0 && headlines.length === 0 && <div className="empty">Only routine readings in this window: no warnings, big moves, large prints or news.</div>}
      {headlines.map((i) => <Headline key={i.id} i={i} />)}
    </Panel>
  );
}
