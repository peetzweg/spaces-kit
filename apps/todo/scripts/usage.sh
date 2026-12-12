#!/usr/bin/env bash
# Free-tier usage for the last N hours (default 24), from Cloudflare's GraphQL analytics, using the
# token `wrangler login` stored. Analytics lag a few minutes behind.
#   CF_ACCOUNT_ID=… scripts/usage.sh [hours]
set -euo pipefail
: "${CF_ACCOUNT_ID:?set CF_ACCOUNT_ID (see: wrangler whoami)}"
TOKEN=$(grep '^oauth_token' ~/Library/Preferences/.wrangler/config/default.toml | cut -d'"' -f2)
SINCE=$(date -u -v-"${1:-24}"H +%Y-%m-%dT%H:%M:%SZ)
NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
read -r -d '' QUERY <<GQL || true
query(\$a: String!, \$s: Time!, \$u: Time!) { viewer { accounts(filter: { accountTag: \$a }) {
  workers: workersInvocationsAdaptive(limit: 20, filter: { datetime_geq: \$s, datetime_leq: \$u }) { sum { requests errors } dimensions { scriptName } }
  durableObjects: durableObjectsInvocationsAdaptiveGroups(limit: 20, filter: { datetime_geq: \$s, datetime_leq: \$u }) { sum { requests } }
  durableObjectsPeriodic: durableObjectsPeriodicGroups(limit: 20, filter: { datetime_geq: \$s, datetime_leq: \$u }) { sum { activeTime inboundWebsocketMsgCount outboundWebsocketMsgCount rowsRead rowsWritten } }
} } }
GQL
python3 -c 'import json,sys; print(json.dumps({"query": sys.argv[1], "variables": {"a": sys.argv[2], "s": sys.argv[3], "u": sys.argv[4]}}))' "$QUERY" "$CF_ACCOUNT_ID" "$SINCE" "$NOW" |
  curl -s https://api.cloudflare.com/client/v4/graphql -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d @- |
  python3 -c 'import json,sys; d=json.load(sys.stdin); print(json.dumps(d.get("errors") or d["data"]["viewer"]["accounts"][0], indent=1))'
