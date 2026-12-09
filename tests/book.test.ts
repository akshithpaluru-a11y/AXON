// L2 book integrity: crossed-book detection, Kraken CRC32 checksum format, book walk.
import { describe, expect, test } from 'bun:test';
import { L2Book, krakenChecksum, walkBook } from '../server/market/book';

// Independent table-driven CRC32 (IEEE), so the checksum test does not reuse Bun.hash.crc32.
const TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (s: string) => { let c = 0xffffffff; for (const ch of Buffer.from(s)) c = TABLE[(c ^ ch) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

describe('L2Book', () => {
  test('crossed book is detected and invalidated', () => {
    const b = new L2Book('k:X');
    b.snapshot([[100, 1]], [[101, 1]], 1);
    expect(b.check()).toBe(true);
    b.update('bid', 102, 1, 2);
    expect(b.check()).toBe(false);
    expect(b.valid).toBe(false);
    expect(b.reason).toContain('crossed');
  });
  test('zero size removes a level; empty side invalidates', () => {
    const b = new L2Book('k:X');
    b.snapshot([[100, 1]], [[101, 1]], 1);
    b.update('ask', 101, 0, 2);
    expect(b.check()).toBe(false);
    expect(b.reason).toBe('empty side');
  });
  test('Kraken checksum: asks then bids, decimal point and leading zeros removed', () => {
    const b = new L2Book('k:X', 25);
    b.snapshot([[0.05005, 0.5], [0.05, 1.25]], [[0.0501, 2], [0.0502, 10.5]], 1);
    // asks ascending then bids descending; "0.05010"->"5010", "2.00000000"->"200000000"
    const s = '5010' + '200000000' + '5020' + '1050000000' + '5005' + '50000000' + '5000' + '125000000';
    expect(krakenChecksum(b, 5, 8)).toBe(crc32(s));
    b.update('bid', 0.05, 1.26, 2);
    expect(krakenChecksum(b, 5, 8)).not.toBe(crc32(s));
  });
});

describe('walkBook', () => {
  const asks = [{ p: 100, s: 1 }, { p: 101, s: 2 }, { p: 105, s: 10 }];
  test('average fill walks levels in order', () => {
    const w = walkBook(asks, 2)!;
    expect(w.avg).toBeCloseTo(100.5, 12);
    expect(w.worst).toBe(101);
    expect(w.levels).toBe(2);
  });
  test('partial fill when the visible book is too thin', () => {
    const w = walkBook(asks, 20)!;
    expect(w.filled).toBe(13);
  });
  test('empty book cannot fill', () => expect(walkBook([], 1)).toBeNull());
});

describe('incrementally sorted book sides', () => {
  // Reference: a plain map per side, copied and fully sorted on every read (the original implementation).
  const ref = (m: Map<number, number>, n: number, desc: boolean) =>
    [...m.entries()].sort((a, b) => (desc ? b[0] - a[0] : a[0] - b[0])).slice(0, n).map(([p, s]) => ({ p, s }));
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  test('top(n) matches a full sort through snapshots, inserts, resizes, deletes and truncation', () => {
    for (let trial = 0; trial < 40; trial++) {
      const book = new L2Book('t', 50);
      const rb = new Map<number, number>(), ra = new Map<number, number>();
      const snapB: [number, number][] = [], snapA: [number, number][] = [];
      for (let i = 0; i < Math.floor(rnd() * 300); i++) snapB.push([Math.round((100 - rnd() * 20) * 100) / 100, Math.floor(rnd() * 4)]);
      for (let i = 0; i < Math.floor(rnd() * 300); i++) snapA.push([Math.round((100.01 + rnd() * 20) * 100) / 100, Math.floor(rnd() * 4)]);
      book.snapshot(snapB, snapA, 1);
      for (const [p, s] of snapB) { if (s > 0) rb.set(p, s); }
      for (const [p, s] of snapA) { if (s > 0) ra.set(p, s); }
      for (let k = 0; k < 2000; k++) {
        const bid = rnd() < 0.5, near = rnd() < 0.8;
        const d = near ? rnd() * 0.5 : rnd() * 25;
        const p = Math.round((bid ? 100 - d : 100.01 + d) * 100) / 100;
        const s = rnd() < 0.3 ? 0 : Math.floor(rnd() * 9) + 1;
        book.update(bid ? 'bid' : 'ask', p, s, 2);
        const m = bid ? rb : ra;
        if (s <= 0) m.delete(p); else m.set(p, s);
        if (k % 97 === 0) for (const n of [0, 1, 10, 50, 5000]) expect(book.top(n)).toEqual({ bids: ref(rb, n, true), asks: ref(ra, n, false) });
      }
      expect(book.bids.size).toBe(rb.size);
      book.truncate(25);
      expect(book.top(5000)).toEqual({ bids: ref(rb, 25, true), asks: ref(ra, 25, false) });
      expect(book.bids.size).toBe(Math.min(25, rb.size));
      // updates after truncation keep working
      book.update('bid', 99.995, 4, 3); rb.set(99.995, 4);
      expect(book.top(1).bids).toEqual(ref(rb, 1, true));
    }
  });
  test('check() finds empty and crossed books', () => {
    const b = new L2Book('t');
    b.snapshot([[100, 1], [99, 1]], [[101, 1], [102, 1]], 1);
    expect(b.check()).toBe(true);
    b.update('bid', 101.5, 1, 2);
    expect(b.check()).toBe(false);
    expect(b.reason).toContain('crossed book 101.5 >= 101');
    const e = new L2Book('e');
    e.snapshot([[100, 1]], [], 1);
    expect(e.check()).toBe(false);
    expect(e.reason).toBe('empty side');
  });
});
