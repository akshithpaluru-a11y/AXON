// COPY: the stock runner in one plain table (server/broker/equity-trend.ts, same data as STOCKS). For each name: what
// the paper bot is doing, the close that would flip the rule (its 200-day line in today's prices) and how far away
// that is, and the bot's paper result. Open coin trades sit above it with their entry, stop and target (/bot/picks, the
// same list as scripts/picks.ts). It describes what simple rules are doing on paper; it is not advice.
import { useMemo } from 'react';
import { usePoll } from '../lib/store';
import { usd, pct, cls, ago, num, px, ok } from '../lib/fmt';
import { STOCK_NAMES } from '../../../shared/stock-names';

/** What the bot is doing on one name, in a word, plus the sort order (changes first, then held, then out). */
function doing(r: any): { tag: string; label: string; order: number } {
  if (r.pending) return r.pending.side === 'buy'
    ? { tag: 'q-buy', label: 'buying at open', order: 0 }
    : { tag: 'q-sell', label: 'selling at open', order: 0 };
  if (r.held) return r.want === 'out' ? { tag: 'q-sell', label: 'selling at open', order: 0 } : { tag: 'held', label: 'holding', order: 1 };
  if (r.want === 'hold') return r.tooPricey ? { tag: 'warn', label: 'skipped', order: 2 } : { tag: 'warn', label: 'not bought yet', order: 2 };
  if (r.want === 'out') return { tag: 'out', label: 'out', order: 3 };
  return { tag: 'out', label: 'no data', order: 4 };
}

/** The 200-day average in today's (unadjusted) prices, i.e. the close that would flip the rule. */
const line = (s: any) => (s && ok(s.sma) && ok(s.raw) && ok(s.close) && s.close ? (s.sma * s.raw) / s.close : null);

