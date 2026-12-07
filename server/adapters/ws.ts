// Reconnecting WebSocket client with watchdog, jittered backoff and health reporting.
import { backoff, log, now } from '../core/util';
import type { SourceHealth } from '../market/health';

export interface WsOpts {
  url: string;
  health: SourceHealth;
  onOpen: (send: (x: unknown) => void) => void;
  onMessage: (data: any, raw: string) => void;
  /** Called after the socket closes (before reconnect) so adapters can invalidate venue state. */
  onClose?: () => void;
  /** Force reconnect if nothing arrives for this long. */
  watchdogMs?: number;
}

export class WsClient {
  private ws: WebSocket | null = null;
  private attempt = 0;
  private stopped = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  malformed = 0;
  constructor(private name: string, private o: WsOpts) {}

  start() {
    this.stopped = false;
    this.connect();
    this.timer = setInterval(() => {
      const last = this.o.health.lastMessageAt;
      if (this.ws && this.ws.readyState === WebSocket.OPEN && last && now() - last > (this.o.watchdogMs ?? 30_000)) {
        log('warn', this.name, 'watchdog: no messages, reconnecting');
        this.o.health.gaps++;
        this.ws.close();
      }
    }, 5000);
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.ws?.close();
    this.o.health.down('stopped');
  }

  send(x: unknown) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(x));
  }

  /** Close the socket so it reconnects and resubscribes (used for resync after integrity failures). */
  resync(reason: string) {
    log('warn', this.name, `resync: ${reason}`);
    this.o.health.gaps++;
    this.ws?.close();
  }

  private connect() {
    if (this.stopped) return;
    const ws = new WebSocket(this.o.url);
    this.ws = ws;
    // A handshake that never completes would otherwise hang until the OS gives up (~30s+).
    const connectTimer = setTimeout(() => { if (ws.readyState === WebSocket.CONNECTING) { this.o.health.lastError = 'connect timeout'; ws.close(); } }, 10_000);
    ws.onopen = () => {
      clearTimeout(connectTimer);
      this.attempt = 0;
      this.o.health.up();
      this.o.health.lastMessageAt = now();
      log('info', this.name, 'connected');
      this.o.onOpen((x) => ws.send(JSON.stringify(x)));
    };
    ws.onmessage = (e) => {
      const raw = String(e.data);
      let data: any;
      try { data = JSON.parse(raw); } catch { this.malformed++; return; } // malformed frames are quarantined (counted, not used)
      try { this.o.onMessage(data, raw); } catch (err) { this.malformed++; log('warn', this.name, `handler error: ${(err as Error).message}`); }
    };
    ws.onerror = () => { this.o.health.lastError = 'socket error'; };
    ws.onclose = () => {
      clearTimeout(connectTimer);
      if (this.ws !== ws) return;
      this.o.health.down('disconnected');
      try { this.o.onClose?.(); } catch (err) { log('warn', this.name, `onClose error: ${(err as Error).message}`); }
      if (this.stopped) return;
      this.o.health.reconnects++;
      const delay = backoff(this.attempt++, 1000, 30_000);
      log('warn', this.name, `disconnected; reconnecting in ${delay}ms`);
      setTimeout(() => this.connect(), delay);
    };
  }
}
