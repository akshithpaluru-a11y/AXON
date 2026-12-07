// Loading console. Renders the server's real readiness checks as they complete (via WebSocket).
import { useStore } from '../lib/store';

const ICON: Record<string, string> = { pending: '·', running: '◐', ok: '✓', warn: '!', fail: '✗', blocked: '⊘' };

export function Boot({ onEnter }: { onEnter: () => void }) {
  const boot = useStore((s) => s.boot);
  const ws = useStore((s) => s.wsConnected);
  const checks = boot?.checks ?? [];
  const done = checks.filter((c) => !['pending', 'running'].includes(c.status)).length;
  const pctDone = checks.length ? done / checks.length : 0;
  const hardFail = checks.some((c) => c.status === 'fail' && ['db', 'coinbase', 'bars'].includes(c.id));
  return (
    <div className="boot">
      <div className="boot-box">
        <div className="boot-logo">AXON</div>
        <div className="boot-sub">CRYPTO INTELLIGENCE TERMINAL · PAPER TRADING · LOCAL</div>
        {!ws && !boot && <div className="warn">Connecting to the AXON server on 127.0.0.1:7340… (start it with <b>bun run dev</b>)</div>}
        <div className="bar" style={{ margin: '6px 0 12px' }}><i style={{ width: `${pctDone * 100}%` }} /></div>
        {checks.map((c) => (
          <div className="boot-row" key={c.id}>
            <span><span className={`b ${c.status}`}>{c.status === 'running' ? <span className="spin">{ICON.running}</span> : ICON[c.status]} {c.status}</span></span>
            <span>{c.label}</span>
            <span className="dim2 r">{c.ms !== null && c.status !== 'pending' && c.status !== 'running' ? `${c.ms}ms` : ''}</span>
            <span className="detail" title={c.detail}>{c.detail}</span>
          </div>
        ))}
        <div className="row" style={{ marginTop: 14, justifyContent: 'space-between' }}>
          <span className="dim2">{boot?.ready ? 'All checks complete. Warnings and blocked items stay visible inside the terminal.' : `${done}/${checks.length} checks complete`}</span>
          <button className={boot?.ready ? 'on' : ''} disabled={!boot?.ready && !hardFail} onClick={onEnter}>{boot?.ready ? 'ENTER TERMINAL ⏎' : hardFail ? 'ENTER (DEGRADED)' : 'WAITING…'}</button>
        </div>
      </div>
    </div>
  );
}
