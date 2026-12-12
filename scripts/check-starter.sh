#!/usr/bin/env bash
# Proves the package works from outside this repo: packs it the way a release does, copies the
# starter to a temp dir, installs the tarball there, then typechecks it (the CLI too), builds it and starts the CLI.
#   scripts/check-starter.sh
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

# `pnpm pack` runs the build (prepack) and applies publishConfig, so the tarball's exports point at dist/.
(cd "$ROOT/packages/spaces" && pnpm pack --pack-destination "$TMP" >/dev/null)
TARBALL=$(ls "$TMP"/*.tgz)
echo "packed $(basename "$TARBALL"):"
tar -tzf "$TARBALL" | sed 's/^/  /' | grep -v '\.map$'

cp -R "$ROOT/templates/starter" "$TMP/app"
cd "$TMP/app"
rm -rf node_modules dist .wrangler
# The tarball instead of the registry; everything else as a new repo would get it.
node -e 'const fs = require("fs"); const p = JSON.parse(fs.readFileSync("package.json", "utf8")); p.dependencies["spaces-kit"] = "file:" + process.argv[1]; fs.writeFileSync("package.json", JSON.stringify(p, null, 2));' "$TARBALL"
pnpm --ignore-workspace install
pnpm --ignore-workspace run typecheck
pnpm --ignore-workspace run build
# The CLI starts (it prints its commands) against the packed package, outside a browser.
pnpm --ignore-workspace --silent run cli | grep -q "Commands:"
echo "✅ the starter installs, typechecks, builds and runs its CLI against $(basename "$TARBALL")"
