# AXON runbook

## Start and stop

```bash
npm start
```

Serves UI + API at http://127.0.0.1:7340 (loopback only). Stop with Ctrl+C: the server snapshots paper equity and
closes the database cleanly. Logs go to stdout.

## Reading health

- **Status bar** (bottom): one dot per source. Green live, amber stale, red offline. Hover for lag p50/p95,
  messages/s, reconnects, last error.
- **SYS page**: full source table, logs, audit trail.
- **Intelligence stream**: A10 posts every source status change.

## Common situations

| Symptom | Meaning | Action |
|---|---|---|
| All feeds go offline at once, then recover | The host slept or lost network. The watchdog reconnects within ~5 s of wake | None. Expect `stale` markers and shaded heatmap gaps for the outage |
| One venue stays offline with "Unable to connect" | DNS/network or venue outage | Check `curl https://api.exchange.coinbase.com/time`; AXON keeps retrying with backoff (max 30 s) |
| Kraken book `invalid: checksum mismatch` | Local book diverged | The adapter resubscribes automatically; orders on that book are refused meanwhile |
| Agent shows `ERROR timeout` | A job exceeded its timeout (often across a host sleep) | Self-clears on the next run; persistent errors show in AGENT → details |
| Boot check `bars` slow | Backfilling official candles for 16 assets × 4 timeframes | Wait; the terminal can be entered in degraded mode |
| No trades for hours | Normal. Entries need a strategy signal, score ≥ 60 and every risk check | See ALPHA for each candidate and its rejection reason |

## Emergency controls

- **Kill switch**: execution panel or RISK → `engage kill`. Blocks new entries immediately, survives restarts.
- **Flatten**: closes all paper positions at the live book.
- Both are audited.

## Data and backups

- Database: `data/axon.db` (SQLite, WAL). Before any schema migration a copy is written to
  `data/axon.db.pre-v<N>.bak`.
- Back up a running instance: `sqlite3 data/axon.db ".backup data/axon-backup.db"`.
- Reset the paper account to $100k (audited; refused while positions are open; history is kept):

```bash
curl -X POST -H 'X-AXON-Client: 1' http://127.0.0.1:7340/api/paper/reset
```

## Enabling LLM briefs (optional)

Set `ANTHROPIC_API_KEY` in the environment before starting. Briefs are generated from computed facts only; news
text is never sent to the model. The LLM call count is shown on SYS. Unset the key to return to deterministic briefs.

## Tests

```bash
npm test
```

```bash
npm run typecheck
```
