#!/bin/sh
# Launch the one-time setup from Finder or from the repository root.
set -eu
cd "$(dirname "$0")"
version=$(cat .nvmrc)
node_bin="${NVM_DIR:-$HOME/.nvm}/versions/node/v$version/bin"
if [ -x "$node_bin/node" ]; then
  PATH="$node_bin:$PATH"
  export PATH
fi
exec node worker/scripts/enable-domains.mjs "$@"
