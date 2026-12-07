// Research sandbox: runs backtests/walk-forward in a separate Worker thread. It receives data by message,
// has no credentials and performs no network I/O. The parent terminates it on timeout.
import { strategyById } from './strategies';
import { backtest, walkForward, DEFAULT_BT } from './backtest';

declare const self: Worker;
self.onmessage = (e: MessageEvent) => {
  const { kind, bars, strategyId, params, folds, cfg } = e.data;
  try {
    const s = strategyById.get(strategyId);
    if (!s) throw new Error(`unknown strategy ${strategyId}`);
    const t0 = performance.now();
    const result = kind === 'walkforward'
      ? walkForward(bars, s, folds ?? 4, { ...DEFAULT_BT, ...(cfg ?? {}) })
      : (() => { const r = backtest(bars, s, params ?? s.defaults, { ...DEFAULT_BT, ...(cfg ?? {}) }); return { ...r, equity: r.equity.filter((_, i) => i % 6 === 0) }; })();
    self.postMessage({ ok: true, result, ms: performance.now() - t0 });
  } catch (err) {
    self.postMessage({ ok: false, error: (err as Error).message });
  }
};
