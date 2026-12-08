// Check the Alpaca paper connection with the keys in .env.
//   bun run scripts/check-alpaca.ts           read-only: account, which AXON coins Alpaca trades, quotes, positions
//   bun run scripts/check-alpaca.ts --order   also places ONE tiny paper limit buy far below the market (it cannot
//                                             fill), reads it back and cancels it, to prove the order format works
// Paper endpoint only (same client and safety checks as the mirror). Never prints the keys.
import { AlpacaClient, MIN_NOTIONAL_USD, alpacaConfigFromEnv, slashSymbol, floorTo, ceilTo, fmtTo } from '../server/broker/alpaca';
import { ASSET_IDS } from '../server/core/registry';
const say = (s: string) => console.log(s);

const cfg = alpacaConfigFromEnv();
if (!cfg.ok) { say(`not configured: ${cfg.reason}`); process.exit(1); }
const c = new AlpacaClient(cfg.keyId, cfg.secret);

const a = await c.verify(); // throws unless this is a paper account
say(`account   ${a.account_number.slice(0, 2)}…${a.account_number.slice(-4)}  status ${a.status}, crypto ${a.crypto_status ?? '?'}, equity $${Number(a.equity).toFixed(2)}, buying power $${Number(a.non_marginable_buying_power ?? a.buying_power).toFixed(2)}`);

const assets = new Map((await c.cryptoAssets()).map((x) => [slashSymbol(x.symbol), x]));
const rows = ASSET_IDS.map((id) => ({ id, a: assets.get(`${id}/USD`) }));
const ok = rows.filter((r) => r.a?.tradable);
say(`coins     ${ok.length}/${rows.length} AXON coins tradable on Alpaca: ${ok.map((r) => r.id).join(' ')}`);
const no = rows.filter((r) => !r.a?.tradable);
if (no.length) say(`          not on Alpaca (entries in these are skipped, with the reason recorded): ${no.map((r) => r.id).join(' ')}`);

const q = await c.latestQuote('BTC/USD');
say(`quote     BTC/USD bid ${q?.bp} / ask ${q?.ap} (${q ? `${(((q.ap - q.bp) / q.bp) * 1e4).toFixed(1)} bp spread` : 'no quote'})`);
const pos = await c.positions();
say(`positions ${pos.length ? pos.map((p) => `${p.symbol} ${p.qty}`).join(', ') : 'none'}`);
const open = await c.openOrders();
say(`orders    ${open.length} open (${open.filter((o) => o.client_order_id?.startsWith('axon-')).length} placed by AXON)`);

if (process.argv.includes('--order')) {
  const btc = assets.get('BTC/USD')!;
  const minQty = Number(btc.min_order_size ?? 0), qInc = Number(btc.min_trade_increment ?? 0), pInc = Number(btc.price_increment ?? 0);
  if (!q?.bp) { say('no BTC quote; skipping the order check'); process.exit(1); }
  const px = floorTo(q.bp * 0.5, pInc);
  const qtyN = Math.max(minQty, ceilTo((MIN_NOTIONAL_USD + 1) / px, qInc)); // just over Alpaca's $10 minimum order value
  const price = fmtTo(px, pInc), qty = fmtTo(qtyN, qInc);
  const clientId = `axon-check-${Date.now()}`;
  say(`order     placing paper limit buy ${qty} BTC/USD @ ${price} = $${(qtyN * px).toFixed(2)} (50% below the bid, cannot fill), client id ${clientId}`);
  const o = await c.submitOrder({ symbol: 'BTC/USD', qty, side: 'buy', type: 'limit', time_in_force: 'gtc', limit_price: price, client_order_id: clientId });
  say(`          accepted: id ${o.id.slice(0, 8)}…, status ${o.status}, qty ${o.qty}, limit ${o.limit_price}, symbol ${o.symbol}`);
  const back = await c.orderByClientId(clientId);
  say(`          read back by client id: status ${back.status}`);
  await c.cancelOrder(o.id);
  let fin = await c.getOrder(o.id);
  for (let i = 0; i < 10 && fin.status !== 'canceled'; i++) { await Bun.sleep(300); fin = await c.getOrder(o.id); }
  say(`          cancelled: status ${fin.status}, filled ${fin.filled_qty}`);
  if (fin.status !== 'canceled') { say('WARNING: the check order is not cancelled yet; cancel it in the Alpaca dashboard'); process.exit(1); }
}
say(`requests  ${c.requests} to paper-api.alpaca.markets / data.alpaca.markets`);
process.exit(0);
