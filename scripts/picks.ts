// "What is the bot in right now?" in plain text, from the running bot (/api/bot/picks). It reports the paper bot's own
// trades: nothing here is advice, and nothing here places an order.
//   bun scripts/picks.ts          everything
//   bun scripts/picks.ts 3        only the first 3 stocks
import type { picksList } from '../server/trading/picks';

const n = Number(process.argv[2]) || Infinity;
const base = process.env.AXON_URL ?? `http://127.0.0.1:${process.env.AXON_PORT ?? 7340}`;
const r = await fetch(`${base}/api/bot/picks`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
if (!r?.ok) { console.error(r ? `The bot answered ${r.status}.` : `The bot is not answering at ${base}. Is it running?`); process.exit(1); }
const d = (await r.json()) as ReturnType<typeof picksList>;

const usd = (x: number | null) => (x === null ? '-' : `$${x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: Math.abs(x) < 1 ? 6 : 2 })}`);
const signed = (x: number | null) => (x === null ? '-' : `${x < 0 ? '-' : '+'}$${Math.abs(x).toFixed(2)}`);
const pct = (x: number | null) => (x === null ? '-' : `${x < 0 ? '' : '+'}${(x * 100).toFixed(1)}%`);
const day = (t: number | null) => (t === null ? '-' : new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }));
const time = (t: number) => new Date(t).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
function table(head: string[], rows: string[][]) {
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((x) => x[i].length)));
  for (const x of [head, ...rows]) console.log(`  ${x.map((c, i) => c.padEnd(w[i])).join('  ').trimEnd()}`);
}

console.log(`The paper bot's trades, ${time(d.asOf)}\n`);
const stocks = d.stocks.slice(0, n), dates = [...new Set(d.stocks.map((s) => s.lastDate))].filter(Boolean).join(', ');
console.log(`STOCKS: ${stocks.length < d.stocks.length ? `first ${stocks.length} of ${d.stocks.length}` : d.stocks.length} (runner ${d.stockState}${d.buysPaused ? ', buys paused' : ''}; prices are the ${dates || '-'} close)`);
if (stocks.length) table(['', 'Doing', 'Bot paid', 'On', 'Last close', 'Sells under', 'Week ago', 'Room', 'Result'],
  stocks.map((s) => [s.symbol, s.doing, usd(s.entry), day(s.since), usd(s.last), usd(s.line), usd(s.lineWeekAgo), pct(s.room), `${signed(s.pnl)} (${pct(s.pnlPct)})`]));
else console.log('  none');
const blank = d.stocks.filter((s) => s.last === null).length;
if (blank) console.log(`  Prices for ${blank} of ${d.stocks.length} are still loading (normal for a minute after a restart), so the order is not final yet. Run it again shortly.`);
console.log(`  "Sells under" is the 200-day average. A daily close under it sells at the next open, at whatever the price is then.
  That is the only exit: the rule has no take-profit, no fixed stop-loss and no limit orders.
  The order is by room above that line, not by what should do best: the 3 strongest did not beat 3 random ones in testing.`);

if (d.parked) console.log(`  Money not in stocks: ${d.parked.qty ? `${usd(d.parked.value)} in ${d.parked.symbol} (${d.parked.qty} at ${usd(d.parked.entry)}, ${signed(d.parked.pnl)})` : 'none yet'}${d.parked.pending ? `, ${d.parked.pending.side}ing ${d.parked.pending.qty} ${d.parked.symbol} at the next open` : ''}.
  ${d.parked.symbol} follows T-bills${d.parked.rate === null ? '' : ` (${d.parked.rate.toFixed(1)}% a year now)`}: it is where the cash waits, not a pick.`);

console.log(`\nCOINS: ${d.coins.length} open, ${d.waiting.length} limit order${d.waiting.length === 1 ? '' : 's'} waiting to get in`);
if (d.coins.length) table(['', 'Side', 'Got in at', 'On', 'Now', 'Stop-loss', 'Started at', 'Take-profit', 'Result', 'If stopped out'],
  d.coins.map((c) => [c.coin, `${c.side}${c.manual ? ' (yours)' : ''}`, usd(c.entry), day(c.since), usd(c.now), usd(c.stop), c.stop === c.stopStart ? 'same' : usd(c.stopStart), `${usd(c.target)}${c.targetResting ? ' limit' : ''}`, `${signed(c.pnl)} (${pct(c.pnlPct)})`, signed(c.locked)]));
if (d.waiting.length) table(['', 'Side', 'Limit', 'Now', 'Stop-loss', 'Take-profit', 'Gives up'],
  d.waiting.map((w) => [w.coin, w.side, usd(w.limit), usd(w.now), usd(w.stop), usd(w.target), w.expiresAt ? time(w.expiresAt) : '-']));
console.log('\nPractice money. In testing since 2000 the stock rule made less than just holding SPY (6.3% a year against 8.1%), with a smaller worst drop.');
