# AXON — crypto and stock market terminal (paper trading)

AXON is a local, Bloomberg-style terminal for crypto markets: live multi-venue market data, charting from 1s to 1M,
order flow, liquidity, derivatives, news, a network of agents that analyse the market, and a **paper** trading
engine behind an independent deterministic risk gate. It also paper-trades a 200-day trend rule on US stocks through
an Alpaca paper account. It runs entirely on your machine.

**Try it:** https://axon-demo-3pc3.onrender.com is a public, read-only demo: nothing can be changed and
nothing trades there, not even on paper. It shows live prices and the signals the strategies find. It runs on a free
plan, so the first visit can take a minute to wake it up.

**It does not trade real money.** Live trading is not implemented in this build. No exchange credentials are used, and
the optional Alpaca keys must be for a paper account (AXON refuses anything else).

## How the bot decides what to trade

Every strategy is plain, deterministic code. Each idea has to earn its way to paper trading:

1. **Every signal is shadow-tracked.** Each signal from every strategy, traded or not, is followed bar by bar with the
   backtester's exact fill rules. Each shadow trade is costed both as spot and as perpetual futures (with real Kraken
   funding).
2. **The year-long test.** Every strategy is replayed with its live code over a year of 5m/15m bars and two years of
   1h bars on every coin AXON trades (40). The history is split into two halves, and each half is compared with **random entries** that
   use the same direction, stops, targets and hold time. Both years were a bear market, so random shorts made money.
   A strategy only counts as a winner if it beats that.
   - **WINS** (profitable in both halves, beats random, profit factor ≥ 1.1 on ≥ 8 coins): goes live at once, unless
     its forward shadow trades already lose.
   - **LOSES** (loses in both halves): never goes live, and a live one is retired.
   - **Mixed:** needs 30+ profitable shadow trades first.
3. **Walk-forward research** re-tests every strategy on every coin every few minutes and proposes parameter changes.
   Changed parameters trigger a fresh year-long test.
4. **Automatic retirement.** A live strategy whose shadow trades since approval lose (15+ trades, profit factor < 0.8)
   is retired.
   The review after every closed trade can also retire one on a short losing run. A strategy that wins the year-long test
   on the trades the market pause allows gets 30 trades before that, not 5.
5. **Risk gate.** Every order passes a deterministic gate: 0.5% risk per trade, a correlated-exposure cap, a kill
   switch, and stale-data blocks.

Exits are costed the same way everywhere (backtest, shadow, live):

- No stop sits closer than 4 round-trip costs, so fees can't be most of a trade's risk.
- At the time limit, a flat or losing trade closes. A winning trade stays open with its stop raised to lock in half
   the gain.

## Stocks (paper)

Swing trades on US stocks lasting weeks or months, with orders placed after the close, are something a person can do
in their own brokerage account. So before trading any, `scripts/stock-test.ts` replayed four well-known rules (a
200-day trend filter, a short-dip buy, and two breakouts) on SPY, QQQ, 13 index and sector ETFs, and the 30 biggest US
stocks of 2009. Signals came at the close and fills at the next open. **None of them beat just holding.**

| Since 2000 (stocks: since 2010) | Per year | Worst drop |
|---|---|---|
| Holding SPY | 8.0% | −55% |
| 200-day trend rule on SPY | 6.2% | −24% |
| Holding the 30 biggest stocks of 2009 | 13.0% | −31% |
| 200-day trend rule on those 30 | 11.6% | −23% |

The trend rule gives up some return to cut the worst drops roughly in half. That is the one thing it is good for, so
that is the one AXON paper-trades: it holds a stock while its daily close is above its 200-day average and sells when
it closes below, deciding after each close and filling at the next open. It covers SPY and QQQ (about $10k each) and
roughly the 30 largest US companies (about $2k each, whole shares). The **STOCKS** page shows each name against its
average, what the rule says, what is held or queued, and paper P&L next to just holding. This is a test, not advice.

## Quick start

Requires [Bun](https://bun.sh) ≥ 1.3 and Node ≥ 20 (for Vite).

```bash
npm install
```

```bash
npm start
```

Optional: to mirror AXON's paper trades to your Alpaca paper account and paper-trade the stock rule, copy
`.env.example` to `.env`, add your Alpaca **paper** API keys, and restart.

Then open http://127.0.0.1:7340. The loading screen shows real readiness checks (database, each feed, bars,
agents); enter the terminal once they pass or continue in degraded mode.

For development with hot reload (server on :7340, Vite on :5173):

```bash
npm run dev
```

## Commands

