// Global client state fed by the WebSocket + REST hydration. Components read slices via useStore.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { api } from './api';
import { socket } from './ws';

export interface BootCheck { id: string; label: string; status: string; detail: string; ms: number | null }
export interface Ticker { instrumentId: string; last: number | null; bid: number | null; ask: number | null; open24h: number | null; high24h: number | null; low24h: number | null; vol24h: number | null; ts: number; source: string }
export interface Intel { id: string; ts: number; type: string; severity: string; title: string; body?: string; assets: string[]; source: string; url?: string; kind: string; meta?: any }
export interface Job { agent: string; task: string; ok: boolean; summary: string; ms: number; ts: number }

export interface State {
  wsConnected: boolean;
  boot: { ready: boolean; checks: BootCheck[]; startedAt: number } | null;
  tickers: Record<string, Ticker>;
  intel: Intel[];
  jobs: Job[];
  health: any[];
  killed: boolean;
  demo: boolean;                // the public demo: no trades, buttons off (server: AXON_DEMO=1)
  equity: { equity: number; cash: number; unrealized: number; exposure: number; realized: number } | null;
  ordersTick: number;           // bumps on any order/fill/position event so tables refetch
  market: any | null;
  instruments: { assets: any[]; instruments: any[] } | null;
  selected: string;             // selected instrument id
  page: string;
}

let state: State = {
  wsConnected: false, boot: null, tickers: {}, intel: [], jobs: [], health: [], killed: false, demo: false, equity: null, ordersTick: 0,
  market: null, instruments: null, selected: localStorage.getItem('axon.sel') ?? 'coinbase:BTC-USD', page: localStorage.getItem('axon.page') ?? 'MKT',
};
const listeners = new Set<() => void>();
export const getState = () => state;
export function setState(patch: Partial<State> | ((s: State) => Partial<State>)) {
  state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) };
  listeners.forEach((l) => l());
}
export function useStore<T>(sel: (s: State) => T): T {
  return useSyncExternalStore((l) => (listeners.add(l), () => listeners.delete(l)), () => sel(state));
}
export const select = (id: string) => { localStorage.setItem('axon.sel', id); setState({ selected: id }); };
export const goto = (page: string) => { localStorage.setItem('axon.page', page); setState({ page }); };

let started = false;
export function startStore() {
  if (started) return;
  started = true;
  socket.onStatus((c) => setState({ wsConnected: c }));
  socket.on('hello', (d) => setState({ boot: d.boot, killed: d.killed }));
  socket.on('boot', (c: BootCheck) => setState((s) => ({ boot: s.boot ? { ...s.boot, checks: s.boot.checks.map((x) => (x.id === c.id ? c : x)) } : s.boot })));
  socket.on('ready', (b) => { setState({ boot: b }); void hydrate(); });
  socket.on('tickers', (t: Record<string, Ticker>) => setState((s) => ({ tickers: { ...s.tickers, ...t } })));
  socket.on('intel', (i: Intel) => setState((s) => ({ intel: [i, ...s.intel].slice(0, 800) })));
  socket.on('job', (j: Job) => setState((s) => ({ jobs: [j, ...s.jobs].slice(0, 400) })));
  socket.on('health', (h) => setState({ health: h.sources, killed: h.killed, equity: h.equity }));
  for (const t of ['order', 'fill', 'position']) socket.on(t, () => setState((s) => ({ ordersTick: s.ordersTick + 1 })));
  socket.connect();
  void api('/boot').then((b) => setState({ boot: b })).catch(() => {});
  void hydrate();
  setInterval(() => void api('/market').then((m) => setState({ market: m })).catch(() => {}), 15_000);
}

async function hydrate() {
  void api('/system').then((s) => setState({ demo: s?.demo === true })).catch(() => {}); // on its own: a failure below must not hide it
  try {
    const [inst, tk, intel, health, market, jobs] = await Promise.all([api('/instruments'), api('/tickers'), api('/intel?limit=400'), api('/health'), api('/market'), api('/agents/jobs?limit=200')]);
    setState({
      instruments: inst, tickers: tk.tickers, intel: intel.items, health: health.sources, market,
      jobs: jobs.items.map((r: any) => ({ agent: r.agent, task: r.task, ok: r.status === 'ok', summary: r.summary ?? r.error ?? r.status, ms: r.duration_ms, ts: r.ended_at ?? r.started_at })),
    });
  } catch { /* server still booting; retried on 'ready' */ }
}

/** True on the public demo, which shows live prices and signals but places no trades. */
export const useDemo = () => useStore((s) => s.demo);

/** Poll a REST endpoint. `deps` re-trigger immediately. Returns data, error and a manual reload. */
export function usePoll<T = any>(path: string | null, ms = 5000, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const alive = useRef(true);
  // bumped whenever the path (or a dep) changes, so a slow reply for the old path can't land on top of the new one
  const gen = useRef(0);
  const load = () => {
    if (!path) return;
    const g = gen.current;
    api<T>(path).then((d) => { if (alive.current && g === gen.current) { setData(d); setErr(null); } })
      .catch((e) => { if (alive.current && g === gen.current) setErr(e.message); });
  };
  useEffect(() => {
    alive.current = true;
    gen.current++;
    setData(null);
    load();
    const t = ms > 0 ? setInterval(load, ms) : null;
    return () => { alive.current = false; gen.current++; if (t) clearInterval(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, ms, ...deps]);
  return { data, err, reload: load };
}

export const ticker = (id: string) => state.tickers[id];
