// Boot readiness tracker. The loading screen renders exactly these checks as they complete; nothing is
// faked or timed for effect. A check is 'ok' only when its real condition was observed.
import { Bus, now } from './core/util';

export type CheckStatus = 'pending' | 'running' | 'ok' | 'warn' | 'fail' | 'blocked';
export interface BootCheck { id: string; label: string; status: CheckStatus; detail: string; startedAt: number | null; ms: number | null }

class Boot {
  startedAt = now();
  ready = false;
  checks: BootCheck[] = [];
  bus = new Bus<{ check: BootCheck; ready: { ready: boolean } }>();

  define(id: string, label: string) { this.checks.push({ id, label, status: 'pending', detail: '', startedAt: null, ms: null }); }
  private set(id: string, patch: Partial<BootCheck>) {
    const c = this.checks.find((x) => x.id === id);
    if (!c) return;
    Object.assign(c, patch);
    this.bus.emit('check', { ...c });
  }
  /** Run a check. fn returns [status, detail]. Exceptions mark the check failed but never abort the boot. */
  async run(id: string, fn: () => Promise<[CheckStatus, string]>) {
    const t0 = now();
    this.set(id, { status: 'running', startedAt: t0 });
    try {
      const [status, detail] = await fn();
      this.set(id, { status, detail, ms: now() - t0 });
    } catch (e) {
      this.set(id, { status: 'fail', detail: (e as Error).message, ms: now() - t0 });
    }
  }
  setStatus(id: string, status: CheckStatus, detail: string) { this.set(id, { status, detail, ms: 0 }); }
  finish() { this.ready = true; this.bus.emit('ready', { ready: true }); }
  snapshot() { return { startedAt: this.startedAt, ready: this.ready, checks: this.checks }; }
}

export const boot = new Boot();

/** Poll a condition until true or timeout. */
export async function waitFor(cond: () => boolean, timeoutMs: number, stepMs = 200) {
  const end = now() + timeoutMs;
  while (now() < end) { if (cond()) return true; await Bun.sleep(stepMs); }
  return cond();
}
