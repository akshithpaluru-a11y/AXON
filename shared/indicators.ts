// Deterministic technical indicator library. Shared by server (agents, backtests) and web (charts).
// Conventions (documented, tested against an independent reference implementation in tests/):
//  - Output arrays are aligned to the input; warm-up values are NaN (never zero-filled).
//  - EMA is seeded with the SMA of the first `n` values (TA-Lib convention).
//  - RSI and ATR use Wilder smoothing seeded with a simple average.
//  - Bollinger uses population standard deviation.
//  - VWAP resets at 00:00 UTC each day and uses the typical price (h+l+c)/3 of each candle.
//    On candle data this is an approximation of trade-level VWAP; it is labelled as such in the UI.
import type { Candle } from './types';

const NaNs = (n: number) => new Array<number>(n).fill(NaN);

export function sma(v: number[], n: number): number[] {
  const out = NaNs(v.length);
  if (n <= 0) return out;
  let sum = 0, valid = 0;
  for (let i = 0; i < v.length; i++) {
    sum += v[i];
    valid++;
    if (valid > n) { sum -= v[i - n]; valid = n; }
    if (valid === n) out[i] = sum / n;
  }
  return out;
}

/** EMA over a series that may start with NaN warm-up values (e.g. MACD line). */
export function ema(v: number[], n: number): number[] {
  const out = NaNs(v.length);
  if (n <= 0) return out;
  const k = 2 / (n + 1);
  let start = 0;
  while (start < v.length && !Number.isFinite(v[start])) start++;
  if (v.length - start < n) return out;
  let seed = 0;
  for (let i = start; i < start + n; i++) seed += v[i];
  let prev = seed / n;
  out[start + n - 1] = prev;
  for (let i = start + n; i < v.length; i++) {
    prev = v[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

export function rsi(close: number[], n = 14): number[] {
  const out = NaNs(close.length);
  if (close.length <= n) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= n; i++) {
    const d = close[i] - close[i - 1];
    if (d >= 0) gain += d; else loss -= d;
  }
  let ag = gain / n, al = loss / n;
  const val = (g: number, l: number) => (l === 0 ? (g === 0 ? 50 : 100) : 100 - 100 / (1 + g / l));
  out[n] = val(ag, al);
  for (let i = n + 1; i < close.length; i++) {
    const d = close[i] - close[i - 1];
    ag = (ag * (n - 1) + Math.max(d, 0)) / n;
    al = (al * (n - 1) + Math.max(-d, 0)) / n;
    out[i] = val(ag, al);
  }
  return out;
}

export function macd(close: number[], fast = 12, slow = 26, signal = 9) {
  const ef = ema(close, fast), es = ema(close, slow);
  const line = close.map((_, i) => (Number.isFinite(ef[i]) && Number.isFinite(es[i]) ? ef[i] - es[i] : NaN));
  const sig = ema(line, signal);
  const hist = line.map((x, i) => (Number.isFinite(x) && Number.isFinite(sig[i]) ? x - sig[i] : NaN));
  return { line, signal: sig, hist };
}

export function rollingStd(v: number[], n: number): number[] {
  const out = NaNs(v.length);
  for (let i = n - 1; i < v.length; i++) out[i] = stdAt(v, n, i);
  return out;
}

/** Population sd of v[i-n+1..i]; exactly rollingStd(v, n)[i] without computing the other indexes. */
export function stdAt(v: number[], n: number, i: number): number {
  let s = 0;
  for (let j = i - n + 1; j <= i; j++) s += v[j];
  const m = s / n;
  let ss = 0;
  for (let j = i - n + 1; j <= i; j++) ss += (v[j] - m) ** 2;
  return Math.sqrt(ss / n);
}

export function bollinger(close: number[], n = 20, k = 2) {
  const mid = sma(close, n);
  const sd = rollingStd(close, n);
  return {
    mid,
    upper: mid.map((m, i) => m + k * sd[i]),
    lower: mid.map((m, i) => m - k * sd[i]),
  };
}

export function trueRange(h: number[], l: number[], c: number[]): number[] {
  return h.map((hi, i) => (i === 0 ? hi - l[i] : Math.max(hi - l[i], Math.abs(hi - c[i - 1]), Math.abs(l[i] - c[i - 1]))));
}

export function atr(h: number[], l: number[], c: number[], n = 14): number[] {
  const tr = trueRange(h, l, c);
  const out = NaNs(tr.length);
  if (tr.length < n) return out;
  let prev = 0;
  for (let i = 0; i < n; i++) prev += tr[i];
  prev /= n;
  out[n - 1] = prev;
  for (let i = n; i < tr.length; i++) {
    prev = (prev * (n - 1) + tr[i]) / n;
    out[i] = prev;
  }
  return out;
}

export function rollingMax(v: number[], n: number): number[] {
  const out = NaNs(v.length);
  for (let i = n - 1; i < v.length; i++) {
    let m = -Infinity;
    for (let j = i - n + 1; j <= i; j++) if (v[j] > m) m = v[j];
    out[i] = m;
  }
  return out;
}

export function rollingMin(v: number[], n: number): number[] {
  const out = NaNs(v.length);
  for (let i = n - 1; i < v.length; i++) {
    let m = Infinity;
    for (let j = i - n + 1; j <= i; j++) if (v[j] < m) m = v[j];
    out[i] = m;
  }
  return out;
}

export function stochRsi(close: number[], rsiLen = 14, stochLen = 14, kLen = 3, dLen = 3) {
  const r = rsi(close, rsiLen);
  const raw = NaNs(close.length);
  for (let i = 0; i < r.length; i++) {
    if (i < rsiLen + stochLen - 1) continue;
    let mn = Infinity, mx = -Infinity;
    for (let j = i - stochLen + 1; j <= i; j++) { mn = Math.min(mn, r[j]); mx = Math.max(mx, r[j]); }
    raw[i] = mx === mn ? 0 : ((r[i] - mn) / (mx - mn)) * 100;
  }
  const k = smaSkipNaN(raw, kLen);
  const d = smaSkipNaN(k, dLen);
  return { k, d };
}

/** SMA that starts after the leading NaN warm-up. */
export function smaSkipNaN(v: number[], n: number): number[] {
  let start = 0;
  while (start < v.length && !Number.isFinite(v[start])) start++;
  const tail = sma(v.slice(start), n);
  return [...NaNs(start), ...tail];
}

export function obv(close: number[], vol: number[]): number[] {
  const out = NaNs(close.length);
  if (!close.length) return out;
  out[0] = 0;
  for (let i = 1; i < close.length; i++) {
    out[i] = out[i - 1] + (close[i] > close[i - 1] ? vol[i] : close[i] < close[i - 1] ? -vol[i] : 0);
  }
  return out;
}

/** Session VWAP with 00:00 UTC reset, typical-price approximation on candles. */
export function vwap(c: Candle[]): number[] {
  const out = NaNs(c.length);
  let day = -1, pv = 0, vv = 0;
  for (let i = 0; i < c.length; i++) {
    const d = Math.floor(c[i].t / 86_400_000);
    if (d !== day) { day = d; pv = 0; vv = 0; }
    const tp = (c[i].h + c[i].l + c[i].c) / 3;
    pv += tp * c[i].v;
    vv += c[i].v;
    out[i] = vv > 0 ? pv / vv : NaN;
  }
  return out;
}

export function ichimoku(h: number[], l: number[], c: number[], conv = 9, base = 26, spanB = 52, disp = 26) {
  const mid = (n: number) => {
    const hh = rollingMax(h, n), ll = rollingMin(l, n);
    return hh.map((x, i) => (x + ll[i]) / 2);
  };
  const tenkan = mid(conv), kijun = mid(base), b = mid(spanB);
  const a = tenkan.map((x, i) => (x + kijun[i]) / 2);
  // Leading spans are plotted `disp` bars ahead: value at index i+disp comes from bar i.
  const len = c.length + disp;
  const spanA = NaNs(len), spanBOut = NaNs(len);
  for (let i = 0; i < c.length; i++) { spanA[i + disp] = a[i]; spanBOut[i + disp] = b[i]; }
  // Chikou is the close plotted `disp` bars back (display only; it uses no future data at its own bar time).
  const chikou = NaNs(c.length);
  for (let i = disp; i < c.length; i++) chikou[i - disp] = c[i];
  return { tenkan, kijun, spanA, spanB: spanBOut, chikou, displacement: disp };
}

export function heikinAshi(c: Candle[]): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i < c.length; i++) {
    const x = c[i];
    const hc = (x.o + x.h + x.l + x.c) / 4;
    const ho = i === 0 ? (x.o + x.c) / 2 : (out[i - 1].o + out[i - 1].c) / 2;
    out.push({ ...x, o: ho, c: hc, h: Math.max(x.h, ho, hc), l: Math.min(x.l, ho, hc) });
  }
  return out;
}