export function CopyPage() {
  const { data: t, err } = usePoll<any>('/broker/trend', 30_000);
  const { data: list } = usePoll<any>('/bot/picks', 15_000);
  const weekAgo = useMemo(() => new Map<string, number | null>((list?.stocks ?? []).map((x: any) => [x.symbol, x.lineWeekAgo])), [list]);

  const rows: any[] = useMemo(() => {
    const xs = (t?.symbols ?? []).map((r: any) => ({ ...r, d: doing(r), flip: line(r.signal) }));
    return xs.sort((a: any, b: any) => a.d.order - b.d.order || (b.signal?.gap ?? -9) - (a.signal?.gap ?? -9));
  }, [t]);

  if (err && !t) return <div className="empty">Could not reach the stock runner: {err}</div>;
  if (!t) return <div className="empty">loading…</div>;
  if (t.state === 'off' || t.state === 'no_keys' || t.state === 'watching') return (
    <div className="blocked-page"><div className="blocked-box">
      <h2>COPY · the stock bot is off here</h2>
      <div className="dim">{t.reason}</div>
      {t.state === 'watching' && <div style={{ marginTop: 10 }}>This copy has no broker keys, so there is no bot to follow. The STOCKS page still shows what the rule says for each name.</div>}
    </div></div>
  );

  const total = t.totals?.slotUsd ?? rows.reduce((s, r) => s + (r.usd ?? 0), 0);
  const buys = rows.filter((r) => r.d.label === 'buying at open');
  const sells = rows.filter((r) => r.d.label === 'selling at open');
  const held = rows.filter((r) => r.held && r.d.label === 'holding');
  const lastDate = rows.map((r) => r.signal?.date).filter(Boolean).sort().pop();
  const lastFill = (sym: string) => [...(t.trades ?? [])].filter((x: any) => x.symbol === sym).sort((a: any, b: any) => b.ts - a.ts)[0];

  return (
    <div className="copy">
      <div className="panel copy-head">
        <div className="ph">
          <span className="ttl nowrap">Copy · what the paper stock bot is doing</span>
          <div className="sp">
            <span className="b paper">PAPER</span>
            <span className={`b ${t.state === 'ready' ? 'live' : t.state === 'error' ? 'error' : 'connecting'}`} title={t.reason}>{t.state}</span>
          </div>
        </div>
        <ol className="copy-steps">
          <li><b>After every market close</b> (about 4:20pm New York) the bot compares each stock's closing price with its average price over the last 200 trading days.</li>
          <li><b>Closed above the average:</b> it buys at the next open. <b>Closed below:</b> it sells at the next open.</li>
          <li><b>Nothing else:</b> no price targets, no stop-losses. It holds for as long as the closes stay above the line.</li>
        </ol>
        {t.park && (t.park.value || t.park.pending) && <div className="copy-asof">
          Money not in stocks: {t.park.value ? <><b>{usd(t.park.value, 0)}</b> is in {t.park.symbol}</> : <>{t.park.symbol} is being bought at the next open</>}, a fund that
          follows T-bills{ok(t.park.rate) ? <> ({t.park.rate.toFixed(1)}% a year now)</> : null}, so it earns something while it waits.
        </div>}
        <div className="copy-asof">Last close it used: <b>{lastDate ?? '—'}</b> · checked {ago(t.lastCheck)} ago</div>
        <div className="copy-next">
          <Next k="Buying at the next open" xs={buys} tag="q-buy" none="no buys" />
          <Next k="Selling at the next open" xs={sells} tag="q-sell" none="no sells" />
          <div className="copy-box"><div className="k-lbl">Holding</div><div className="copy-syms">{held.length ? `${held.length} stocks, listed below` : <span className="dim2">nothing yet</span>}</div></div>
        </div>
      </div>

      <Coins list={list} />

      <div className="panel copy-table">
        <div className="pb">
          <table className="t">
            <thead><tr>
              <th>Stock</th><th>Doing</th>
              <th className="r" title="What the paper bot paid. You would pay today's price, not this one.">Bot got in at</th>
              <th className="r">Last close</th>
              <th title="The 200-day average in today's prices. A daily close on the other side of it flips the rule. It moves a little every day.">What would change it</th>
              <th className="r" title={`Profit or loss on the bot's paper money in this stock. Each stock gets an equal slot of the bot's ${usd(total, 0)}.`}>Paper result</th>
            </tr></thead>
            <tbody>
              {rows.map((r) => {
                const s = r.signal, f = lastFill(r.symbol);
                const inNow = r.held || r.want === 'hold';
                const away = r.flip != null && ok(s?.raw) && s.raw ? r.flip / s.raw - 1 : null;
                const pnl = (r.realized ?? 0) + (r.unrealized ?? 0);
                return (
                  <tr key={r.symbol}>
                    <td><b className="amb">{r.symbol}</b> <span className="dim2 ell copy-co">{STOCK_NAMES[r.symbol] ?? ''}</span></td>
                    <td><span className={`stk-tag ${r.d.tag}`}>{r.d.label}</span>{r.pending ? <span className="dim2"> {shares(r.pending.qty)}</span> : null}</td>
                    <td className="r copy-res">{r.held ? <>{num(r.held.avg)}<div className="dim2">{day(r.held.since)} · {shares(r.held.qty)}</div></> : <span className="dim2">—</span>}</td>
                    <td className="r" style={{ color: '#fff' }}>{num(s?.raw)}</td>
                    <td className="copy-change">{r.flip == null ? <span className="dim2">no signal yet</span> : inNow
                      ? <>Sells after a close below <b className="dn">{num(r.flip)}</b><div className="dim2 copy-was">{pct(away, 0)} from here{ok(weekAgo.get(r.symbol)) ? `, was ${num(weekAgo.get(r.symbol))} a week ago` : ''}</div></>
                      : <>Buys after a close above <b className="up">{num(r.flip)}</b><div className="dim2 copy-was">{pct(away, 0)} from here</div></>}</td>
                    <td className="r copy-res">
                      {r.held || r.realized ? <b className={cls(pnl)}>{money(pnl)}</b> : <span className="dim2">—</span>}
                      <div className="dim2">{r.held ? pct(r.held.avg && ok(s?.raw) ? s.raw / r.held.avg - 1 : null) : f ? `last ${f.side} @ ${num(f.price)}` : ''}</div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="note copy-note">
          Practice money only. This page shows what one simple rule is doing on a paper account. It is not a recommendation for
          your own money, and a copy fills at different prices than the bot. In a replay since 2000 (scripts/stock-test.ts) the
          rule never beat just holding SPY: 6.2% a year against 8.0%. What it did do is shrink the worst drop from −55% to −24%.
        </div>
      </div>
    </div>
  );
}

const day = (t: number) => new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

/** Open coin trades with the prices they started at and the ones in force now, and limit buys still waiting to fill. */
function Coins({ list }: { list: any }) {
  const open: any[] = list?.coins ?? [], waiting: any[] = list?.waiting ?? [];
  return (
    <div className="panel copy-coins">
      <div className="ph"><span className="ttl nowrap">Coin trades open now</span></div>
      {!open.length && !waiting.length ? <div className="copy-asof" style={{ paddingBottom: 8 }}>{list ? 'None open and no orders waiting.' : 'loading…'}</div> : (
        <table className="t">
          <thead><tr><th>Coin</th><th className="r">Bot got in at</th><th className="r">Now</th>
            <th title="It sells (or buys back a short) if the price reaches this. It only ever moves in the trade's favor.">Stop-loss</th>
            <th title="A resting limit order that closes the trade at this price.">Take-profit</th><th className="r">Paper result</th></tr></thead>
          <tbody>
            {open.map((c) => (
              <tr key={c.id}>
                <td><b className="amb">{c.coin}</b> <span className="dim2">{c.side === 'short' ? 'short' : 'long'}{c.manual ? ' · placed by you' : ''}</span></td>
                <td className="r copy-res">{px(c.entry)}<div className="dim2">{day(c.since)}</div></td>
                <td className="r" style={{ color: '#fff' }}>{px(c.now)}</td>
                <td className="copy-change"><b className={c.locked > 0 ? 'up' : 'dn'}>{px(c.stop)}</b><div className="dim2 copy-was">{c.stop !== c.stopStart ? `moved from ${px(c.stopStart)}` : 'where it started'}</div></td>
                <td className="copy-change"><b className="up">{px(c.target)}</b>{c.targetResting && <div className="dim2 copy-was">limit order waiting</div>}</td>
                <td className="r copy-res"><b className={cls(c.pnl)}>{money(c.pnl)}</b><div className="dim2">{pct(c.pnlPct)}</div></td>
              </tr>
            ))}
            {waiting.map((w) => (
              <tr key={w.id}>
                <td><b className="amb">{w.coin}</b> <span className="dim2">{w.side === 'short' ? 'short' : 'long'}</span></td>
                <td className="r copy-res">{px(w.limit)}<div className="dim2">limit order waiting</div></td>
                <td className="r">{px(w.now)}</td>
                <td className="copy-change"><b className="dn">{px(w.stop)}</b></td><td className="copy-change"><b className="up">{px(w.target)}</b></td><td className="r dim2">—</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

const shares = (n: number) => `${n} share${n === 1 ? '' : 's'}`;
const money = (x: number) => `${x >= 0 ? '+' : '-'}${usd(Math.abs(x))}`;

function Next({ k, xs, tag, none }: { k: string; xs: any[]; tag: string; none: string }) {
  return (
    <div className="copy-box">
      <div className="k-lbl">{k} <span className="dim2">{xs.length || ''}</span></div>
      <div className="copy-syms">{xs.length ? xs.map((r) => <span key={r.symbol} className={`stk-tag ${tag}`}>{r.symbol}</span>) : <span className="dim2">{none}</span>}</div>
    </div>
  );
}
