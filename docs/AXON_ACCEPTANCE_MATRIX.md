# AXON acceptance matrix

Status key: **Verified**: exercised by a test or observed working against live data during this build.
**Implemented**: built and wired, but not independently verified beyond typecheck and manual use.
**Partial**: works within a stated limit. **Blocked**: needs data or access this build does not have.

| # | Requirement | Status | Evidence |
|---|---|---|---|
| 1 | Crypto-only, multi-venue live market data | Verified | Boot checks: Coinbase (16 books), Kraken (CRC32 checksums verified, 0 mismatches), Binance.US, Kraken Futures all `ok` |
| 2 | Real data only, nothing fabricated | Verified | `tests/candles.test.ts`: no-trade intervals produce no candle, malformed trades excluded; heatmap shades gaps instead of bridging them |
| 3 | Stale data marked | Verified | Observed after host sleep: watchlist ⚠, status-bar dots, `stale` / `offline` health; ladder `stale Ns`; books invalidated on disconnect |
| 4 | Every chart labelled with its source | Implemented | Chart legend `SRC: … · coverage from … · as of …`; each page footer names its sources |
| 5 | Timeframes 1s–1M | Verified | Candles fetched live for 5s (trades), 1m–1h (official), 3m/4h (resampled), 1d, 1w, 1M; UTC alignment tests |
| 6 | Indicators validated against a reference | Verified | `tests/indicators.test.ts` vs independent Python (`tests/reference/indicators_ref.py`), tolerance 1e-9; mutation check caught a changed EMA seed |
| 7 | Persistent drawings | Implemented | hline / trend / ray / rect / fib via chart primitive, stored per instrument+timeframe at `/api/drawings/:key` |
| 8 | Multi-chart, depth ladder, alerts | Implemented | CHART layouts 1×1 / 1×2 / 2×2; ladder; price alerts evaluated server-side on ticks |
| 9 | Order flow: footprint, tape, CVD | Verified (visual) | FLOW renders from live trades with exchange aggressor side |
| 10 | Liquidity heatmap and liquidations | Partial | Heatmap from 1 Hz L2 recording starting at server start; liquidations limited to Kraken Futures prints |
| 11 | Derivatives: funding, OI | Verified | Kraken Futures 16 perps polled every 5 s |
| 12 | Cross-venue comparison | Verified | Deviation from cross-venue median, fresh venues only; scanner raises outliers |
| 13 | News: dedupe, tagging, untrusted handling | Verified | `tests/news-memory.test.ts`: sanitization, injected instructions inert, link scheme filter, ambiguous-ticker rules |
| 14 | Agents 01–09 (+A10) with real status | Verified | AGENT page reads the runtime; jobs persisted with duration and errors; A05 shown `BLOCKED` with reason |
| 15 | Persistent memory, point-in-time | Verified | Memory test: outcomes with `availableAt` after the query time are excluded |
| 16 | Backtests with walk-forward | Verified | `tests/backtest.test.ts` (next-bar entry, stop-first, gap fills, fees, no lookahead; limit entries: touch ≠ fill, trade-through at the limit, expiry, no target on the fill bar, maker take-profit, gap fills; 6 mutations caught); A08 ran walk-forward on live history (BTC trend_pullback: 69 OOS trades, negative expectancy, no proposal created) |
| 17 | Proposals need human approval | Implemented | Proposals only when OOS trades ≥ 20, expectancy > 0, PF > 1.1, bootstrap p05 > −5%; approve/reject in LAB |
| 18 | Paper trading by default | Verified | Only executor is the paper engine; `paper.mode === 'paper'` test |
| 19 | Live trading disabled | Verified | No exchange order code path; `/api/system` reports unavailable; gate rejects any mode ≠ paper |
| 20 | Deterministic risk gate | Verified | `tests/risk.test.ts`: 17 individual rejection paths, fail-closed on missing book, pure function |
| 21 | Kill switch | Verified | Test: blocks entries, allows exits; persisted setting; audited |
| 22 | Idempotent orders, restart recovery | Verified | `tests/paper.test.ts`: duplicate client id → no second order; in-flight orders cancelled with `restart_recovery`; open positions reload after restart |
| 22a | Full paper trade lifecycle, partial fills, reconciliation | Verified | `tests/paper-lifecycle.test.ts` (9 tests) and a live run: `scripts/prove-paper-trade.ts` filled and exited a BTC-USD paper trade on the live Coinbase book; ledger reconciled |
| 22b | Limit orders (post-only entry, resting take-profit) | Verified | `tests/paper-limit.test.ts` (13 tests, mutation-checked) and a live run: `scripts/prove-paper-trade.ts --limit` rested at the bid, was filled by a real trade-through, and the ledger reconciled |
| 22c | Alpaca paper mirror (optional) | Verified live | `tests/alpaca-mirror.test.ts` (10 tests against a fake Alpaca API that enforces Alpaca's $10 minimum and decimal formats): paper endpoint and paper account only, passive entry price, increments, skips coins held outside AXON, follows AXON's cancels and exits, restart cleans up only its own orders, a refused order does not stop the mirror, keys never exposed. Live on Dec 8 against a real Alpaca paper account (`bun run scripts/check-alpaca.ts --order`): account verified as paper, 13 of 16 coins tradable, quotes read, one $11 limit buy accepted, read back by client id and cancelled. The first live run found two bugs the fake missed (orders under $10 refused with 403, which stopped the mirror; float drift in prices), both fixed. Live with AXON on Dec 8: two AXON shorts (SOL, ETH) skipped with the reason recorded (Alpaca crypto cannot be shorted); one AXON long (AAVE, about $37k) mirrored as a passive limit buy at Alpaca's bid ($87.96 against AXON's $88), which did not fill on Alpaca before AXON's stop, so the mirror cancelled it and the account was left flat. The first full cycle followed at 22:55: AXON BTC long, 0.25857 BTC. Alpaca filled the passive entry at $47,671.60 (1.4 bp better than AXON's $47,678.09), rested a take-profit sized to what it held after the fee taken in BTC (resized as the entry filled), then, when AXON's take-profit filled in its simulation and Alpaca's had not, cancelled it and sold the 0.258182144 BTC held at market ($47,947.44, 9.3 bp below AXON's exit). The account ended flat, +$21.77 after Alpaca's fees |
| 23 | 1–5 trades/hour target, never forced | Verified | Observed live: 11 candidates, 9 rejected (score < 60 or regime mismatch), 2 refused by the gate (ATOM order would be 252% of visible depth). Zero trades placed, none forced |
| 24 | Loading screen from real readiness checks | Verified | 18 boot checks with timings; degraded entry allowed with warnings |
| 25 | Keyboard shortcuts and command palette | Implemented | ⌘K palette, `/` command line, Alt shortcuts |
| 26 | Resizable, collapsible panels | Implemented | Splitters persisted in localStorage; collapsed rails |
| 27 | Local API security | Verified | `tests/api-security.test.ts`: header + local-origin checks, rate limit, JSON never emits NaN |
| 28 | No secrets in the frontend | Verified | No live exchange credentials exist. The optional LLM key and Alpaca paper keys are read server-side only; `tests/alpaca-mirror.test.ts` checks the Alpaca keys appear in no API output, log, audit entry or database row |
| 29 | Options page | Blocked | No US-accessible options source |
| 30 | Calendar page | Blocked | No calendar provider |
| 31 | On-chain / whale wallets | Blocked | No on-chain provider; WHALE shows exchange large prints only |
| 32 | LLM-written analysis | Partial | Optional; deterministic briefs without `ANTHROPIC_API_KEY`, labelled as such |
