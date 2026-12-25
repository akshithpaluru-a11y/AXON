// STOCKS: the 200-day trend rule on SPY, QQQ and the 30 biggest US stocks, paper-traded on Alpaca
// (server/broker/equity-trend.ts). Every name with its price against its 200-day average, what the rule says after the
// last close, what is held or queued, and each paper trade marked on the chart. Where AXON has no broker keys (the
// public demo) the runner is "watching": the same signals and charts, with no orders and nothing held.
import { useEffect, useMemo, useRef, useState } from 'react';
import { createChart, LineSeries, LineStyle, createSeriesMarkers, CrosshairMode,
  type IChartApi, type ISeriesApi, type ISeriesMarkersPluginApi, type IPriceLine, type SeriesMarker, type Time } from 'lightweight-charts';
import { usePoll } from '../lib/store';
import { usd, pct, cls, ago, num, ok } from '../lib/fmt';

const UP = '#19d68e', DN = '#ff4d61', AVG = '#8e9aa9';
const NAMES: Record<string, string> = {
  SPY: 'S&P 500 ETF', QQQ: 'Nasdaq-100 ETF', NVDA: 'Nvidia', MSFT: 'Microsoft', AAPL: 'Apple', GOOGL: 'Alphabet', AMZN: 'Amazon',
  META: 'Meta', AVGO: 'Broadcom', TSLA: 'Tesla', 'BRK-B': 'Berkshire Hathaway', JPM: 'JPMorgan Chase', WMT: 'Walmart', LLY: 'Eli Lilly',
  ORCL: 'Oracle', V: 'Visa', MA: 'Mastercard', NFLX: 'Netflix', XOM: 'Exxon Mobil', COST: 'Costco', JNJ: 'Johnson & Johnson',
  PLTR: 'Palantir', HD: 'Home Depot', ABBV: 'AbbVie', BAC: 'Bank of America', PG: 'Procter & Gamble', AMD: 'AMD', UNH: 'UnitedHealth',
  KO: 'Coca-Cola', GE: 'GE Aerospace', CVX: 'Chevron', CSCO: 'Cisco',
};
/** Where the slots' unused money is, in a few words. */
const parkSay = (p: any) => (p.pending ? `${p.pending.side === 'buy' ? 'buying' : 'selling'} ${p.pending.qty} ${p.symbol} at the next open`
  : p.value ? `in ${p.symbol}, which follows T-bills${ok(p.rate) ? ` (${p.rate.toFixed(1)}% a year now)` : ''}` : `${usd(p.idle, 0)} not in stocks`);
const RANGES = [['6M', 126], ['1Y', 252], ['2Y', 9999]] as const;
type Pt = { d: string; close: number; avg: number | null };
type Spark = { close: number[]; avg: (number | null)[] };

/** The New York trading day a fill happened on. */
const nyDate = (ms: number) => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const money = (x: number | null | undefined) => (ok(x) ? `${x >= 0 ? '+' : '-'}${usd(Math.abs(x))}` : '—');

/** One plain label for where a name stands: queued, held, or what the rule says. */
function stand(r: any, watch: boolean, paused = false): { label: string; tag: string; group: number; say: string } {
  if (watch && r.want === 'hold') return { label: 'rule: hold', tag: 'held', group: 1,
    say: 'Closed above its 200-day average, so the rule would hold it. This copy has no broker keys and sends no orders.' };
  if (r.pending) return { label: `${r.pending.side} ${r.pending.qty} queued`, tag: r.pending.side === 'buy' ? 'q-buy' : 'q-sell', group: 0,
    say: `${r.pending.side === 'buy' ? 'Buying' : 'Selling'} ${r.pending.qty} share${r.pending.qty === 1 ? '' : 's'} at the next open.` };
  if (r.held) return r.want === 'out'
    ? { label: 'holding', tag: 'warn', group: 0, say: 'Held, but it closed below its 200-day average. It sells at the next open.' }
    : { label: 'holding', tag: 'held', group: 0, say: `Held since ${nyDate(r.held.since)} and still above its 200-day average.` };
  if (r.want === 'hold') return r.tooPricey
    ? { label: 'over slot', tag: 'warn', group: 1, say: `Above its 200-day average, but one share costs more than its ${usd(r.usd, 0)} slot, so it is skipped.` }
    : paused ? { label: 'paused', tag: 'warn', group: 1, say: 'Above its 200-day average, but the kill switch is on, so buys are paused. Sells still run.' }
    : { label: 'above avg', tag: 'warn', group: 1, say: 'Above its 200-day average but not bought. The runner may be resting after a refused order.' };
  if (r.want === 'out') return { label: 'out', tag: 'out', group: 2, say: 'Below its 200-day average. The rule stays out until it closes back above.' };
  return { label: 'no data', tag: 'out', group: 2, say: 'Not enough daily closes yet.' };
}
const GROUPS = ['Holding or queued', 'Above the average, not held', 'Below the average · out'];
const WATCH_GROUPS = ['Holding or queued', 'Above the average · rule holds', 'Below the average · rule is out'];
/** The 200-day average in today's (unadjusted) prices: roughly the close that would flip the rule. */
const flipAt = (s: any) => (s && ok(s.sma) && ok(s.raw) && s.close ? (s.sma * s.raw) / s.close : null);