export function adx(h: number[], l: number[], c: number[], n = 14) {
  const len = c.length;
  const plusDI = NaNs(len), minusDI = NaNs(len), adxOut = NaNs(len);
  if (len <= 2 * n) return { adx: adxOut, plusDI, minusDI };
  const tr = trueRange(h, l, c);
  const pdm = NaNs(len), mdm = NaNs(len);
  for (let i = 1; i < len; i++) {
    const up = h[i] - h[i - 1], dn = l[i - 1] - l[i];
    pdm[i] = up > dn && up > 0 ? up : 0;
    mdm[i] = dn > up && dn > 0 ? dn : 0;
  }
  let str = 0, sp = 0, sm = 0;
  for (let i = 1; i <= n; i++) { str += tr[i]; sp += pdm[i]; sm += mdm[i]; }
  const dx: number[] = NaNs(len);
  for (let i = n; i < len; i++) {
    if (i > n) { str = str - str / n + tr[i]; sp = sp - sp / n + pdm[i]; sm = sm - sm / n + mdm[i]; }
    const p = str === 0 ? 0 : (100 * sp) / str, m = str === 0 ? 0 : (100 * sm) / str;
    plusDI[i] = p; minusDI[i] = m;
    dx[i] = p + m === 0 ? 0 : (100 * Math.abs(p - m)) / (p + m);
  }
  let prev = 0;
  for (let i = n; i < 2 * n; i++) prev += dx[i];
  prev /= n;
  adxOut[2 * n - 1] = prev;
  for (let i = 2 * n; i < len; i++) { prev = (prev * (n - 1) + dx[i]) / n; adxOut[i] = prev; }
  return { adx: adxOut, plusDI, minusDI };
}

