// COPY: the stock runner in one plain table (server/broker/equity-trend.ts, same data as STOCKS). For each name: what
// the paper bot is doing, the price its 200-day line sits at (the level where the rule flips), what it paid, and the
// share of its own paper money the slot gets. It describes what a simple rule is doing on paper; it is not advice.
import { useMemo } from 'react';
import { usePoll } from '../lib/store';
import { usd, pct, cls, ago, num, ok } from '../lib/fmt';

const NAMES: Record<string, string> = {
  SPY: 'S&P 500 ETF', QQQ: 'Nasdaq-100 ETF', NVDA: 'Nvidia', MSFT: 'Microsoft', AAPL: 'Apple', GOOGL: 'Alphabet', AMZN: 'Amazon',
  META: 'Meta', AVGO: 'Broadcom', TSLA: 'Tesla', 'BRK-B': 'Berkshire Hathaway', JPM: 'JPMorgan Chase', WMT: 'Walmart', LLY: 'Eli Lilly',
  ORCL: 'Oracle', V: 'Visa', MA: 'Mastercard', NFLX: 'Netflix', XOM: 'Exxon Mobil', COST: 'Costco', JNJ: 'Johnson & Johnson',
  PLTR: 'Palantir', HD: 'Home Depot', ABBV: 'AbbVie', BAC: 'Bank of America', PG: 'Procter & Gamble', AMD: 'AMD', UNH: 'UnitedHealth',
  KO: 'Coca-Cola', GE: 'GE Aerospace', CVX: 'Chevron', CSCO: 'Cisco',
};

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
          <span className="ttl nowrap">Copy · what the stock bot is doing</span>
          <div className="sp">
            <span className="b paper">PAPER</span>
            <span className={`b ${t.state === 'ready' ? 'live' : t.state === 'error' ? 'error' : 'connecting'}`} title={t.reason}>{t.state}</span>
          </div>
        </div>
        <div className="copy-how">
          The bot buys a stock after a day <b>closes above</b> its 200-day average and sells after a day <b>closes below</b> it.
          It places those orders at the <b>next market open</b>, at whatever the open price is, and never uses price targets or stops.
          It checks after each close (about 4:20pm New York). Last close it used: <b>{lastDate ?? '—'}</b>, checked {ago(t.lastCheck)} ago.
        </div>
        <div className="copy-next">
          <Next k="Buying at the next open" xs={buys} tag="q-buy" none="no buys" />
          <Next k="Selling at the next open" xs={sells} tag="q-sell" none="no sells" />
          <Next k="Holding" xs={held} tag="held" none="nothing yet" />
        </div>
      </div>

      <div className="panel copy-table">
        <div className="pb">
          <table className="t">
            <thead><tr>
              <th>Stock</th><th>Bot</th>
              <th className="r">Last close</th>
              <th className="r" title="The 200-day average in today's prices. A close on the other side of it flips the rule. It moves a little every day.">200-day line</th>
              <th className="r">From line</th>
              <th title="Where a daily close would make the bot sell (if it is in) or buy (if it is out)">On a daily close</th>
              <th className="r">Bot paid</th>
              <th className="r">Bot P&amp;L</th>
              <th className="r" title={`Share of the bot's ${usd(total, 0)} of paper stock money that this name's slot gets. Slots below their line sit in cash.`}>Bot's split</th>
            </tr></thead>
            <tbody>
              {rows.map((r) => {
                const s = r.signal, f = lastFill(r.symbol);
                const inNow = r.held || r.want === 'hold';
                return (
                  <tr key={r.symbol}>
                    <td><b className="amb">{r.symbol}</b> <span className="dim2 ell copy-co">{NAMES[r.symbol] ?? ''}</span></td>
                    <td><span className={`stk-tag ${r.d.tag}`}>{r.d.label}</span>{r.pending ? <span className="dim2"> {r.pending.qty} sh</span> : null}</td>
                    <td className="r">{num(s?.raw)}</td>
                    <td className="r" style={{ color: '#fff' }}>{num(r.flip)}</td>
                    <td className={`r ${cls(s?.gap)}`} style={{ fontWeight: 700 }}>{pct(s?.gap, 1)}</td>
                    <td className="dim">{r.flip == null ? '—' : inNow ? <>sell below <b className="dn">{num(r.flip)}</b></> : <>buy above <b className="up">{num(r.flip)}</b></>}</td>
                    <td className="r">{r.held ? `${r.held.qty} @ ${num(r.held.avg)}` : f ? <span className="dim2">{f.side} @ {num(f.price)}</span> : <span className="dim2">—</span>}</td>
                    <td className={`r ${cls((r.realized ?? 0) + (r.unrealized ?? 0))}`}>{r.held || r.realized ? money((r.realized ?? 0) + (r.unrealized ?? 0)) : <span className="dim2">—</span>}</td>
                    <td className="r">{total ? pct(r.usd / total, 1, false) : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="note copy-note">
          Paper money only. This shows what a simple rule is doing, not advice on what you should buy or how much. In the replay
          (scripts/stock-test.ts) it never beat just holding: on SPY since 2000 it made 6.2%/yr against 8.0%, though its worst
          drop was −24% against −55%. Prices are before dividends, and a copy fills at a different price than the paper bot.
        </div>
      </div>
    </div>
  );
}

const money = (x: number) => `${x >= 0 ? '+' : '-'}${usd(Math.abs(x))}`;

function Next({ k, xs, tag, none }: { k: string; xs: any[]; tag: string; none: string }) {
  return (
    <div className="copy-box">
      <div className="k-lbl">{k} <span className="dim2">{xs.length || ''}</span></div>
      <div className="copy-syms">{xs.length ? xs.map((r) => <span key={r.symbol} className={`stk-tag ${tag}`}>{r.symbol}</span>) : <span className="dim2">{none}</span>}</div>
    </div>
  );
}
