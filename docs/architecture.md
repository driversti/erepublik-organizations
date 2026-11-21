# eOrganizations Architecture

Reference for how the crawler, website and database fit together. The essentials (build, test, release) live in [`../CLAUDE.md`](../CLAUDE.md).

## Layout

**Stack:** Node.js 20, got-scraping, better-sqlite3, Express, Docker, Gluetun + Surfshark WireGuard

```
organizations/
├── app.js                    # Entrypoint: --backfill (legacy one-shot) or daemon (default)
├── lib/
│   ├── config.js             # Env var parsing (incl. CONTROL_PORT, CRAWLER_TOKEN)
│   ├── db.js                 # SQLite schema + read/write methods
│   ├── fetch.js               # fetchOrg/parseOrg + error classification (is404/isRetryableError)
│   ├── snapshot.js            # runSnapshot() + createRunner() (in-process run/status state machine)
│   ├── control-server.js      # Express app: POST /run, GET /status (token-gated)
│   ├── vpn.js                 # IP leak check, Gluetun API rotation
│   └── telegram.js            # Telegram notifications
├── server/                    # Public website (read-only DB + password-gated snapshot trigger)
│   ├── index.js                # Express app: static frontend + /api routes
│   ├── db.js                   # Read-only DB accessor for the website
│   └── routes/
│       ├── orgs.js              # Public read endpoints (org list/stats)
│       └── snapshot.js          # POST /api/snapshot/run (password), GET /api/snapshot/status
├── frontend/                  # React UI (Stats page, snapshot button + progress)
├── Dockerfile                 # Crawler image
├── Dockerfile.web             # Website image
├── docker-compose.yml         # Crawler + Gluetun + Datasette + website
├── release.sh                 # Multi-arch build + push (crawler)
├── release-web.sh             # Multi-arch build + push (website)
└── data/                      # Mounted volume (on server)
    ├── orgs.csv                # Input: ID list (from org-crawler output), used only by --backfill
    ├── orgs.db                 # Output: SQLite database
    └── failed.csv              # IDs that failed after all retries (legacy backfill path)
```

## How It Works

The crawler runs as a **daemon** by default: it starts an Express **control server** on `:7070`
(reachable only inside gluetun's network namespace — no host port is published) and stays idle
until told to run.

### On-demand snapshot (primary flow)

1. **Trigger:** The website's password-gated `POST /api/snapshot/run` (`server/routes/snapshot.js`)
   checks the password (constant-time compare) and a per-IP rate limit (5 attempts/60s), then
   forwards to the crawler's `POST /run` with header `X-Crawler-Token`.
2. **Auth on the crawler side:** `lib/control-server.js` validates `X-Crawler-Token` against
   `CRAWLER_TOKEN` (constant-time compare via SHA-256 + `timingSafeEqual`). Returns `202` with the
   new `snapshotId`, or `409 ALREADY_RUNNING` if a snapshot is already in progress.
3. **Run:** `lib/snapshot.js#runSnapshot` re-crawls every **known** org — `SELECT id FROM orgs`
   (no new-ID discovery) — fetching `citizen-profile-json-global/{id}` for each. Same
   retry/backoff/VPN-rotation logic as before.
4. **Write:** each org's latest state is upserted into `orgs` (stamped with the current
   `snapshot_id`) and an append-only row is written to `org_history`. A 404 marks the org
   `is_alive = 0` in `orgs` and still appends an `org_history` row.
5. **Tracking:** each run gets a row in `snapshots` (`started_at`/`finished_at`, `status`
   `running`/`done`/`failed`/`stopped`, `total`/`processed`/`saved`/`errors`), updated every
   `SNAPSHOT_PROGRESS_EVERY_N` (default 100) orgs processed.
6. **Status:** the website's `GET /api/snapshot/status` reads the latest `snapshots` row directly
   from the (read-only) DB — no round-trip to the crawler needed. The frontend polls this to show
   progress and a "last updated" freshness label.
7. **Shutdown:** `SIGTERM`/`SIGINT` mark any in-flight snapshot `stopped` before exiting.

### Legacy backfill (still supported, not wired to the UI)

`node app.js --backfill` reads `orgs.csv`, skips IDs already present in `orgs` or `failed`, and
fetches only the pending ones with `db.saveOrg`/`db.saveFailed` — the original one-time seeding
path from before the daemon existed. It does not touch `snapshots` or `org_history`.

