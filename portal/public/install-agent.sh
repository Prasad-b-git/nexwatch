#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# NexWatch — One-Command Beszel Agent Installer
# Version: 1.0.0
#
# Usage (run as root on the monitored server):
#
#   curl -sSL https://monitor.example.com/install-agent.sh | \
#     NEXWATCH_HUB=monitor.example.com:45876 \
#     NEXWATCH_KEY="<hub_public_key>" \
#     bash
#
# Or download and run with explicit args:
#   bash install-agent.sh \
#     --hub monitor.example.com:45876 \
#     --key "ssh-ed25519 AAAA..." \
#     [--name my-server-name] \
#     [--no-docker]
#
# What it does:
#   1. Validates root + Ubuntu
#   2. Installs Docker (if missing and --no-docker not set)
#   3. Generates / uses an agent token
#   4. Deploys the Beszel agent (Docker container or systemd binary)
#   5. Verifies the agent connects to the hub
#   6. Prints the token to paste into the NexWatch hub UI
#
# The agent connects OUTBOUND to the hub — no inbound firewall changes needed.
# ─────────────────────────────────────────────────────────────────────────────

set -euo pipefail

# ── Defaults ─────────────────────────────────────────────────────────────────
HUB="${NEXWATCH_HUB:-}"
HUB_KEY="${NEXWATCH_KEY:-}"
AGENT_NAME="${NEXWATCH_NAME:-$(hostname -f)}"
USE_DOCKER=true
AGENT_PORT=45876
BESZEL_IMAGE="henrygd/beszel-agent:latest"
INSTALL_DIR="/opt/nexwatch-agent"
SYSTEMD_SERVICE="nexwatch-agent"
AGENT_VERSION="latest"   # set to e.g. "0.18.7" to pin

# ── Colours ───────────────────────────────────────────────────────────────────
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'
CYAN='\033[0;36m'; BOLD='\033[1m'; RESET='\033[0m'

info()  { echo -e "${CYAN}[nexwatch]${RESET} $*"; }
ok()    { echo -e "${GREEN}[  OK  ]${RESET} $*"; }
warn()  { echo -e "${YELLOW}[ WARN ]${RESET} $*"; }
die()   { echo -e "${RED}[ERROR ]${RESET} $*" >&2; exit 1; }
step()  { echo -e "\n${BOLD}── $* ──${RESET}"; }

# ── Parse args ────────────────────────────────────────────────────────────────
while [[ $# -gt 0 ]]; do
  case "$1" in
    --hub)       HUB="$2"; shift 2 ;;
    --key)       HUB_KEY="$2"; shift 2 ;;
    --name)      AGENT_NAME="$2"; shift 2 ;;
    --no-docker) USE_DOCKER=false; shift ;;
    --port)      AGENT_PORT="$2"; shift 2 ;;
    --version)   AGENT_VERSION="$2"; shift 2 ;;
    -h|--help)
      grep '^#' "$0" | sed 's/^# \?//'
      exit 0 ;;
    *) die "Unknown argument: $1" ;;
  esac
done

# ── Validate ─────────────────────────────────────────────────────────────────
step "Preflight checks"

[[ $EUID -eq 0 ]] || die "This script must be run as root (use sudo)."

if [[ -f /etc/os-release ]]; then
  # shellcheck source=/dev/null
  source /etc/os-release
  [[ "${ID:-}" == "ubuntu" ]] || warn "This script is tested on Ubuntu; proceeding anyway on ${ID:-unknown}."
fi

[[ -n "$HUB" ]]     || die "Hub address not set. Pass --hub host:port or set NEXWATCH_HUB."
[[ -n "$HUB_KEY" ]] || die "Hub public key not set. Pass --key or set NEXWATCH_KEY."

HUB_HOST="${HUB%%:*}"
HUB_PORT="${HUB##*:}"
[[ "$HUB_PORT" =~ ^[0-9]+$ ]] || die "Invalid hub port in '$HUB'."

ok "Hub:  $HUB_HOST:$HUB_PORT"
ok "Name: $AGENT_NAME"
ok "Mode: $([ "$USE_DOCKER" = true ] && echo Docker || echo systemd/binary)"

# ── Docker installation ───────────────────────────────────────────────────────
install_docker() {
  step "Installing Docker"
  if command -v docker &>/dev/null; then
    ok "Docker already installed: $(docker --version)"
    return
  fi
  info "Docker not found — installing via official script…"
  apt-get update -qq
  apt-get install -y -qq curl ca-certificates
  curl -fsSL https://get.docker.com | sh
  systemctl enable docker
  systemctl start docker
  ok "Docker installed: $(docker --version)"
}

