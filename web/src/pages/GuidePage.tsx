// GUIDE: the instruction sheet. How to read the terminal, how the bot decides, what the per-trade review does,
// keyboard, colours, and how to run it. Live numbers (thresholds, rules) come from the server where they exist.
import { usePoll, useDemo, goto } from '../lib/store';
import { PAGES } from './registry';
import { pct, heat } from '../lib/fmt';

const Code = ({ c }: { c: string }) => <span className="guide-code" onClick={() => goto(c)} title={`open ${c}`}>{c}</span>;
const Key = ({ children }: { children: React.ReactNode }) => <kbd className="guide-kbd">{children}</kbd>;

function Section({ n, title, children, wide }: { n: string; title: string; children: React.ReactNode; wide?: boolean }) {
  return (
    <div className={`panel guide-sec ${wide ? 'guide-wide' : ''}`}>
      <div className="ph"><span className="ttl"><span className="guide-n">{n}</span>{title}</span></div>
      <div className="guide-body">{children}</div>
    </div>
  );
}

const STEPS: { k: string; t: string; d: string; c: string; page: string }[] = [
  { k: '01', t: 'Live data', d: 'Coinbase, Kraken, Binance.US books, trades and closed candles. Nothing simulated.', c: '#3a8dff', page: 'SYS' },
  { k: '02', t: 'Strategy signal', d: '6 rule-based setups check every closed 5m bar: 3 go long (trend pullback, volume breakout, range dip) and 3 go short (downtrend rally, volume breakdown, range fade). The same setups also run on 15m and 1h bars, where targets are wider so fees eat less of each trade; a 15m/1h version trades only after it passes a walk-forward test on real history.', c: '#a78bfa', page: 'ALPHA' },
  { k: '03', t: 'Score ≥ 60', d: 'Orchestrator scores each signal on regime fit, volume, spread and volatility. Below 60 → rejected, reason logged.', c: '#ff8f1f', page: 'ALPHA' },
  { k: '04', t: 'Risk gate', d: '20+ deterministic checks: kill switch, drawdown, daily loss, exposure, spread, slippage, cost vs target. One fail = no trade.', c: '#ff4d61', page: 'RISK' },
  { k: '05', t: 'BUY or SHORT (paper)', d: 'Sized so hitting the stop loses {risk} of equity. A short sells first and buys back later. Costed as a perpetual future by default: futures fees, and open positions pay or earn hourly funding (on spot, a short pays a modelled borrow fee instead). Fills against the real order book with real fees.', c: '#19d68e', page: 'EXEC' },
  { k: '06', t: 'SELL or COVER', d: 'Closes on take-profit, stop-loss or the time limit, or when you close it. At the time limit a flat or losing trade closes; a winning one stays open with its stop raised to lock in half the gain. A long closes with a SELL, a short with a COVER (buy back).', c: '#19d68e', page: 'BOT' },
  { k: '07', t: 'Review', d: 'After every sell the strategy is re-scored: KEEP, IMPROVE (new parameters) or RETIRE.', c: '#a68bff', page: 'BOT' },
];

