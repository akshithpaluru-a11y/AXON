// Starts the API server and the Vite dev server together; Ctrl-C stops both.
const procs = [
  Bun.spawn(['bun', 'run', 'server/index.ts'], { stdout: 'inherit', stderr: 'inherit' }),
  Bun.spawn(['bunx', 'vite', '--config', 'web/vite.config.ts'], { stdout: 'inherit', stderr: 'inherit' }),
];
console.log('\n  AXON  →  http://127.0.0.1:5173  (API on 127.0.0.1:7340)\n');
const stop = () => { for (const p of procs) p.kill(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
await Promise.race(procs.map((p) => p.exited));
stop();
export {};
