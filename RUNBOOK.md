# NexWatch — Deployment & Operations Runbook

> **Placeholder brand:** "NexWatch" — change name/logo/colors in one place:
> [`branding/brand.config.js`](branding/brand.config.js)

---

## Table of Contents

1. [Architecture overview](#1-architecture-overview)
2. [Prerequisites](#2-prerequisites)
3. [Central server — first-time setup](#3-central-server--first-time-setup)
4. [Authelia SSO — user management](#4-authelia-sso--user-management)
5. [Onboard a monitored server](#5-onboard-a-monitored-server)
6. [Bulk onboarding (15-20 servers)](#6-bulk-onboarding-15-20-servers)
7. [Uptime check templates](#7-uptime-check-templates)
8. [Updating the engines](#8-updating-the-engines)
9. [Pulling upstream changes into your forks](#9-pulling-upstream-changes-into-your-forks)
10. [Backup & restore](#10-backup--restore)
11. [Troubleshooting](#11-troubleshooting)
12. [Server onboarding checklist](#12-server-onboarding-checklist)

---

## 1. Architecture Overview

```
                ┌────────────────────────────────────────────────┐
                │          CENTRAL MONITORING SERVER              │
                │  VM spec: 2 vCPU / 4 GB RAM / 40 GB SSD        │
                │  OS: Ubuntu 22.04 LTS                           │
                │                                                  │
                │  ┌──────────┐  ┌─────────────┐  ┌──────────┐   │
                │  │  nginx   │  │  Authelia   │  │ Overview │   │
                │  │  :80/443 │  │  SSO :9091  │  │ page     │   │
                │  └────┬─────┘  └─────────────┘  └──────────┘   │
                │       │                                          │
                │  /infra/         /uptime/       /uptime-api/    │
                │  ┌───────────┐  ┌────────────┐  ┌────────────┐  │
                │  │  Beszel   │  │ Uptime     │  │  Bridge    │  │
                │  │  Hub:8090 │  │ Kuma:3001  │  │  :4000     │  │
                │  │  PocketBase│  │ SQLite     │  │ Socket→REST│  │
                │  └───────────┘  └────────────┘  └────────────┘  │
                └────────────────────────────────────────────────┘
                  ▲ outbound SSH tunnel (agent → hub :45876)
                  │
    ┌─────────────┼──────────────┐  × 15-20 servers
    │  MONITORED  │              │
    │  SERVER     │              │
    │  beszel-agent (outbound)   │
    │  systemd: odoo, postgresql,│
    │  nginx                     │
    └────────────────────────────┘
```

**Key points:**
- Only **one port** is publicly exposed on monitored servers: nothing. Agents dial *out*.
- Only **port 45876** on the central server needs to be reachable by monitored servers (agent tunnel).
- Ports 80 and 443 on the central server are public (reverse proxy).
- Engine ports (8090, 3001, 4000, 9091) are Docker-internal only — never bind-mounted to the host.

---

## 2. Prerequisites

### Central server
| Requirement | Notes |
|---|---|
| Ubuntu 22.04 LTS (dedicated VM) | Do **not** use a production Odoo server |
| 2+ vCPU, 4 GB RAM, 40 GB disk | Scales to ~50 monitored servers |
| Public IP + DNS A record | e.g. `monitor.example.com` → public IP |
| Ports 80, 443, 45876 open inbound | 80/443 = HTTPS; 45876 = agent tunnel |
| Docker + Docker Compose v2 | Installed below |

### Monitored servers
| Requirement | Notes |
|---|---|
| Ubuntu 18.04+ | Script tested on 20.04 / 22.04 |
| Outbound TCP to central server port 45876 | No inbound change needed |
| root / sudo access | For installer only |

---

## 3. Central Server — First-Time Setup

### 3.1 Install Docker & Compose

```bash
# Run as root on the central server
curl -fsSL https://get.docker.com | sh
systemctl enable --now docker
# Compose v2 comes bundled; verify:
docker compose version
```

### 3.2 Clone / copy the nexwatch directory

```bash
# Transfer your nexwatch/ directory to the central server
scp -r nexwatch/ root@monitor.example.com:/opt/nexwatch

# OR clone from your private git repo
git clone git@github.com:your-org/nexwatch.git /opt/nexwatch
cd /opt/nexwatch
```

### 3.3 Configure environment

```bash
cd /opt/nexwatch
cp .env.example .env
nano .env          # fill in every value — see comments in the file
```

Critical values:
```
DOMAIN=monitor.example.com
AUTHELIA_JWT_SECRET=<openssl rand -hex 32>
AUTHELIA_SESSION_SECRET=<openssl rand -hex 32>
AUTHELIA_STORAGE_ENCRYPTION_KEY=<openssl rand -hex 32>
KUMA_ADMIN_PASS=<strong password>
```

Generate secrets:
```bash
openssl rand -hex 32   # run three times, paste into .env
```

### 3.4 Configure Authelia users

```bash
nano proxy/authelia/users_database.yml
# Add your team (see Section 4 for password hashing)
```

### 3.5 Obtain TLS certificates (Let's Encrypt)

```bash
# Bootstrap certificates before starting nginx (nginx needs them to start)
docker run --rm -p 80:80 \
  -v /opt/nexwatch/nginx-certs:/etc/letsencrypt \
  -v /opt/nexwatch/nginx-webroot:/var/www/certbot \
  certbot/certbot certonly --standalone \
  -d monitor.example.com \
  --non-interactive --agree-tos \
  -m alerts@example.com
```

> **Note:** If your domain is brand-new, start nginx with a self-signed cert first, get the real cert, then swap. See [Troubleshooting §11.1](#111-tls-certificate-not-ready-before-nginx-starts).

### 3.6 Start all services

```bash
cd /opt/nexwatch
docker compose up -d
docker compose ps      # all services should show "healthy" or "running"
```

Expected output:
```
NAME                    STATUS
nexwatch-nginx          running (healthy)
nexwatch-authelia       running (healthy)
nexwatch-beszel         running (healthy)
nexwatch-uptime-kuma    running (healthy)
nexwatch-uptime-bridge  running (healthy)
nexwatch-certbot        running
```

### 3.7 First-login setup

**Beszel hub:**
1. Open `https://monitor.example.com/infra/`
2. Authelia will prompt for login → use credentials from `users_database.yml`
3. Beszel will show a "Create admin" screen on first visit — create the Beszel admin user
4. Go to **Settings** and note the **Hub Public Key** (you'll need it for agent installs)

**Uptime Kuma:**
1. Open `https://monitor.example.com/uptime/`
2. Uptime Kuma shows a "Create admin" screen — use the same password as `KUMA_ADMIN_PASS` in `.env`
3. (The bridge uses this password to connect via Socket.IO)

**Overview page:**
1. Open `https://monitor.example.com/`
2. Should show the NexWatch unified dashboard (data populates after agents connect)

---

## 4. Authelia SSO — User Management

### Add a user

```bash
# Generate password hash
docker run --rm authelia/authelia:latest \
  authelia crypto hash generate argon2 --password 'NewUserPassword123!'

# Copy the hash output (starts with $argon2id$...)
nano /opt/nexwatch/proxy/authelia/users_database.yml
# Add entry under users:

# newuser:
#   displayname: "New User"
#   password: "$argon2id$v=19$..."
#   email: newuser@example.com
#   groups: [viewers]

# Reload Authelia (no restart needed)
docker compose exec authelia authelia storage user import --file /config/users_database.yml
# OR just restart
docker compose restart authelia
```

### Remove a user

Delete their entry from `users_database.yml` and restart Authelia.

---

## 5. Onboard a Monitored Server

Repeat these steps for each of your 15-20 Odoo servers.

### Step A — Get the hub public key

In the Beszel UI: **Settings → Hub Public Key** (copy the full `ssh-ed25519 AAAA...` string)

### Step B — Run the agent installer

SSH into the monitored server as root, then:

```bash
curl -sSL https://monitor.example.com/install-agent.sh | \
  NEXWATCH_HUB="monitor.example.com:45876" \
  NEXWATCH_KEY="ssh-ed25519 AAAA..." \
  NEXWATCH_NAME="prod-01" \
  bash
```

**Options:**
| Variable / Flag | Default | Description |
|---|---|---|
| `NEXWATCH_HUB` | required | `host:port` of the central server |
| `NEXWATCH_KEY` | required | Hub's public SSH key |
| `NEXWATCH_NAME` | `hostname -f` | Display name in the dashboard |
| `--no-docker` | (uses Docker) | Install as systemd binary (no Docker needed) |
| `--version 0.18.7` | latest | Pin a specific Beszel agent version |

**No-Docker (systemd) fallback:**
```bash
curl -sSL https://monitor.example.com/install-agent.sh | \
  NEXWATCH_HUB="monitor.example.com:45876" \
  NEXWATCH_KEY="ssh-ed25519 AAAA..." \
  bash -s -- --no-docker
```

### Step C — Add the server in Beszel hub

1. Open `https://monitor.example.com/infra/`
2. Click **Add System**
3. Enter:
   - **Name:** same as `NEXWATCH_NAME`
   - **Host:** server's IP or internal hostname
   - **Port:** `45876` (default)
4. Click **Add** — within 30 seconds the server should show as **Up** with metrics

### Step D — Add uptime checks

See [Section 7](#7-uptime-check-templates). Short version:

1. Open `https://monitor.example.com/uptime/`
2. Click **Add New Monitor**
3. Use the values from the template:

| Monitor | Type | Target |
|---|---|---|
| `prod-01 — Odoo Web` | HTTP(s) | `https://erp.example.com/web/login` |
| `prod-01 — nginx HTTPS` | TCP Port | `10.0.1.10:443` |
| `prod-01 — nginx HTTP` | TCP Port | `10.0.1.10:80` |
| `prod-01 — PostgreSQL` | TCP Port | `10.0.1.10:5432` |
| `prod-01 — Odoo Longpoll` | TCP Port | `10.0.1.10:8072` |
| `prod-01 — Ping` | Ping | `10.0.1.10` |

---

## 6. Bulk Onboarding (15-20 Servers)

### 6.1 Build the server list

```bash
cd /opt/nexwatch/monitor-templates
cp servers.csv.example servers.csv
nano servers.csv
# One line per server: name,odoo_domain,server_ip
```

### 6.2 Run the agent installer on each server

Use a loop or Ansible:

```bash
# Simple bash loop (run from your laptop / jump host)
while IFS=',' read -r name domain ip; do
  [[ "$name" == \#* || -z "$name" ]] && continue
  echo "=== Installing agent on $name ($ip) ==="
  ssh -o StrictHostKeyChecking=accept-new root@"$ip" \
    "curl -sSL https://monitor.example.com/install-agent.sh | \
     NEXWATCH_HUB=monitor.example.com:45876 \
     NEXWATCH_KEY='ssh-ed25519 AAAA...' \
     NEXWATCH_NAME='$name' \
     bash"
done < servers.csv
```

### 6.3 Bulk-import uptime monitors

```bash
cd /opt/nexwatch/monitor-templates
KUMA_URL=https://monitor.example.com/uptime \
KUMA_USER=admin \
KUMA_PASS=yourpassword \
bash bulk-import.sh servers.csv
```

This generates and imports all 6 monitors per server in one pass.

### 6.4 Add servers to Beszel hub

Currently manual (one click per server in the UI). A future improvement is to use the PocketBase API to script this:

```bash
# Example: add system via PocketBase API (requires Beszel admin token)
curl -X POST https://monitor.example.com/infra/api/collections/systems/records \
  -H "Authorization: Bearer $BESZEL_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"prod-01","host":"10.0.1.10","port":45876,"status":"pending"}'
```

---

## 7. Uptime Check Templates

### HTTP check — Odoo login page

| Field | Value |
|---|---|
| Type | HTTP(s) |
| URL | `https://ODOO_DOMAIN/web/login` |
| Method | GET |
| Expected status | 200 |
| Keyword | `Odoo` |
| Interval | 60 s |
| Max retries | 3 |
| Retry interval | 30 s |
| TLS verify | ✅ enabled |

**What this catches:**
- Odoo is down (no 200)
- nginx is down (connection refused)
- Application crashed (500 or blank page without keyword)
- SSL certificate expired (TLS error)

### TCP check — nginx port 443

| Field | Value |
|---|---|
| Type | TCP Port |
| Hostname | `SERVER_IP` |
| Port | `443` |
| Interval | 60 s |

### TCP check — PostgreSQL port 5432

| Field | Value |
|---|---|
| Type | TCP Port |
| Hostname | `SERVER_IP` |
| Port | `5432` |
| Interval | 60 s |

> ⚠️ **Security note:** PostgreSQL should NOT be publicly accessible. This TCP check works because the central monitoring server connects to your servers over an internal/private network. If your servers have no private network link, skip this check or use an SSH tunnel.

### Ping check

| Field | Value |
|---|---|
| Type | Ping |
| Hostname | `SERVER_IP` |
| Interval | 60 s |

### Odoo longpolling — port 8072

| Field | Value |
|---|---|
| Type | TCP Port |
| Hostname | `SERVER_IP` |
| Port | `8072` |
| Interval | 120 s |

---

## 8. Updating the Engines

### Update Beszel hub

```bash
cd /opt/nexwatch
# If using official image:
docker compose pull beszel
docker compose up -d --no-deps beszel

# If using your rebranded fork image:
# 1. Pull upstream changes (Section 9)
# 2. Rebuild: docker compose build beszel
# 3. docker compose up -d --no-deps beszel
```

### Update Uptime Kuma

```bash
docker compose pull uptime-kuma
docker compose up -d --no-deps uptime-kuma
```

### Update Authelia

```bash
docker compose pull authelia
docker compose up -d --no-deps authelia
```

### Update agents on monitored servers

Re-run the installer — it stops and replaces the old container/binary:

```bash
# On each monitored server:
curl -sSL https://monitor.example.com/install-agent.sh | \
  NEXWATCH_HUB="monitor.example.com:45876" \
  NEXWATCH_KEY="ssh-ed25519 AAAA..." \
  bash

# Or with the loop from Section 6.2
```

---

## 9. Pulling Upstream Changes into Your Forks

Both forks should stay merge-able with upstream to get security fixes.

### Beszel

```bash
cd /path/to/beszel-main

# Add upstream remote (once)
git remote add upstream https://github.com/henrygd/beszel.git

# Pull latest upstream tags
git fetch upstream

# Merge the latest release tag into your branch
git checkout main
git merge upstream/main --no-edit

# Resolve conflicts (if any) — your changes are isolated to:
#   internal/site/index.html         (title)
#   internal/site/src/index.css      (CSS variables)
#   internal/site/src/components/logo.tsx
#   internal/site/src/components/navbar.tsx
#   internal/site/src/components/footer-repo-link.tsx
# All other files should merge cleanly.

git push origin main
```

### Uptime Kuma

```bash
cd /path/to/uptime-kuma-master

git remote add upstream https://github.com/louislam/uptime-kuma.git
git fetch upstream

git checkout master
git merge upstream/master --no-edit

# Your changes are isolated to:
#   src/assets/vars.scss             (color variables)
#   src/layouts/Layout.vue           (title + nav link)
#   index.html                       (title + description)
# All other files merge cleanly.

git push origin master
```

### MIT License preservation

Both forks retain the original LICENSE files and copyright notices. Do not remove them — this is required by the MIT license terms.

---

## 10. Backup & Restore

### Automated backup (run daily via cron)

```bash
# /etc/cron.d/nexwatch-backup
0 3 * * * root /opt/nexwatch/backup.sh >> /var/log/nexwatch-backup.log 2>&1
```

```bash
# /opt/nexwatch/backup.sh
#!/bin/bash
set -e
BACKUP_DIR="/var/backups/nexwatch"
DATE=$(date +%Y%m%d-%H%M%S)
mkdir -p "$BACKUP_DIR"

# Stop services briefly for consistent SQLite snapshot
docker compose -f /opt/nexwatch/docker-compose.yml pause beszel uptime-kuma

# Backup volumes
docker run --rm \
  -v nexwatch_beszel-data:/data \
  -v "$BACKUP_DIR":/backup \
  alpine tar czf /backup/beszel-${DATE}.tar.gz -C /data .

docker run --rm \
  -v nexwatch_kuma-data:/data \
  -v "$BACKUP_DIR":/backup \
  alpine tar czf /backup/kuma-${DATE}.tar.gz -C /data .

docker compose -f /opt/nexwatch/docker-compose.yml unpause beszel uptime-kuma

# Backup config
tar czf "$BACKUP_DIR/config-${DATE}.tar.gz" /opt/nexwatch/proxy /opt/nexwatch/.env

# Keep 30 days
find "$BACKUP_DIR" -name "*.tar.gz" -mtime +30 -delete
echo "[$DATE] Backup complete"
```

### Restore

```bash
# Stop services
cd /opt/nexwatch && docker compose down

# Restore Beszel data
docker run --rm \
  -v nexwatch_beszel-data:/data \
  -v /var/backups/nexwatch:/backup \
  alpine sh -c "rm -rf /data/* && tar xzf /backup/beszel-YYYYMMDD-HHMMSS.tar.gz -C /data"

# Restore Kuma data
docker run --rm \
  -v nexwatch_kuma-data:/data \
  -v /var/backups/nexwatch:/backup \
  alpine sh -c "rm -rf /data/* && tar xzf /backup/kuma-YYYYMMDD-HHMMSS.tar.gz -C /data"

docker compose up -d
```

---

## 11. Troubleshooting

### 11.1 TLS certificate not ready before nginx starts

Bootstrap with a self-signed cert, then swap:

```bash
mkdir -p /opt/nexwatch/nginx-certs/live/monitor.example.com
openssl req -x509 -nodes -days 1 -newkey rsa:2048 \
  -keyout /opt/nexwatch/nginx-certs/live/monitor.example.com/privkey.pem \
  -out    /opt/nexwatch/nginx-certs/live/monitor.example.com/fullchain.pem \
  -subj "/CN=monitor.example.com"

docker compose up -d nginx
# Run certbot to get real cert:
docker compose run --rm certbot certonly --webroot \
  -w /var/www/certbot -d monitor.example.com \
  --non-interactive --agree-tos -m admin@example.com

docker compose restart nginx
```

### 11.2 Agent not connecting

```bash
# On the monitored server — check agent logs
docker logs -f nexwatch-agent          # Docker mode
journalctl -u nexwatch-agent -f        # systemd mode

# On the central server — check Beszel logs
docker logs -f nexwatch-beszel

# Test TCP reachability from the monitored server:
nc -zv monitor.example.com 45876
```

Common causes:
- Firewall on central server blocking port 45876
- Wrong hub public key (must match exactly, including `ssh-ed25519 ` prefix)
- Agent container not started (check `docker ps`)

### 11.3 Overview page shows "Could not load infrastructure data"

The overview page calls `/infra/api/` which requires a valid Beszel session cookie. Authelia sets the cookie for the whole domain, but Beszel's PocketBase API also requires its own auth token.

**Fix:** The overview page uses `credentials: 'include'` — Beszel's PocketBase session cookie must be set. Log in to `/infra/` first, then return to `/`. The overview page re-uses the PocketBase session from the same browser.

For a fully headless/API approach, replace the PocketBase calls in `overview/index.html` with a pre-authenticated server-side proxy.

### 11.4 Uptime Kuma WebSocket disconnects

Check that nginx `proxy_read_timeout` is at least 900s (set in `nexwatch.conf`) and that the `Upgrade` headers are passed. Symptom: Kuma UI shows "Lost connection" banner.

### 11.5 Authelia redirect loop

Usually caused by a misconfigured `DOMAIN` in `.env` or a session cookie domain mismatch.

```bash
# Check Authelia logs
docker logs -f nexwatch-authelia

# Verify the domain in configuration.yml matches your actual domain
docker compose exec authelia cat /config/configuration.yml | grep domain
```

### 11.6 Uptime bridge returns empty monitors

The bridge connects via Socket.IO — it needs a few seconds after Kuma starts before monitors populate.

```bash
docker logs nexwatch-uptime-bridge    # look for "logged in" and "connected"
curl http://localhost:4000/health     # from inside the central server
```

If `connected: false`, check `KUMA_ADMIN_PASS` matches the password set in the Kuma UI.

---

## 12. Server Onboarding Checklist

Copy this table into a spreadsheet. One row per server.

| # | Server name | IP | Odoo domain | Agent installed | Agent online in Beszel | Odoo HTTP ✅ | nginx TCP ✅ | Postgres TCP ✅ | Ping ✅ | Longpoll ✅ | Notes |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | prod-01 | 10.0.1.10 | erp.example.com | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | |
| 2 | prod-02 | 10.0.1.11 | erp2.example.com | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | |
| 3 | prod-03 | 10.0.1.12 | erp3.example.com | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | |
| 4 | | | | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | |
| 5 | | | | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | |
| 6 | | | | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | |
| 7 | | | | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | |
| 8 | | | | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | |
| 9 | | | | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | |
| 10 | | | | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | |
| 11 | | | | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | |
| 12 | | | | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | |
| 13 | | | | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | |
| 14 | | | | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | |
| 15 | | | | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | |
| 16 | | | | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | |
| 17 | | | | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | |
| 18 | | | | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | |
| 19 | | | | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | |
| 20 | | | | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | |

---

## Decisions confirmed (v1)

| Decision | Choice | Rationale |
|---|---|---|
| Deployment model | Single self-hosted instance | Internal ops team, 15-20 servers, no multi-tenancy needed |
| Product name | NexWatch (placeholder) | Swap via `branding/brand.config.js` |
| Auth | Authelia (file-based users) | Simple, no external IdP required; upgrade to LDAP/OIDC later |
| Proxy | nginx | Familiar, minimal, WebSocket support for Kuma |
| Backend merge | NOT merged (v1) | Weeks of work vs. months; both engines run side-by-side |
| Future path | Deeper merge or custom backend | If single-DB or billing needed — evaluate at v2 |

---

*NexWatch is powered by [Beszel](https://github.com/henrygd/beszel) (MIT) and [Uptime Kuma](https://github.com/louislam/uptime-kuma) (MIT). Original copyright notices are preserved in each fork's LICENSE file.*
