// Free space on the Mac's disk. AXON writes to its database all day, and on Dec 15 2026 a full disk crashed it ("database or
// disk is full"). On Dec 22 the disk went from 18 GB free to under 2 GB in one evening and nothing said so. So the top bar
// shows the free space once it is low, and the log warns under 5 GB and again under 2 GB. macOS only, like the battery
// (power.ts): the Render demo has nothing worth keeping on its disk.
import { statfsSync } from 'node:fs';
import { log } from './util';

export interface Disk { freeGB: number; asOf: number }
/** rearmGB: space has to climb this far past a limit before that limit can warn again, so hovering at it can't repeat it */
export const DISK_WARN = { lowGB: 5, critGB: 2, rearmGB: 1, everyMs: 60_000 };

/** The warning to log for this reading, given the level already warned about (0 none, 1 low, 2 critical). */
export function diskNote(d: Disk | null, warned: number): { level: number; msg: string | null } {
  if (!d) return { level: warned, msg: null }; // a failed read says nothing about the disk
  const { lowGB, critGB, rearmGB } = DISK_WARN;
  const level = d.freeGB < critGB ? 2 : d.freeGB < lowGB ? 1 : 0;
  if (level > warned) return { level, msg: `Only ${d.freeGB.toFixed(1)} GB free on this Mac's disk. AXON crashes when it fills up, as on Dec 15: free some space.` };
  const calm = d.freeGB >= lowGB + rearmGB ? 0 : d.freeGB >= critGB + rearmGB ? 1 : 2;
  return { level: Math.min(warned, calm), msg: null };
}

/** Free space where the database lives, or null when it can't be read. */
export function readDisk(path = '.', asOf = Date.now()): Disk | null {
  try { const s = statfsSync(path), freeGB = (Number(s.bavail) * Number(s.bsize)) / 1e9; return Number.isFinite(freeGB) ? { freeGB, asOf } : null; } catch { return null; }
}

let current: Disk | null = null;
let warned = 0;
/** The latest reading (null off macOS or before the first read). */
export const disk = () => current;

export function startDiskWatch(path = '.') {
  if (process.platform !== 'darwin') return;
  const read = () => {
    current = readDisk(path);
    const n = diskNote(current, warned);
    warned = n.level;
    if (n.msg) log('warn', 'disk', n.msg);
  };
  read();
  setInterval(read, DISK_WARN.everyMs);
}
