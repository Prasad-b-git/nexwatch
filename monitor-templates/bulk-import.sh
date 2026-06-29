#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# NexWatch — Bulk Monitor Import Script
#
# Reads servers.csv and generates Uptime Kuma monitor JSON for each server,
# then imports it via the Uptime Kuma API.
#
# servers.csv format (no header):
#   server_name,odoo_domain,server_ip
#   prod-01,erp.example.com,10.0.1.10
#   prod-02,erp2.example.com,10.0.1.11
#
# Usage:
#   KUMA_URL=https://monitor.example.com/uptime \
#   KUMA_USER=admin \
#   KUMA_PASS=yourpassword \
#   bash bulk-import.sh servers.csv
# ─────────────────────────────────────────────────────────────────────────────

set -euo pipefail

KUMA_URL="${KUMA_URL:-https://monitor.example.com/uptime}"
KUMA_USER="${KUMA_USER:-admin}"
KUMA_PASS="${KUMA_PASS:-}"
CSV="${1:-servers.csv}"
TEMPLATE="$(dirname "$0")/full-stack-template.json"

[[ -f "$CSV" ]]      || { echo "ERROR: $CSV not found"; exit 1; }
[[ -f "$TEMPLATE" ]] || { echo "ERROR: $TEMPLATE not found"; exit 1; }
[[ -n "$KUMA_PASS" ]] || { echo "ERROR: Set KUMA_PASS"; exit 1; }

# ── Login to Uptime Kuma ─────────────────────────────────────────────────────
COOKIE_JAR=$(mktemp)
TOKEN=$(curl -sSf -c "$COOKIE_JAR" -X POST "${KUMA_URL}/api/login" \
  -H "Content-Type: application/json" \
  -d "{\"username\":\"${KUMA_USER}\",\"password\":\"${KUMA_PASS}\"}" \
  | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('token',''))")

[[ -n "$TOKEN" ]] || { echo "ERROR: Login failed (check credentials)"; rm -f "$COOKIE_JAR"; exit 1; }
echo "[OK] Logged in to Uptime Kuma"

# ── Process each server ───────────────────────────────────────────────────────
while IFS=',' read -r SERVER_NAME ODOO_DOMAIN SERVER_IP; do
  # Skip blank lines / comments
  [[ -z "$SERVER_NAME" || "$SERVER_NAME" == \#* ]] && continue

  echo "[..] Importing monitors for ${SERVER_NAME} (${ODOO_DOMAIN} / ${SERVER_IP})"

  # Generate JSON with substitutions
  JSON=$(sed \
    -e "s/SERVER_NAME/${SERVER_NAME}/g" \
    -e "s/ODOO_DOMAIN/${ODOO_DOMAIN}/g" \
    -e "s/SERVER_IP/${SERVER_IP}/g" \
    "$TEMPLATE")

  # Import each monitor individually
  echo "$JSON" | python3 -c "
import sys, json, urllib.request, urllib.error

data = json.load(sys.stdin)
token = '${TOKEN}'
base  = '${KUMA_URL}'

for m in data['monitors']:
    body = json.dumps(m).encode()
    req  = urllib.request.Request(
        f'{base}/api/monitor',
        data=body,
        headers={'Content-Type': 'application/json', 'Authorization': f'Bearer {token}'},
        method='POST'
    )
    try:
        with urllib.request.urlopen(req) as r:
            resp = json.loads(r.read())
            print(f'  [OK] Created: {m[\"name\"]} (id={resp.get(\"monitorID\",\"?\")})')
    except urllib.error.HTTPError as e:
        print(f'  [!!] Failed {m[\"name\"]}: {e.code} {e.read().decode()[:200]}')
"
done < "$CSV"

rm -f "$COOKIE_JAR"
echo "[DONE] All monitors processed."
