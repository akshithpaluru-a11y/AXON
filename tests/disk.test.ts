// Free disk space (core/disk.ts): the log warns once under 5 GB and once under 2 GB, so a filling disk can't crash AXON
// unannounced again (Dec 15 2026).
import { describe, expect, test } from 'bun:test';
import { DISK_WARN, diskNote, readDisk } from '../server/core/disk';

const at = (freeGB: number) => ({ freeGB, asOf: 0 });
/** runs readings in order and returns the ones that logged something */
const run = (gbs: (number | null)[]) => { let w = 0; return gbs.filter((g) => { const n = diskNote(g == null ? null : at(g), w); w = n.level; return n.msg; }); };

describe('diskNote', () => {
  test('quiet with room to spare, warns once under each limit', () => {
    expect(run([18, 9, DISK_WARN.lowGB])).toEqual([]);
    expect(run([18, 4.9, 4, 3, 1.9, 1.2, 0.4])).toEqual([4.9, 1.9]);
    expect(diskNote(at(1.94), 0)).toMatchObject({ level: 2, msg: expect.stringContaining('1.9 GB free') });
  });
  test('hovering at a limit does not repeat the warning; clearing space re-arms it', () => {
    expect(run([4.9, 5.1, 4.9, 5.5, 4.8])).toEqual([4.9]);
    expect(run([1.9, 2.1, 1.9, 2.9, 1.8])).toEqual([1.9]);
    expect(run([1.9, 3.2, 1.8])).toEqual([1.9, 1.8]);
    expect(run([1.9, 12, 4.5, 1.5])).toEqual([1.9, 4.5, 1.5]);
  });
  test('a failed read neither warns nor re-arms', () => {
    expect(run([null, 4, null, 4])).toEqual([4]);
  });
});

test('readDisk gives the free space of a real folder, and null for one that is not there', () => {
  expect(readDisk('.')!.freeGB).toBeGreaterThan(0);
  expect(readDisk('/no/such/folder')).toBeNull();
});
