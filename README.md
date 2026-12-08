# AXON — crypto intelligence terminal (paper trading)

AXON is a local, Bloomberg-style terminal for crypto markets: live multi-venue market data, charting from 1s to 1M,
order flow, liquidity, derivatives, news, a network of agents that analyse the market, and a **paper** trading
engine behind an independent deterministic risk gate. It runs entirely on your machine.

**It does not trade real money.** Live trading is not implemented in this build. No exchange credentials are used.

## Quick start

Requires [Bun](https://bun.sh) ≥ 1.3 and Node ≥ 20 (for Vite).

```bash
npm install
```

```bash
npm start
```

Optional: to mirror AXON's paper trades to your Alpaca paper account, copy `.env.example` to `.env`, add your Alpaca
**paper** API keys, and restart.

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
| `npm test` | 123 tests: indicators vs an independent Python reference, candles, order book, risk gate, paper ledger, full trade lifecycle, limit orders (queue model, trade-through, expiry, resting take-profit), backtester (market and limit entries), Alpaca paper mirror (against a fake Alpaca API), news/memory, API security |
| `bun run scripts/prove-paper-trade.ts` | One complete paper trade on the live Coinbase BTC-USD book (gate → fill → time-stop exit → ledger check) in an isolated database under `data/proof/`. Add `--limit` for a resting post-only entry filled only by real trades |
| `bun run scripts/check-alpaca.ts [--order]` | Check the Alpaca paper keys in `.env`: account, which coins Alpaca trades, quotes, positions, open orders. `--order` also places one $11 paper limit buy far below the market, reads it back and cancels it |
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
| `AXON_MAKER_FEE` | 0.0015 | Maker-fee assumption (15 bps) for resting limit fills, paper and backtests |
| `AXON_TAKER_FEE` | 0.0025 | Taker-fee assumption (25 bps) for market fills, paper and backtests |
| `APCA_API_KEY_ID`, `APCA_API_SECRET_KEY` | unset | Optional Alpaca **paper** keys. When set, AXON mirrors its paper decisions to your Alpaca paper account and compares the fills (EXEC page). Paper endpoint and paper accounts only; see `.env.example` |
| `AXON_ALPACA` | unset | `off` keeps the Alpaca mirror off even when keys are present |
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
