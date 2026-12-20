// Page catalog for the navbar and command palette. `blocked` pages explain exactly why they are unavailable.
export interface PageDef { code: string; name: string; desc: string; blocked?: string; partial?: string }

export const PAGES: PageDef[] = [
  { code: 'MKT', name: 'Market Overview', desc: 'Cross-asset monitor: prices, returns, volatility, regime, funding, market cap' },
  { code: 'CHART', name: 'Charting', desc: 'Professional charts 1s–1M, indicators, drawings, alerts, multi-chart' },
  { code: 'FLOW', name: 'Order Flow', desc: 'Footprint, live tape, cumulative volume delta from real aggressor sides' },
  { code: 'LIQ', name: 'Liquidity', desc: 'Liquidity heatmap (recorded L2), depth ladder, liquidation prints' },
  { code: 'DERIV', name: 'Derivatives', desc: 'Kraken Futures perps: funding, open interest, basis, liquidations' },
  { code: 'XVEN', name: 'Cross-Venue', desc: 'Price deviation, spreads and depth across Coinbase, Kraken, Binance.US' },
  { code: 'HEAT', name: 'Heatmap', desc: 'Market-cap weighted treemap of 24h performance' },
  { code: 'CAP', name: 'Capital Rotation', desc: 'Sector performance and relative strength (taxonomy sectors-v1)', partial: 'Spot price/market-cap based; no on-chain or ETF flow data is configured.' },
  { code: 'RADAR', name: 'Opportunity Scanner', desc: 'Rule-based anomaly scanner findings (scanner-v1)' },
  { code: 'REGIME', name: 'Regime', desc: 'Trend / volatility / liquidity regime per asset with contributors' },
  { code: 'ALPHA', name: 'Candidates', desc: 'Strategy signals, orchestrator scoring and every rejection reason' },
  { code: 'AGENT', name: 'Agent Network', desc: 'Agent status, jobs, configuration, pause/resume' },
  { code: 'BOT', name: 'Bot Performance', desc: 'How the bot is doing: account return, every buy and sell, % per trade, keep/improve/retire reviews' },
  { code: 'TRADES', name: 'Bot Trades Visual', desc: 'Chart with every bot buy and sell marked, each round trip\'s result, and Mini Claude at the trading desk' },
  { code: 'STOCK', name: 'Stocks', desc: 'Paper stock trading: the 200-day trend rule on SPY, QQQ and 30 big US stocks, each chart against its average, and every trade' },
  { code: 'EXEC', name: 'Execution', desc: 'Paper orders, fills, state machine, slippage and latency' },
  { code: 'RISK', name: 'Risk', desc: 'Risk policy, gate decisions, kill switch, flatten' },
  { code: 'PORT', name: 'Portfolio', desc: 'Paper positions, equity curve, performance by strategy' },
  { code: 'LAB', name: 'Research Lab', desc: 'Backtests, walk-forward validation, parameter proposals' },
  { code: 'MEM', name: 'Memory', desc: 'Institutional memory search and point-in-time similar states' },
  { code: 'ORACLE', name: 'Analog Outcomes', desc: 'Empirical forward-return distribution of similar past states', partial: 'Not a forecast: shows what followed similar recorded states; sample grows as AXON runs.' },
  { code: 'NEWS', name: 'News', desc: 'Deduplicated, entity-tagged news with credibility and impact' },
  { code: 'FUND', name: 'Fundamentals', desc: 'Supply, market cap, FDV, rank from CoinGecko', partial: 'Token unlocks, revenue and treasury data need a provider that is not configured.' },
  { code: 'WHALE', name: 'Whales', desc: 'Large exchange prints (observed)', partial: 'On-chain whale/wallet tracking is blocked: no on-chain provider configured. Only exchange-reported large trades are shown.' },
  { code: 'OPT', name: 'Options', desc: 'Options volatility surface', blocked: 'No options data source is available in this build. Deribit (the main crypto options venue) restricts US persons, and no licensed alternative is configured. Nothing is simulated.' },
  { code: 'CAL', name: 'Calendar', desc: 'Economic and token-event calendar', blocked: 'No calendar provider is configured (macro calendars and token unlock schedules require a licensed feed). Federal Reserve press releases appear in NEWS.' },
  { code: 'GUIDE', name: 'Instruction Sheet', desc: 'How to read AXON, how the bot trades, keyboard, colours, setup' },
  { code: 'SYS', name: 'System', desc: 'Data source health, latency, logs and audit trail' },
];
export const pageByCode = new Map(PAGES.map((p) => [p.code, p]));
