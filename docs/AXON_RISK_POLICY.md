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
| `limitEntryTtlMs` | 120 000 | A resting limit entry's unfilled remainder is cancelled after this (15m/1h strategies wait one bar of their own timeframe instead) |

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
| `limit_price` | limit entries | Post-only violated: a buy limit at or above the best ask (it would take liquidity), or a limit price that differs from the reference price |
| `book_participation`, `slippage`, `liquidity` | entries | Order too large for visible depth, or the book cannot fill it. For a limit order, participation is measured against the bid depth it joins, and slippage passes because it fills at its price or not at all |
| `cost_vs_target` | entries | Costs consume too much of the expected move. Priced on the winning path: limit style pays the maker fee in and the maker fee out (the take-profit rests as a limit); market style pays taker both ways plus the spread |

Sizing: `qty = min(equity × riskPerTradePct / (ref − stop), equity × maxPositionPct × leverage / ref)`.
That size is then multiplied by the strategy's adaptive bet size (`server/trading/adaptive.ts`, adaptive-v1), which
moves after every closed trade (×0.75 after a loss, ×1.25 after a win) and is clamped to [0.25, 1]. Because it never
exceeds 1 it can only shrink a position below what the policy allows; the `adaptive_size` check records the value used.
Since Dec 22 2026 a strategy's buy outside the ten most traded coins (dollars traded on Coinbase over 30 days) then gets half of
that (`server/trading/volume-tilt.ts`). Shorts and operator trades are not affected.

## Kill switch and flatten

- **Kill switch** (`POST /api/risk/kill`, button in the execution panel and RISK) blocks all new entries
  immediately and persists across restarts. Exits are still permitted so positions can be reduced.
- **Flatten** (`POST /api/risk/flatten`) closes every open paper position at the live book.
- Both are audited with actor and reason.

## Paper execution model

Two order styles, chosen with `AXON_ORDER_STYLE` (default `limit`):

- **Limit (default).** Entries are post-only limit buys at the live best bid. They rest and fill only from real
  Coinbase trades, under a conservative queue model:
  - the order joins the back of the displayed queue at its price; trades printed before it became active (placement
    \+ 250 ms) are ignored;
  - only sell-aggressor prints at our price consume the queue, and only the overflow fills us. Cancellations ahead of
    us are invisible and never credited, so the model fills later than reality, not earlier;
  - a print below our price means our level was cleared: the remainder fills at our price (never better);
  - if the displayed asks fall to or below our price, we fill at our price up to the crossing size;
  - trades with an unknown aggressor side never consume queue; if our level was not visible when we joined, only
    trade-throughs and crosses fill us. A touch is never a fill.
  - Unfilled entries are cancelled after `limitEntryTtlMs`. A partly filled entry keeps its position.
  - Once the entry is complete (or expires partly filled), a **take-profit rests** as a limit sell at the target under
    the same model. Stops and time stops are **market** orders: an exit must happen. A stop cancels the resting
    take-profit before it sells.
  - Maker fee 0.15% (`AXON_MAKER_FEE`) on resting fills, taker fee 0.25% (`AXON_TAKER_FEE`) on market fills. Both are
    assumptions; set them to your venue tier.
- **Market.** Approved orders fill after a 250 ms simulated latency by walking the **live** Coinbase L2 book at that
  moment. Every exit is a market order. Taker fee on both legs.

Both styles: longs are marked at the best bid; stops, targets and time stops are monitored on every book update.
Order states: `new → approved → submitted → filled | partially_filled | cancelled`, `new → rejected`, and for resting
orders `submitted → working → filled | partially_filled | cancelled`. Illegal transitions throw. On restart, every
non-terminal order (including resting limits) is cancelled with `restart_recovery` and never retried; open positions
then get a fresh resting take-profit. The kill switch cancels resting entries but keeps take-profits, since those only
reduce exposure. A resting entry counts as holding its instrument and reserves its notional in the exposure checks.

### Backtests use the same style

The backtester (LAB and A08 walk-forwards) simulates the configured style by default, with the same fees; LAB can
run either. Bar data has no queue or prints, so the limit model there is cruder and leans conservative:

