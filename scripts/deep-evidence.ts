// Run the deep-evidence check (server/trading/deep-evidence.ts) on every registered strategy and write
// data/deep-evidence.json. Strategies run in parallel child processes, one per core (leaving two for the live server).
//   bun scripts/deep-evidence.ts                 all strategies
//   bun scripts/deep-evidence.ts --only a,b      just these (merged into the existing file)
//   bun scripts/deep-evidence.ts --worker a      internal: one strategy, prints one JSON line
import { Database } from 'bun:sqlite';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { STRATEGIES, strategyById } from '../server/trading/strategies';
import { deepEvaluate, DEEP_FILE, DEEP_RULES, type DeepFile, type DeepResult } from '../server/trading/deep-evidence';
import { EXEC, ROUND_TRIP_COST, SLIPPAGE_BPS, TIME_EXIT } from '../server/trading/exec-config';
import { historyAvailable } from '../server/trading/history';

const DB = process.env.AXON_DB ?? join(import.meta.dir, '..', 'data', 'axon.db');
const argv = process.argv.slice(2);
const flag = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };

/** The parameters the live registry uses for this strategy (research may have tuned them), else its defaults. */
function liveParams(id: string): Record<string, number> {
  const s = strategyById.get(id)!;
  if (!existsSync(DB)) return s.defaults;
  try {
    const db = new Database(DB, { readonly: true });
    const r = db.query('SELECT params FROM strategies WHERE id=?').get(id) as { params: string } | null;
    db.close();
    return r?.params ? { ...s.defaults, ...JSON.parse(r.params) } : s.defaults;
  } catch { return s.defaults; }
}

const worker = flag('--worker');
if (worker) {
  const s = strategyById.get(worker);
  if (!s) { console.error(`unknown strategy ${worker}`); process.exit(2); }
  console.log(JSON.stringify(deepEvaluate(s, liveParams(worker))));
  process.exit(0);
}

if (!historyAvailable()) { console.error('no data/history.db: run bun scripts/fetch-history.ts first'); process.exit(1); }
const only = flag('--only')?.split(',').filter(Boolean);
const ids = (only ?? STRATEGIES.map((s) => s.id)).filter((id) => strategyById.has(id));
// slowest first (5m has 12x the bars of 1h), so the lanes finish together
const cost = (id: string) => ({ '5m': 12, '15m': 4, '1h': 2 } as Record<string, number>)[strategyById.get(id)!.tf] ?? 1;
const queue = [...ids].sort((a, b) => cost(b) - cost(a));
const lanes = Math.max(1, Math.min(queue.length, Number(process.env.AXON_DEEP_LANES ?? Math.max(1, cpus().length - 2))));
const results: Record<string, DeepResult> = {};
const t0 = Date.now();
await Promise.all(Array.from({ length: lanes }, async () => {
  while (queue.length) {
    const id = queue.shift()!;
    // Several workers opening the history file at once can hit a busy database: retry a failed worker twice.
    let out = '', err = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await Bun.sleep(2000 * attempt);
      const p = Bun.spawn([process.execPath, import.meta.path, '--worker', id], { stdout: 'pipe', stderr: 'pipe' });
      out = await new Response(p.stdout).text();
      err = await new Response(p.stderr).text();
      if ((await p.exited) === 0) { err = ''; break; }
    }
    if (err) { console.error(id, 'failed:', err.split('\n').filter((l) => /error|Error/.test(l) && !/^\s*\d+ \|/.test(l)).slice(0, 3).join(' | ') || err.slice(-300)); continue; }
    const r = JSON.parse(out.trim().split('\n').at(-1)!) as DeepResult;
    results[id] = r;
    console.log(`${r.verdict.padEnd(8)} ${id.padEnd(28)} ${r.reason} [${r.secs}s]`);
  }
}));

// Keep earlier results for strategies not re-run (--only) or whose worker failed this time.
const prev: DeepFile | null = existsSync(DEEP_FILE) ? JSON.parse(readFileSync(DEEP_FILE, 'utf8')) : null;
const file: DeepFile = {
  // A --only re-check keeps the last full run's time: a full run is due 24h after it, however many re-checks happen.
  ts: Date.now(), fullTs: only ? (prev?.fullTs ?? 0) : Date.now(), venue: EXEC.venue,
  costs: { makerFee: EXEC.makerFee, takerFee: EXEC.takerFee, slippageBps: SLIPPAGE_BPS, roundTrip: ROUND_TRIP_COST, timeExit: TIME_EXIT.mode },
  rules: DEEP_RULES, results: { ...(prev?.results ?? {}), ...results },
};
writeFileSync(`${DEEP_FILE}.tmp`, JSON.stringify(file));
renameSync(`${DEEP_FILE}.tmp`, DEEP_FILE); // atomic: the server never reads a half-written file
console.log(`wrote ${Object.keys(results).length} results to ${DEEP_FILE} in ${Math.round((Date.now() - t0) / 1000)}s`);