### Error handling (shared by both paths)

404 → org marked dead (backfill: `failed` table; snapshot: `orgs.is_alive = 0` + `org_history`).
Retryable errors → exponential backoff → VPN rotation → give up after 3 rotations (counted as an
error for that org, run continues).

## SQLite Schema

```sql
CREATE TABLE orgs (
  id            INTEGER PRIMARY KEY,
  name          TEXT    NOT NULL,
  created_at    TEXT,
  is_alive      INTEGER,  -- 0/1
  is_banned     INTEGER,  -- 0/1
  avatar        TEXT,
  about_me      TEXT,
  country       TEXT,
  currency      REAL,
  gold          REAL,
  newspaper_id  INTEGER,
  newspaper_name TEXT,
  friends_count INTEGER,
  snapshot_id   INTEGER,  -- FK-ish: last snapshots.id that wrote this row (NULL for backfill-only rows)
  fetched_at    TEXT    NOT NULL
);

CREATE TABLE failed (
  id        INTEGER PRIMARY KEY,
  error     TEXT,
  failed_at TEXT NOT NULL
);

-- One row per snapshot run, tracks progress/outcome.
CREATE TABLE snapshots (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at  TEXT    NOT NULL,
  finished_at TEXT,
  status      TEXT    NOT NULL,  -- running | done | failed | stopped
  total       INTEGER,
  processed   INTEGER NOT NULL DEFAULT 0,
  saved       INTEGER NOT NULL DEFAULT 0,
  errors      INTEGER NOT NULL DEFAULT 0
);

-- Append-only per-org result for each snapshot run (time series).
CREATE TABLE org_history (
  snapshot_id   INTEGER NOT NULL,
  org_id        INTEGER NOT NULL,
  is_alive      INTEGER,
  is_banned     INTEGER,
  currency      REAL,
  gold          REAL,
  friends_count INTEGER,
  PRIMARY KEY (snapshot_id, org_id)
);
CREATE INDEX idx_org_history_org ON org_history(org_id);
```

## API Endpoint

`GET https://www.erepublik.com/en/main/citizen-profile-json-global/{id}`

No authentication required. `got-scraping` handles TLS fingerprint rotation.

## Website API (`server/routes/`)

| Endpoint | Purpose |
|----------|---------|
| `GET /api/orgs`, `GET /api/orgs/:id` | Org list / single org |
| `GET /api/countries` | Country list |
| `GET /api/stats`, `/api/stats/countries`, `/api/stats/wealth`, `/api/stats/timeline` | Aggregate stats |
| `POST /api/snapshot/run` | Password-gated; forwards to crawler `POST /run` |
| `GET /api/snapshot/status` | Latest `snapshots` row, read from the read-only DB |

Crawler control API (`lib/control-server.js`, port `7070`, token-gated): `POST /run`, `GET /status`.

## Environment variables

Names only; values live in `.env` (never commit; see `.env.example`).

| Variable | Used by | Default / note |
|----------|---------|----------------|
| `BOT_TOKEN`, `CHAT_ID`, `TOPIC_ID` | crawler | Optional Telegram notifications |
| `BASE_DELAY_MS` | crawler | `150` request delay |
| `CRAWLER_TOKEN` | crawler + website | Shared secret for the control API |
| `CONTROL_PORT` | crawler | `7070` |
| `SNAPSHOT_PROGRESS_EVERY_N` | crawler | `100` |
| `ORGS_CSV_PATH`, `DB_PATH` | crawler | `./data/orgs.csv`, `./data/orgs.db` |
| `WIREGUARD_PRIVATE_KEY`, `WIREGUARD_ADDRESSES`, `SERVER_COUNTRIES` | gluetun | Surfshark WireGuard; countries default `Germany` |
| `SNAPSHOT_PASSWORD`, `CRAWLER_URL`, `DB_PATH`, `PORT` | website | `PORT` 3001; `CRAWLER_URL=http://gluetun-eorganizations:7070` |

## Compose services

`crawler` (shares gluetun's network namespace), `gluetun` (container `gluetun-eorganizations`, opens firewall port 7070, control API on :8000), `datasette` (read-only DB browser on `:8001`), `website` (`:3001`, DB mounted read-only).
