import { openDb } from '../server/core/db';
import { startCoinbase, stopCoinbase } from '../server/adapters/coinbase';
import { startKraken, stopKraken, krakenStats } from '../server/adapters/kraken';
import { startBinanceUS, stopBinanceUS } from '../server/adapters/binanceus';
import { startKrakenFutures, stopKrakenFutures, perps } from '../server/adapters/krakenfut';
import { startMacro, stopMacro, macro } from '../server/adapters/macro';
import { hub } from '../server/market/hub';
import { allHealth } from '../server/market/health';
import { getCandles, seedMinuteStores } from '../server/market/candles';
openDb(':memory:');
startCoinbase(); await startKraken(); startBinanceUS(); startKrakenFutures(); await startMacro();
console.log('seeded', await seedMinuteStores(['coinbase:BTC-USD','kraken:BTC/USD','binanceus:BTCUSD']));
await Bun.sleep(12000);
for (const h of allHealth()) console.log(h.source.padEnd(14), h.status, 'msg/s', h.msgPerSec, 'lag p50', h.lagP50, 'p95', h.lagP95, 'gaps', h.gaps, h.lastError ?? '');
console.log('kraken checksum', krakenStats);
for (const id of ['coinbase:BTC-USD','kraken:BTC/USD','binanceus:BTCUSD','krakenfut:PF_XBTUSD']) { const t=hub.tickers.get(id); const b=hub.books.get(id); console.log(id, t?.last, t?.bid, t?.ask, 'book', b?.valid, b?.bids[0]?.p, b?.asks[0]?.p, 'tape', hub.tape(id).buf.length); }
console.log('perp', JSON.stringify(perps.get('krakenfut:PF_XBTUSD')));
console.log('global', JSON.stringify(macro.global), JSON.stringify(macro.sentiment), macro.assets.size);
for (const [id, tf] of [['coinbase:BTC-USD','1m'],['coinbase:BTC-USD','4h'],['coinbase:BTC-USD','1w'],['coinbase:ETH-USD','1M'],['kraken:BTC/USD','3m'],['binanceus:BTCUSD','1h'],['coinbase:BTC-USD','5s']] as const) {
  try { const r = await getCandles(id, tf as any); const l = r.candles.at(-1); console.log(id, tf, r.candles.length, r.meta.method, r.meta.source, 'last', l && new Date(l.t).toISOString(), l?.c, l?.complete); } catch (e) { console.log(id, tf, 'ERR', (e as Error).message); }
}
console.log('intel', hub.intel.slice(-3).map(i => i.title));
stopCoinbase(); stopKraken(); stopBinanceUS(); stopKrakenFutures(); stopMacro(); process.exit(0);
