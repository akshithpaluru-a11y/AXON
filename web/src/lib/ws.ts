// Single multiplexed WebSocket with reconnect and ref-counted subscriptions (resubscribed after reconnect).
type Fn = (data: any) => void;

class Socket {
  private ws: WebSocket | null = null;
  private handlers = new Map<string, Set<Fn>>();
  private subs = new Map<string, { msg: any; n: number }>();
  private attempt = 0;
  connected = false;
  private statusFns = new Set<(c: boolean) => void>();

  connect() {
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    this.ws = ws;
    ws.onopen = () => {
      this.attempt = 0; this.setConnected(true);
      for (const { msg } of this.subs.values()) ws.send(JSON.stringify({ ...msg, op: 'sub' }));
    };
    ws.onmessage = (e) => {
      let m: any;
      try { m = JSON.parse(e.data); } catch { return; }
      this.handlers.get(m.type)?.forEach((f) => f(m.data));
    };
    ws.onclose = () => {
      this.setConnected(false);
      const delay = Math.min(15_000, 500 * 2 ** this.attempt++) * (0.7 + Math.random() * 0.6);
      setTimeout(() => this.connect(), delay);
    };
  }
  private setConnected(c: boolean) { this.connected = c; this.statusFns.forEach((f) => f(c)); }
  onStatus(f: (c: boolean) => void) { this.statusFns.add(f); return () => { this.statusFns.delete(f); }; }

  on(type: string, f: Fn) {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)!.add(f);
    return () => { this.handlers.get(type)?.delete(f); };
  }

  /** Subscribe to a channel; returns an unsubscribe function. */
  sub(ch: 'book' | 'trades' | 'candle', id: string, tf?: string) {
    const key = `${ch}|${id}|${tf ?? ''}`;
    const msg = { ch, id, tf };
    const cur = this.subs.get(key);
    if (cur) cur.n++;
    else { this.subs.set(key, { msg, n: 1 }); if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ ...msg, op: 'sub' })); }
    return () => {
      const s = this.subs.get(key);
      if (!s) return;
      if (--s.n <= 0) { this.subs.delete(key); if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ ...msg, op: 'unsub' })); }
    };
  }
}

export const socket = new Socket();
