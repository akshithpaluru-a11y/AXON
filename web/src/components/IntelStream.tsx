// Right intelligence stream: news, scanner findings, large prints, liquidations, risk and alerts.
// Every item shows its source and whether it is observed, computed or inferred.
import { useState } from 'react';
import { useStore, select } from '../lib/store';
import { tUtc } from '../lib/fmt';
import { Panel, KindBadge } from './Layout';

const TYPES = ['all', 'news', 'scanner', 'large_trade', 'liquidation', 'risk', 'alert'];

export function IntelStream() {
  const [type, setType] = useState('all');
  const [asset, setAsset] = useState('');
  const intel = useStore((s) => s.intel);
  const brief = useStore((s) => s.market?.brief);
  const items = intel.filter((i) => (type === 'all' || i.type === type) && (!asset || i.assets.includes(asset))).slice(0, 300);
  return (
    <Panel title="Intelligence" right={<select value={type} onChange={(e) => setType(e.target.value)}>{TYPES.map((t) => <option key={t}>{t}</option>)}</select>}>
      {brief && (
        <div className="intel-item" style={{ background: '#0d1219', borderBottom: '1px solid var(--line2)' }}>
          <div className="meta"><span className="amb">BRIEF</span><span>{brief.source === 'llm' ? `LLM (${brief.model}) from computed facts` : 'deterministic summary'}</span><span>{tUtc(brief.asOf)}</span></div>
          <div className="title" style={{ fontSize: 11.5 }}>{brief.text}</div>
        </div>
      )}
      <div style={{ padding: '3px 8px', borderBottom: '1px solid var(--line)' }} className="row">
        <input placeholder="asset filter (e.g. BTC)" value={asset} onChange={(e) => setAsset(e.target.value.toUpperCase())} style={{ width: 140 }} />
        <span className="dim2">{items.length} items</span>
      </div>
      {items.length === 0 && <div className="empty">No items yet. Items appear only when a real event is observed or computed.</div>}
      {items.map((i) => (
        <div key={i.id} className={`intel-item sev-${i.severity}`}>
          <div className="meta">
            <span>{tUtc(i.ts)}</span>
            <span className="amb">{i.type.replace('_', ' ').toUpperCase()}</span>
            <KindBadge k={i.kind} />
            {i.assets.slice(0, 4).map((a) => <span key={a} className="blue" style={{ cursor: 'pointer' }} onClick={() => select(`coinbase:${a}-USD`)}>{a}</span>)}
            <span className="ell" style={{ marginLeft: 'auto', maxWidth: 140 }} title={i.source}>{i.source}</span>
          </div>
          <div className="title">{i.url ? <a href={i.url} target="_blank" rel="noopener noreferrer nofollow" style={{ color: 'inherit' }}>{i.title}</a> : i.title}</div>
          {i.body && <div className="body">{i.body}</div>}
        </div>
      ))}
    </Panel>
  );
}
