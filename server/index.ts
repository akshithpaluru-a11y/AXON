// AXON server entry. Starts the local HTTP/WS server first so the loading screen can watch the real boot
// sequence, then brings up storage, feeds, history, agents and the research sandbox.
import { openDb, getDb, pruneHistory } from './core/db';
import { log, now } from './core/util';
import { startLogCap } from './core/logcap';
import { INSTRUMENTS, ASSET_IDS, primaryId } from './core/registry';
import { boot, waitFor } from './boot';
import { dispatch, isLocalOrigin, isDemo } from './api/http';
import { createGate, MIN_PASSWORD_LEN } from './api/gate';
import { wsHandlers, startWs } from './api/ws';
import './api/routes-market';
import './api/routes-trading';
import './api/routes-perf';
import { startReviews } from './trading/review';
import { hub } from './market/hub';
import { startCoinbase } from './adapters/coinbase';
import { startKraken, krakenStats, KRAKEN_BOOK_ASSETS } from './adapters/kraken';
import { startBinanceUS } from './adapters/binanceus';
import { startKrakenFutures, perps } from './adapters/krakenfut';
import { startMacro, macro } from './adapters/macro';
import { seedBars, startBarLoop, deepenHourly, bars, BAR_TFS } from './analytics/bars';
import { forgetBreadth, marketBreadth } from './trading/market-gate';
import { forgetPlaces } from './trading/volume-tilt';
import { seedMinuteStores, reconcileMinutes } from './market/candles';
import { startHeatmapRecorder } from './market/flow';
import { startAlerts } from './market/alerts';
import { paper } from './trading/paper';
import { alpacaMirror } from './broker/mirror';
import { equityTrend } from './broker/equity-trend';
import { seedStrategies, listStrategies, runResearch, setStrategyStage } from './trading/research';
import { agents } from './agents/runtime';
import { A01, A02, A04 } from './agents/intel-agents';
import { startTradingAgents } from './agents/trading-agents';
import { llmStatus } from './agents/llm';
import { shared } from './agents/state';
import { startPowerWatch } from './core/power';
import { startDiskWatch } from './core/disk';
import { existsSync } from 'node:fs';
import { join, normalize } from 'node:path';

const PORT = Number(process.env.AXON_PORT ?? 7340);
const HOST = process.env.AXON_HOST ?? '127.0.0.1';
const gate = createGate();
// Fail closed: a server reachable beyond this machine must have a strong dashboard password, unless it is the public
// read-only demo (AXON_DEMO=1), where the API refuses every change, nothing trades and no broker keys are loaded.
const DEMO = isDemo();
if (DEMO && process.env.AXON_ALPACA?.toLowerCase() !== 'off') {
  console.error('AXON_DEMO=1 needs AXON_ALPACA=off: a public demo must never mirror to a broker account. Refusing to start.');
  process.exit(1);
}
if (!/^(127\.0\.0\.1|localhost|::1)$/.test(HOST) && !DEMO && !(gate.on && (process.env.AXON_PASSWORD ?? '').length >= MIN_PASSWORD_LEN)) {
  console.error(`AXON_HOST=${HOST} exposes AXON beyond this machine; set AXON_PASSWORD (${MIN_PASSWORD_LEN}+ characters) first. Refusing to start.`);
  process.exit(1);
}
const DEMO_STRATEGIES = ['breakout_week', 'momentum_24h'];
const SERVE_WEB = process.env.AXON_SERVE_WEB === '1';
const DIST = join(import.meta.dir, '..', 'web', 'dist');

