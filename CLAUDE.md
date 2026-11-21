# eOrganizations

Single source of truth for every coding agent: `AGENTS.md` and `GEMINI.md` are symlinks to this file.

Re-crawls every known eRepublik organization on demand and stores the latest state plus history in SQLite.
- Crawler (root: `app.js`, `lib/`) — daemon with a token-gated control API on `:7070`, runs behind Gluetun (Surfshark WireGuard). `--backfill` is the legacy one-shot seeding from `data/orgs.csv`.
- Website (`server/` Express + `frontend/` React/Vite) — public stats plus a password-gated "collect snapshot" button.

Architecture, snapshot flow, SQLite schema, website API, env vars: [docs/architecture.md](docs/architecture.md).

## Build & test

```bash
npm install && npm test              # crawler tests (node --test tests/**/*.test.js)
cd server && npm install && npm test # website API tests (node --test)
cd frontend && npm install && npm test   # vitest; `npm run dev` for Vite dev, `npm run build` -> frontend/dist
```

Run the crawler locally: `npm start` (daemon; needs `.env` values, copy from `.env.example`). Real fetches need the Gluetun VPN, so rely on the tests for logic changes.

## Release & deploy

Two images, both multi-arch (buildx) and pushed to `registry.yurii.live`:
- `./release.sh [tag]` -> `eorganizations` (crawler, `Dockerfile`)
- `./release-web.sh [tag]` -> `eorganizations-web` (website, `Dockerfile.web`; builds `frontend/` first)

Prod host: `erepublik@192.168.10.18`, stack in `~/docker/eorganizations/` (`docker-compose.yml`, `.env` and `data/` live there).

```bash
ssh erepublik@192.168.10.18 "cd ~/docker/eorganizations && docker compose pull crawler website && docker compose up -d crawler website"
ssh erepublik@192.168.10.18 "cd ~/docker/eorganizations && docker compose logs crawler --tail 50"
ssh erepublik@192.168.10.18 "cd ~/docker/eorganizations && docker compose ps"
```

Target `crawler`/`website` explicitly; do not recreate `gluetun` needlessly (it drops the VPN and the crawler's network namespace).

## Gotchas

- Crawler and Gluetun share a network namespace, so no host port is published for `:7070`; the website reaches it at `http://gluetun-eorganizations:7070` with `X-Crawler-Token`. The control port must stay in gluetun's `FIREWALL_INPUT_PORTS`.
- The website mounts `data/` read-only; only the crawler writes to the DB. Snapshot status is read straight from the `snapshots` table.
- Snapshots re-crawl only IDs already in `orgs` (no discovery). A 404 sets `is_alive = 0`, it does not delete the row.
- ESM project (`"type": "module"`); Node 20 in Docker.
- Never commit `.env`, `data/` or `gluetun/` (WireGuard key, tokens, DB are in there).
- The upstream endpoint is `GET https://www.erepublik.com/en/main/citizen-profile-json-global/{id}` (no auth; `got-scraping` handles TLS fingerprinting).
