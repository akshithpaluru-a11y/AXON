// Keeps the server's log file from filling the disk. launchd sends stdout/stderr to ~/Library/Logs/AXON/server.log and
// never rotates it; on Dec 11 a timer spin wrote 3.3 GB there in 11 minutes on a disk with 2.6 GB free. Once a minute,
// a log past LOG_CAP_BYTES is cut to its last LOG_KEEP_BYTES (launchd opens it in append mode, so its writes keep
// landing at the new end). Only the file that really is this process's stdout is touched.
import { closeSync, fstatSync, ftruncateSync, openSync, readSync, statSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { log } from './util';

export const LOG_CAP_BYTES = 200 * 1024 * 1024, LOG_KEEP_BYTES = 20 * 1024 * 1024;
const mb = (b: number) => Math.round(b / 1048576);

/** Trim `path` to its last `keep` bytes (from a line start) if it is larger than `cap`. Returns the bytes removed. */
export function capLogFile(path: string, cap = LOG_CAP_BYTES, keep = LOG_KEEP_BYTES): number {
  let size: number;
  try { size = statSync(path).size; } catch { return 0; }
  if (size <= cap) return 0;
  const fd = openSync(path, 'r+');
  try {
    const buf = Buffer.alloc(Math.min(keep, size));
    const n = readSync(fd, buf, 0, buf.length, size - buf.length);
    const tail = buf.subarray(buf.indexOf(10) + 1, n);
    const note = Buffer.from(`${new Date().toISOString()} WARN  [log] log file passed ${mb(cap)} MB; kept the last ${mb(tail.length)} MB\n`);
    ftruncateSync(fd, 0);
    writeSync(fd, tail, 0, tail.length, 0);
    writeSync(fd, note, 0, note.length, tail.length);
    return size - tail.length;
  } finally { closeSync(fd); }
}

/** The log file this process writes to, if stdout is that file (as under launchd); otherwise null. */
export function ownLogFile(path = process.env.AXON_LOG_FILE ?? `${homedir()}/Library/Logs/AXON/server.log`): string | null {
  try { return fstatSync(1).ino === statSync(path).ino ? path : null; } catch { return null; }
}

export function startLogCap(everyMs = 60_000) {
  const path = ownLogFile();
  if (!path) return;
  const check = () => { try { const cut = capLogFile(path); if (cut) log('warn', 'log', `trimmed ${mb(cut)} MB from ${path}`); } catch (e) { log('warn', 'log', (e as Error).message); } };
  check();
  setInterval(check, everyMs).unref();
}
