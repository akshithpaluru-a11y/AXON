// Price alerts, evaluated server-side on every live ticker (they fire even when the UI is closed).
import { getDb } from '../core/db';
import { now, uid } from '../core/util';
import { instrumentById } from '../core/registry';
import { hub } from './hub';

export interface Alert { id: string; instrument: string; cond: 'above' | 'below'; price: number; created_at: number; triggered_at: number | null; status: 'active' | 'triggered' | 'cancelled'; note: string | null; trigger_price: number | null }

let active: Alert[] = [];
const reload = () => { active = getDb().query(`SELECT * FROM alerts WHERE status='active'`).all() as Alert[]; };

export function listAlerts() { return getDb().query('SELECT * FROM alerts ORDER BY created_at DESC LIMIT 200').all() as Alert[]; }

export function createAlert(instrument: string, cond: string, price: number, note?: string) {
  if (!instrumentById.has(instrument)) throw new Error('unknown instrument');
  if (cond !== 'above' && cond !== 'below') throw new Error('cond must be above|below');
  if (!(price > 0)) throw new Error('price must be > 0');
  const id = uid('al');
  getDb().query('INSERT INTO alerts (id, instrument, cond, price, created_at, status, note) VALUES (?,?,?,?,?,?,?)').run(id, instrument, cond, price, now(), 'active', note?.slice(0, 200) ?? null);
  reload();
  return id;
}

export function cancelAlert(id: string) { getDb().query(`UPDATE alerts SET status='cancelled' WHERE id=?`).run(id); reload(); }

export function startAlerts() {
  reload();
  hub.bus.on('ticker', (tk) => {
    if (!tk.last || !active.length) return;
    let fired = false;
    for (const a of active) {
      if (a.instrument !== tk.instrumentId) continue;
      if ((a.cond === 'above' && tk.last >= a.price) || (a.cond === 'below' && tk.last <= a.price)) {
        getDb().query(`UPDATE alerts SET status='triggered', triggered_at=?, trigger_price=? WHERE id=? AND status='active'`).run(now(), tk.last, a.id);
        fired = true;
        const inst = instrumentById.get(a.instrument)!;
        hub.pushIntel({ type: 'alert', severity: 'warn', title: `ALERT ${inst.native} ${a.cond} ${a.price} — last ${tk.last}`, body: a.note ?? undefined, assets: [inst.asset], source: 'user alert', kind: 'observed', meta: { alertId: a.id } });
      }
    }
    if (fired) reload();
  });
}