const CHECKS: [string, string][] = [
  ['db', 'Local database (SQLite WAL) + migrations'],
  ['paper', 'Paper ledger recovery'],
  ['registry', 'Instrument registry'],
  ['coinbase', 'Coinbase Exchange WebSocket (ticker, matches, level2)'],
  ['kraken', 'Kraken Spot WebSocket v2 (book checksum verified)'],
  ['binanceus', 'Binance.US WebSocket (trades, ticker)'],
  ['krakenfut', 'Kraken Futures (funding, OI, liquidations)'],
  ['macro', 'CoinGecko global + Fear & Greed'],
  ['bars', `Official closed bars (${BAR_TFS.join('/')} x ${ASSET_IDS.length} coins)`],
  ['minutes', 'Live 1m candle stores seeded'],
  ['features', 'Features + regime classification'],
  ['news', 'News feeds (RSS)'],
  ['strategies', 'Strategy registry'],
  ['sandbox', 'Research sandbox (worker self-test)'],
  ['alpaca', 'Alpaca paper broker (optional mirror)'],
  ['stocks', 'Stock 200-day trend rule (Alpaca paper, or signals only)'],
  ['agents', 'Agent runtime'],
  ['llm', 'LLM synthesis (optional)'],
  ['onchain', 'On-chain provider'],
  ['live', 'Live trading'],
];
for (const [id, label] of CHECKS) boot.define(id, label);

const server = Bun.serve({
  hostname: HOST,
  port: PORT,
  idleTimeout: 120,
  async fetch(req, srv) {
    const url = new URL(req.url);
    if (url.pathname === '/healthz') return new Response('ok');
    const denied = await gate.handle(req, url);
    if (denied) return denied;
    if (url.pathname === '/ws') {
      if (!isLocalOrigin(req.headers.get('origin'))) return new Response('forbidden', { status: 403 });
      return (srv as any).upgrade(req, { data: { subs: new Set<string>() } }) ? undefined : new Response('upgrade failed', { status: 400 });
    }
    if (url.pathname.startsWith('/api/')) return dispatch(req, url);
    if (SERVE_WEB) {
      const rel = normalize(url.pathname === '/' ? '/index.html' : url.pathname).replace(/^(\.\.[/\\])+/, '');
      const file = join(DIST, rel);
      if (file.startsWith(DIST) && existsSync(file)) return new Response(Bun.file(file));
      return new Response(Bun.file(join(DIST, 'index.html')));
    }
    return new Response('AXON API. Run the web UI with `bun run dev`.', { status: 200 });
  },
  websocket: wsHandlers as any,
});
startWs(server as any);
log('info', 'boot', `AXON listening on http://${HOST}:${PORT}`);

