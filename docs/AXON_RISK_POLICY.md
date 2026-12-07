# AXON risk policy

The risk gate (`server/trading/risk.ts`, `evaluateRisk`) is a pure, deterministic function of
(order intent, account state, market state, policy). It **fails closed**: any missing or stale input rejects the
order. No agent and no LLM can change it. Policy changes go through the operator API (`POST /api/risk/policy` with `patch` and `note`),
are refused without a reason, are validated (known numeric fields only, leverage ≤ 1), create a new numbered version, and are written to the audit log.

Every decision is persisted (`risk_decisions`) with all checks, the policy version, and the reason for each
failure. RISK shows recent decisions and rejection counts by check; ALPHA shows the path from signal to decision.

## Default policy (version 1)

| Parameter | Default | Meaning |
|---|---|---|
| `maxOpenPositions` | 5 | Concurrent paper positions |
| `riskPerTradePct` | 0.5% | Equity lost if the stop is hit (sizes the position) |
| `maxPositionPct` | 15% | Notional cap per position (applied after risk sizing) |
| `maxAssetPct` | 15% | Concentration per asset |
| `maxGrossExposurePct` | 60% | Total notional / equity |
| `maxCorrelatedPct` | 35% | Exposure to assets with correlation > `corrThreshold` (0.8) to the new one |
| `maxDailyLossPct` | 2% | No new entries after this loss since 00:00 UTC |
| `maxDrawdownPct` | 8% | No new entries beyond this drawdown from peak equity |
| `maxSpreadBps` | 12 | Spread limit on entries |
| `maxSlippageBps` | 15 | Estimated book-walk slippage vs mid |
| `maxBookParticipation` | 10% | Order notional vs visible depth within 50 bps |
| `maxQuoteAgeMs` | 5 000 | Book must be this fresh |
| `signalTtlMs` | 90 000 | Signals older than this are not executed |
| `cooldownMs` | 15 min | Per instrument after an exit |
| `maxOrdersPerHour` | 10 | Entry rate limit |
| `maxCostToTarget` | 35% | Round-trip fees + spread vs distance to target |
| `leverage` | 1 | No leverage in paper |

## Checks, in order

| Check | Applies to | Rejects when |
|---|---|---|
| `kill_switch` | entries | Kill switch engaged (exits are still allowed) |
| `mode` | all | Mode is not `paper` |
| `duplicate` | all | The client order id was already used (`ax-` + hash of strategy, instrument, bar) |
| `venue_health` | all | The reference venue (Coinbase) is not live |
| `book_valid` | all | No book, empty side, crossed book, or checksum failure |
| `data_freshness` | all | Book older than `maxQuoteAgeMs` |
| `strategy_approved` | entries | Strategy version not approved for paper |
| `signal_ttl` | entries | Signal older than `signalTtlMs` |
| `max_drawdown`, `daily_loss` | entries | Limits above |
| `open_positions`, `order_rate`, `cooldown`, `already_holding` | entries | Limits above; one position per instrument |
| `stop_defined` | entries | No stop below the reference price |
| `asset_concentration`, `gross_exposure`, `correlated_exposure` | entries | Limits above, including the new order |
| `spread` | entries | Spread above limit |
| `book_participation`, `slippage`, `liquidity` | entries | Order too large for visible depth, or the book cannot fill it |
| `cost_vs_target` | entries | Costs consume too much of the expected move |

Sizing: `qty = min(equity × riskPerTradePct / (ref − stop), equity × maxPositionPct × leverage / ref)`.

## Kill switch and flatten

- **Kill switch** (`POST /api/risk/kill`, button in the execution panel and RISK) blocks all new entries
  immediately and persists across restarts. Exits are still permitted so positions can be reduced.
- **Flatten** (`POST /api/risk/flatten`) closes every open paper position at the live book.
- Both are audited with actor and reason.

## Paper execution model

- Approved orders fill after a 250 ms simulated latency by walking the **live** Coinbase L2 book at that moment.
- Taker fee 0.25% per leg (`AXON_TAKER_FEE`). Longs are marked at the best bid.
- Stops, targets and time stops are monitored on every book update.
- Order states: `new → approved → submitted → filled | partially_filled | cancelled`, or `new → rejected`.
  Illegal transitions throw. On restart, in-flight orders are cancelled with `restart_recovery`, never retried.

## Live trading

Not implemented. There is no code path that sends an order to an exchange and no place to enter exchange keys.
`/api/system` reports live trading as unavailable with the reason.
