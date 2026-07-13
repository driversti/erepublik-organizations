# On-Demand Snapshot Crawler — Design Spec

**Date:** 2026-07-13
**Status:** Approved

## Overview

Add the ability to re-crawl **only the already-known organizations** on demand and record each run as a **snapshot**. The crawler becomes a persistent daemon exposing a small control API; a password-protected button on the public website triggers a run. The `orgs` table keeps the latest state (the frontend keeps reading it unchanged, so it always shows the freshest snapshot), while a new append-only `org_history` table accumulates volatile metrics per run for future trend analysis.

**Not in scope:** discovering *new* org IDs (that remains `org-crawler`'s job / the one-time CSV backfill). A snapshot re-fetches the IDs already present in the `orgs` table.

---

## Motivation

Today's crawler (`app.js`) is a one-shot backfill: `loadPendingIds()` filters out every ID already in `orgs` or `failed`, so on restart with a full DB it exits immediately (`pending.length === 0`). There is no way to refresh existing data or observe how an org's currency/gold changed over time. This design adds an explicit, user-triggered refresh that also records history.

**Scale:** ~106,644 known orgs, `failed` currently empty. At `BASE_DELAY_MS=150` a full run takes ≈ 4–4.5 h (plus VPN rotations). The trigger therefore starts a long-running background job, not an instantaneous action — the UI reflects progress.

---

## Architecture

```
┌─────────────┐   POST /api/snapshot/run {password}   ┌──────────────┐
│   Frontend  │ ────────────────────────────────────▶ │  website     │
│  (React)    │   GET  /api/snapshot/status            │  (Express)   │
└─────────────┘ ◀──────────────────────────────────── └──────┬───────┘
                                                              │ POST /run  (X-Crawler-Token)
                                                              │ (http://gluetun-eorganizations:7070)
                                                       ┌──────▼───────┐
                                                       │  crawler     │  ← network_mode: service:gluetun
                                                       │  (daemon)    │
                                                       └──────┬───────┘
                                                              │ writes
                                                       ┌──────▼───────┐
                                                       │  orgs.db     │  (website mounts read-only)
                                                       └──────────────┘
```

- **Only the crawler writes** to `orgs.db` → no two-writer SQLite contention; the website keeps its read-only mount.
- The crawler's control port `7070` lives **inside the gluetun network namespace** and is **not published to the host** — it is reachable only from other containers in the compose project via `http://gluetun-eorganizations:7070`.
- Public exposure is HTTPS-only (site sits behind Traefik), so the password is encrypted in transit.

---

## Database Schema

Applied idempotently at crawler startup (`CREATE TABLE IF NOT EXISTS`, and an `ALTER TABLE` guarded by a `PRAGMA table_info` check).

```sql
-- Existing table keeps its role: always the LATEST state per org.
-- New column links a row to the run that last wrote it.
ALTER TABLE orgs ADD COLUMN snapshot_id INTEGER;

-- One row per run.
CREATE TABLE IF NOT EXISTS snapshots (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at  TEXT    NOT NULL,
  finished_at TEXT,
  status      TEXT    NOT NULL,          -- running | done | failed | stopped
  total       INTEGER,                    -- IDs in this run (count of orgs at start)
  processed   INTEGER NOT NULL DEFAULT 0,
  saved       INTEGER NOT NULL DEFAULT 0,
  errors      INTEGER NOT NULL DEFAULT 0
);

-- Append-only volatile metrics per org per run (no text blobs duplicated).
CREATE TABLE IF NOT EXISTS org_history (
  snapshot_id   INTEGER NOT NULL,
  org_id        INTEGER NOT NULL,
  is_alive      INTEGER,
  is_banned     INTEGER,
  currency      REAL,
  gold          REAL,
  friends_count INTEGER,
  PRIMARY KEY (snapshot_id, org_id)
);

CREATE INDEX IF NOT EXISTS idx_org_history_org ON org_history(org_id);
```

**Storage estimate:** ~106k rows × ~40 bytes ≈ ~4 MB per snapshot (numeric-only). Weekly runs ≈ ~0.2 GB/year. Acceptable; retention/pruning is a future concern, out of scope here.

---

## Component 1: Crawler (daemon refactor)

`app.js` changes from a run-once script into a persistent process.

**Lifecycle:**
- On start: run DB migrations, IP-leak check is deferred to run-time (per run), start HTTP control server on `:7070`, then **idle** (no auto-run).
- Stays up (`restart: unless-stopped`). Never exits on its own.

**Control API** (bind to the container's interface inside gluetun netns):

| Method / Path | Auth | Behavior |
|---------------|------|----------|
| `POST /run` | `X-Crawler-Token` header must equal `CRAWLER_TOKEN` | If a run is already active → `409 {error:"already running", snapshot_id}`. Else: create `snapshots` row (`status=running`), kick off the async snapshot loop, return `202 {snapshot_id}`. |
| `GET /status` | none (internal only) | Returns the current/last run: `{snapshot_id, status, processed, total, saved, errors, started_at, finished_at}`. |

Missing/incorrect token on `/run` → `401`.

**Snapshot loop** (async, one at a time):
1. IP-leak check (existing `checkIpLeak`). On failure → mark snapshot `failed`, Telegram alert, stop.
2. `SELECT id FROM orgs ORDER BY id` → the known-org ID list. Set `snapshots.total`.
3. For each ID (respecting `baseDelayMs` + jitter, existing pacing):
   - `fetchOrg(id)` → `parseOrg(data)`.
   - **Success:** `INSERT OR REPLACE INTO orgs (... , snapshot_id)` with this run's id; `INSERT INTO org_history` with the volatile metrics.
   - **404 (org deleted):** mark the existing `orgs` row `is_alive = 0` (keep the row, keep static fields) and write an `org_history` row with `is_alive = 0`, `currency/gold/friends_count = NULL`. Do **not** move it to `failed`.
   - **Retryable error:** existing backoff → VPN-rotation logic, unchanged (`processId` core reused). Give-up after rotations → increment `snapshots.errors`, write **no** `org_history` row and leave the org's existing `orgs` row untouched (stale-but-preserved), then continue. The org simply has no data point for this snapshot.
   - Update `snapshots.processed/saved/errors` periodically (e.g. every N) so `/status` reflects progress.
4. On completion: set `finished_at`, `status=done`, final counts; Telegram summary (reuse existing format).
5. `SIGTERM`/`SIGINT`: set `status=stopped`, finish the in-flight request, exit gracefully.

**Reuse:** `fetchOrg`, `parseOrg`, `isRetryableError`, `is404`, backoff/VPN rotation, Telegram, VPN modules are kept. The main change is the outer driver (daemon + control server + snapshot loop writing to both tables) replacing `main()`'s CSV-pending loop.

**Legacy CSV backfill:** preserved as a separate manual entry (e.g. `node app.js --backfill` or a small script) for initial population of brand-new IDs, but it is **not** wired to the button. The `orgs` table is already populated, so this path is dormant in normal operation.

---

## Component 2: Website server (Express)

**New env vars:**
- `SNAPSHOT_PASSWORD` — the public gate (required to enable the feature; if unset, the run endpoint returns `503 feature disabled`).
- `CRAWLER_URL` — e.g. `http://gluetun-eorganizations:7070`.
- `CRAWLER_TOKEN` — shared secret forwarded to the crawler.

**New endpoints:**

| Method / Path | Behavior |
|---------------|----------|
| `POST /api/snapshot/run` | Body `{password}`. **Constant-time** compare against `SNAPSHOT_PASSWORD` (`crypto.timingSafeEqual` on equal-length buffers). **Rate-limited** (e.g. ≤5 attempts/min/IP; on exceed → `429`). Wrong password → `401`. Valid → forward `POST /run` to crawler with `X-Crawler-Token`; propagate `202` (with `snapshot_id`) or `409`. Crawler unreachable → `502`. |
| `GET /api/snapshot/status` | No auth (progress numbers are harmless). Reads the latest `snapshots` row from the read-only DB and returns it. Avoids depending on the crawler being reachable for status. |

DB mount stays **read-only**.

---

## Component 3: Frontend (React)

- **Button "Зібрати новий снапшот"** — placed on the Stats page (top, near the header).
- Click → **modal** with a single password field + submit.
- Submit → `POST /api/snapshot/run`.
  - `202` → switch button into "running" state.
  - `401` → inline "невірний пароль".
  - `409` → "прогін уже виконується".
  - `429` → "забагато спроб, зачекай".
- **Running state:** button disabled, shows a spinner + live progress (`processed / total`) by polling `GET /api/snapshot/status` every ~5 s. Stops polling when `status` becomes `done`/`failed`/`stopped`.
- **Freshness label:** "Оновлено: {finished_at}" derived from the latest completed snapshot (from `/api/snapshot/status`).

---

## Component 4: Docker Compose

- **`crawler`:** keep `restart: unless-stopped` (now a long-lived daemon). Add env `CRAWLER_TOKEN`. Control port `7070` is bound inside gluetun's netns — **do not** add a host `ports:` mapping for it (keeps it off the public host).
- **`website`:** add env `SNAPSHOT_PASSWORD`, `CRAWLER_URL=http://gluetun-eorganizations:7070`, `CRAWLER_TOKEN`. DB volume stays `:ro`. `website` and `gluetun` already share the default compose network, so service-name DNS resolves.
- `.env` / `.env.example`: document `SNAPSHOT_PASSWORD` and `CRAWLER_TOKEN` (secrets — never committed with real values).

---

## Security

- **Transport:** HTTPS via Traefik → password encrypted in transit.
- **Password:** constant-time comparison; rate-limited endpoint; feature disabled (`503`) if `SNAPSHOT_PASSWORD` unset.
- **Internal token:** `CRAWLER_TOKEN` gates `POST /run` so nothing else on the docker network can trigger a run.
- **No docker socket** mounted anywhere (explicitly rejected during design).
- **Control port not published** to the host.

---

## Error Handling Summary

| Situation | Handling |
|-----------|----------|
| Run already active | `POST /run` → `409`; UI shows "прогін уже виконується" |
| Wrong password | `401`; inline error |
| Too many attempts | `429`; UI asks to wait |
| Crawler unreachable from website | `502`; UI shows a generic failure |
| IP leak before run | Snapshot `failed`, Telegram alert, no crawling |
| Org now 404 during run | `is_alive=0` in `orgs`, history row with `is_alive=0`; row kept |
| Retryable fetch error | Existing backoff + VPN rotation; give-up counts as error, run continues |
| `SIGTERM` mid-run | Snapshot `status=stopped`, graceful exit |

---

## Testing (TDD)

Existing stack: `node:test` + `supertest` + in-memory `better-sqlite3` (see `server/tests/orgs.test.js`).

**Website server:**
- `POST /api/snapshot/run`: wrong password → `401`; correct → forwards with token and returns `202` (crawler mocked); rate-limit → `429`; unset `SNAPSHOT_PASSWORD` → `503`; crawler error → `502`.
- `GET /api/snapshot/status`: returns latest snapshot row shape; empty table → sensible empty/`null` response.

**Crawler:**
- Snapshot loop unit: success writes both `orgs` (with `snapshot_id`) and `org_history`; 404 flips `is_alive=0` and records history without moving to `failed`; counts update.
- Control API: `/run` requires token (`401` without); second `/run` while running → `409`; `/status` reflects progress.
- DB migration is idempotent (safe to run twice).

All tests green before merge (per project TDD policy).

---

## Open Questions / Future Work (out of scope)

- History retention/pruning strategy once `org_history` grows large.
- Trend charts on the frontend consuming `org_history` (this spec only lays the data foundation).
- Discovering brand-new org IDs (remains `org-crawler`'s responsibility).