export function StocksPage() {
  const { data: t, err } = usePoll<any>('/broker/trend', 30_000);
  const { data: sp } = usePoll<any>('/broker/trend/sparks?n=130', 300_000);
  const [pick, setPick] = useState<string | null>(() => localStorage.getItem('axon.stk.sym'));
  const [range, setRange] = useState<string>(() => localStorage.getItem('axon.stk.range') ?? '1Y');

  const rows: any[] = useMemo(() => {
    const xs = (t?.symbols ?? []).map((r: any) => ({ ...r, st: stand(r, t?.state === 'watching', !!t?.buysPaused) }));
    return xs.sort((a: any, b: any) => a.st.group - b.st.group || (b.signal?.gap ?? -9) - (a.signal?.gap ?? -9));
  }, [t]);
  const sym = pick && rows.some((r) => r.symbol === pick) ? pick : rows[0]?.symbol ?? 'SPY';
  const r = rows.find((x) => x.symbol === sym);
  const { data: ch } = usePoll<any>(t ? `/broker/trend/chart?symbol=${encodeURIComponent(sym)}` : null, 300_000, [sym]);
  const trades: any[] = (t?.trades ?? []).filter((x: any) => x.symbol === sym);
  const choose = (s: string) => { setPick(s); localStorage.setItem('axon.stk.sym', s); };

  if (err && !t) return <div className="empty">Could not reach the stock runner: {err}</div>;
  if (!t) return <div className="empty">loading…</div>;
  if (t.state === 'off' || t.state === 'no_keys') return (
    <div className="blocked-page"><div className="blocked-box">
      <h2>STOCKS · paper trading is off here</h2>
      <div className="dim" style={{ marginBottom: 10 }}>{t.reason}</div>
      <div>The stock runner trades only on an Alpaca paper account, and only where its keys are set. The public demo has none, so nothing is shown rather than made up.</div>
    </div></div>
  );

  const watch = t.state === 'watching';
  const T = t.totals ?? {};
  const queued = rows.filter((x) => x.pending).length;
  const lastDate = rows.map((x) => x.signal?.date).filter(Boolean).sort().pop();

  return (
    <div className="stk">
      <div className="panel stk-head">
        <div className="ph">
          <span className="ttl nowrap">Stocks · 200-day trend</span>
          <div className="sp">
            <span className="dim2 ell">hold while the daily close is above the 200-day average, sell when it closes below · fills at the next open</span>
            <span className="b paper">{watch ? 'SIGNALS ONLY' : 'PAPER'}</span>
            {t.buysPaused && <span className="b error" title={t.reason}>BUYS PAUSED</span>}
            <span className={`b ${t.state === 'ready' || watch ? 'live' : t.state === 'error' ? 'error' : 'connecting'}`} title={t.reason}>{t.state}</span>
          </div>
        </div>
        <div className="stk-kpis">
          <Kpi k="Rule says hold" v={<>{T.ruleSaysHold ?? '—'}<span className="dim2"> / {T.slots ?? '—'}</span></>} s="closed above their 200-day average" />
          {watch ? <Kpi k="Orders" v="none" s="this copy has no broker keys, so it only shows the signals" /> : <>
            <Kpi k="Holding" v={T.holding ?? '—'} s={`${usd(T.invested, 0)} in shares${queued ? ` · ${queued} order${queued === 1 ? '' : 's'} queued` : ''}`} />
            <Kpi k="Paper P&L" v={<span className={cls((T.realized ?? 0) + (T.unrealized ?? 0))}>{money((T.realized ?? 0) + (T.unrealized ?? 0))}</span>} s={`${pct(T.ruleReturn)} of ${usd(T.slotUsd, 0)} in slots`} />
            {t.park && <Kpi k="Idle money" v={t.park.value ? usd(t.park.value, 0) : 'cash'} s={parkSay(t.park)} />}
            <Kpi k="Just holding all" v={<span className={cls(T.holdOnly)}>{pct(T.holdOnly)}</span>} s="bought at the first open and held" />
          </>}
          <Kpi k="Last close" v={lastDate ?? '—'} s={`checked ${ago(t.lastCheck)} ago · next after 4:20pm NY`} />
          {t.lastError && <Kpi k="Last error" v={<span className="dn">{ago(t.lastError.ts)} ago</span>} s={t.lastError.msg.slice(0, 80)} />}
        </div>
      </div>

      <div className="panel stk-chart">
        <div className="stk-overlay">
          <div className="stk-big">{sym} <span className="stk-co">{NAMES[sym] ?? ''}</span></div>
          {r?.signal && <div className="dim">
            close <b style={{ color: '#fff' }}>{num(r.signal.raw)}</b> · 200-day avg <b style={{ color: '#fff' }}>{num(r.signal.sma * r.signal.raw / r.signal.close)}</b> ·{' '}
            <span className={cls(r.signal.gap)} style={{ fontWeight: 700 }}>{pct(r.signal.gap, 1)}</span> from it on {r.signal.date}
          </div>}
          {r && <div className="stk-say"><span className={`stk-tag ${r.st.tag}`}>{r.st.label}</span> {r.st.say}</div>}
        </div>
        <div className="stk-range seg">{RANGES.map(([k]) => <button key={k} className={k === range ? 'on' : ''} onClick={() => { setRange(k); localStorage.setItem('axon.stk.range', k); }}>{k}</button>)}</div>
        {ch?.symbol === sym && ch.points?.length ? <StockChart sym={sym} points={ch.points} trades={trades} entry={r?.held?.avg ?? null} bars={RANGES.find(([k]) => k === range)![1]} />
          : <div className="empty">{ch ? 'No daily closes cached yet. They load on the runner\'s first check after AXON starts.' : 'loading…'}</div>}
        <div className="stk-legend dim2"><i style={{ background: UP }} /> above the average <i style={{ background: DN }} /> below <i style={{ background: AVG }} /> 200-day average {!watch && <span>▲ paper buy ▼ paper sell</span>}</div>
      </div>

      <div className="panel stk-detail">
        {r && watch ? <>
          <div className="stk-cells">
            <Cell k="Slot" v={usd(r.usd, 0)} />
            <Cell k="Close" v={num(r.signal?.raw)} s={r.signal?.date} />
            <Cell k="Rule says" v={r.want === 'hold' ? <span className="up">hold</span> : r.want === 'out' ? <span className="dn">out</span> : '—'} />
            <Cell k={r.want === 'hold' ? 'Out below' : 'In above'} v={num(flipAt(r.signal))} s="200-day avg" />
            <Cell k="Gap" v={<span className={cls(r.signal?.gap)}>{pct(r.signal?.gap, 1)}</span>} />
          </div>
          <div className="stk-trades"><span className="dim2">No orders here: this copy of AXON has no broker keys. With Alpaca paper keys it buys and sells these at the next open.</span></div>
        </> : r ? <>
          <div className="stk-cells">
            <Cell k="Slot" v={usd(r.usd, 0)} />
            <Cell k="Holding" v={r.held ? `${r.held.qty} @ ${num(r.held.avg)}` : r.pending ? `${r.pending.qty} queued` : 'none'} />
            <Cell k="Worth now" v={usd(r.value)} />
            <Cell k="Open P&L" v={<span className={cls(r.unrealized)}>{money(r.unrealized)}</span>} />
            <Cell k="Closed P&L" v={<span className={cls(r.realized)}>{money(r.realized)}</span>} />
            <Cell k="Rule since start" v={<span className={cls(r.realized + (r.unrealized ?? 0))}>{pct((r.realized + (r.unrealized ?? 0)) / r.usd)}</span>} />
            <Cell k="Just holding" v={<span className={cls(r.holdOnly?.ret)}>{pct(r.holdOnly?.ret)}</span>} s={r.holdOnly ? `since ${r.holdOnly.since}` : undefined} />
          </div>
          <div className="stk-trades">
            {trades.length ? trades.map((x, i) => (
              <span key={i} className="stk-trade">
                <span className={`b ${x.side}`}>{x.side}</span> {x.qty} @ {num(x.price)} <span className="dim2">{nyDate(x.ts)}</span>
                {x.pnl != null && <b className={cls(x.pnl)}> {money(x.pnl)}</b>}
              </span>
            )) : <span className="dim2">No paper trades on {sym} yet.</span>}
          </div>
        </> : <div className="empty">pick a stock</div>}
        <div className="note" style={{ padding: '4px 10px 6px' }}>Paper money only, not advice. In the replay (scripts/stock-test.ts) this rule never beat just holding: on SPY since 2000 it made 6.2%/yr against 8.0%, with a worst drop of −24% against −55%. On the 30 biggest stocks of 2009 it made 11.6%/yr from 2010 against 13.0% for holding all 30. Prices here are before dividends.</div>
      </div>

      <div className="panel stk-list">
        <div className="ph"><span className="ttl">{rows.length} names</span><div className="sp"><span className="dim2">price · 200-day avg · last 6 months</span></div></div>
        <div className="pb">
          {GROUPS.map((g, gi) => {
            const xs = rows.filter((x) => x.st.group === gi);
            if (!xs.length) return null;
            return (
              <div key={g}>
                <div className="stk-group">{watch ? WATCH_GROUPS[gi] : g} <span>{xs.length}</span></div>
                {xs.map((x) => (
                  <div key={x.symbol} className={`stk-row ${x.symbol === sym ? 'on' : ''}`} onClick={() => choose(x.symbol)}>
                    <div className="ell"><div className="stk-sym">{x.symbol}</div><div className="stk-name ell">{NAMES[x.symbol] ?? ''}</div></div>
                    <Mini s={sp?.series?.[x.symbol]} />
                    <div className="r">
                      <div className={cls(x.signal?.gap)} style={{ fontWeight: 700 }}>{pct(x.signal?.gap, 1)}</div>
                      <span className={`stk-tag ${x.st.tag}`}>{x.st.label}</span>
                    </div>
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function Kpi({ k, v, s }: { k: string; v: React.ReactNode; s?: string }) {
  return <div className="stk-kpi"><div className="k-lbl">{k}</div><div className="v">{v}</div>{s && <div className="s ell" title={s}>{s}</div>}</div>;
}
function Cell({ k, v, s }: { k: string; v: React.ReactNode; s?: string }) {
  return <div className="stk-cell"><div className="k-lbl">{k}</div><div className="v">{v}</div>{s && <div className="dim2" style={{ fontSize: 10 }}>{s}</div>}</div>;
}

/** Price (green above the average, red below) and the 200-day average over the last ~6 months. */
function Mini({ s, w = 108, h = 30 }: { s?: Spark; w?: number; h?: number }) {
  if (!s || s.close.length < 2) return <svg width={w} height={h} />;
  const vals = [...s.close, ...s.avg.filter((x): x is number => x != null)];
  const lo = Math.min(...vals), hi = Math.max(...vals), span = hi - lo || 1, n = s.close.length;
  const X = (i: number) => (i / (n - 1)) * (w - 4) + 2, Y = (v: number) => h - 3 - ((v - lo) / span) * (h - 6);
  const path = (xs: (number | null)[]) => xs.map((v, i) => (v == null ? '' : `${i && xs[i - 1] != null ? 'L' : 'M'}${X(i).toFixed(1)},${Y(v).toFixed(1)}`)).join('');
  const last = s.close[n - 1], la = s.avg[n - 1], c = la == null ? AVG : last > la ? UP : DN;
  return (
    <svg width={w} height={h} style={{ display: 'block' }}>
      <path d={path(s.avg)} fill="none" stroke={AVG} strokeWidth="1" strokeOpacity=".7" strokeDasharray="2 2" />
      <path d={path(s.close)} fill="none" stroke={c} strokeWidth="1.4" />
      <circle cx={X(n - 1)} cy={Y(last)} r="1.8" fill={c} />
    </svg>
  );
}

/** Daily closes coloured by which side of the 200-day average they were on, the average itself, and the paper trades. */
function StockChart({ sym, points, trades, entry, bars }: { sym: string; points: Pt[]; trades: any[]; entry: number | null; bars: number }) {
  const box = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const price = useRef<ISeriesApi<'Line'> | null>(null);
  const avg = useRef<ISeriesApi<'Line'> | null>(null);
  const marks = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const entryLine = useRef<IPriceLine | null>(null);

  useEffect(() => {
    const c = createChart(box.current!, {
      autoSize: true,
      layout: { background: { color: '#020304' }, textColor: '#8e9aa9', attributionLogo: false, fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 10 },
      grid: { vertLines: { color: '#0b0d10' }, horzLines: { color: '#0f1216' } },
      crosshair: { mode: CrosshairMode.Normal, vertLine: { color: '#8e9aa955', labelBackgroundColor: '#263040' }, horzLine: { color: '#8e9aa955', labelBackgroundColor: '#263040' } },
      rightPriceScale: { borderColor: '#151a21', scaleMargins: { top: 0.3, bottom: 0.1 } },
      timeScale: { borderColor: '#151a21', rightOffset: 4 },
    });
    chart.current = c;
    avg.current = c.addSeries(LineSeries, { color: AVG, lineWidth: 1, lineStyle: LineStyle.Dashed, priceLineVisible: false, crosshairMarkerVisible: false });
    price.current = c.addSeries(LineSeries, { lineWidth: 2, priceLineColor: '#566272', priceLineStyle: LineStyle.Dotted });
    marks.current = createSeriesMarkers(price.current, []);
    return () => { c.remove(); chart.current = null; };
  }, []);

  // the data, refreshed by the poll without moving the view
  useEffect(() => {
    if (!points.length) return;
    price.current?.setData(points.map((x) => ({ time: x.d as Time, value: x.close, color: x.avg == null ? AVG : x.close > x.avg ? UP : DN })));
    avg.current?.setData(points.filter((x) => x.avg != null).map((x) => ({ time: x.d as Time, value: x.avg! })));
  }, [points]);

  // the paper trades and, while held, the entry price
  const tradeKey = JSON.stringify(trades.map((x) => [x.ts, x.side, x.qty, x.price, x.pnl]));
  useEffect(() => {
    const p = price.current;
    if (!p || !points.length) return;
    // a fill lands on the day it happened, or on the last bar if that day has not closed yet
    const at = (ms: number) => { const d = nyDate(ms); return (points.find((x) => x.d >= d) ?? points[points.length - 1]).d as Time; };
    const mk: SeriesMarker<Time>[] = trades.map((x) => x.side === 'buy'
      ? { time: at(x.ts), position: 'belowBar', shape: 'arrowUp', color: UP, text: `BUY ${x.qty} @ ${num(x.price)}`, size: 1.3 }
      : { time: at(x.ts), position: 'aboveBar', shape: 'arrowDown', color: (x.pnl ?? 0) >= 0 ? UP : DN, text: `SELL ${x.qty} ${money(x.pnl)}`, size: 1.3 });
    marks.current?.setMarkers(mk.sort((a, b) => String(a.time).localeCompare(String(b.time))));
    if (entryLine.current) { p.removePriceLine(entryLine.current); entryLine.current = null; }
    if (entry) entryLine.current = p.createPriceLine({ price: entry, color: '#e9eef3', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: 'paper entry' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tradeKey, entry, points]);

  // the window: only when the stock or the range changes, so a poll never undoes a scroll
  const hasData = points.length > 0;
  useEffect(() => {
    if (!hasData) return;
    const n = points.length;
    chart.current?.timeScale().setVisibleLogicalRange({ from: Math.max(0, n - bars), to: n + 3 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sym, bars, hasData]);

  return <div ref={box} style={{ position: 'absolute', inset: 0 }} />;
}
