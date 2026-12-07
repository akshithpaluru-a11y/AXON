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