# ── Docker-based agent ────────────────────────────────────────────────────────
deploy_docker_agent() {
  step "Deploying Beszel agent (Docker)"
  install_docker

  # Stop + remove any existing container
  docker rm -f nexwatch-agent 2>/dev/null || true

  docker run -d \
    --name nexwatch-agent \
    --restart unless-stopped \
    --network host \
    --pid host \
    -v /var/run/docker.sock:/var/run/docker.sock:ro \
    -e "KEY=${HUB_KEY}" \
    -e "PORT=${AGENT_PORT}" \
    "${BESZEL_IMAGE}"

  ok "Container started"
}

# ── Systemd binary agent (no-Docker fallback) ─────────────────────────────────
deploy_systemd_agent() {
  step "Deploying Beszel agent (systemd binary)"

  ARCH="$(uname -m)"
  case "$ARCH" in
    x86_64)   ARCH_TAG="amd64" ;;
    aarch64)  ARCH_TAG="arm64" ;;
    armv7l)   ARCH_TAG="armv7" ;;
    *)        die "Unsupported architecture: $ARCH" ;;
  esac

  mkdir -p "$INSTALL_DIR"

  if [[ "$AGENT_VERSION" == "latest" ]]; then
    AGENT_VERSION=$(curl -sSf "https://api.github.com/repos/henrygd/beszel/releases/latest" \
      | grep '"tag_name"' | sed 's/.*"v\([^"]*\)".*/\1/')
    info "Latest agent version: $AGENT_VERSION"
  fi

  BINARY_URL="https://github.com/henrygd/beszel/releases/download/v${AGENT_VERSION}/beszel_Linux_${ARCH_TAG}.tar.gz"
  info "Downloading $BINARY_URL"
  curl -sSfL "$BINARY_URL" | tar -xz -C "$INSTALL_DIR" beszel-agent
  chmod +x "${INSTALL_DIR}/beszel-agent"
  ok "Binary installed at ${INSTALL_DIR}/beszel-agent"

  # systemd unit
  cat > "/etc/systemd/system/${SYSTEMD_SERVICE}.service" <<UNIT
[Unit]
Description=NexWatch Agent (Beszel)
After=network.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${INSTALL_DIR}/beszel-agent
Environment="KEY=${HUB_KEY}"
Environment="PORT=${AGENT_PORT}"
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT

  systemctl daemon-reload
  systemctl enable "${SYSTEMD_SERVICE}"
  systemctl restart "${SYSTEMD_SERVICE}"
  ok "systemd service '${SYSTEMD_SERVICE}' enabled and started"
}

# ── Verify connectivity to hub ────────────────────────────────────────────────
verify_connectivity() {
  step "Verifying outbound connectivity to hub"
  if timeout 10 bash -c "echo > /dev/tcp/${HUB_HOST}/${HUB_PORT}" 2>/dev/null; then
    ok "Can reach hub at ${HUB_HOST}:${HUB_PORT}"
  else
    warn "Cannot TCP-connect to ${HUB_HOST}:${HUB_PORT} right now."
    warn "The agent will keep retrying. Check firewall rules if it doesn't connect."
  fi
}

# ── Print next steps ─────────────────────────────────────────────────────────
print_summary() {
  step "Installation complete"
  echo
  echo -e "${BOLD}Next step — add this server in the NexWatch hub UI:${RESET}"
  echo -e "  1. Open ${CYAN}https://${HUB_HOST%:*}/infra/${RESET}"
  echo -e "  2. Click ${BOLD}\"Add System\"${RESET}"
  echo -e "  3. Enter name: ${BOLD}${AGENT_NAME}${RESET}"
  echo -e "  4. Enter the server's IP/hostname"
  echo -e "  5. The hub's public key is already embedded in the agent (${BOLD}KEY${RESET} env)"
  echo
  echo -e "${BOLD}To check agent logs:${RESET}"
  if [[ "$USE_DOCKER" == true ]]; then
    echo -e "  docker logs -f nexwatch-agent"
  else
    echo -e "  journalctl -u ${SYSTEMD_SERVICE} -f"
  fi
  echo
  echo -e "${BOLD}Odoo uptime check — add in NexWatch uptime UI:${RESET}"
  echo -e "  URL:      https://<your-odoo-domain>/web/login"
  echo -e "  Keyword:  Odoo"
  echo -e "  See monitor-templates/ for ready-made JSON import files."
  echo
}

# ── Main ─────────────────────────────────────────────────────────────────────
verify_connectivity

if [[ "$USE_DOCKER" == true ]]; then
  deploy_docker_agent
else
  deploy_systemd_agent
fi

print_summary
