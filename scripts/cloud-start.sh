#!/bin/sh
# Container entry (Fly.io). On the very first boot the volume is empty: seed it with the database migrated from the
# Mac (deploy/seed.db), so the cloud bot continues the same ledger instead of starting over. Later boots skip this.
set -e
if [ ! -f "$AXON_DB" ] && [ -f /app/deploy/seed.db ]; then
  mkdir -p "$(dirname "$AXON_DB")"
  cp /app/deploy/seed.db "$AXON_DB.part" && mv "$AXON_DB.part" "$AXON_DB"
  echo "seeded $AXON_DB from the migrated Mac database"
fi
exec bun run server/index.ts
