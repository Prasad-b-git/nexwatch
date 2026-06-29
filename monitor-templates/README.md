# NexWatch — Monitor Templates

These JSON files can be imported into Uptime Kuma via:
**Settings → Backup → Import**

Each file contains one or more monitors for the common Odoo-stack pattern.

| File | What it monitors |
|---|---|
| `odoo-http.json` | Odoo web login page — HTTP 200 + keyword check |
| `nginx-tcp.json` | nginx TCP on port 443 and 80 |
| `postgres-tcp.json` | PostgreSQL TCP on port 5432 |
| `host-ping.json` | ICMP ping to server IP |
| `odoo-longpoll.json` | Odoo longpolling port 8072 (TCP) |
| `full-stack-template.json` | **All of the above** in one file — import once per server |

## How to use

1. Open `full-stack-template.json` in a text editor.
2. Replace every occurrence of:
   - `SERVER_NAME` → your server's display name (e.g. `prod-01`)
   - `ODOO_DOMAIN` → the public Odoo domain (e.g. `erp.example.com`)
   - `SERVER_IP`   → the server's IP address (for TCP/ping checks)
3. Go to Uptime Kuma → Settings → Backup → Import → paste the edited JSON.
4. Repeat for each server.

## Scripted bulk import

Use `bulk-import.sh` to generate and import monitors for all servers at once.
