# AXON engineering report

Build date: 2026-12-07. Scope: the AXON master prompt, the visual reference book and `Axon.Main`.
Codebase: ~9,500 lines of TypeScript plus the Python reference. 24 terminal pages, 10 agents, 123 tests.

## Summary

AXON runs locally as a dense, Bloomberg-style crypto terminal on live data from Coinbase, Kraken, Binance.US
and Kraken Futures, plus CoinGecko, Fear & Greed and five RSS feeds. Agents analyse the market continuously.
Strategy signals go through a transparent score and then an independent risk gate into a **paper** engine that
fills against the live order book. Live trading does not exist in this build.

During verification, 11 strategy candidates appeared. 9 were rejected by the orchestrator (score below 60 or
regime mismatch). The risk gate refused the other 2: an ATOM-USD order would have been 252% of the visible
depth within 50 bps, with 49 bps estimated slippage and costs of 248% of the target distance. No trades were
placed and none were forced. A08's walk-forward research on real history found negative out-of-sample
expectancy for the current strategies (for example BTC trend_pullback: 69 OOS trades), so it proposed no
parameter changes. This is the system working as specified: it does not manufacture activity.

Overnight on 2026-12-07 (UTC), with limit entries as the default, the strategies traded on their own for the first
time. Five candidates passed the score and the gate and were placed as post-only limit buys. Two expired unfilled and
three filled: UNI-USD (trend_pullback) stopped out for −$210.50, XRP-USD (breakout_volume) hit its time stop for
−$47.57, and SOL-USD (trend_pullback) hit its time stop for +$5.47. Net −$252.61, of which $179.56 was fees. Over the
same period the gate refused 36 other entries. Three trades say nothing statistically; they are consistent with the
negative walk-forward results below.

Before any strategy had produced a trade, the execution loop was proven separately on 2026-12-07 with
`scripts/prove-paper-trade.ts` on the live Coinbase BTC-USD book, in an isolated database. The gate approved the
entry (22/22 checks); it filled 0.31841563 BTC at $47,108.24 254 ms after the signal, was monitored on every book
update, exited at $47,097.00 on its 20-second time stop, and the ledger reconciled (cash = start + realized,
−$78.57). Of that loss, $74.99 was fees: at the assumed 0.25% taker fee, a round trip costs 0.5%, which is the
main obstacle for any short-horizon strategy. The entry in that run was created by the script, not by a strategy
signal, so it proves execution, not a strategy.

Limit orders were then added, and are now the default entry style: a post-only buy that rests at the best bid and
fills only from real trades, plus a resting take-profit (details in the [risk policy](AXON_RISK_POLICY.md)). The
`--limit` proof run on 2026-12-07 rested 0.31758318 BTC at the live bid of $47,231.72 with 0.00022 BTC queued ahead.
460 ms later a real Coinbase print at $47,228.71 traded through that price, so the order filled in full at
$47,231.72 as maker (fee $22.50). The take-profit then rested at $48,176.35. At the 60-second time stop it was
cancelled and the position sold at market at $47,175.97 (fee $37.46). The ledger reconciled at −$77.66: −$17.71 of
price move and $59.96 of fees, against $74.99 of fees for the same size with two taker legs. The fill also shows
the usual cost of resting bids: they fill when price is falling through them (MAE −16 bps within the minute).

The backtester now models limit entries too (rules in the [risk policy](AXON_RISK_POLICY.md)), and A08 researches
with the configured style. `scripts/compare-entry-styles.ts` re-ran the 4-fold walk-forward for all three strategies
on BTC, ETH and SOL (14 days of Coinbase 5m bars, parameters re-chosen per fold under each style). Limit entries cut
fees from about $74 to $55 per trade and shrank the out-of-sample loss in all 9 cases, by 6% to 63%
(for example ETH trend_pullback: −$4,760 → −$2,529 over 69–71 trades). Fill rates were 86–100%. **Every combination
still lost money out of sample** (profit factor 0.08–0.47), so the strategy set remains unfit to trade and A08 still
proposes nothing. Two cases (ETH trend_pullback and breakout_volume) were slightly positive before fees, which is
where research should look next.

## Implemented and verified