export function GuidePage() {
  const demo = useDemo();
  const { data: bot } = usePoll<any>('/bot/summary', 30_000);
  const rules = bot?.review?.rules;
  const pol = bot?.policy;
  return (
    <div className="page guide">
      <div className="guide-hero">
        <div>
          <div className="guide-title">AXON <span className="amb">instruction sheet</span></div>
          <div className="dim" style={{ marginTop: 4, maxWidth: 760 }}>
            A crypto market terminal with a trading bot that runs on <b className="amb">paper money</b> (a simulated ${(bot?.startingCash ?? 100_000).toLocaleString()} account).
            Every price, book and trade is real market data. Live trading is switched off; nothing here can spend real money.
            {demo ? <> <b style={{ color: '#fff' }}>This demo shows signals only and places no trades.</b> The steps below are what AXON does on your own computer.</> : null}
          </div>
        </div>
        <div className="guide-quick">
          <button onClick={() => goto('BOT')}>How is the bot doing? → BOT</button>
          <button onClick={() => goto('ALPHA')}>Why didn't it trade? → ALPHA</button>
          <button onClick={() => goto('CHART')}>Charts → CHART</button>
        </div>
      </div>

      <div className="panel" style={{ flex: 'none' }}>
        <div className="ph"><span className="ttl">How a trade happens</span><div className="sp"><span className="dim2">click a step to open the page that shows it</span></div></div>
        <div className="guide-flow">
          {STEPS.map((s, i) => (
            <div key={s.k} className="guide-step-wrap">
              <div className="guide-step" style={{ borderTopColor: s.c }} onClick={() => goto(s.page)}>
                <div className="guide-step-k" style={{ color: s.c }}>{s.k}</div>
                <div className="guide-step-t">{s.t}</div>
                <div className="guide-step-d">{s.d.replace('{risk}', pct(pol?.riskPerTradePct ?? 0.005, 1, false))}</div>
                <div className="guide-step-p">{s.page} ›</div>
              </div>
              {i < STEPS.length - 1 && <div className="guide-arrow">›</div>}
            </div>
          ))}
        </div>
        <div className="note" style={{ padding: '6px 10px' }}>
          <b className="amb">No forced trades.</b> If nothing scores 60 and passes every risk check, the bot stays in cash. That is the bot working, not broken.
          ALPHA lists every signal it rejected and why.
        </div>
      </div>

      <div className="guide-grid">
        <Section n="1" title="Reading the BOT page">
          <ul>
            <li><b>Account return</b>: how much the whole paper account is up or down since it started, including open trades.</li>
            <li><span className="b buy">BUY</span> → <span className="b sell">SELL</span> is a long (profits when price rises). <span className="b short">SHORT</span> → <span className="b cover">COVER</span> is a short (profits when price falls). Each journal row is one round trip.</li>
            <li><b>Return</b>: % made or lost on that trade <i>after</i> fees on both sides. Green cell = profit, red = loss; brighter = bigger.</li>
            <li><b>Every trade</b> chart: one bar per trade (left axis) and the running total for the account (orange line).</li>
            <li><b>Holding now</b>: open positions with their stop, target and live open %.</li>
            <li><b>Fills</b>: the raw buys and sells, with fee and whether it was a maker (limit) or taker (market) fill.</li>
          </ul>
        </Section>

        <Section n="2" title="Keep, improve or retire">
          <div style={{ paddingBottom: 6, borderBottom: '1px solid #111' }}><b className="amb">Every trade, the bet size adapts:</b> 25% smaller after a loss, 25% bigger after a win.
            It never goes above the normal risk limit or below 25% of it, so adapting can only make the bot more careful.</div>
          <div className="guide-verdicts">
            <div><span className="b idle">KEEP</span> Too few trades to judge, or research found nothing better. Keeps trading unchanged.</div>
            <div><span className="b running">IMPROVE</span> A fresh walk-forward test on that coin found better parameters that held up on data they were not fitted to
              ({rules?.oosMinTrades ?? 20}+ out-of-sample trades, profit factor over {rules?.oosMinPf ?? 1.1}). It waits on BOT for your approval, because it was found on one coin and would apply to all of them.</div>
            <div><span className="b rejected">RETIRE</span> The strategy stops opening trades if any of these is true:
              <ul>
                <li>it has lost more than {pct(bot?.review?.lossCapPct ?? rules?.maxLossPct ?? 0.02, 1, false)} of the starting account in total</li>
                <li>{rules?.maxConsecLosses ?? 5} losing trades in a row</li>
                <li>after {rules?.minTrades ?? 5}+ trades it loses on average and its profit factor is under {rules?.maxProfitFactor ?? 0.8}</li>
              </ul>
              {rules?.robust ? <>A strategy whose year-long test is solid on its current settings, counting only the trades the market pause allows, skips the losing-streak rule and is judged only after {rules.robust.minTrades}+ trades, with profit factor under {rules.robust.maxProfitFactor}: it wins big but rarely, so a few losses in a row are normal for it. The loss limit still applies. </> : null}
              You can reactivate it from BOT.
            </div>
          </div>
          <div className="dim2" style={{ marginTop: 6 }}>Why not change the strategy after every single loss? One trade is mostly luck. Tuning to it makes the bot worse, so changes need real evidence.</div>
        </Section>

        <Section n="3" title="Keyboard and mouse">
          <table className="t guide-keys"><tbody>
            <tr><td><Key>⌘</Key> <Key>K</Key></td><td>Search every page and coin</td></tr>
            <tr><td><Key>/</Key></td><td>Command line. Type a page and coin, e.g. <span className="amb">FLOW ETH</span> then <Key>Enter</Key></td></tr>
            <tr><td><Key>Esc</Key></td><td>Close the palette, clear the command line, cancel a chart drawing</td></tr>
            <tr><td>click a coin</td><td>Select it everywhere (watchlist, ticker tape, tables)</td></tr>
            <tr><td>double-click a row</td><td>Open that coin on CHART</td></tr>
            <tr><td>drag panel edges</td><td>Resize the side panels; the layout is remembered</td></tr>
            <tr><td>hover the ticker tape</td><td>Pause it</td></tr>
          </tbody></table>
        </Section>

        <Section n="4" title="Colours">
          <div className="guide-colors">
            <div><span className="hc" style={heat(0.054, 0.06)}>+5.4%</span> green = up / profit</div>
            <div><span className="hc" style={heat(-0.018, 0.06)}>−1.8%</span> red = down / loss</div>
            <div><span className="hc" style={heat(0.002, 0.06)}>+0.2%</span> the bar's length = the size of the move</div>
            <div><span className="brand" style={{ fontWeight: 700 }}>ORANGE</span> the AXON mark, the open page and the selected row</div>
            <div><span style={{ color: '#fff', fontWeight: 700 }}>WHITE</span> live numbers and symbols</div>
            <div><span className="blue" style={{ fontWeight: 700 }}>BLUE</span> maker (limit) fills, info</div>
            <div><span className="warn" style={{ fontWeight: 700 }}>LILAC</span> warnings, stale or partial data</div>
          </div>
          <div className="dim2" style={{ marginTop: 6 }}>Pages marked PARTIAL show exactly what data is missing. Greyed-out pages are blocked because no real data source exists. They never show made-up numbers.</div>
        </Section>

        <Section n="5" title="Safety switches">
          <ul>
            <li><b className="dn">Kill switch</b> (EXEC, RISK): blocks every new buy right away, crypto and stocks, and cancels buys still waiting to fill. Sells still work so positions can be closed. Survives restarts.</li>
            <li><b>Flatten</b>: closes every open position at market.</li>
            <li><b>Retire / reactivate</b> a strategy on BOT.</li>
            <li>Risk limits live on RISK. Changing one needs a written reason and is versioned in the audit log.</li>
            <li>Current limits{pol?.version ? ` (policy v${pol.version})` : ''}: {pct(pol?.riskPerTradePct ?? 0.005, 1, false)} of equity at risk per trade,
              up to {pct(pol?.maxPositionPct ?? 0.15, 0, false)} of the account in one position, max {pol?.maxOpenPositions ?? 5} positions,
              no new entries after a {pct(pol?.maxDailyLossPct ?? 0.02, 0, false)} daily loss or {pct(pol?.maxDrawdownPct ?? 0.08, 0, false)} drawdown.</li>
          </ul>
        </Section>

        <Section n="6" title="Run it">
          <div className="guide-cmd">bun install</div>
          <div className="guide-cmd">bun run start</div>
          <div className="dim" style={{ margin: '4px 0 8px' }}>then open <span className="amb">http://localhost:7340</span>. Keep it running; strategies only see bars that close while it is on.</div>
          <b className="amb">Optional: Alpaca paper mirror</b>
          <ol>
            <li>Copy <span className="amb">.env.example</span> to <span className="amb">.env</span>.</li>
            <li>In Alpaca, switch to <b>Paper Trading</b> → API Keys → Generate, and paste the two keys into <span className="amb">.env</span> yourself.</li>
            <li>Restart AXON. EXEC then shows each paper decision's second fill from your Alpaca paper account.</li>
          </ol>
          <div className="dim2">AXON only talks to Alpaca's paper endpoint and refuses live accounts. Shorts stay in AXON's own paper engine: Alpaca crypto accounts cannot short.</div>
        </Section>

        <Section n="7" title="Every page" wide>
          <div className="guide-pages">
            {PAGES.map((p) => (
                <div key={p.code} className={`guide-page ${p.blocked ? 'blocked' : ''}`} onClick={() => !p.blocked && goto(p.code)}>
                  <Code c={p.code} /><div><div className="guide-page-n">{p.name}{p.partial && <span className="warn"> · partial</span>}{p.blocked && <span className="dim2"> · blocked</span>}</div><div className="dim2">{p.desc}</div></div>
                </div>
              ))}
          </div>
        </Section>
      </div>
      <div className="guide-credit">Charts: TradingView Lightweight Charts™ · Copyright © 2025 TradingView, Inc. · <a href="https://www.tradingview.com/" target="_blank" rel="noreferrer">tradingview.com</a></div>
    </div>
  );
}