async function main() {
  startLogCap(); // first: a runaway log must never fill the disk
  await boot.run('db', async () => { const r = openDb(); return ['ok', `schema v${r.version}${r.migrated ? ` (${r.migrated} migration(s) applied, backup taken)` : ''}`]; });
  // The demo trades nothing, but the paper engine still manages positions left open in its database. Its own starts
  // empty, so an open one means it was pointed at someone's real AXON database: stop before touching it.
  if (DEMO && (getDb().query("SELECT COUNT(*) AS n FROM positions WHERE status='open'").get() as { n: number }).n) {
    console.error('AXON_DEMO=1 found open positions in this database (AXON_DB). The demo needs its own empty database. Refusing to start.');
    process.exit(1);
  }
  await boot.run('paper', async () => { const r = paper.init(); startReviews(); return ['ok', `${r.positions} open paper position(s); ${r.recoveredOrders} in-flight order(s) cancelled (not retried); kill switch ${paper.killed ? 'ON' : 'off'}; policy v${paper.policyVersion}`]; });
  await boot.run('registry', async () => ['ok', `${ASSET_IDS.length} assets, ${INSTRUMENTS.length} instruments across 4 venues`]);

  startCoinbase();
  void startKraken();
  startBinanceUS();
  startKrakenFutures();
  const macroP = startMacro();

  await Promise.all([
    boot.run('coinbase', async () => {
      const ok = await waitFor(() => !!hub.tickers.get('coinbase:BTC-USD')?.last && !!hub.books.get('coinbase:BTC-USD')?.valid, 20_000);
      const n = [...hub.books.keys()].filter((k) => k.startsWith('coinbase:')).length;
      return ok ? ['ok', `live; ${n} books, BTC ${hub.tickers.get('coinbase:BTC-USD')?.last}`] : ['fail', 'no ticker/book within 20s'];
    }),
    boot.run('kraken', async () => {
      if (!KRAKEN_BOOK_ASSETS.length) {
        const ok = await waitFor(() => !!hub.tickers.get('kraken:BTC/USD')?.last, 25_000);
        return ok ? ['ok', 'live (ticker + trades; book feed off to save CPU)'] : ['warn', 'no ticker within 25s'];
      }
      const ok = await waitFor(() => krakenStats.checksumOk > 0, 25_000);
      return ok ? ['ok', `live; books for ${KRAKEN_BOOK_ASSETS.join(', ')}; ${krakenStats.checksumOk} checksums verified, ${krakenStats.checksumFail} mismatches`] : ['warn', 'no verified book within 25s'];
    }),
    boot.run('binanceus', async () => {
      const ok = await waitFor(() => !!hub.tickers.get('binanceus:BTCUSD')?.last, 20_000);
      return ok ? ['ok', 'live (trades + ticker; no book subscription)'] : ['warn', 'no data within 20s'];
    }),
    boot.run('krakenfut', async () => {
      const ok = await waitFor(() => perps.size > 0, 20_000);
      return ok ? ['ok', `${perps.size} perpetuals; funding + OI polled every 5s; liquidations from trade feed`] : ['warn', 'no perp state within 20s'];
    }),
    boot.run('macro', async () => {
      await Promise.race([macroP, Bun.sleep(20_000)]);
      if (!macro.global) return ['warn', 'CoinGecko unavailable; market-cap fields will show as unavailable'];
      return ['ok', `total mcap $${(macro.global.totalMcapUsd / 1e12).toFixed(2)}T; F&G ${macro.sentiment ? macro.sentiment.value : 'unavailable'}`];
    }),
    boot.run('bars', async () => {
      const n = await seedBars();
      startBarLoop();
      void deepenHourly().then(() => { forgetBreadth(); forgetPlaces(); }); // the market filter's 50-day average and the most traded coins, from memory (bars.ts)
      // Take the market reading every hour even when nothing asks for it: it is what stands in after an outage, and signals
      // alone can be a day apart. Cached for the hour, so most of these calls do nothing.
      setInterval(() => { try { marketBreadth(now(), ASSET_IDS, bars); } catch (e) { log('warn', 'market-gate', `hourly reading failed: ${(e as Error).message}`); } }, 5 * 60_000);
      // every coin x timeframe must load; the old "n >= 60 of 64" dated from 16 coins and passed with 100 of 160 missing
      const want = ASSET_IDS.length * BAR_TFS.length;
      const hourly = ASSET_IDS.filter((a) => bars(a, '1h').length > 0).length;
      return [n === want ? 'ok' : n > 0 ? 'warn' : 'fail', `${n}/${want} series (${hourly}/${ASSET_IDS.length} coins with 1h)`];
    }),
  ]);

  await boot.run('minutes', async () => {
    const ids = ASSET_IDS.map(primaryId);
    const n = await seedMinuteStores(ids);
    setInterval(() => void reconcileMinutes(ids), 5 * 60_000);
    startHeatmapRecorder(['coinbase:BTC-USD', 'coinbase:ETH-USD', 'coinbase:SOL-USD', 'kraken:BTC/USD']);
    startAlerts();
    return [n === ids.length ? 'ok' : 'warn', `${n}/${ids.length} Coinbase 1m stores seeded; reconciliation every 5 min`];
  });

  await boot.run('features', async () => {
    const r = await A01.job('boot: initial feature pass', A01.def.run!);
    await A04.job('boot: initial technical pass', A04.def.run!);
    const ok = [...shared.features.values()].filter((f) => f.quality !== 'insufficient').length;
    return r ? [ok >= ASSET_IDS.length - 2 ? 'ok' : 'warn', `${ok}/${ASSET_IDS.length} assets with sufficient data; ${r.summary}`] : ['fail', 'feature pass failed'];
  });

  await boot.run('news', async () => {
    const r = await A02.job('boot: initial ingest', A02.def.run!);
    return r ? ['ok', r.summary] : ['warn', 'news ingest failed; will retry on schedule'];
  });

  await boot.run('strategies', async () => {
    seedStrategies();
    if (DEMO) { // a fresh database seeds these as research; the demo shows their signals too (it places no trades)
      for (const x of listStrategies()) if (DEMO_STRATEGIES.includes(x.id) && x.stage === 'research') setStrategyStage(x.id, 'paper', 'demo: signals only');
    }
    const s = listStrategies();
    return ['ok', `${s.length} strategies; paper-approved: ${s.filter((x) => x.approved_modes.includes('paper')).map((x) => `${x.id}@${x.version}`).join(', ')}`];
  });

  await boot.run('sandbox', async () => {
    const b = bars('BTC', '5m');
    if (b.length < 150) return ['warn', 'not enough bars for self-test'];
    const t0 = now();
    const r = await runResearch({ kind: 'backtest', bars: b, strategyId: 'trend_pullback' }, 30_000);
    return ['ok', `worker backtest on ${b.length} bars in ${now() - t0}ms (${r.metrics.trades} trades); isolated, no network`];
  });

  // A start that fails here is retried in the background; without these its line would say "fail" after it came good.
  alpacaMirror.onReady = () => boot.setStatus('alpaca', 'ok', alpacaMirror.status().reason);
  equityTrend.onReady = () => boot.setStatus('stocks', 'ok', equityTrend.status().reason);
  // Before the agents start, so the mirror sees their first decisions.
  await boot.run('alpaca', async () => {
    await alpacaMirror.start();
    const st = alpacaMirror.status();
    if (st.state === 'ready') return ['ok', `${st.reason}; equity $${st.account?.equity.toFixed(2)}, crypto ${st.account?.cryptoStatus ?? 'unknown'}`];
    if (st.state === 'off' || st.state === 'no_keys') return ['blocked', st.reason];
    return ['fail', st.reason];
  });

  await boot.run('stocks', async () => {
    await equityTrend.start();
    const st = equityTrend.status();
    if (st.state === 'ready' || st.state === 'watching') { void equityTrend.check(); return ['ok', st.reason]; }
    if (st.state === 'off' || st.state === 'no_keys') return ['blocked', st.reason];
    return ['fail', st.reason];
  });

  await boot.run('agents', async () => {
    startTradingAgents();
    for (const a of agents.values()) a.start();
    const list = [...agents.values()].map((a) => a.snapshot());
    return ['ok', `${list.length} agents registered; ${list.filter((a) => a.status === 'blocked').length} blocked (${list.filter((a) => a.status === 'blocked').map((a) => a.id).join(', ')})`];
  });

  const llm = llmStatus();
  boot.setStatus('llm', llm.status === 'ready' ? 'ok' : 'warn', llm.status === 'ready' ? `model ${(llm as any).model}` : (llm as any).reason);
  boot.setStatus('onchain', 'blocked', 'No on-chain provider configured (no API key). Whale, exchange-flow and wallet features are disabled, not simulated.');
  boot.setStatus('live', 'blocked', 'Not implemented in this build. Paper trading only.');
  boot.finish();
  setInterval(() => paper.snapshotEquity(), 60_000);
  startPowerWatch(); // the Mac's battery: top bar badge and a log warning when it runs low
  startDiskWatch(); // free disk space: the same, once it is nearly full
  // Bounded growth for pure logs and caches (agent job records, research candle cache); see RETENTION in core/db.
  const prune = () => {
    try { const r = pruneHistory(); if (r.jobs || r.candles || r.backtests || r.funding) log('info', 'db', `retention: removed ${r.jobs} job records, ${r.candles} cached candles, ${r.backtests} old walk-forwards, ${r.funding} old funding rates`); }
    catch (e) { log('warn', 'db', `retention: ${(e as Error).message}`); }
  };
  prune();
  setInterval(prune, 3600_000);
  log('info', 'boot', `ready in ${now() - boot.startedAt}ms`);
}

main().catch((e) => log('error', 'boot', (e as Error).stack ?? String(e)));

const shutdown = () => { log('info', 'boot', 'shutting down'); try { paper.snapshotEquity(); getDb().close(); } catch {} process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