| Area | Verification |
|---|---|
| Venue adapters with reconnect, watchdog, connect timeout | Observed recovering after repeated host sleeps; all sockets back within ~5 s of wake |
| L2 books with integrity checks | Kraken: 178,936 CRC32 checksums verified, 0 failures. Crossed/empty detection tested |
| Candles 1s–1M with no fabrication | 9 candle tests (dedupe, out-of-order, gaps, outages, partial buckets, UTC weeks/months) |
| Indicators | Bit-for-bit (1e-9) against an independent Python implementation; mutation check confirmed the test catches a changed EMA seed |
| Risk gate | 21 tests: every rejection path, fail-closed on a missing book, kill switch blocks entries but allows exits, pure function |
| Paper ledger | Idempotent client order ids, persisted rejection reasons, restart recovery cancels in-flight orders, policy changes need a reason |
| Full trade lifecycle | 9 tests on a fixture book: entry fill, target, stop, time stop, exit retry after a stale book, partial entry and partial exit, kill switch + flatten, restart with open positions, ledger reconciliation. Plus the live proof run above |
| Limit orders | 13 tests: post-only rejection, queue position (pre-activation, buy-side and unknown-side prints ignored), overflow fill, trade-through, book cross, resting take-profit (a touch is not a fill), stop cancelling the take-profit, expiry with and without a partial fill, reserved exposure, kill switch, restart re-placing take-profits, fee-complete ledger. Mutation checks: crediting the queue, removing trade-through fills, or letting unknown-side prints fill each fail the suite. Plus the live `--limit` run above |
| Alpaca paper mirror | 8 tests against a fake Alpaca API: refuses non-paper endpoints and accounts, rests entries at min(AXON limit, Alpaca bid), rounds to Alpaca increments, skips coins held outside AXON, cancels with AXON, take-profit sized to what Alpaca holds, cancel + close when AXON exits, restart cancels only its own orders, keys never exposed. 6 mutations each fail the suite. Not yet run against the real API (no keys on this machine) |
| Backtester | Next-bar-open entries, stop-first ordering, gap fills, two-leg fees, no lookahead; mutation check confirmed. Limit entries: 6 tests (touch is not a fill, trade-through fills at the limit, expiry, no target credit on the fill bar, maker take-profit on trade-through only, gap fills); 6 mutations each fail the suite |
| News and memory | Sanitization, injected instructions inert, link filtering, ambiguous tickers; point-in-time memory excludes future outcomes |
| API security | Loopback bind, client header and local-origin checks, rate limit, NaN-safe JSON |
| Boot sequence | 18 real readiness checks; latest boot: 15 ok, LLM warn (no key), on-chain and live blocked as expected |
| UI | All 24 pages load without errors (headless browser screenshots); render errors are contained per panel by error boundaries |

## Defects found and fixed during verification

1. **Blank screen on reload.** Store selectors returned a new `[]` each call, which caused an infinite render
   loop (React #185). Replaced with stable empty constants and added error boundaries around every region.
2. **Stale order book shown as VALID.** After a disconnect the last snapshot kept its `valid` flag. Books are
   now invalidated and republished on socket close, and the ladder shows `live` / `stale Ns` / `invalid` from the
   book's age. (The risk gate already refused stale books, so paper orders were never at risk.)
3. **Duplicate strategy evaluation after a backfill.** A bar refresh emitted one close event per new bar, so
   after a sleep the same window was evaluated many times (BCH: 5 duplicate candidates). It now emits once per
   refresh, and each bar is evaluated once. The client-order-id dedupe had already prevented duplicate orders.
4. **Risk policy changes accepted without a reason.** Now refused, with a test.
5. **A position could get stuck open forever.** Exit orders reused one client id per position, which is a unique
   column. If an exit was rejected once (for example on a stale book) or only partly filled, every retry failed
   with a database error, so the stop was no longer enforced. Each exit attempt now gets its own id. Found by the
   lifecycle tests.
6. **Partial exits mis-stated P&L.** After a partial exit the entry fee was charged again on the remainder and the
   final realized P&L counted only the last chunk. Fees are now allocated pro rata and P&L accumulates across
   chunks; a test checks the total against every fill.
7. UI fixes: footprint cell overflow (compact quantities), agent task column width, heatmap line drawn across
   feed gaps (now broken and shaded), treemap caption overlapping tiles, and "20794 days ago" for never-set
   timestamps.

## Blocked (needs data or access not available here)

| Item | Why | To unblock |
|---|---|---|
| Live trading | Out of scope by design; no exchange credentials | Separate, reviewed build with key custody, venue adapters and kill-switch drills |
| Options page | Deribit restricts US persons; no licensed alternative | Options data license |
| Calendar page | No calendar provider | Provider key |
| On-chain agent (A05), wallet whales, exchange flows | No on-chain provider | Glassnode/Arkham/Nansen-class key |
| Binance.com, Bybit, OKX, Hyperliquid | Not accessible from the US | Non-US deployment |
| LLM-written briefs | Optional; no `ANTHROPIC_API_KEY` set | Set the key (briefs use computed facts only) |

## Known limitations

- Sub-minute candles, footprint, CVD and the liquidity heatmap start when the server starts. Earlier history is
  not reconstructed, and the UI says so.
- Liquidations come only from Kraken Futures prints, so they understate market-wide liquidations.
- Binance.US prices are often thin. Its frequent cross-venue deviations are real, and are flagged "not an
  executable arbitrage".
- The orchestrator score (`orch-v1`) is a transparent rule set, not a fitted model. Its rules are listed on ALPHA.
- Fees dominate short trades. With limit entries a round trip costs 0.30% when the take-profit fills as maker, and
  0.40% when a stop or time stop exits at market (market style: 0.50%). Both rates are assumptions to set to the real
  venue tier. The fill model cannot see cancellations ahead in the queue, so it fills later than reality,
  and it does not model the price impact of our own resting order.
- The backtester's limit model works from 5m bars, not prints: a fill anywhere in the next bar counts although the
  live order expires after 2 minutes, which is why fill rates come out at 86–100%. That makes it somewhat
  optimistic on fills; it is conservative elsewhere (trade-through only, no target credit on the fill bar).
- The current strategy set shows negative out-of-sample expectancy on recent history, so expect few or no
  paper trades until research finds something that survives walk-forward.
- Verified in headless Chromium at 1600×900 only; no other browsers or screen sizes were tested.

## How to run

```bash
npm install
```

```bash
npm start
```

Open http://127.0.0.1:7340. See the [runbook](RUNBOOK.md) for operations and the
[acceptance matrix](AXON_ACCEPTANCE_MATRIX.md) for requirement-by-requirement status.
