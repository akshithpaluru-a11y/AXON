# AXON engineering report

Build date: 2026-12-07. Scope: the AXON master prompt, the visual reference book and `Axon.Main`.
Codebase: ~7,900 lines of TypeScript plus the Python reference. 24 terminal pages, 10 agents, 66 tests.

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

## Implemented and verified

| Area | Verification |
|---|---|
| Venue adapters with reconnect, watchdog, connect timeout | Observed recovering after repeated host sleeps; all sockets back within ~5 s of wake |
| L2 books with integrity checks | Kraken: 178,936 CRC32 checksums verified, 0 failures. Crossed/empty detection tested |
| Candles 1s–1M with no fabrication | 9 candle tests (dedupe, out-of-order, gaps, outages, partial buckets, UTC weeks/months) |
| Indicators | Bit-for-bit (1e-9) against an independent Python implementation; mutation check confirmed the test catches a changed EMA seed |
| Risk gate | 21 tests: every rejection path, fail-closed on a missing book, kill switch blocks entries but allows exits, pure function |
| Paper ledger | Idempotent client order ids, persisted rejection reasons, restart recovery cancels in-flight orders, policy changes need a reason |
| Backtester | Next-bar-open entries, stop-first ordering, gap fills, two-leg fees, no lookahead; mutation check confirmed |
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
5. UI fixes: footprint cell overflow (compact quantities), agent task column width, heatmap line drawn across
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
