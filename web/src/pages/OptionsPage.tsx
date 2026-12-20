// SPX: the results of scripts/options-test.ts, the day-trade rules priced as same-day (0DTE) SPY calls and puts with
// real option trade prices from Alpaca. SPY stands in for SPX (same index, SPX is about 10 x SPY). This is a test
// only: nothing on this page or behind it places an option order, and no broker is connected for options.
import { useMemo, useState } from 'react';
import { usePoll } from '../lib/store';
import { pct, cls } from '../lib/fmt';
import { MiniChart, type Series } from '../components/MiniChart';

const RULES: Record<string, { name: string; how: string }> = {
  open_to_close: { name: 'Open to close', how: 'Buys a call at 9:30 every day and sells it at the close.' },
  orb30: { name: 'Opening-range breakout', how: 'After 10:00, the first 5-minute close above the 9:30–10:00 high buys a call (below the low, a put). Out if SPY closes back through the other side of that range, otherwise at the close.' },
  orb30_long: { name: 'Breakout, calls only', how: 'The opening-range breakout, upside only.' },
  momo_last30: { name: 'Morning picks the last 30 min', how: 'If SPY is up from yesterday’s close at 10:00, a call for the last 30 minutes of the day; if it is down, a put.' },
  momo_last30_long: { name: 'Up morning, last 30 min', how: 'The same, only on mornings that are up.' },
  vwap_trend: { name: 'Above the day’s average price', how: 'Holds a call while SPY’s 5-minute closes stay above the session’s volume-weighted average price (from 10:00).' },
  gap_fade: { name: 'Buy the gap down', how: 'When SPY opens 0.5% or more below yesterday’s close, a call from the open to the close.' },
};
type Variant = 'atm' | 'otm2';
const STRIKES: Record<Variant, string> = { atm: 'At the money', otm2: '$2 out of the money' };
const RULE_COLORS = ['#3a8dff', '#2fd4f0', '#a68bff', '#6f8cff', '#e07be0', '#62c7ff', '#b9c3cf'];
const HOLD_COLORS: Record<string, string> = { SPY: '#ffffff', SSO: '#8e9aa9', UPRO: '#566272' };
const HOLD_NAMES: Record<string, string> = { SPY: 'Hold SPY', SSO: 'Hold SSO (2x S&P)', UPRO: 'Hold UPRO (3x S&P)' };