| Command | What it does |
|---|---|
| `npm start` | Build the UI and serve UI + API on 127.0.0.1:7340 |
| `npm run dev` | Server + Vite dev server with proxy |
| `npm test` | 294 tests: indicators vs an independent Python reference, candles, order book, risk gate (including shrink-to-fit sizing on thin books), paper ledger, full trade lifecycle, limit orders (queue model, trade-through, expiry, resting take-profit), backtester (market and limit entries), shadow tracking and its match with the backtester, promotion and retirement rules, the BOT page's setups-today report, research workers reused (no file-handle leak), news feed back-off, clock-jump safety and the log-size cap, operator trades (stop from daily ATR, size up to the position cap), late signals after a feed outage (taken only within a quarter bar and 0.25R of the signal price), the year-long test on a synthetic market with a known answer, time-exit rule, futures costs and funding, Alpaca paper mirror (against a fake Alpaca API), the stock trend runner (against fake Yahoo and Alpaca APIs: signals, orders, fills, crash recovery, never selling more than the account holds), news/memory, API security |
| `bun scripts/fetch-history.ts [days5m] [days1h] [--coins A,B] [--tf 1h]` | Download long price history (default a year of 5m, two years of 1h; 15m built from 5m) for every coin AXON trades from Coinbase's public candles into `data/history.db`. Incremental. The server tops it up daily |
| `bun scripts/deep-evidence.ts [--only a,b]` | Run the year-long test on every strategy (parallel processes) and write `data/deep-evidence.json`. The server reruns it daily, and when research changes a strategy's parameters |
| `bun run scripts/prove-paper-trade.ts` | One complete paper trade on the live Coinbase BTC-USD book (gate → fill → time-stop exit → ledger check) in an isolated database under `data/proof/`. Add `--limit` for a resting post-only entry filled only by real trades |
| `bun run scripts/check-alpaca.ts [--order]` | Check the Alpaca paper keys in `.env`: account, which coins Alpaca trades, quotes, positions, open orders. `--order` also places one $11 paper limit buy far below the market, reads it back and cancels it |
| `bun scripts/stock-test.ts [--refresh]` | Replay the four stock and ETF swing rules against buy-and-hold on Yahoo daily bars (cached under `data/stocks/`) and write `data/stock-test.json` |
| `bun run scripts/compare-entry-styles.ts [days]` | Walk-forward every strategy on real Coinbase 5m history with market entries and with limit entries, side by side (isolated candle cache under `data/proof/`; slow, several minutes per asset) |
| `npm run typecheck` | Strict TypeScript over server, shared, web, tests |
| `python3 -I tests/reference/indicators_ref.py` | Regenerate the indicator reference fixture |

## Configuration (environment)

| Variable | Default | Purpose |
|---|---|---|
| `AXON_PORT` | 7340 | HTTP/WebSocket port (always bound to 127.0.0.1) |
| `AXON_DB` | `data/axon.db` | SQLite database path |
| `AXON_SERVE_WEB` | unset | `1` serves `web/dist` from the API server |
| `AXON_ORDER_STYLE` | `limit` | Paper entries: `limit` (post-only at the bid, resting take-profit) or `market`. Backtests and A08 walk-forwards use the same style by default |
| `AXON_VENUE` | `futures` | What the paper account trades: `futures` (perpetuals at 1x: 0.02% maker, 0.05% taker, hourly funding, no borrow) or `spot` (0.15% / 0.25%, modelled borrow on shorts) |
| `AXON_MAKER_FEE` / `AXON_TAKER_FEE` | venue's | Override the venue's fee assumptions, paper and backtests |
| `AXON_TIME_EXIT` | lock | `close` closes every trade at its time limit (the old rule) instead of keeping winners with a profit lock |
| `AXON_STOP_COST_MULT` | 4 | Minimum stop distance in round-trip costs |
| `AXON_DEEP_REFRESH` | on | `off` stops the server from refreshing the long history and the year-long test |
| `APCA_API_KEY_ID`, `APCA_API_SECRET_KEY` | unset | Optional Alpaca **paper** keys. When set, AXON mirrors its paper decisions to your Alpaca paper account and compares the fills (EXEC page), and paper-trades the stock rule (STOCKS page). Paper endpoint and paper accounts only; see `.env.example` |
| `AXON_ALPACA` | unset | `off` keeps the Alpaca mirror off and the stock runner to signals only (no orders) even when keys are present |
| `AXON_STOCK_SIGNALS` | unset | `off` stops the stock runner fetching daily closes when it has no keys, so STOCKS shows nothing |
| `ANTHROPIC_API_KEY` | unset | Optional. Enables LLM-written briefs; without it briefs are deterministic |
| `AXON_LLM_MODEL` | `claude-haiku-5-5` | Model for briefs when the key is set |
| `AXON_DEBUG` | unset | Verbose logging |

## Keyboard

`⌘K` / `Ctrl+K` command palette · `/` command line (e.g. `FLOW ETH`, `BTC`) · `Alt+[` `Alt+]` `Alt+\` toggle
watchlist / intelligence / execution panels · `Alt+1…9` first nine pages.

## Documentation

- [Implementation plan and architecture](docs/AXON_IMPLEMENTATION_PLAN.md)
- [Data catalog](docs/AXON_DATA_CATALOG.md): every source, what it feeds, freshness rules, what is blocked
- [Risk policy](docs/AXON_RISK_POLICY.md): the gate's checks, limits and the kill switch
- [Acceptance matrix](docs/AXON_ACCEPTANCE_MATRIX.md): each requirement with status and evidence
- [Runbook](docs/RUNBOOK.md): operating, recovering, resetting
- [Engineering report](docs/ENGINEERING_REPORT.md): implemented, verified, blocked

## License

MIT. See [LICENSE](LICENSE).
