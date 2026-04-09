#!/usr/bin/env bash
# Run the LP bot directly with tsx — bypasses npm so Ctrl+C is handled
# exclusively by the bot's own graceful shutdown (cancel orders, stop engines).
#
# Usage: ./start.sh
#
# Why not `npm start`?
#   npm is in the same process group as tsx. When Ctrl+C fires, npm receives
#   SIGINT and exits with code 130 before the bot can cancel open orders.
#   Running tsx directly makes it the sole process receiving the signal.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# Run DB migrations before starting (same as npm prestart)
npx drizzle-kit migrate

exec npx tsx src/main.ts