const hhmm = (m: number | null) => m == null ? 'close' : `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
const money = (x: number) => `$${x.toFixed(2)}`;
/** An account that keeps putting a share of itself into losing trades shrinks toward zero without reaching it. */
const acctPct = (x: number, d = 0) => (x <= -0.995 ? '≈ −100%' : pct(x, d));
const cents = (c: number) => c === 0 ? 'free' : c < 0.01 ? `${(c * 100).toFixed(1)}¢` : `${(c * 100).toFixed(0)}¢`;
const nameOf = (r: any) => `${RULES[r.rule]?.name ?? r.rule} (${STRIKES[r.variant as Variant].toLowerCase()})`;

export function OptionsPage() {
  const { data: d, err } = usePoll<any>('/research/options-test', 300_000);
  const [variant, setVariant] = useState<Variant>('atm');
  const [risk, setRisk] = useState<number>(0.1);
  const [costSel, setCost] = useState<number | null>(null);
  const [pick, setPick] = useState<string | null>(null);
  const cost = costSel ?? d?.cost ?? 0.005;

  const view = useMemo(() => {
    if (!d || d.missing) return null;
    const years: string[] = Object.keys(d.hold.SPY.byYear);
    const spy = d.hold.SPY;
    const at = (r: any, c: number) => r.byCost[String(c)];
    // "beats holding": a higher yearly rate than SPY over the test and a better result in every calendar year
    const beatsAt = (c: number) => d.rows.filter((r: any) => d.fractions.some((f: number) =>
      at(r, c).acct[f].cagr > spy.cagr && years.every((y) => at(r, c).byYear[y].acct[f] > spy.byYear[y])));
    const beats = beatsAt(cost), beatsFree = beatsAt(0);
    const positive = d.rows.filter((r: any) => at(r, cost).avg > 0);
    const robust = d.rows.filter((r: any) => at(r, cost).avgNoTop5 > 0);
    const best = [...d.rows].sort((a: any, b: any) => at(b, cost).avg - at(a, cost).avg)[0];
    const rows = d.rows.filter((r: any) => r.variant === variant);
    const t = (i: number) => Date.parse(d.dates[i]);   // MiniChart takes milliseconds
    const line = (key: string) => (d.curves[key] ?? []).map((v: number, j: number) => ({ t: t(j), v: v - 1 }));
    const series: Series[] = [
      ...rows.map((r: any, i: number) => ({ name: RULES[r.rule]?.name ?? r.rule, color: RULE_COLORS[i % RULE_COLORS.length], data: line(`${r.id}@${risk}@${cost}`) })),
      ...Object.keys(HOLD_COLORS).map((k) => ({ name: HOLD_NAMES[k], color: HOLD_COLORS[k], data: line(`hold:${k}`) })),
    ];
    const legend = [
      ...rows.map((r: any, i: number) => ({ name: RULES[r.rule]?.name ?? r.rule, color: RULE_COLORS[i % RULE_COLORS.length], v: at(r, cost).acct[risk].total })),
      ...Object.keys(HOLD_COLORS).map((k) => ({ name: HOLD_NAMES[k], color: HOLD_COLORS[k], v: d.hold[k].total })),
    ];
    return { years, spy, at, beats, beatsFree, positive, robust, best, rows, series, legend };
  }, [d, variant, risk, cost]);

  if (err && !d) return <div className="empty">Could not load the options test: {err}</div>;
  if (!d) return <div className="empty">loading…</div>;
  if (d.missing || !view) return (
    <div className="blocked-page"><div className="blocked-box">
      <h2>SPX options · no test results here yet</h2>
      <div className="dim">This page shows the results of the options test, and this copy has not run it. Run <code>{d.how}</code> in the AXON folder (it needs Alpaca keys for the option price history), then reload.</div>
    </div></div>
  );

  const { years, spy, at, beats, beatsFree, positive, robust, best, rows, series, legend } = view;
  const sel = rows.find((r: any) => r.rule === pick) ?? [...rows].sort((a: any, b: any) => at(b, cost).avg - at(a, cost).avg)[0];
  const riskLbl = `${Math.round(risk * 100)}%`;
  const bestX = at(best, cost);

  return (
    <div className="opt">
      <div className="panel opt-head">
        <div className="ph">
          <span className="ttl nowrap">SPX options · the day-trade rules as same-day calls and puts</span>
          <div className="sp"><span className="b paper">TEST</span><span className="b">NO ORDERS</span></div>
        </div>
        <div className="opt-top">
          <div className="opt-what">
            <p>A same-day option is a bet that expires at 4pm. If the market moves far enough your way it can pay several times what it cost; if it doesn’t, it is often worth nothing by the close. That is where the leverage comes from, and why the most one trade can lose is what you paid for it.</p>
            <p>This replays each day-trade rule on {d.days} trading days ({d.from} to {d.to}) at the prices SPY options actually traded at: a call when the rule says up, a put when it says down. SPY follows the same index as SPX at a tenth of the price, and has the option price history that SPX lacks here.</p>
          </div>
          <div className={`opt-verdict ${beats.length ? 'pass' : 'fail'}`}>
            <div className="opt-v-k">Result at {cents(cost)} a share each way</div>
            {beats.length > 0
              ? <div className="opt-v-t">{beats.length} of {d.rows.length} versions beat holding SPY in every year: {beats.map(nameOf).join(', ')}. Under 3 years of data, so a pass earns a paper trial, not real money.</div>
              : <div className="opt-v-t">None of the {d.rows.length} versions beat holding SPY, which made {pct(spy.cagr, 1)} a year over the same days.{' '}
                  {positive.length === 0
                    ? <>Every one lost money on the average trade; the best was {nameOf(best)} at {pct(bestX.avg)}.</>
                    : robust.length === 0
                      ? <>{positive.length === 1 ? `One of them, ${nameOf(positive[0])}, made` : `${positive.length} of them made`} money on the average trade, but only because of a few lucky days: without each one’s 5 best trades, every version loses.</>
                      : <>{robust.length} still made money on the average trade without their 5 best trades, but not enough to grow an account faster than holding.</>}
                  {beatsFree.length === 0 && cost > 0 && <> Free trading doesn’t change that.</>}
                </div>}
          </div>
        </div>
        <div className="opt-ctl">
          <span className="dim2">Strike</span>
          <div className="seg">{(Object.keys(STRIKES) as Variant[]).map((k) => <button key={k} className={variant === k ? 'on' : ''} onClick={() => setVariant(k)}>{STRIKES[k]}</button>)}</div>
          <span className="dim2">Put into each trade</span>
          <div className="seg">{(d.fractions as number[]).map((f) => <button key={f} className={risk === f ? 'on' : ''} onClick={() => setRisk(f)}>{Math.round(f * 100)}% of the account</button>)}</div>
          <span className="dim2" title="Charged on top of the trade price when buying and again when selling, per share of the option (a contract is 100 shares)">Trading cost</span>
          <div className="seg">{(d.costs as number[]).map((c) => <button key={c} className={cost === c ? 'on' : ''} onClick={() => setCost(c)}>{cents(c)}</button>)}</div>
        </div>
      </div>

      <div className="opt-mid">
        <div className="panel opt-chart">
          <div className="ph"><span className="ttl">Account growth, putting {riskLbl} into each trade</span><div className="sp"><span className="dim2">{STRIKES[variant].toLowerCase()} · cost {cents(cost)}</span></div></div>
          <div className="opt-legend">{legend.map((l: any) => <span key={l.name}><i style={{ background: l.color }} />{l.name} <b className={cls(l.v)}>{acctPct(l.v)}</b></span>)}</div>
          <div className="opt-chart-b"><MiniChart series={series} percent pctDigits={0} /></div>
        </div>
        <div className="panel opt-trades">
          <div className="ph"><span className="ttl">Last trades · {RULES[sel?.rule]?.name ?? '—'}</span><div className="sp"><span className="dim2">{STRIKES[variant].toLowerCase()}</span></div></div>
          <div className="opt-how">{RULES[sel?.rule]?.how}</div>
          <div className="pb">
            <table className="t">
              <thead><tr><th>Day</th><th>Bought</th><th className="r">At</th><th className="r">Paid</th><th className="r">Out</th><th className="r">Sold</th><th className="r">Result</th></tr></thead>
              <tbody>{(sel?.recent ?? []).map((t: any, i: number) => {
                const r = Math.max(0, t.pout - cost) / (t.pin + cost) - 1;
                return (
                  <tr key={i}>
                    <td title={t.d}>{t.d.slice(5)}</td>
                    <td><span className={`b ${t.side === 1 ? 'buy' : 'sell'}`}>{t.side === 1 ? 'CALL' : 'PUT'}</span> <span className="dim2">{t.k}</span></td>
                    <td className="r dim">{hhmm(t.inM)}</td><td className="r">{money(t.pin)}</td>
                    <td className="r dim">{hhmm(t.outM)}</td><td className="r">{money(t.pout)}</td>
                    <td className={`r ${cls(r)}`} style={{ fontWeight: 700 }}>{pct(r, 0)}</td>
                  </tr>
                );
              })}</tbody>
            </table>
          </div>
        </div>
      </div>

      <div className="panel opt-table">
        <div className="ph"><span className="ttl">Every rule · {STRIKES[variant].toLowerCase()} · {riskLbl} into each trade · cost {cents(cost)}</span><div className="sp"><span className="dim2">click a rule to see its trades</span></div></div>
        <div className="pb">
          <table className="t">
            <thead><tr>
              <th>Rule</th><th className="r">Trades</th><th className="r">Won</th>
              <th className="r" title="Average return on what was paid for the option, after costs">Avg trade</th>
              <th className="r" title="The average with the 5 best trades taken out: is the result a pattern or a few lucky days?">w/o 5 best</th>
              <th className="r" title="The middle trade: half did better, half worse">Typical</th>
              <th className="r" title="Share of trades that lost 90% or more of what was paid">Lost 90%+</th>
              <th className="r">Per year</th><th className="r">Worst drop</th>
              {years.map((y) => <th key={y} className="r">{y}</th>)}
              <th className="r" title={`The same signals traded as SPY shares with the whole account (${(d.shareCost * 1e4).toFixed(0)} bp cost a side)`}>As shares</th>
            </tr></thead>
            <tbody>
              {rows.map((r: any) => {
                const x = at(r, cost);
                return (
                  <tr key={r.id} className={sel?.id === r.id ? 'sel' : ''} onClick={() => setPick(r.rule)} style={{ cursor: 'pointer' }} title={RULES[r.rule]?.how}>
                    <td className="opt-rule"><b>{RULES[r.rule]?.name ?? r.rule}</b></td>
                    <td className="r">{r.trades}</td>
                    <td className="r">{pct(x.win, 0, false)}</td>
                    <td className={`r ${cls(x.avg)}`} style={{ fontWeight: 700 }}>{pct(x.avg)}</td>
                    <td className={`r ${cls(x.avgNoTop5)}`}>{pct(x.avgNoTop5)}</td>
                    <td className={`r ${cls(x.median)}`}>{pct(x.median, 0)}</td>
                    <td className="r">{pct(x.wipeouts, 0, false)}</td>
                    <td className={`r ${cls(x.acct[risk].cagr)}`} style={{ fontWeight: 700 }}>{acctPct(x.acct[risk].cagr, 1)}</td>
                    <td className="r dn">{acctPct(x.acct[risk].maxDD)}</td>
                    {years.map((y) => <td key={y} className={`r ${cls(x.byYear[y].acct[risk])}`}>{acctPct(x.byYear[y].acct[risk])}</td>)}
                    <td className={`r ${cls(r.shares.cagr)}`}>{pct(r.shares.cagr)}</td>
                  </tr>
                );
              })}
              {Object.keys(HOLD_NAMES).map((k) => (
                <tr key={k} className="opt-hold">
                  <td className="opt-rule">{HOLD_NAMES[k]}</td>{Array.from({ length: 6 }, (_, i) => <td key={i} className="r dim2">—</td>)}
                  <td className={`r ${cls(d.hold[k].cagr)}`} style={{ fontWeight: 700 }}>{pct(d.hold[k].cagr, 1)}</td>
                  <td className="r dn">{pct(d.hold[k].maxDD, 0)}</td>
                  {years.map((y) => <td key={y} className={`r ${cls(d.hold[k].byYear[y])}`}>{pct(d.hold[k].byYear[y], 0)}</td>)}
                  <td className="r dim2">—</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="note opt-note">{years[0]} starts in February, when Alpaca’s option history begins, and {years[years.length - 1]} ends {d.to}. “Per year” is the yearly rate over the whole test. SSO and UPRO are real funds that hold 2x and 3x the S&amp;P 500 every day, the other common way to get leverage.</div>
      </div>

      <div className="opt-bot">
        <div className="panel">
          <div className="ph"><span className="ttl">Is the data real?</span></div>
          <ul className="opt-list">
            <li><b>{d.daysWithOptions} of {d.days}</b> days had trades in the at-the-money call and put.</li>
            <li>At 9:30, call minus put matched SPY minus the strike to a median of <b>{money(d.validation.parityMedian)}</b> over {d.validation.parityDays} days. That is put-call parity, which real prices obey.</li>
            <li>The last trade before 4pm matched what the option was worth at expiry to a median of <b>{money(d.validation.expiryMedian)}</b> over {d.validation.expiryDays} days.</li>
            <li>This data plan has no bid/ask quotes, so each side pays a cost on top of the trade price. SPY same-day options quote a one-cent spread near the money and trades land on both sides of it, so half a cent is the default. Cheap out-of-the-money options are very sensitive to this: compare them at each cost.</li>
          </ul>
        </div>
        <div className="panel">
          <div className="ph"><span className="ttl">Before any real money</span></div>
          <ol className="opt-list">
            <li><b>Beat holding SPY in every year here</b>, after costs, without relying on a few lucky days. {beats.length ? 'Some versions do: the next step is paper.' : 'Nothing does yet, so this is where it stops for now.'}</li>
            <li><b>Paper-trade it for at least 3 months</b> on Alpaca’s paper account, which supports options through an official API.</li>
            <li><b>Only then a real account, through an official API.</b> Robinhood has no official API for options; the unofficial ones break its terms and can get the account locked.</li>
          </ol>
          <div className="note" style={{ padding: '0 12px 8px' }}>A replay, not advice. Same-day options lose value every minute the market doesn’t move your way, so leverage makes a rule without an edge lose faster.</div>
        </div>
      </div>
    </div>
  );
}
