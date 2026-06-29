#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# NexWatch — start ngrok with TWO tunnels (multi-tunnel config)
#
#   portal : http  -> host :5000  (the web UI)
#   agent  : tcp   -> host :45876 (Beszel agent tunnel, bypasses NAT)
#
# Usage:
#   ./start-ngrok.sh <NGROK_AUTHTOKEN>
#
# Prints both public URLs and reconfigures the portal so the agent-install
# command uses the public TCP address for the hub.
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

TOKEN="${1:-${NGROK_AUTHTOKEN:-}}"
[ -n "$TOKEN" ] || { echo "Usage: $0 <NGROK_AUTHTOKEN>"; exit 1; }

cd "$(dirname "$0")"

echo "[ngrok] starting portal (http:5000) + agent (tcp:45876) tunnels…"
docker rm -f nexwatch-ngrok >/dev/null 2>&1 || true

# ngrok config does NOT expand env vars — write the token in literally.
RENDERED="$(mktemp)"
sed "s|\${NGROK_AUTHTOKEN}|${TOKEN}|" ngrok.yml > "$RENDERED"

docker run -d --name nexwatch-ngrok \
  --add-host=host.docker.internal:host-gateway \
  -v "$RENDERED:/etc/ngrok.yml:ro" \
  -p 4040:4040 \
  ngrok/ngrok:latest \
  start --all --config /etc/ngrok.yml --log=stdout >/dev/null

echo "[ngrok] waiting for tunnels…"
PORTAL_URL="" ; AGENT_URL=""
for i in $(seq 1 30); do
  JSON=$(curl -s http://localhost:4040/api/tunnels 2>/dev/null || true)
  PORTAL_URL=$(echo "$JSON" | grep -o '"public_url":"https://[^"]*"' | head -1 | cut -d'"' -f4 || true)
  AGENT_URL=$(echo "$JSON"  | grep -o '"public_url":"tcp://[^"]*"'   | head -1 | cut -d'"' -f4 || true)
  [ -n "$PORTAL_URL" ] && [ -n "$AGENT_URL" ] && break
  sleep 1
done

if [ -z "$PORTAL_URL" ] || [ -z "$AGENT_URL" ]; then
  echo "[ngrok] ERROR: tunnels not ready. Logs:"
  docker logs nexwatch-ngrok 2>&1 | tail -20
  exit 1
fi

# tcp://1.tcp.ngrok.io:12345  ->  1.tcp.ngrok.io:12345
AGENT_HUB="${AGENT_URL#tcp://}"

echo
echo "  ┌────────────────────────────────────────────────────────────────┐"
echo "  │  Portal (web UI):  $PORTAL_URL"
echo "  │  Agent hub (tcp):  $AGENT_HUB"
echo "  └────────────────────────────────────────────────────────────────┘"
echo
echo "[ngrok] reconfiguring portal (PUBLIC_DOMAIN + AGENT_HUB)…"
PUBLIC_DOMAIN="$PORTAL_URL" AGENT_HUB="$AGENT_HUB" docker compose \
  -f docker-compose.dev.yml -f docker-compose.ngrok.yml up -d portal >/dev/null 2>&1

echo "[ngrok] done."
echo
echo "  Agent install command for any remote server:"
echo "  ─────────────────────────────────────────────"
KEY=$(curl -s http://localhost:5000/api/hub-info 2>/dev/null | grep -o '"key":"[^"]*"' | cut -d'"' -f4 || true)
echo "  curl -sSL ${PORTAL_URL}/install-agent.sh | \\"
echo "    NEXWATCH_HUB=\"${AGENT_HUB}\" \\"
[ -n "$KEY" ] && echo "    NEXWATCH_KEY=\"${KEY}\" \\"
echo "    NEXWATCH_NAME=\"<server-name>\" bash"
echo
echo "  (the portal's Add Server dialog shows this command too, pre-filled)"
echo "  Inspect traffic: http://localhost:4040"