- the buy rests at the signal bar's close for one bar (the live entry lives 120 s on 5m strategies, less than one bar; on 15m/1h strategies it lives exactly one bar) and fills
  only if that bar trades strictly below it, at the limit price. A touch is not a fill. Unfilled signals are counted
  as missed entries and reported as a fill rate;
- on the fill bar the stop is checked but the target is not, because the bar's high may have come before the fill;
- the take-profit fills as maker only on a trade-through, at the target price; stops and time stops pay taker fee
  plus slippage, and a stop wins when stop and target share a bar.

One way it is optimistic: a fill anywhere in the next 5 minutes counts, although the live order is cancelled after 2.

## Alpaca paper mirror (optional)

With Alpaca **paper** keys in `.env`, AXON copies its own paper decisions to an Alpaca paper account, so the same
decisions get a second, independent fill from a real broker's paper system. AXON's ledger stays the source of truth:
the mirror never decides anything, and nothing it sees feeds back into AXON's risk gate or positions.

Safety rails:
- The trading endpoint is the constant `https://paper-api.alpaca.markets`. If `APCA_API_BASE_URL` points anywhere
  else the mirror refuses to start. It also refuses any account whose number does not start with `PA` (paper).
- Keys are read server-side and sent only as request headers to Alpaca's paper and market-data hosts. No API
  response, log line, audit entry or database row contains them.
- The mirror only touches coins it opened. It skips, with a recorded reason, any coin the account already holds
  from outside AXON, and it never sells more than it bought.
- On restart it cancels only its own open orders (client ids starting `axon-`) and flattens only coins it opened
  that AXON no longer holds.

What it does:
- **Entry.** Same quantity, rounded down to Alpaca's increment. A limit entry rests at the lower of AXON's limit and
  Alpaca's best bid, so it is passive on Alpaca too. It is cancelled when AXON's entry is cancelled or expires, or
  after the same TTL. A market entry is sent as a market order. It skips when the coin is not tradable on Alpaca
  (XLM, ATOM and NEAR are not), is below the minimum size, is worth less than **$10** (Alpaca refuses smaller
  crypto orders), or buying power is short.
- **Take-profit.** While AXON has a resting take-profit, Alpaca rests a limit sell at the same target for what the
  Alpaca position holds. Alpaca takes crypto fees in the coin received, so that is slightly less than was bought.
  No take-profit is placed when that is worth under $10; AXON's exit then closes it at market.
- **Exit.** When AXON's position closes for any reason (stop, time stop, take-profit, flatten), or AXON holds nothing
  in that coin, the mirror cancels its open orders there and sells what it bought at market. A leftover worth
  under $10 cannot be sold on Alpaca; it is left as recorded dust and the coin is marked flat.
- **Refusals.** Alpaca answers a refused order (minimum value, buying power) with HTTP 403. That marks the one order
  rejected and the mirror carries on. Only a 401, or a 403 on a read, means bad keys and stops the mirror.

Alpaca's paper fills are themselves simulated (by Alpaca), so the comparison on EXEC is between two paper fill
models, not real executions. Gross P&L there is price-only, before fees, for both.

## Live trading

Not implemented. There is no code path that sends an order to an exchange with real money. The only keys AXON
accepts are the optional Alpaca paper keys above, which cannot reach a live account.
`/api/system` reports live trading as unavailable with the reason.

## Paper shorts (policy field `allowShort`, default 1)

The bot may open paper shorts: a short entry sells first and a buy (COVER) closes it. The gate runs the same checks
mirrored for direction: the stop must sit ABOVE the entry, the target BELOW it, the post-only limit must rest above the
best bid, and the cost check counts one period of the modelled borrow fee. Shorts are marked at the best ask and count
toward gross, asset and correlated exposure exactly like longs. Leverage stays at 1.

Borrow cost is an ASSUMPTION (`AXON_BORROW_FEE_4H`, default 0.02% of entry notional at open and every 4 h held),
shaped like a margin venue's rollover fee; it is charged at close and shown in the trade's fees. Shorts never reach the
Alpaca mirror (Alpaca crypto accounts cannot short); the mirror records each one as skipped with that reason.
Set `allowShort` to 0 through the risk policy API to return to long-only.
