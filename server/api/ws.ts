// WebSocket fan-out. Topics: global (tickers, intel, agent jobs, orders, health, boot), book:<id>,
// trades:<id>, candle:<id>:<tf>. High-frequency streams are coalesced to <= 4 Hz per topic.
import type { Server, ServerWebSocket } from 'bun';
import type { Candle, Trade } from '../../shared/types';
import { SUB_MINUTE, bucketStart, isTimeframe, type Timeframe } from '../../shared/timeframes';
import { hub } from '../market/hub';
import { allHealth } from '../market/health';
import { agentBus } from '../agents/runtime';
import { paperBus, paper } from '../trading/paper';
import { instrumentById } from '../core/registry';
import { boot } from '../boot';
import { now } from '../core/util';

let server: Server<unknown> | null = null;
const candleSubs = new Map<string, number>(); // `${id}|${tf}` -> subscriber count
const dirtyCandles = new Set<string>();
const tradeBuf = new Map<string, Trade[]>();
const dirtyTickers = new Set<string>();
const lastBook = new Map<string, number>();

const send = (topic: string, type: string, data: unknown) => server?.publish(topic, JSON.stringify({ type, data }));

/** Current (forming) bar for an instrument/timeframe from live data. Clients merge it with REST history. */
export function liveBar(id: string, tf: Timeframe): (Candle & { coverageFrom: number | null }) | null {
  if ((SUB_MINUTE as string[]).includes(tf)) {
    const c = hub.subMinute(id, tf).at(-1);
    return c ? { ...c, coverageFrom: hub.liveSince.get(id) ?? null } : null;
  }
  const bs = bucketStart(tf, now());
  const mins = hub.minute(id).candles.filter((c) => c.t >= bs);
  if (mins.length) {
    return { t: bs, o: mins[0].o, h: Math.max(...mins.map((c) => c.h)), l: Math.min(...mins.map((c) => c.l)), c: mins[mins.length - 1].c, v: mins.reduce((a, c) => a + c.v, 0), complete: false, coverageFrom: mins[0].t };
  }
  const last = hub.tickers.get(id)?.last;
  return last ? { t: bs, o: last, h: last, l: last, c: last, v: 0, complete: false, coverageFrom: now() } : null;
}

type WsData = { subs: Set<string> };

export const wsHandlers = {
  open(ws: ServerWebSocket<WsData>) {
    ws.data = { subs: new Set() };
    ws.subscribe('global');
    ws.send(JSON.stringify({ type: 'hello', data: { boot: boot.snapshot(), killed: paper.killed, mode: paper.mode, ts: now() } }));
  },
  message(ws: ServerWebSocket<WsData>, raw: string | Buffer) {
    let m: any;
    try { m = JSON.parse(String(raw)); } catch { return; }
    if (typeof m !== 'object' || !m) return;
    const id = String(m.id ?? '');
    if (!instrumentById.has(id)) return;
    let topic: string | null = null;
    if (m.ch === 'book') topic = `book:${id}`;
    else if (m.ch === 'trades') topic = `trades:${id}`;
    else if (m.ch === 'candle' && isTimeframe(String(m.tf))) topic = `candle:${id}:${m.tf}`;
    if (!topic) return;
    if (m.op === 'sub' && !ws.data.subs.has(topic)) {
      if (ws.data.subs.size > 64) return;
      ws.subscribe(topic); ws.data.subs.add(topic); track(topic, 1);
      if (m.ch === 'candle') { const b = liveBar(id, m.tf); if (b) ws.send(JSON.stringify({ type: 'candle', data: { id, tf: m.tf, bar: b } })); }
    } else if (m.op === 'unsub' && ws.data.subs.has(topic)) {
      ws.unsubscribe(topic); ws.data.subs.delete(topic); track(topic, -1);
    }
  },
  close(ws: ServerWebSocket<WsData>) { for (const t of ws.data?.subs ?? []) track(t, -1); },
};

function track(topic: string, d: number) {
  if (!topic.startsWith('candle:')) return;
  const rest = topic.slice('candle:'.length);
  const cut = rest.lastIndexOf(':');
  const k = `${rest.slice(0, cut)}|${rest.slice(cut + 1)}`;
  const n = (candleSubs.get(k) ?? 0) + d;
  if (n <= 0) candleSubs.delete(k); else candleSubs.set(k, n);
}

export function startWs(s: Server<unknown>) {
  server = s;
  hub.bus.on('trade', (t) => {
    for (const k of candleSubs.keys()) if (k.startsWith(t.instrumentId + '|')) dirtyCandles.add(k);
    if (s.subscriberCount(`trades:${t.instrumentId}`) > 0) { const b = tradeBuf.get(t.instrumentId) ?? []; b.push(t); tradeBuf.set(t.instrumentId, b); }
  });
  hub.bus.on('ticker', (t) => dirtyTickers.add(t.instrumentId));
  hub.bus.on('book', (b) => {
    const topic = `book:${b.instrumentId}`;
    if (s.subscriberCount(topic) === 0 || now() - (lastBook.get(b.instrumentId) ?? 0) < 250) return;
    lastBook.set(b.instrumentId, now());
    send(topic, 'book', { id: b.instrumentId, ts: b.ts, valid: b.valid, reason: b.reason, bids: b.bids.slice(0, 40), asks: b.asks.slice(0, 40) });
  });
  hub.bus.on('intel', (i) => send('global', 'intel', i));
  agentBus.on('job', (j) => send('global', 'job', j));
  paperBus.on('order', (o) => send('global', 'order', o));
  paperBus.on('fill', (f) => send('global', 'fill', f));
  paperBus.on('position', (p) => send('global', 'position', p));
  paperBus.on('risk', ({ decision, intent }) => send('global', 'risk', { approved: decision.approved, checks: decision.checks, intent }));
  boot.bus.on('check', (c) => send('global', 'boot', c));
  boot.bus.on('ready', () => send('global', 'ready', boot.snapshot()));

  setInterval(() => {
    for (const k of dirtyCandles) {
      const [id, tf] = k.split('|');
      const bar = liveBar(id, tf as Timeframe);
      if (bar) send(`candle:${id}:${tf}`, 'candle', { id, tf, bar });
    }
    dirtyCandles.clear();
    for (const [id, arr] of tradeBuf) if (arr.length) send(`trades:${id}`, 'trades', { id, trades: arr.slice(-200) });
    tradeBuf.clear();
  }, 250);
  setInterval(() => {
    if (!dirtyTickers.size) return;
    const out: Record<string, unknown> = {};
    for (const id of dirtyTickers) { const t = hub.tickers.get(id); if (t) out[id] = t; }
    dirtyTickers.clear();
    send('global', 'tickers', out);
  }, 500);
  setInterval(() => send('global', 'health', { sources: allHealth(), killed: paper.killed, equity: paper.equity(), ts: now() }), 5000);
}
