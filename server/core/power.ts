// The Mac's power source. AXON runs on a laptop, and on Dec 19 2026 it was down from 09:06 to 13:09 local because the
// battery ran out (pmset log: 2% at 08:17, nothing after 09:06 until the charger went in). So the top bar shows the
// charge while the Mac runs on battery, and the log warns at 20% and again at 10%. macOS only (pmset); anywhere else,
// like the Render demo, there is nothing to read and nothing is shown.
import { log } from './util';

export interface Power {
  source: 'ac' | 'battery';
  /** charge, 0-100 */
  pct: number | null;
  /** pmset's word for it: discharging, charging, charged, finishing charge, AC attached */
  state: string;
  /** pmset's estimate; null while it is still estimating */
  remainingMin: number | null;
  asOf: number;
}
/** read every 30 s (pmset takes ~50 ms) so the badge goes away soon after the charger goes in */
export const POWER_WARN = { lowPct: 20, critPct: 10, everyMs: 30_000, readTimeoutMs: 3_000 };

/** `pmset -g batt` output as a Power; null when there is no battery line (a desktop Mac) or the text is unrecognised. */
export function parsePmset(text: string, asOf = Date.now()): Power | null {
  const src = /Now drawing from '([^']+)'/.exec(text)?.[1];
  const line = /InternalBattery[^\n]*?(\d+)%;\s*([^;\n]+);?\s*([^\n]*)/.exec(text);
  if (!src || !line) return null;
  const rem = /(\d+):(\d{2}) remaining/.exec(line[3]);
  const mins = rem ? Number(rem[1]) * 60 + Number(rem[2]) : null;
  return { source: /battery/i.test(src) ? 'battery' : 'ac', pct: Number(line[1]), state: line[2].trim(), remainingMin: mins || null, asOf };
}

const hm = (m: number) => (m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`);

/** The warning to log for this reading, given the level already warned about during this discharge (0 none, 1 low, 2
 *  critical). Plugging in resets it, so the next discharge warns again. */
export function batteryNote(p: Power | null, warned: number): { level: number; msg: string | null } {
  if (!p || p.source !== 'battery' || p.pct == null) return { level: 0, msg: null };
  const level = p.pct <= POWER_WARN.critPct ? 2 : p.pct <= POWER_WARN.lowPct ? 1 : 0;
  if (level <= warned) return { level: warned, msg: null };
  const left = p.remainingMin ? `, about ${hm(p.remainingMin)} left` : '';
  return { level, msg: `Mac battery at ${p.pct}% and not charging${left}. AXON stops when it runs out: plug in the charger.` };
}

let current: Power | null = null;
let warned = 0;
/** The latest reading (null off macOS, on a desktop Mac, or before the first read). */
export const power = () => current;

export function startPowerWatch() {
  if (process.platform !== 'darwin') return;
  const read = () => {
    try {
      // synchronous but capped: a stuck powerd can't hold up the server for more than readTimeoutMs
      const out = Bun.spawnSync(['/usr/bin/pmset', '-g', 'batt'], { stdout: 'pipe', stderr: 'ignore', timeout: POWER_WARN.readTimeoutMs });
      current = out.success ? parsePmset(out.stdout.toString()) : null;
    } catch { current = null; }
    if (!current) return; // a failed read keeps the warnings already given, so a flaky pmset can't repeat them
    const n = batteryNote(current, warned);
    warned = n.level;
    if (n.msg) log('warn', 'power', n.msg);
  };
  read();
  setInterval(read, POWER_WARN.everyMs);
}
