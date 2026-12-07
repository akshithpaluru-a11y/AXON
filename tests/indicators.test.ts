// Indicators vs an independent Python reference (tests/reference/indicators_ref.py -> tests/fixtures/indicators.json).
import { describe, expect, test } from 'bun:test';
import fx from './fixtures/indicators.json';
import { sma, ema, rsi, macd, bollinger, atr } from '../shared/indicators';

const close = fx.c as number[];
function same(name: string, got: number[], want: (number | null)[]) {
  expect(got.length).toBe(want.length);
  for (let i = 0; i < want.length; i++) {
    const w = want[i];
    if (w === null) { if (!Number.isNaN(got[i])) throw new Error(`${name}[${i}] expected NaN warm-up, got ${got[i]}`); continue; }
    const tol = 1e-9 * Math.max(1, Math.abs(w));
    if (!(Math.abs(got[i] - w) <= tol)) throw new Error(`${name}[${i}] ${got[i]} != reference ${w}`);
  }
}

describe('indicators match the independent reference', () => {
  test('SMA(20)', () => same('sma20', sma(close, 20), fx.sma20));
  test('EMA(20) seeded with SMA', () => same('ema20', ema(close, 20), fx.ema20));
  test('RSI(14) Wilder', () => same('rsi14', rsi(close, 14), fx.rsi14));
  test('ATR(14) Wilder', () => same('atr14', atr(fx.h, fx.l, close, 14), fx.atr14));
  test('MACD(12,26,9)', () => {
    const m = macd(close);
    same('macd_line', m.line, fx.macd_line); same('macd_signal', m.signal, fx.macd_signal); same('macd_hist', m.hist, fx.macd_hist);
  });
  test('Bollinger(20,2) population sd', () => {
    const b = bollinger(close, 20, 2);
    same('bb_mid', b.mid, fx.bb_mid); same('bb_upper', b.upper, fx.bb_upper); same('bb_lower', b.lower, fx.bb_lower);
  });
  test('warm-up is NaN, never zero-filled', () => {
    expect(Number.isNaN(sma(close, 20)[18])).toBe(true);
    expect(Number.isNaN(rsi(close, 14)[13])).toBe(true);
  });
  test('RSI edge cases: flat series = 50, only gains = 100', () => {
    expect(rsi(new Array(30).fill(5), 14)[20]).toBe(50);
    expect(rsi(Array.from({ length: 30 }, (_, i) => i + 1), 14)[20]).toBe(100);
  });
});
