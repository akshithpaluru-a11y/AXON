/** Repeatable random numbers for the research scripts (mulberry32): the same seed gives the same answer every run. A
 *  hand-written generator used here until Dec 22 2026 lost digits to rounding and repeated itself every 10,466 draws. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