export function roc(close: number[], n = 10): number[] {
  return close.map((x, i) => (i >= n && close[i - n] !== 0 ? ((x - close[i - n]) / close[i - n]) * 100 : NaN));
}

/** Cumulative volume delta from aggressor-classified volume. NaN where side data is unavailable. */
export function cvd(c: Candle[]): number[] {
  const out = NaNs(c.length);
  let acc = 0, started = false;
  for (let i = 0; i < c.length; i++) {
    const { bv, sv } = c[i];
    if (bv === undefined || sv === undefined) { if (started) out[i] = acc; continue; }
    started = true;
    acc += bv - sv;
    out[i] = acc;
  }
  return out;
}

export interface ProfileBin { lo: number; hi: number; vol: number }
/**
 * Volume profile over candles. Each candle's volume is spread uniformly across its [low, high]
 * range (documented approximation when trade-level data is unavailable).
 */
export function volumeProfile(c: Candle[], bins = 48, valueAreaPct = 0.7) {
  if (!c.length) return null;
  let lo = Infinity, hi = -Infinity;
  for (const x of c) { lo = Math.min(lo, x.l); hi = Math.max(hi, x.h); }
  if (!(hi > lo)) return null;
  const w = (hi - lo) / bins;
  const out: ProfileBin[] = Array.from({ length: bins }, (_, i) => ({ lo: lo + i * w, hi: lo + (i + 1) * w, vol: 0 }));
  for (const x of c) {
    const range = x.h - x.l;
    if (range <= 0) { const b = Math.min(bins - 1, Math.floor((x.c - lo) / w)); out[b].vol += x.v; continue; }
    const b0 = Math.max(0, Math.floor((x.l - lo) / w)), b1 = Math.min(bins - 1, Math.floor((x.h - lo) / w));
    for (let b = b0; b <= b1; b++) {
      const overlap = Math.min(out[b].hi, x.h) - Math.max(out[b].lo, x.l);
      if (overlap > 0) out[b].vol += (x.v * overlap) / range;
    }
  }
  let poc = 0;
  for (let i = 1; i < bins; i++) if (out[i].vol > out[poc].vol) poc = i;
  const total = out.reduce((s, b) => s + b.vol, 0);
  let lo_i = poc, hi_i = poc, acc = out[poc].vol;
  while (acc < total * valueAreaPct && (lo_i > 0 || hi_i < bins - 1)) {
    const below = lo_i > 0 ? out[lo_i - 1].vol : -1, above = hi_i < bins - 1 ? out[hi_i + 1].vol : -1;
    if (above >= below) { hi_i++; acc += out[hi_i].vol; } else { lo_i--; acc += out[lo_i].vol; }
  }
  return { bins: out, poc, vah: out[hi_i].hi, val: out[lo_i].lo, total };
}

export function zscore(v: number[], n: number): number[] {
  const m = sma(v, n), sd = rollingStd(v, n);
  return v.map((x, i) => (sd[i] > 0 ? (x - m[i]) / sd[i] : NaN));
}

export function last<T>(a: T[]): T | undefined { return a[a.length - 1]; }
export function lastFinite(a: number[]): number { for (let i = a.length - 1; i >= 0; i--) if (Number.isFinite(a[i])) return a[i]; return NaN; }
