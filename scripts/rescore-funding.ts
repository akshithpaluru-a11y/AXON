// Re-price funding on closed trades with Kraken's published hourly rates.
//
//   bun run scripts/rescore-funding.ts            dry run: prints old vs new funding per trade, and the totals
//   bun run scripts/rescore-funding.ts --apply    also rewrites funding, ret_fut and r_mult_fut on shadow trades
//
// Until funding_rates existed, funding for any hour from before the server's last restart was priced at the rate in
// force when the trade closed (the in-memory samples only reach back to the restart). This recomputes it from the
// real hourly rates for (a) closed paper positions opened since 2026-12-01 that were charged funding and (b) closed
// shadow trades that have a funding value.
//
// Uses the database the server uses (AXON_DB, else data/axon.db). Even the dry run writes to it: opening it applies
// any pending migration (with the usual backup), and missing hourly rates are fetched from Kraken Futures' public
// API and saved in funding_rates. --apply changes shadow trades only. The server never rewrites a closed shadow, so
// that is safe while it runs. Paper positions are only printed: their funding is already in the paper account's cash
// and realized total, which the running server keeps in memory and rewrites on every fill, and in the equity history,
// so fixing the position rows alone would make them disagree with the account.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from '../server/core/db';
import { perpFor } from '../server/core/registry';
import { fundingHistory, loadFundingHistory } from '../server/adapters/krakenfut';
import { fundingSum } from '../server/trading/shadow';

