# AXON implementation plan and architecture

## Principles taken from the brief

1. **Real data only.** Every number on screen comes from a named source or is computed from one. Nothing is
   interpolated, back-filled with synthetic values, or simulated. Missing data is shown as missing.
2. **Freshness is visible.** Each source has a health record (live / stale / offline, lag p50/p95, reconnects,
   last error). Panels label their source and "as of" time; stale values are flagged (⚠ in the watchlist,
   `stale Ns` on the order book).
3. **Paper by default, live impossible.** There is no live execution code path. The paper engine is the only
   executor and every order passes an independent deterministic risk gate.
4. **Agents are honest.** Agent status, jobs and errors are read from the live runtime and persisted. Nothing
   is shown as "thinking" unless a job is running. Without an API key, no LLM is called and the UI says so.
5. **No forced trading.** 1–5 trades/hour is an observed-frequency target, never a quota. A strategy signal
   becomes an order only if it scores ≥ 60 and passes every risk check.

## Stack

| Layer | Choice | Why |
|---|---|---|
| Runtime | Bun 1.3 | One process: HTTP + WebSocket pub/sub, SQLite, Workers, test runner |
| Storage | `bun:sqlite`, WAL, FTS5 | Local, durable, versioned migrations with automatic pre-migration backup |
| UI | React 19 + Vite, lightweight-charts v5 | Dense terminal UI; charts with panes, primitives (drawings), markers |
| Shared | `shared/` TypeScript | Indicators, candles, timeframes, stats used identically by server, research and UI |

## Process layout

```
 venue adapters ──► market hub (tickers, L2 books, trade tape, live candles) ──► WebSocket topics ──► UI
 (Coinbase, Kraken,      │                                                   ▲
  Binance.US, Kraken     ├─► bars (official closed candles, 1m/5m/15m/1h)    │ REST /api/*
  Futures, CoinGecko,    ├─► features ► regime ► scanner ──► intel stream ───┤
  F&G, RSS)              ├─► heatmap recorder (1 Hz L2 snapshots)            │
                         └─► agents A01–A10 ──► memory (SQLite + FTS5)       │
                                  │                                          │
            A03 quant ─► A09 orchestrator score ─► A07 execution ─► A06 risk gate ─► paper engine
                                                                                  (fills walk live L2)
            A08 research ─► Worker: walk-forward backtests ─► proposals ─► human approval
```

## Directory map

| Path | Contents |
|---|---|
| `shared/` | timeframes (UTC bucket alignment, weeks start Monday), candles (aggregation, resampling, no fabrication), indicators, stats |
| `server/core/` | db + migrations + audit, instrument registry (16 assets × 4 venues), utilities |
| `server/adapters/` | reconnecting WebSocket client (watchdog, jittered backoff, connect timeout), one adapter per venue |
| `server/market/` | hub, L2 book (crossed-book detection, Kraken CRC32), source health, candles API, flow (footprint, heatmap), alerts |
| `server/analytics/` | bar store, features, regime classifier, rule-based scanner |
| `server/agents/` | runtime (jobs, pause/resume, persistence), A01–A10, news ingest, memory, optional LLM briefs |
| `server/trading/` | strategies, risk gate, paper engine, backtester, walk-forward, research Worker, proposals |
| `server/api/` | HTTP router + security, market/trading routes, WebSocket topics |
| `web/src/` | terminal shell, 24 pages, components, store, chart drawings |
| `tests/` | `bun test` suites and the independent Python indicator reference |

## Agents

| Agent | Cadence | Role | Can trade |
|---|---|---|---|
| A01 market | 30s | Price action, breadth, correlations, regimes, scanner | no |
| A02 news | 2 min | RSS ingest, sanitize, dedupe, cluster, tag, classify | no |
| A03 quant | each closed 5m, 15m and 1h bar | Evaluates approved strategies | no |
| A04 technical | 60s | Multi-timeframe structure, support/resistance | no |
| A05 on-chain | — | **Blocked**: no on-chain provider configured | no |
| A06 risk | event + 30s | Pre-trade gate decisions and portfolio monitor | gate only |
| A07 execution | 60s | Sole agent allowed to submit to the paper engine | paper only |
| A08 research | 10 min | Labels outcomes; walk-forward one strategy/asset per run | no |
| A09 orchestrator | 5 min + per candidate | Transparent scoring (`orch-v1`), market brief | no |
| A10 health | 15s | Feed health, staleness, recoveries | no |

## Phases (as built)

1. Data plane: adapters, hub, book integrity, candles across 1s–1M, health. **Done.**
2. Analytics: features, regime, scanner, flow, heatmap, alerts. **Done.**
3. Agents + memory + news. **Done** (A05 blocked on data).
4. Trading: strategies, risk gate, paper engine, research Worker, proposals. **Done** (paper only).
5. API, WebSocket, boot sequence from real readiness checks. **Done.**
6. Terminal UI, 24 pages. **Done** (OPT, CAL blocked; CAP, FUND, WHALE, ORACLE partial — see data catalog).
7. Tests, docs, report. **Done.**

## Not in scope for this build

Live trading, exchange API keys, options data, economic/token calendars, on-chain analytics, hosted deployment.
Each is listed in the engineering report with what it would take.
