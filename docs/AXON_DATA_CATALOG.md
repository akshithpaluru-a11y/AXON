# AXON data catalog

Every number in AXON comes from one of the sources below or is computed from them. Nothing is synthesized.
All sources are public endpoints reachable from the US without credentials. "Stale after" is the threshold at
which a source's health becomes `stale` (shown in the status bar, SYS page and, for prices, a ⚠ marker).

## Live sources

| Source id | Endpoint | Data | Feeds | Stale after |
|---|---|---|---|---|
| `coinbase` | `wss://ws-feed.exchange.coinbase.com` (ticker, matches, level2_batch, heartbeat) + Exchange REST candles | Last price, 24h stats, every trade with aggressor side, full L2 book, official OHLCV | Watchlist, charts, tape, footprint, CVD, heatmap, depth ladder, bars for agents and research, **paper fills** | 10 s |
| `kraken` | `wss://ws.kraken.com/v2` (ticker, trade, book depth 25) + REST OHLC | Price, trades, L2 book with CRC32 checksum verification on every update | Charts, cross-venue, book ladder | 15 s |
| `binanceus` | Binance.US WS (trade, 24h ticker) | Price and trades for USD pairs. **No book subscription** | Cross-venue deviation, charts, tape | 30 s |
| `krakenfut` | `https://futures.kraken.com/derivatives/api/v3/tickers` polled every 5 s; historical funding v4 | Perp mark/index, funding (relative hourly rate), open interest | DERIV, MKT funding column, scanner | 20 s |
| `krakenfut-ws` | Kraken Futures WS trade feed | Trades flagged as liquidations | LIQ liquidation prints, top bar LIQ 15M | 60 s |
| `coingecko` | `api.coingecko.com/api/v3/global`, `/coins/markets`, polled every 3 min | Total market cap, dominance, 24h volume, per-asset market cap, supply, FDV, 1h/7d change | Top bar, MKT, HEAT, CAP, FUND | 10 min |
| `feargreed` | `api.alternative.me/fng/` | Crypto Fear & Greed index (daily) | Top bar, brief | 26 h |
| `news` | RSS: CoinDesk, Cointelegraph, Decrypt, The Block, Federal Reserve press | Headline, link, short excerpt, publish time | NEWS, intel stream, A09 score penalty | 20 min |

## Derived data (computed locally)

| Dataset | Computed from | Notes |
|---|---|---|
| Sub-minute candles (1s, 5s, 15s, 30s) | Live trade tape | Coverage starts when AXON starts receiving trades; earlier history is not reconstructed and the chart says so |
| 3m, 4h, 1w, 1M candles | Official 1m / 1h / 1d venue candles, resampled | Leading partial buckets are dropped; weeks start Monday 00:00 UTC; months on the 1st |
| Indicators | Candles | Conventions documented in `shared/indicators.ts`, verified against `tests/reference/indicators_ref.py` |
| Features, regime | Official closed bars (1m/5m/15m/1h) | Regime rules `rules-v1`; contributors shown on REGIME |
| Footprint, CVD | Trade tape with exchange-reported aggressor side | Unknown-side volume kept separately, never assigned |
| Liquidity heatmap | L2 book sampled at 1 Hz (top 50 levels, 30 min) | Starts at server start; gaps (sleep, disconnect) are shaded, not bridged |
| Cross-venue deviation | Fresh venue prices only | Explicitly "not an executable arbitrage" |
| Memory analogs (ORACLE) | Stored feature vectors + later-observed outcomes | Point-in-time: an outcome is used only after its `availableAt` time |

## Freshness and failure rules

- A source with no message inside its threshold becomes `stale`; a closed socket becomes `offline`.
  Reconnects use jittered exponential backoff (1 s → 30 s), a 10 s connect timeout, and a watchdog that forces a
  reconnect if an open socket goes quiet.
- On disconnect, the venue's L2 books are invalidated and the invalidation is published, so no consumer treats
  the last snapshot as live. The ladder badge reads `live`, `stale Ns` or `invalid`.
- The risk gate independently refuses orders when the reference venue is not live or the book is older than
  `maxQuoteAgeMs` (5 s).
- Malformed WebSocket frames are counted and dropped, never coerced.

## Blocked or partial

| Capability | Status | Reason | What would unblock it |
|---|---|---|---|
| Binance.com, Bybit, OKX, Hyperliquid feeds | Blocked | Not accessible to US persons / geo-restricted | Non-US deployment with appropriate access |
| Options (OPT page) | Blocked | Deribit restricts US persons; no other options source configured | A licensed options data feed |
| Economic + token-unlock calendar (CAL page) | Blocked | Requires a licensed calendar provider | Provider key |
| On-chain (A05, WHALE wallet tracking, exchange flows) | Blocked | No indexed on-chain provider configured | Glassnode / Arkham / Nansen-class API key |
| Fundamentals beyond CoinGecko (FUND) | Partial | Revenue, treasury, unlock data need a provider | Provider key |
| Capital rotation (CAP) | Partial | Uses spot price and market cap only; no ETF or on-chain flows | Flow data provider |
| Binance.US order book | Not subscribed | Ticker + trades only, to keep the session light | Enable `depth` stream |
| LLM-written briefs | Off by default | Needs `ANTHROPIC_API_KEY`; deterministic briefs otherwise | Set the key |