const APPLY = process.argv.includes('--apply');
const SINCE = Date.UTC(2026, 11, 1);
const H = 3_600_000;
const DB = process.env.AXON_DB ?? join(import.meta.dir, '..', 'data', 'axon.db');
if (!existsSync(DB)) { console.error(`No database at ${DB}`); process.exit(1); }
// opening an older database would migrate it from here, while the server may hold it, and the pre-migration backup
// copied under a live writer can be torn. Let the server migrate it on its next restart first.
{
  const { Database } = await import('bun:sqlite');
  const ro = new Database(DB, { readonly: true });
  const v = (ro.query('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number | null } | null)?.v ?? 0;
  ro.close();
  if (v < 7) { console.error(`This database is at schema ${v}. Restart AXON on the new code first so it adds the funding table, then run this again.`); process.exit(1); }
}
const { db } = openDb(DB);

const day = (t: number) => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
const usd = (x: number) => `${x < 0 ? '-' : '+'}$${Math.abs(x).toFixed(2)}`;
const pct = (x: number) => `${x < 0 ? '-' : '+'}${Math.abs(x * 100).toFixed(4)}%`;
const sgn = (side: string) => (side === 'short' ? -1 : 1);

interface Pos { id: string; asset: string; side: string; qty: number; entry_price: number; opened_at: number; closed_at: number; realized_pnl: number; meta: string | null }
interface Fill { ts: number; qty: number }
interface Sh { id: string; strategy_id: string; asset: string; direction: string; entry_t: number; exit_t: number; entry: number; stop: number; ret_fut: number; r_mult_fut: number | null; funding: number }

const positions = db.query("SELECT id, asset, side, qty, entry_price, opened_at, closed_at, realized_pnl, meta FROM positions WHERE status='closed' AND mode='paper' AND opened_at>=? ORDER BY opened_at").all(SINCE) as Pos[];
const exitFills = db.query("SELECT f.ts, f.qty FROM fills f JOIN orders o ON o.id=f.order_id WHERE o.position_id=? AND o.intent='exit' ORDER BY f.ts");
const entryQty = db.query("SELECT SUM(f.qty) AS q FROM fills f JOIN orders o ON o.id=f.order_id WHERE o.position_id=? AND o.intent='entry'");
const shadows = db.query("SELECT id, strategy_id, asset, direction, entry_t, exit_t, entry, stop, ret_fut, r_mult_fut, funding FROM shadow_trades WHERE status='closed' AND funding IS NOT NULL AND ret_fut IS NOT NULL AND entry_t IS NOT NULL AND exit_t IS NOT NULL ORDER BY exit_t").all() as Sh[];

// Positions without a funding entry were costed as spot (borrow fee) or never crossed an hour: nothing to re-price.
const charged = positions.filter((p) => perpFor(p.asset) && JSON.parse(p.meta ?? '{}')?.funding !== undefined);
const fillsOf = new Map(charged.map((p) => [p.id, exitFills.all(p.id) as Fill[]]));

// 1. Make sure every hour these trades span is stored; fetch the perps that have gaps.
const span = new Map<string, { first: number; last: number }>();
const want = (asset: string, from: number, to: number) => {
  const sym = perpFor(asset)?.native;
  const first = Math.floor(from / H) * H + H, last = Math.floor(to / H) * H;
  if (!sym || first > last) return;
  const s = span.get(sym);
  span.set(sym, s ? { first: Math.min(s.first, first), last: Math.max(s.last, last) } : { first, last });
};
for (const p of charged) for (const f of fillsOf.get(p.id)!) want(p.asset, p.opened_at, f.ts);
for (const s of shadows) want(s.asset, s.entry_t, s.exit_t);
const countStored = db.query('SELECT COUNT(*) AS n FROM funding_rates WHERE symbol=? AND t>=? AND t<=?');
const gaps = [...span].filter(([sym, s]) => (countStored.get(sym, s.first, s.last) as { n: number }).n < (s.last - s.first) / H + 1);
if (gaps.length) {
  console.log(`Fetching hourly funding from Kraken Futures for ${gaps.length} perps with missing hours...`);
  const hours = new Map(gaps.map(([sym, s]) => [sym, Math.ceil((Date.now() - s.first) / H) + 2]));
  const r = await loadFundingHistory({ symbols: gaps.map(([sym]) => sym), gapMs: 1000, fetcher: (sym) => fundingHistory(sym, hours.get(sym)) });
  console.log(`Saved ${r.stored} hourly rates${r.failed.length ? `; ${r.failed.length} perps failed` : ''}.`);
}

// 2. Paper positions: funding as applyExitFill books it, rate x entry notional on the quantity each exit fill closed.
console.log(`\nPaper positions (closed, opened since ${day(SINCE).slice(0, 10)}, charged funding): ${charged.length}`);
let pOld = 0, pNew = 0, pSkipped = 0;
for (const p of charged) {
  const old = JSON.parse(p.meta ?? '{}').funding as number;
  let left = (entryQty.get(p.id) as { q: number | null }).q ?? p.qty, next = 0, known = true;
  const fills = fillsOf.get(p.id)!;
  for (const f of fills) {
    const q = Math.min(f.qty, left);
    left -= f.qty;
    const fs = fundingSum(p.asset, p.opened_at, f.ts);
    known &&= fs.known;
    next += sgn(p.side) * fs.sum * p.entry_price * q;
  }
  const line = `  ${p.id} ${p.asset.padEnd(9)} ${p.side.padEnd(5)} ${day(p.opened_at)} to ${day(p.closed_at)}  funding ${usd(old)} -> `;
  if (!known || !fills.length) { pSkipped++; console.log(`${line}unknown (${fills.length ? 'some hours have no published rate' : 'no exit fills found'}), left out of the totals`); continue; }
  pOld += old; pNew += next;
  console.log(`${line}${usd(next)}  realized ${usd(p.realized_pnl)} -> ${usd(p.realized_pnl - (next - old))}`);
}
console.log(`  Total funding ${usd(pOld)} -> ${usd(pNew)}; realized P&L would change by ${usd(-(pNew - pOld))}${pSkipped ? ` (${pSkipped} left out)` : ''}.`);
console.log('  Not changed, even with --apply: the account cash, realized total and equity history already include the old funding.');

// 3. Shadow trades. futuresReturn subtracts direction x funding from the return, so the new return differs from the
// stored one by exactly the funding change; the fees stay as they were scored. r_mult_fut = ret_fut / initial risk.
console.log(`\nShadow trades (closed, with a funding value): ${shadows.length}`);
const upd = db.query('UPDATE shadow_trades SET funding=?, ret_fut=?, r_mult_fut=? WHERE id=?');
const changes: { s: Sh; funding: number; ret: number; r: number | null }[] = [];
const byStrategy = new Map<string, { n: number; old: number; next: number }>();
let sOld = 0, sNew = 0, sUnknown = 0, same = 0;
for (const s of shadows) {
  const fs = fundingSum(s.asset, s.entry_t, s.exit_t);
  if (!fs.known) { sUnknown++; continue; }
  const ret = s.ret_fut - sgn(s.direction) * (fs.sum - s.funding);
  const risk = Math.abs(s.entry - s.stop) / s.entry;
  const st = byStrategy.get(s.strategy_id) ?? { n: 0, old: 0, next: 0 };
  st.n++; st.old += s.ret_fut; st.next += ret;
  byStrategy.set(s.strategy_id, st);
  sOld += s.funding; sNew += fs.sum;
  if (Math.abs(fs.sum - s.funding) < 1e-12) { same++; continue; }
  changes.push({ s, funding: fs.sum, ret, r: risk > 0 ? ret / risk : null });
  console.log(`  ${s.id} ${s.strategy_id.padEnd(26)} ${s.asset.padEnd(9)} ${s.direction.padEnd(5)} ${day(s.entry_t)} to ${day(s.exit_t)}  funding ${pct(s.funding)} -> ${pct(fs.sum)}  ret_fut ${pct(s.ret_fut)} -> ${pct(ret)}`);
}
console.log(`  ${changes.length} change, ${same} already right, ${sUnknown} left alone (some hours have no published rate).`);
console.log(`  Total funding ${pct(sOld)} -> ${pct(sNew)} (sum of per-trade rates, rechecked trades only).`);
console.log('  By strategy (rechecked trades, average ret_fut):');
for (const [id, st] of [...byStrategy].sort((a, b) => b[1].n - a[1].n)) {
  console.log(`    ${id.padEnd(28)} ${String(st.n).padStart(5)} trades  ${pct(st.old / st.n)} -> ${pct(st.next / st.n)}  (sum ${pct(st.old)} -> ${pct(st.next)})`);
}

if (APPLY) {
  db.transaction(() => { for (const c of changes) upd.run(c.funding, c.ret, c.r, c.s.id); })();
  console.log(`\nApplied: ${changes.length} shadow trades updated. Paper positions unchanged.`);
} else {
  console.log('\nDry run: nothing changed except saved hourly rates. Run with --apply to update the shadow trades.');
}
