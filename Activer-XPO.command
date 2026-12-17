#!/bin/sh
# Older checkouts may have a separate, untracked production configuration.
set -eu
cd "$(dirname "$0")"
if [ -f worker/wrangler.production.jsonc ]; then
  export PICOPORT_WRANGLER_CONFIG="$PWD/worker/wrangler.production.jsonc"
fi
exec ./Activer-Picoport.command "$@"
