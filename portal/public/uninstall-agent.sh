#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# NexWatch — Agent Uninstaller
# Version: 1.0.0
#
# Removes the NexWatch (Beszel) agent from a monitored server, whether it was
# installed via Docker or as a systemd binary. Safe to run multiple times.
#
# Usage (run as root on the monitored server):
#   curl -sSL https://<portal-domain>/uninstall-agent.sh | bash
#
# Or download and run:
#   bash uninstall-agent.sh
# ─────────────────────────────────────────────────────────────────────────────

set -euo pipefail

INSTALL_DIR="/opt/nexwatch-agent"
SYSTEMD_SERVICE="nexwatch-agent"
CONTAINER="nexwatch-agent"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; RESET='\033[0m'
info() { echo -e "${CYAN}[nexwatch]${RESET} $*"; }
ok()   { echo -e "${GREEN}[  OK  ]${RESET} $*"; }
warn() { echo -e "${YELLOW}[ WARN ]${RESET} $*"; }

[[ $EUID -eq 0 ]] || { echo -e "${RED}Run as root (use sudo).${RESET}"; exit 1; }

removed_something=false

# ── Docker agent ──────────────────────────────────────────────────────────────
if command -v docker &>/dev/null; then
  if docker ps -a --format '{{.Names}}' | grep -qx "$CONTAINER"; then
    info "Stopping and removing Docker container '${CONTAINER}'…"
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
    ok "Container removed"
    removed_something=true
  fi
fi

# ── systemd binary agent ──────────────────────────────────────────────────────
if systemctl list-unit-files 2>/dev/null | grep -q "^${SYSTEMD_SERVICE}.service"; then
  info "Stopping and disabling systemd service '${SYSTEMD_SERVICE}'…"
  systemctl stop "$SYSTEMD_SERVICE" 2>/dev/null || true
  systemctl disable "$SYSTEMD_SERVICE" 2>/dev/null || true
  rm -f "/etc/systemd/system/${SYSTEMD_SERVICE}.service"
  systemctl daemon-reload 2>/dev/null || true
  ok "systemd service removed"
  removed_something=true
fi

# ── Binary + data directory ───────────────────────────────────────────────────
if [[ -d "$INSTALL_DIR" ]]; then
  info "Removing ${INSTALL_DIR}…"
  rm -rf "$INSTALL_DIR"
  ok "Install directory removed"
  removed_something=true
fi

# Beszel agent default data dir (if the binary created one)
if [[ -d /var/lib/beszel-agent ]]; then
  rm -rf /var/lib/beszel-agent 2>/dev/null || true
  ok "Agent data directory removed"
fi

echo
if [[ "$removed_something" == true ]]; then
  ok "NexWatch agent fully removed from this server."
else
  warn "No NexWatch agent found on this server (nothing to remove)."
fi
echo -e "${CYAN}You can now also remove this server from the NexWatch portal if you haven't already.${RESET}"
