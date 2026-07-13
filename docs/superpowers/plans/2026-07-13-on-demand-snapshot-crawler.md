# On-Demand Snapshot Crawler Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the operator re-crawl the ~106k already-known orgs on demand via a password-gated button, recording each run as a snapshot with append-only per-org history for future trends.

**Architecture:** The crawler becomes a persistent daemon exposing a tiny HTTP control API (`POST /run`, `GET /status`) inside the gluetun network namespace. A password-protected Express endpoint on the public website (HTTPS via Traefik) proxies the trigger to the crawler using an internal shared token. Only the crawler writes SQLite; the website keeps its read-only mount. The `orgs` table stays "latest state" (frontend unchanged), and a new `org_history` table accumulates volatile metrics per run.

**Tech Stack:** Node.js 20 (ES modules), better-sqlite3, Express, got-scraping, `node:test` + supertest, React 18 + Vite, Docker Compose + Gluetun.

## Global Constraints

- **DB writers:** only the crawler process writes `orgs.db`. The website mounts it **read-only**. Never add a second writer.
- **Snapshot scope:** a run iterates `SELECT id FROM orgs` (known orgs only). Never read `orgs.csv` in the snapshot path.
- **Control port `7070`:** bound inside gluetun's netns; **no host `ports:` mapping** for it.
- **Secrets:** `SNAPSHOT_PASSWORD`, `CRAWLER_TOKEN` come from env only; never commit real values.
- **Password check:** constant-time (`crypto.timingSafeEqual` over SHA-256 digests); rate-limited; feature returns `503` if `SNAPSHOT_PASSWORD` is unset.
- **ES modules** throughout (`"type": "module"`). Tests use built-in `node:test` (`node --test`), no Jest/Mocha.
- **Reuse existing crawler internals** unchanged where possible: backoff steps, VPN rotation (`lib/vpn.js`), Telegram (`lib/telegram.js`), config (`lib/config.js`).
- **Migrations idempotent:** guard `ALTER TABLE` with a `PRAGMA table_info` check; tables use `CREATE TABLE IF NOT EXISTS`.

---

## File Structure

**Crawler (root project):**
- `lib/db.js` — MODIFY: add `snapshots` + `org_history` tables, `orgs.snapshot_id` column, snapshot/history query methods.
- `lib/fetch.js` — CREATE: extract `fetchOrg`, `parseOrg`, `isRetryableError`, `is404` from `app.js` (testable, shared).
- `lib/snapshot.js` — CREATE: `runSnapshot()` loop + `createRunner()` (running-flag guard + background launch).
- `lib/control-server.js` — CREATE: Express app factory for `POST /run` + `GET /status`.
- `app.js` — MODIFY: daemon entry (migrate → start control server → idle); keep legacy `--backfill` CSV path.
- `package.json` — MODIFY: add `express`, dev `supertest`, `test` script.

**Website server:**
- `server/routes/snapshot.js` — CREATE: `POST /api/snapshot/run` (password + proxy), `GET /api/snapshot/status`.
- `server/index.js` — MODIFY: `express.json()` + mount snapshot router.
- `server/package.json` — MODIFY: `test` script discovers all test files.

**Frontend:**
- `frontend/src/lib/api.js` — MODIFY: add `runSnapshot(password)`, `getSnapshotStatus()`.
- `frontend/src/components/SnapshotButton.jsx` — CREATE: button + password modal + progress polling.
- `frontend/src/pages/Stats.jsx` — MODIFY: render `<SnapshotButton />` at the top.

**Ops:**
- `docker-compose.yml` — MODIFY: crawler `CRAWLER_TOKEN`; website `SNAPSHOT_PASSWORD`, `CRAWLER_URL`, `CRAWLER_TOKEN`.
- `.env.example` — MODIFY: document new vars.
- `CLAUDE.md` — MODIFY: document the daemon + on-demand snapshot behavior.

---

## Task 1: DB schema + snapshot/history methods (crawler)

**Files:**
- Modify: `lib/db.js`
- Modify: `package.json` (add `express`, dev `supertest`, `test` script)
- Test: `tests/db.test.js` (create)

**Interfaces:**
- Consumes: `config.dbPath`, `config.dataDir` from `lib/config.js`.
- Produces (all exported from `lib/db.js`):
  - `getAllOrgIds(): number[]`
  - `createSnapshot(startedAt: string): number` (returns new snapshot id)
  - `getRunningSnapshot(): object | undefined`
  - `getLatestSnapshot(): object | undefined`
  - `setSnapshotTotal(id: number, total: number): void`
  - `updateSnapshotProgress(id: number, p: {processed:number, saved:number, errors:number}): void`
  - `finishSnapshot(id: number, f: {status:string, finishedAt:string, processed:number, saved:number, errors:number}): void`
  - `saveOrgSnapshot(snapshotId: number, org: object): void`  (org shape = output of `parseOrg`)
  - `markOrgDead(snapshotId: number, id: number): void`
  - (existing `loadExistingIds`, `saveOrg`, `saveFailed`, `countOrgs` preserved)

- [ ] **Step 1: Add crawler test tooling to `package.json`**

Modify `package.json` to:

```json
{
  "name": "eorganizations",
  "version": "1.0.0",
  "type": "module",
  "description": "Fetches and stores eRepublik organization details from a known ID list",
  "main": "app.js",
  "scripts": {
    "start": "node app.js",
    "test": "node --test"
  },
  "dependencies": {
    "better-sqlite3": "^11.0.0",
    "express": "^4.18.0",
    "got-scraping": "^4.0.4"
  },
  "devDependencies": {
    "supertest": "^7.0.0"
  }
}
```

Then run: `npm install`
Expected: `express` and `supertest` added, no errors.

- [ ] **Step 2: Write the failing test**

Create `tests/db.test.js`:

```js
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';

// Point the DB at an in-memory database BEFORE importing lib/db.js.
process.env.DB_PATH = ':memory:';

let db;
before(async () => { db = await import('../lib/db.js'); });

const ORG = {
  id: 10, name: 'Test Org', created_at: '2008-01-01',
  is_alive: 1, is_banned: 0, avatar: null, about_me: null,
  country: 'France', currency: 1234.5, gold: 6.7,
  newspaper_id: null, newspaper_name: null, friends_count: 3,
};

describe('snapshot + history schema', () => {
  test('migration is idempotent (orgs.snapshot_id exists)', () => {
    const cols = db.__rawDb.prepare('PRAGMA table_info(orgs)').all().map(c => c.name);
    assert.ok(cols.includes('snapshot_id'));
  });

  test('createSnapshot returns an id and getRunningSnapshot finds it', () => {
    const id = db.createSnapshot('2026-07-13T00:00:00Z');
    assert.equal(typeof id, 'number');
    const running = db.getRunningSnapshot();
    assert.equal(running.id, id);
    assert.equal(running.status, 'running');
  });

  test('saveOrgSnapshot writes orgs (with snapshot_id) and org_history', () => {
    const sid = db.createSnapshot('2026-07-13T01:00:00Z');
    db.saveOrgSnapshot(sid, ORG);

    const row = db.__rawDb.prepare('SELECT * FROM orgs WHERE id = 10').get();
    assert.equal(row.name, 'Test Org');
    assert.equal(row.snapshot_id, sid);
    assert.equal(row.currency, 1234.5);

    const hist = db.__rawDb.prepare('SELECT * FROM org_history WHERE snapshot_id = ? AND org_id = 10').get(sid);
    assert.equal(hist.currency, 1234.5);
    assert.equal(hist.is_alive, 1);
  });

  test('getAllOrgIds returns known org ids', () => {
    const ids = db.getAllOrgIds();
    assert.ok(ids.includes(10));
  });

  test('markOrgDead flips is_alive and records history with nulls', () => {
    const sid = db.createSnapshot('2026-07-13T02:00:00Z');
    db.markOrgDead(sid, 10);
    const row = db.__rawDb.prepare('SELECT is_alive, snapshot_id FROM orgs WHERE id = 10').get();
    assert.equal(row.is_alive, 0);
    assert.equal(row.snapshot_id, sid);
    const hist = db.__rawDb.prepare('SELECT is_alive, currency FROM org_history WHERE snapshot_id = ? AND org_id = 10').get(sid);
    assert.equal(hist.is_alive, 0);
    assert.equal(hist.currency, null);
  });

  test('finishSnapshot updates status and counts; getLatestSnapshot reflects it', () => {
    const sid = db.createSnapshot('2026-07-13T03:00:00Z');
    db.setSnapshotTotal(sid, 100);
    db.updateSnapshotProgress(sid, { processed: 50, saved: 48, errors: 2 });
    db.finishSnapshot(sid, { status: 'done', finishedAt: '2026-07-13T04:00:00Z', processed: 100, saved: 96, errors: 4 });
    const latest = db.getLatestSnapshot();
    assert.equal(latest.id, sid);
    assert.equal(latest.status, 'done');
    assert.equal(latest.total, 100);
    assert.equal(latest.processed, 100);
    assert.equal(latest.errors, 4);
    assert.equal(latest.finished_at, '2026-07-13T04:00:00Z');
  });
});
```

- [ ] **Step 3: Run the test to verify it fails**

Run: `npm test`
Expected: FAIL — `db.__rawDb` / `db.createSnapshot` are undefined (functions not implemented yet).

- [ ] **Step 4: Implement the schema + methods in `lib/db.js`**

Replace the contents of `lib/db.js` with:

```js
import Database from 'better-sqlite3';
import { mkdirSync } from 'fs';
import config from './config.js';

mkdirSync(config.dataDir, { recursive: true });

const db = new Database(config.dbPath);

db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS orgs (
    id            INTEGER PRIMARY KEY,
    name          TEXT    NOT NULL,
    created_at    TEXT,
    is_alive      INTEGER,
    is_banned     INTEGER,
    avatar        TEXT,
    about_me      TEXT,
    country       TEXT,
    currency      REAL,
    gold          REAL,
    newspaper_id  INTEGER,
    newspaper_name TEXT,
    friends_count INTEGER,
    fetched_at    TEXT    NOT NULL
  );

  CREATE TABLE IF NOT EXISTS failed (
    id        INTEGER PRIMARY KEY,
    error     TEXT,
    failed_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS snapshots (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at  TEXT    NOT NULL,
    finished_at TEXT,
    status      TEXT    NOT NULL,
    total       INTEGER,
    processed   INTEGER NOT NULL DEFAULT 0,
    saved       INTEGER NOT NULL DEFAULT 0,
    errors      INTEGER NOT NULL DEFAULT 0
  );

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
`);

// Idempotent migration: add orgs.snapshot_id if missing.
const orgCols = db.prepare('PRAGMA table_info(orgs)').all();
if (!orgCols.some((c) => c.name === 'snapshot_id')) {
  db.exec('ALTER TABLE orgs ADD COLUMN snapshot_id INTEGER');
}

const insertOrg = db.prepare(`
  INSERT OR REPLACE INTO orgs
    (id, name, created_at, is_alive, is_banned, avatar, about_me, country,
     currency, gold, newspaper_id, newspaper_name, friends_count, snapshot_id, fetched_at)
  VALUES
    (@id, @name, @created_at, @is_alive, @is_banned, @avatar, @about_me, @country,
     @currency, @gold, @newspaper_id, @newspaper_name, @friends_count, @snapshot_id, @fetched_at)
`);

const insertFailed = db.prepare(`
  INSERT OR REPLACE INTO failed (id, error, failed_at)
  VALUES (@id, @error, @failed_at)
`);

const insertHistory = db.prepare(`
  INSERT OR REPLACE INTO org_history
    (snapshot_id, org_id, is_alive, is_banned, currency, gold, friends_count)
  VALUES
    (@snapshot_id, @org_id, @is_alive, @is_banned, @currency, @gold, @friends_count)
`);

const markDead = db.prepare(`
  UPDATE orgs SET is_alive = 0, snapshot_id = @snapshot_id, fetched_at = @fetched_at
  WHERE id = @id
`);

const getExistingIds = db.prepare(`SELECT id FROM orgs UNION SELECT id FROM failed`);
const getAllOrgIdsStmt = db.prepare(`SELECT id FROM orgs ORDER BY id`);

const insertSnapshot = db.prepare(`INSERT INTO snapshots (started_at, status) VALUES (?, 'running')`);
const getRunning = db.prepare(`SELECT * FROM snapshots WHERE status = 'running' ORDER BY id DESC LIMIT 1`);
const getLatest  = db.prepare(`SELECT * FROM snapshots ORDER BY id DESC LIMIT 1`);
const setTotal   = db.prepare(`UPDATE snapshots SET total = ? WHERE id = ?`);
const setProgress = db.prepare(`UPDATE snapshots SET processed = @processed, saved = @saved, errors = @errors WHERE id = @id`);
const setFinished = db.prepare(`
  UPDATE snapshots
  SET status = @status, finished_at = @finished_at, processed = @processed, saved = @saved, errors = @errors
  WHERE id = @id
`);

const saveOrgSnapshotTxn = db.transaction((snapshotId, org) => {
  insertOrg.run({ ...org, snapshot_id: snapshotId, fetched_at: new Date().toISOString() });
  insertHistory.run({
    snapshot_id: snapshotId, org_id: org.id,
    is_alive: org.is_alive, is_banned: org.is_banned,
    currency: org.currency, gold: org.gold, friends_count: org.friends_count,
  });
});

const markOrgDeadTxn = db.transaction((snapshotId, id) => {
  const fetched_at = new Date().toISOString();
  markDead.run({ snapshot_id: snapshotId, id, fetched_at });
  insertHistory.run({
    snapshot_id: snapshotId, org_id: id,
    is_alive: 0, is_banned: null, currency: null, gold: null, friends_count: null,
  });
});

export function loadExistingIds() {
  return new Set(getExistingIds.all().map((r) => r.id));
}

export function saveOrg(org) {
  insertOrg.run({ ...org, snapshot_id: org.snapshot_id ?? null, fetched_at: new Date().toISOString() });
}

export function saveFailed(id, error) {
  insertFailed.run({ id, error, failed_at: new Date().toISOString() });
}

export function countOrgs() {
  return db.prepare('SELECT COUNT(*) as n FROM orgs').get().n;
}

export function getAllOrgIds() {
  return getAllOrgIdsStmt.all().map((r) => r.id);
}

export function createSnapshot(startedAt) {
  return Number(insertSnapshot.run(startedAt).lastInsertRowid);
}

export function getRunningSnapshot() { return getRunning.get(); }
export function getLatestSnapshot()  { return getLatest.get(); }
export function setSnapshotTotal(id, total) { setTotal.run(total, id); }
export function updateSnapshotProgress(id, { processed, saved, errors }) {
  setProgress.run({ id, processed, saved, errors });
}
export function finishSnapshot(id, { status, finishedAt, processed, saved, errors }) {
  setFinished.run({ id, status, finished_at: finishedAt, processed, saved, errors });
}
export function saveOrgSnapshot(snapshotId, org) { saveOrgSnapshotTxn(snapshotId, org); }
export function markOrgDead(snapshotId, id) { markOrgDeadTxn(snapshotId, id); }

// Exposed for tests only.
export const __rawDb = db;
```

- [ ] **Step 5: Run the test to verify it passes**

Run: `npm test`
Expected: PASS — all `tests/db.test.js` cases green.

- [ ] **Step 6: Commit**

```bash
git add package.json package-lock.json lib/db.js tests/db.test.js
git commit -m "feat(db): add snapshots + org_history schema and query methods

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 2: Extract fetch/parse helpers to `lib/fetch.js`

**Files:**
- Create: `lib/fetch.js`
- Test: `tests/fetch.test.js` (create)

**Interfaces:**
- Produces (exported from `lib/fetch.js`):
  - `fetchOrg(id: number): Promise<object>`
  - `parseOrg(data: object): object` (shape used by `saveOrgSnapshot`)
  - `isRetryableError(err: Error): boolean`
  - `is404(err: Error): boolean`

- [ ] **Step 1: Write the failing test**

Create `tests/fetch.test.js`:

```js
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseOrg, is404, isRetryableError } from '../lib/fetch.js';

describe('parseOrg', () => {
  test('maps citizen + org accounts into a flat row', () => {
    const data = {
      citizen: { id: 5, name: 'Org', created_at: '2008-01-01', is_alive: true, avatar: 'a.png' },
      isBanned: false,
      aboutMe: 'hi',
      location: { citizenshipCountry: { name: 'France' } },
      organization: { accounts: [{ type: 'currency', amount: 100 }, { type: 'gold', amount: 2.5 }] },
      newspaper: { id: 7, name: 'News' },
      friends: { number: 4 },
    };
    const org = parseOrg(data);
    assert.equal(org.id, 5);
    assert.equal(org.is_alive, 1);
    assert.equal(org.is_banned, 0);
    assert.equal(org.country, 'France');
    assert.equal(org.currency, 100);
    assert.equal(org.gold, 2.5);
    assert.equal(org.friends_count, 4);
  });

  test('defaults missing accounts to null', () => {
    const org = parseOrg({ citizen: { id: 1, name: 'X', is_alive: false }, organization: {} });
    assert.equal(org.currency, null);
    assert.equal(org.gold, null);
    assert.equal(org.is_alive, 0);
  });
});

describe('error classifiers', () => {
  test('is404 true only for 404 responses', () => {
    assert.equal(is404({ response: { statusCode: 404 } }), true);
    assert.equal(is404({ response: { statusCode: 500 } }), false);
    assert.equal(is404({}), false);
  });

  test('isRetryableError true for 403/429/5xx and network errors', () => {
    assert.equal(isRetryableError({ response: { statusCode: 403 } }), true);
    assert.equal(isRetryableError({ response: { statusCode: 429 } }), true);
    assert.equal(isRetryableError({ response: { statusCode: 503 } }), true);
    assert.equal(isRetryableError({ code: 'ETIMEDOUT' }), true);
    assert.equal(isRetryableError({ response: { statusCode: 404 } }), false);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node --test tests/fetch.test.js`
Expected: FAIL — cannot find module `../lib/fetch.js`.

- [ ] **Step 3: Create `lib/fetch.js`**

```js
import { gotScraping } from 'got-scraping';

const API_URL = 'https://www.erepublik.com/en/main/citizen-profile-json-global/';

function isCloudflareResponse(body) {
  if (typeof body !== 'string') return false;
  return body.includes('Cloudflare') || body.includes('cf-browser-verification') || body.includes('challenge-platform');
}

export function parseOrg(data) {
  const accounts = data.organization?.accounts || [];
  const currency = accounts.find((a) => a.type === 'currency')?.amount ?? null;
  const gold = accounts.find((a) => a.type === 'gold')?.amount ?? null;

  return {
    id: data.citizen.id,
    name: data.citizen.name,
    created_at: data.citizen.created_at,
    is_alive: data.citizen.is_alive ? 1 : 0,
    is_banned: data.isBanned ? 1 : 0,
    avatar: data.citizen.avatar || null,
    about_me: data.aboutMe || null,
    country: data.location?.citizenshipCountry?.name || null,
    currency,
    gold,
    newspaper_id: data.newspaper?.id || null,
    newspaper_name: data.newspaper?.name || null,
    friends_count: data.friends?.number ?? null,
  };
}

export async function fetchOrg(id) {
  const response = await gotScraping.get(`${API_URL}${id}`, {
    responseType: 'json',
    timeout: { request: 15000 },
  });

  if (typeof response.body === 'string') {
    if (isCloudflareResponse(response.body)) {
      throw Object.assign(new Error('Cloudflare challenge detected'), { code: 'CLOUDFLARE' });
    }
    throw Object.assign(new Error('Non-JSON response'), { code: 'BAD_RESPONSE' });
  }

  return response.body;
}

export function isRetryableError(err) {
  if (err.code === 'CLOUDFLARE' || err.code === 'BAD_RESPONSE') return true;
  if (err.response) {
    const status = err.response.statusCode;
    return status === 403 || status === 429 || status >= 500;
  }
  return !err.response || err.code === 'ETIMEDOUT' || err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND';
}

export function is404(err) {
  return err.response && err.response.statusCode === 404;
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `node --test tests/fetch.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add lib/fetch.js tests/fetch.test.js
git commit -m "refactor(crawler): extract fetch/parse helpers into lib/fetch.js

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 3: Snapshot runner (`lib/snapshot.js`)

**Files:**
- Create: `lib/snapshot.js`
- Test: `tests/snapshot.test.js` (create)

**Interfaces:**
- Consumes: `db` methods from Task 1; `parseOrg`, `is404`, `isRetryableError` from Task 2.
- Produces (exported from `lib/snapshot.js`):
  - `runSnapshot(snapshotId: number, deps: object): Promise<{processed:number, saved:number, errors:number}>`
    - `deps = { db, fetchOrg, parseOrg, is404, isRetryableError, checkIpLeak, rotateVpn, sendTelegram, sleep, config }`
  - `createRunner(deps: object): { start(): {snapshotId:number}, getStatus(): object|null, isRunning(): boolean }`
    - `start()` throws `Error` with `{ code: 'ALREADY_RUNNING', snapshotId }` when a run is active.

Notes for the implementer:
- `runSnapshot` is fully awaitable so it can be unit-tested; `createRunner.start()` launches it in the background (not awaited) and swallows/records errors by finishing the snapshot as `failed`.
- `sleep` is injected so tests pass a no-op.
- Progress is persisted every `config.snapshotProgressEveryN` iterations (add this to `lib/config.js`, default `100`).

- [ ] **Step 1: Add `snapshotProgressEveryN` to `lib/config.js`**

In `lib/config.js`, inside the `config` object, add under `// Progress`:

```js
  // Progress
  progressEveryN: 5000,
  snapshotProgressEveryN: parseInt(process.env.SNAPSHOT_PROGRESS_EVERY_N || '100', 10),
```

- [ ] **Step 2: Write the failing test**

Create `tests/snapshot.test.js`:

```js
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runSnapshot } from '../lib/snapshot.js';
import { parseOrg, is404, isRetryableError } from '../lib/fetch.js';

// Build an in-memory DB module-compatible facade matching lib/db.js methods.
function makeDb() {
  const raw = new Database(':memory:');
  raw.exec(`
    CREATE TABLE orgs (id INTEGER PRIMARY KEY, name TEXT, created_at TEXT, is_alive INTEGER,
      is_banned INTEGER, avatar TEXT, about_me TEXT, country TEXT, currency REAL, gold REAL,
      newspaper_id INTEGER, newspaper_name TEXT, friends_count INTEGER, snapshot_id INTEGER, fetched_at TEXT);
    CREATE TABLE snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, started_at TEXT, finished_at TEXT,
      status TEXT, total INTEGER, processed INTEGER DEFAULT 0, saved INTEGER DEFAULT 0, errors INTEGER DEFAULT 0);
    CREATE TABLE org_history (snapshot_id INTEGER, org_id INTEGER, is_alive INTEGER, is_banned INTEGER,
      currency REAL, gold REAL, friends_count INTEGER, PRIMARY KEY (snapshot_id, org_id));
    INSERT INTO orgs (id, name, is_alive, fetched_at) VALUES (1,'A',1,'x'), (2,'B',1,'x'), (3,'C',1,'x');
  `);
  return {
    raw,
    getAllOrgIds: () => raw.prepare('SELECT id FROM orgs ORDER BY id').all().map(r => r.id),
    createSnapshot: (t) => Number(raw.prepare("INSERT INTO snapshots (started_at,status) VALUES (?, 'running')").run(t).lastInsertRowid),
    setSnapshotTotal: (id, total) => raw.prepare('UPDATE snapshots SET total=? WHERE id=?').run(total, id),
    updateSnapshotProgress: (id, p) => raw.prepare('UPDATE snapshots SET processed=@processed,saved=@saved,errors=@errors WHERE id=@id').run({ id, ...p }),
    finishSnapshot: (id, f) => raw.prepare('UPDATE snapshots SET status=@status,finished_at=@finished_at,processed=@processed,saved=@saved,errors=@errors WHERE id=@id').run({ id, status: f.status, finished_at: f.finishedAt, processed: f.processed, saved: f.saved, errors: f.errors }),
    saveOrgSnapshot: (sid, org) => {
      raw.prepare(`INSERT OR REPLACE INTO orgs (id,name,created_at,is_alive,is_banned,avatar,about_me,country,currency,gold,newspaper_id,newspaper_name,friends_count,snapshot_id,fetched_at)
        VALUES (@id,@name,@created_at,@is_alive,@is_banned,@avatar,@about_me,@country,@currency,@gold,@newspaper_id,@newspaper_name,@friends_count,@snapshot_id,@fetched_at)`).run({ ...org, snapshot_id: sid, fetched_at: 'now' });
      raw.prepare(`INSERT OR REPLACE INTO org_history (snapshot_id,org_id,is_alive,is_banned,currency,gold,friends_count) VALUES (@snapshot_id,@org_id,@is_alive,@is_banned,@currency,@gold,@friends_count)`)
        .run({ snapshot_id: sid, org_id: org.id, is_alive: org.is_alive, is_banned: org.is_banned, currency: org.currency, gold: org.gold, friends_count: org.friends_count });
    },
    markOrgDead: (sid, id) => {
      raw.prepare('UPDATE orgs SET is_alive=0, snapshot_id=? WHERE id=?').run(sid, id);
      raw.prepare('INSERT OR REPLACE INTO org_history (snapshot_id,org_id,is_alive,is_banned,currency,gold,friends_count) VALUES (?,?,0,NULL,NULL,NULL,NULL)').run(sid, id);
    },
  };
}

function orgData(id) {
  return { citizen: { id, name: `Org${id}`, is_alive: true }, organization: { accounts: [{ type: 'currency', amount: id * 10 }, { type: 'gold', amount: id }] }, friends: { number: id } };
}

const baseDeps = (db, fetchOrg) => ({
  db, fetchOrg, parseOrg, is404, isRetryableError,
  checkIpLeak: async () => ({ ip: '1.2.3.4', country: 'Germany' }),
  rotateVpn: async () => '5.6.7.8',
  sendTelegram: async () => {},
  sleep: async () => {},
  config: { baseDelayMs: 0, jitterPercent: 0, backoffSteps: [0], maxVpnRotationsPerRequest: 1, snapshotProgressEveryN: 1 },
});

describe('runSnapshot', () => {
  let db;
  beforeEach(() => { db = makeDb(); });

  test('fetches all known orgs and writes orgs + history', async () => {
    const sid = db.createSnapshot('t');
    const res = await runSnapshot(sid, baseDeps(db, async (id) => orgData(id)));
    assert.equal(res.processed, 3);
    assert.equal(res.saved, 3);
    assert.equal(res.errors, 0);

    const hist = db.raw.prepare('SELECT COUNT(*) n FROM org_history WHERE snapshot_id = ?').get(sid).n;
    assert.equal(hist, 3);
    const org2 = db.raw.prepare('SELECT currency, snapshot_id FROM orgs WHERE id = 2').get();
    assert.equal(org2.currency, 20);
    assert.equal(org2.snapshot_id, sid);

    const snap = db.raw.prepare('SELECT * FROM snapshots WHERE id = ?').get(sid);
    assert.equal(snap.status, 'done');
    assert.equal(snap.total, 3);
    assert.equal(snap.saved, 3);
  });

  test('404 marks org dead without incrementing errors', async () => {
    const sid = db.createSnapshot('t');
    const fetchOrg = async (id) => {
      if (id === 2) throw { response: { statusCode: 404 } };
      return orgData(id);
    };
    const res = await runSnapshot(sid, baseDeps(db, fetchOrg));
    assert.equal(res.saved, 2);
    assert.equal(res.errors, 0);
    const org2 = db.raw.prepare('SELECT is_alive FROM orgs WHERE id = 2').get();
    assert.equal(org2.is_alive, 0);
  });

  test('gives up after exhausting retries + rotations and counts an error', async () => {
    const sid = db.createSnapshot('t');
    const fetchOrg = async (id) => {
      if (id === 3) throw { response: { statusCode: 503 } };
      return orgData(id);
    };
    const res = await runSnapshot(sid, baseDeps(db, fetchOrg));
    assert.equal(res.saved, 2);
    assert.equal(res.errors, 1);
    // Org 3 keeps its prior row (not overwritten), no history row for this snapshot.
    const h3 = db.raw.prepare('SELECT COUNT(*) n FROM org_history WHERE snapshot_id = ? AND org_id = 3').get(sid).n;
    assert.equal(h3, 0);
  });
});
```

- [ ] **Step 3: Run the test to verify it fails**

Run: `node --test tests/snapshot.test.js`
Expected: FAIL — cannot find module `../lib/snapshot.js`.

- [ ] **Step 4: Create `lib/snapshot.js`**

```js
function withJitter(ms, pct) {
  const jitter = ms * pct;
  return ms + (Math.random() * 2 - 1) * jitter;
}

/**
 * Fetch one org with retry/backoff + VPN rotation. Returns
 * { ip, saved: boolean, error: boolean }. Never throws.
 */
async function processOne(id, snapshotId, currentIp, deps) {
  const { db, fetchOrg, parseOrg, is404, isRetryableError, rotateVpn, sleep, config } = deps;
  let ip = currentIp;

  for (let rotation = 0; rotation < config.maxVpnRotationsPerRequest; rotation++) {
    for (let retry = 0; retry < config.backoffSteps.length; retry++) {
      try {
        const org = parseOrg(await fetchOrg(id));
        db.saveOrgSnapshot(snapshotId, org);
        return { ip, saved: true, error: false };
      } catch (err) {
        if (is404(err)) {
          db.markOrgDead(snapshotId, id);
          return { ip, saved: false, error: false };
        }
        if (!isRetryableError(err)) {
          console.error(`[snapshot] non-retryable error for ${id}: ${err.message}`);
          return { ip, saved: false, error: true };
        }
        await sleep(withJitter(config.backoffSteps[retry], config.jitterPercent));
      }
    }
    ip = await rotateVpn(ip);
  }

  console.error(`[snapshot] gave up on ${id} after retries + rotations`);
  return { ip, saved: false, error: true };
}

export async function runSnapshot(snapshotId, deps) {
  const { db, checkIpLeak, sendTelegram, sleep, config } = deps;

  const ids = db.getAllOrgIds();
  db.setSnapshotTotal(snapshotId, ids.length);

  const { ip, country } = await checkIpLeak();
  let currentIp = ip;
  await sendTelegram(`📸 Snapshot #${snapshotId} started. Orgs: ${ids.length}. IP: ${ip} (${country})`);

  let processed = 0, saved = 0, errors = 0;
  for (const id of ids) {
    const r = await processOne(id, snapshotId, currentIp, deps);
    currentIp = r.ip;
    if (r.saved) saved++;
    if (r.error) errors++;
    processed++;

    if (processed % config.snapshotProgressEveryN === 0) {
      db.updateSnapshotProgress(snapshotId, { processed, saved, errors });
    }
    await sleep(withJitter(config.baseDelayMs, config.jitterPercent));
  }

  db.finishSnapshot(snapshotId, {
    status: 'done', finishedAt: new Date().toISOString(), processed, saved, errors,
  });
  await sendTelegram(`✅ Snapshot #${snapshotId} done. Saved: ${saved}, errors: ${errors}, total: ${ids.length}`);
  return { processed, saved, errors };
}

export function createRunner(deps) {
  let running = false;

  return {
    isRunning: () => running || !!deps.db.getRunningSnapshot(),

    getStatus: () => deps.db.getLatestSnapshot() ?? null,

    start() {
      const active = deps.db.getRunningSnapshot();
      if (running || active) {
        throw Object.assign(new Error('snapshot already running'), {
          code: 'ALREADY_RUNNING', snapshotId: active?.id,
        });
      }
      running = true;
      const snapshotId = deps.db.createSnapshot(new Date().toISOString());

      runSnapshot(snapshotId, deps)
        .catch(async (err) => {
          console.error(`[snapshot] run #${snapshotId} failed: ${err.message}`);
          deps.db.finishSnapshot(snapshotId, {
            status: 'failed', finishedAt: new Date().toISOString(),
            processed: 0, saved: 0, errors: 0,
          });
          await deps.sendTelegram?.(`💀 Snapshot #${snapshotId} failed: ${err.message}`);
        })
        .finally(() => { running = false; });

      return { snapshotId };
    },
  };
}
```

- [ ] **Step 5: Run the test to verify it passes**

Run: `node --test tests/snapshot.test.js`
Expected: PASS — all three cases green.

- [ ] **Step 6: Commit**

```bash
git add lib/snapshot.js lib/config.js tests/snapshot.test.js
git commit -m "feat(crawler): add snapshot runner (runSnapshot + createRunner)

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 4: Control server (`lib/control-server.js`)

**Files:**
- Create: `lib/control-server.js`
- Test: `tests/control-server.test.js` (create)

**Interfaces:**
- Consumes: a `runner` (Task 3 `createRunner` shape) and a `token` string.
- Produces: `createControlServer({ runner, token }): express.Application`
  - `POST /run` — header `X-Crawler-Token` must equal `token`; else `401`. On `runner.start()` success → `202 {snapshotId}`; on `ALREADY_RUNNING` → `409 {error, snapshotId}`.
  - `GET /status` → `200` with `runner.getStatus()`.

- [ ] **Step 1: Write the failing test**

Create `tests/control-server.test.js`:

```js
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createControlServer } from '../lib/control-server.js';

function makeRunner({ running = false } = {}) {
  return {
    isRunning: () => running,
    getStatus: () => ({ id: 9, status: running ? 'running' : 'done', processed: 5, total: 10 }),
    start: () => {
      if (running) throw Object.assign(new Error('running'), { code: 'ALREADY_RUNNING', snapshotId: 9 });
      return { snapshotId: 42 };
    },
  };
}

describe('control server', () => {
  const token = 'secret-token';

  test('POST /run without token → 401', async () => {
    const app = createControlServer({ runner: makeRunner(), token });
    const res = await request(app).post('/run');
    assert.equal(res.status, 401);
  });

  test('POST /run with wrong token → 401', async () => {
    const app = createControlServer({ runner: makeRunner(), token });
    const res = await request(app).post('/run').set('X-Crawler-Token', 'nope');
    assert.equal(res.status, 401);
  });

  test('POST /run with valid token → 202 + snapshotId', async () => {
    const app = createControlServer({ runner: makeRunner(), token });
    const res = await request(app).post('/run').set('X-Crawler-Token', token);
    assert.equal(res.status, 202);
    assert.equal(res.body.snapshotId, 42);
  });

  test('POST /run while running → 409', async () => {
    const app = createControlServer({ runner: makeRunner({ running: true }), token });
    const res = await request(app).post('/run').set('X-Crawler-Token', token);
    assert.equal(res.status, 409);
    assert.equal(res.body.snapshotId, 9);
  });

  test('GET /status returns runner status', async () => {
    const app = createControlServer({ runner: makeRunner(), token });
    const res = await request(app).get('/status');
    assert.equal(res.status, 200);
    assert.equal(res.body.id, 9);
    assert.equal(res.body.processed, 5);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node --test tests/control-server.test.js`
Expected: FAIL — cannot find module `../lib/control-server.js`.

- [ ] **Step 3: Create `lib/control-server.js`**

```js
import express from 'express';

export function createControlServer({ runner, token }) {
  const app = express();

  app.post('/run', (req, res) => {
    if (!token || req.get('X-Crawler-Token') !== token) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    try {
      const { snapshotId } = runner.start();
      return res.status(202).json({ snapshotId });
    } catch (err) {
      if (err.code === 'ALREADY_RUNNING') {
        return res.status(409).json({ error: 'snapshot already running', snapshotId: err.snapshotId });
      }
      console.error(`[control] /run failed: ${err.message}`);
      return res.status(500).json({ error: 'internal error' });
    }
  });

  app.get('/status', (_req, res) => {
    res.json(runner.getStatus());
  });

  return app;
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `node --test tests/control-server.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add lib/control-server.js tests/control-server.test.js
git commit -m "feat(crawler): add token-gated control server (POST /run, GET /status)

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 5: Daemon entry (`app.js`) + legacy backfill

**Files:**
- Modify: `app.js` (full rewrite of the driver; keep backfill behavior under `--backfill`)

**Interfaces:**
- Consumes: `createRunner`, `runSnapshot` (Task 3); `createControlServer` (Task 4); `db` (Task 1); `fetch.js` (Task 2); `lib/vpn.js`, `lib/telegram.js`, `lib/config.js`.
- Produces: a long-running process listening on `config.controlPort` (default `7070`). No new exported API.

Note: this task is integration wiring. It is verified by a manual smoke run (the logic underneath is already covered by Tasks 1–4). No new unit test file.

- [ ] **Step 1: Add `controlPort` to `lib/config.js`**

In `lib/config.js` `config` object, add near the VPN block:

```js
  // Control API
  controlPort: parseInt(process.env.CONTROL_PORT || '7070', 10),
  crawlerToken: process.env.CRAWLER_TOKEN || null,
```

- [ ] **Step 2: Rewrite `app.js` as the daemon entry**

Replace the contents of `app.js` with:

```js
import { readFileSync } from 'fs';
import config from './lib/config.js';
import { sendTelegram } from './lib/telegram.js';
import { checkIpLeak, rotateVpn } from './lib/vpn.js';
import * as db from './lib/db.js';
import { fetchOrg, parseOrg, is404, isRetryableError } from './lib/fetch.js';
import { createRunner } from './lib/snapshot.js';
import { createControlServer } from './lib/control-server.js';

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

const deps = {
  db, fetchOrg, parseOrg, is404, isRetryableError,
  checkIpLeak, rotateVpn, sendTelegram, sleep, config,
};

// --- Legacy one-shot CSV backfill (not wired to the button) ---
async function backfill() {
  const csv = readFileSync(config.orgsCsvPath, 'utf-8');
  const allIds = csv.trim().split('\n').map((l) => parseInt(l.split(',')[0], 10)).filter((n) => !isNaN(n));
  const existing = db.loadExistingIds();
  const pending = allIds.filter((id) => !existing.has(id));
  console.log(`[backfill] total=${allIds.length} existing=${existing.size} pending=${pending.length}`);
  if (pending.length === 0) { console.log('[backfill] nothing to do'); return; }

  const { ip } = await checkIpLeak();
  let currentIp = ip;
  for (const id of pending) {
    for (let rotation = 0; rotation < config.maxVpnRotationsPerRequest; rotation++) {
      let done = false;
      for (let retry = 0; retry < config.backoffSteps.length; retry++) {
        try {
          db.saveOrg(parseOrg(await fetchOrg(id)));
          done = true; break;
        } catch (err) {
          if (is404(err)) { db.saveFailed(id, '404 Not Found'); done = true; break; }
          if (!isRetryableError(err)) { db.saveFailed(id, err.message); done = true; break; }
          await sleep(config.backoffSteps[retry]);
        }
      }
      if (done) break;
      currentIp = await rotateVpn(currentIp);
    }
    await sleep(config.baseDelayMs);
  }
  console.log('[backfill] complete');
}

// --- Daemon mode: control server + idle until POST /run ---
function daemon() {
  if (!config.crawlerToken) {
    console.error('[fatal] CRAWLER_TOKEN is required in daemon mode');
    process.exit(1);
  }
  const runner = createRunner(deps);
  const app = createControlServer({ runner, token: config.crawlerToken });
  const server = app.listen(config.controlPort, () => {
    console.log(`[control] listening on :${config.controlPort}`);
  });

  const shutdown = () => {
    console.log('[shutdown] signal received');
    const running = db.getRunningSnapshot();
    if (running) {
      db.finishSnapshot(running.id, {
        status: 'stopped', finishedAt: new Date().toISOString(),
        processed: running.processed, saved: running.saved, errors: running.errors,
      });
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (process.argv.includes('--backfill')) {
  backfill().catch(async (err) => {
    console.error(`[fatal] backfill: ${err.message}`);
    await sendTelegram(`💀 Backfill fatal: ${err.message}`);
    process.exit(1);
  });
} else {
  daemon();
}
```

- [ ] **Step 3: Smoke-test the daemon locally**

Run (in one terminal):

```bash
CRAWLER_TOKEN=testtoken DB_PATH=./data/orgs.db CONTROL_PORT=7070 node app.js
```

Expected: logs `[control] listening on :7070` and stays up.

In a second terminal:

```bash
curl -s localhost:7070/status
curl -s -X POST localhost:7070/run                       # → 401
curl -s -X POST -H 'X-Crawler-Token: testtoken' localhost:7070/run   # → 202 {"snapshotId":N}
curl -s -X POST -H 'X-Crawler-Token: testtoken' localhost:7070/run   # → 409 (already running)
curl -s localhost:7070/status                            # → status row with progress
```

Expected: status codes as annotated. Stop the daemon with Ctrl-C; it logs `[shutdown]` and exits. (A real run will hit the live API — interrupt it after confirming it starts; full runs belong on the server.)

- [ ] **Step 4: Run the full crawler test suite**

Run: `npm test`
Expected: PASS — all `tests/*.test.js` green.

- [ ] **Step 5: Commit**

```bash
git add app.js lib/config.js
git commit -m "feat(crawler): run as daemon with control server; keep --backfill path

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 6: Website snapshot route (password + proxy)

**Files:**
- Create: `server/routes/snapshot.js`
- Modify: `server/index.js` (add `express.json()` + mount router)
- Modify: `server/package.json` (`"test": "node --test"`)
- Test: `server/tests/snapshot.test.js` (create)

**Interfaces:**
- Consumes: env `SNAPSHOT_PASSWORD`, `CRAWLER_URL`, `CRAWLER_TOKEN`; global `fetch`; `getDb()` from `server/db.js`.
- Produces:
  - `POST /api/snapshot/run` — body `{password}`. `503` if password unset; `429` if rate-limited; `401` if wrong; `202`/`409` proxied from crawler; `502` if crawler unreachable.
  - `GET /api/snapshot/status` — latest `snapshots` row or `null`.

- [ ] **Step 1: Point the server test script at all files**

In `server/package.json`, change the test script:

```json
  "scripts": {
    "start": "node index.js",
    "test": "node --test"
  },
```

- [ ] **Step 2: Write the failing test**

Create `server/tests/snapshot.test.js`:

```js
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import Database from 'better-sqlite3';
import { setDb } from '../db.js';
import { app } from '../index.js';

const testDb = new Database(':memory:');
testDb.exec(`
  CREATE TABLE snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, started_at TEXT, finished_at TEXT,
    status TEXT, total INTEGER, processed INTEGER, saved INTEGER, errors INTEGER);
  INSERT INTO snapshots (started_at, status, total, processed, saved, errors)
    VALUES ('2026-07-13T00:00:00Z', 'done', 100, 100, 98, 2);
`);
setDb(testDb);

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
beforeEach(() => {
  process.env.SNAPSHOT_PASSWORD = 'letmein';
  process.env.CRAWLER_URL = 'http://crawler:7070';
  process.env.CRAWLER_TOKEN = 'tok';
});

describe('GET /api/snapshot/status', () => {
  test('returns the latest snapshot', async () => {
    const res = await request(app).get('/api/snapshot/status');
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'done');
    assert.equal(res.body.saved, 98);
  });
});

describe('POST /api/snapshot/run', () => {
  test('503 when SNAPSHOT_PASSWORD unset', async () => {
    delete process.env.SNAPSHOT_PASSWORD;
    const res = await request(app).post('/api/snapshot/run').send({ password: 'x' });
    assert.equal(res.status, 503);
  });

  test('401 on wrong password (does not call crawler)', async () => {
    let called = false;
    globalThis.fetch = async () => { called = true; return { status: 202, json: async () => ({}) }; };
    const res = await request(app).post('/api/snapshot/run').send({ password: 'wrong' });
    assert.equal(res.status, 401);
    assert.equal(called, false);
  });

  test('202 on correct password, proxies crawler response', async () => {
    globalThis.fetch = async (url, opts) => {
      assert.equal(url, 'http://crawler:7070/run');
      assert.equal(opts.headers['X-Crawler-Token'], 'tok');
      return { status: 202, json: async () => ({ snapshotId: 7 }) };
    };
    const res = await request(app).post('/api/snapshot/run').send({ password: 'letmein' });
    assert.equal(res.status, 202);
    assert.equal(res.body.snapshotId, 7);
  });

  test('502 when crawler unreachable', async () => {
    globalThis.fetch = async () => { throw new Error('ECONNREFUSED'); };
    const res = await request(app).post('/api/snapshot/run').send({ password: 'letmein' });
    assert.equal(res.status, 502);
  });

  test('429 after too many attempts', async () => {
    globalThis.fetch = async () => ({ status: 401, json: async () => ({}) });
    let last;
    for (let i = 0; i < 7; i++) {
      last = await request(app).post('/api/snapshot/run').send({ password: 'wrong' });
    }
    assert.equal(last.status, 429);
  });
});
```

- [ ] **Step 3: Run the test to verify it fails**

Run: `cd server && node --test tests/snapshot.test.js`
Expected: FAIL — route not mounted (`404`s / assertion failures).

- [ ] **Step 4: Create `server/routes/snapshot.js`**

```js
import { Router } from 'express';
import crypto from 'crypto';
import { getDb } from '../db.js';

const router = Router();

const WINDOW_MS = 60_000;
const MAX_ATTEMPTS = 5;
const attempts = new Map(); // ip -> number[] (timestamps)

function rateLimited(ip) {
  const now = Date.now();
  const recent = (attempts.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  attempts.set(ip, recent);
  return recent.length > MAX_ATTEMPTS;
}

function constantTimeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

router.post('/snapshot/run', async (req, res) => {
  const password = process.env.SNAPSHOT_PASSWORD;
  if (!password) return res.status(503).json({ error: 'feature disabled' });

  if (rateLimited(req.ip)) return res.status(429).json({ error: 'too many attempts' });

  const provided = req.body?.password ?? '';
  if (!constantTimeEqual(provided, password)) {
    return res.status(401).json({ error: 'invalid password' });
  }

  try {
    const r = await fetch(`${process.env.CRAWLER_URL}/run`, {
      method: 'POST',
      headers: { 'X-Crawler-Token': process.env.CRAWLER_TOKEN || '' },
    });
    const body = await r.json().catch(() => ({}));
    return res.status(r.status).json(body);
  } catch (e) {
    return res.status(502).json({ error: 'crawler unreachable' });
  }
});

router.get('/snapshot/status', (_req, res) => {
  try {
    const row = getDb().prepare('SELECT * FROM snapshots ORDER BY id DESC LIMIT 1').get();
    res.json(row || null);
  } catch (e) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
```

- [ ] **Step 5: Mount the router and JSON parser in `server/index.js`**

Modify `server/index.js` to add the import, `express.json()`, and mount:

```js
import express from 'express';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import orgsRouter from './routes/orgs.js';
import snapshotRouter from './routes/snapshot.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3001;

app.use(express.json());
app.use('/api', orgsRouter);
app.use('/api', snapshotRouter);

const publicDir = join(__dirname, 'public');
app.use(express.static(publicDir));
app.get('*', (_req, res) => {
  res.sendFile(join(publicDir, 'index.html'));
});

export { app };

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
}
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `cd server && npm test`
Expected: PASS — both `orgs.test.js` and `snapshot.test.js` green.

- [ ] **Step 7: Commit**

```bash
git add server/routes/snapshot.js server/index.js server/package.json server/tests/snapshot.test.js
git commit -m "feat(web): add password-gated snapshot trigger + status endpoints

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 7: Frontend button + modal + progress

**Files:**
- Modify: `frontend/src/lib/api.js`
- Create: `frontend/src/components/SnapshotButton.jsx`
- Modify: `frontend/src/pages/Stats.jsx`

**Interfaces:**
- Consumes: `POST /api/snapshot/run`, `GET /api/snapshot/status`.
- Produces: `runSnapshot(password)`, `getSnapshotStatus()` in `api.js`; `<SnapshotButton />` default export.

Note: the frontend has no component-test harness (only `lib/*.test.js` node tests). This task is verified by build + manual browser check, not automated component tests.

- [ ] **Step 1: Add API helpers in `frontend/src/lib/api.js`**

Append to `frontend/src/lib/api.js`:

```js
export async function runSnapshot(password) {
  const res = await fetch(`${BASE}/snapshot/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

export function getSnapshotStatus() {
  return get('/snapshot/status');
}
```

- [ ] **Step 2: Create `frontend/src/components/SnapshotButton.jsx`**

```jsx
import { useEffect, useRef, useState } from 'react';
import { runSnapshot, getSnapshotStatus } from '../lib/api.js';

const ACTIVE = 'running';

export default function SnapshotButton() {
  const [status, setStatus] = useState(null);
  const [showModal, setShowModal] = useState(false);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const pollRef = useRef(null);

  const isRunning = status?.status === ACTIVE;

  async function refresh() {
    try { setStatus(await getSnapshotStatus()); } catch { /* ignore */ }
  }

  useEffect(() => { refresh(); }, []);

  useEffect(() => {
    if (isRunning && !pollRef.current) {
      pollRef.current = setInterval(refresh, 5000);
    } else if (!isRunning && pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
    return () => { if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; } };
  }, [isRunning]);

  async function submit(e) {
    e.preventDefault();
    setSubmitting(true);
    setError('');
    const { status: code, body } = await runSnapshot(password);
    setSubmitting(false);
    if (code === 202) {
      setShowModal(false);
      setPassword('');
      refresh();
    } else if (code === 401) setError('Невірний пароль');
    else if (code === 409) { setError('Прогін уже виконується'); refresh(); }
    else if (code === 429) setError('Забагато спроб, зачекай хвилину');
    else if (code === 503) setError('Функція вимкнена на сервері');
    else setError(body?.error || 'Помилка запуску');
  }

  const label = status?.finished_at
    ? `Оновлено: ${new Date(status.finished_at).toLocaleString()}`
    : status?.started_at ? `Запущено: ${new Date(status.started_at).toLocaleString()}` : '';

  return (
    <div className="flex items-center justify-between gap-3 flex-wrap">
      <div className="text-xs text-slate-400 dark:text-slate-500">{label}</div>
      <div className="flex items-center gap-3">
        {isRunning && (
          <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            {(status.processed ?? 0).toLocaleString()} / {(status.total ?? 0).toLocaleString()}
          </span>
        )}
        <button
          onClick={() => setShowModal(true)}
          disabled={isRunning}
          className="px-3 py-1.5 text-sm rounded-md font-medium bg-blue-500 text-white hover:bg-blue-600 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          {isRunning ? 'Збираю снапшот…' : 'Зібрати новий снапшот'}
        </button>
      </div>

      {showModal && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4" onClick={() => setShowModal(false)}>
          <form
            onSubmit={submit}
            onClick={(e) => e.stopPropagation()}
            className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-5 w-full max-w-sm shadow-lg space-y-3"
          >
            <div className="text-sm font-semibold text-slate-800 dark:text-slate-200">Запустити новий снапшот</div>
            <input
              type="password"
              autoFocus
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Пароль"
              className="w-full px-3 py-2 text-sm rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
            />
            {error && <div className="text-xs text-red-500">{error}</div>}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setShowModal(false)} className="px-3 py-1.5 text-sm rounded-md text-slate-500 hover:text-slate-700 dark:hover:text-slate-300">
                Скасувати
              </button>
              <button type="submit" disabled={submitting || !password} className="px-3 py-1.5 text-sm rounded-md font-medium bg-blue-500 text-white hover:bg-blue-600 disabled:opacity-50">
                {submitting ? '…' : 'Запустити'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
```

- [ ] **Step 3: Render the button in `frontend/src/pages/Stats.jsx`**

Add the import at the top of `frontend/src/pages/Stats.jsx`:

```jsx
import SnapshotButton from '../components/SnapshotButton.jsx';
```

Then, inside the returned JSX, insert the button as the first child of the outer `<div className="space-y-6">` (immediately before the stats grid `<div className="grid ...">`):

```jsx
    <div className="space-y-6">
      <SnapshotButton />

      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
```

- [ ] **Step 4: Build the frontend to verify it compiles**

Run: `cd frontend && npm run build`
Expected: build succeeds, no errors.

- [ ] **Step 5: Manual verification (record outcome)**

Use the `run` skill (or `npm run dev` in `frontend/` with the server running) to load the Stats page and confirm:
- Button "Зібрати новий снапшот" renders with the freshness label.
- Clicking opens the password modal; wrong password shows "Невірний пароль".
- (Against a live crawler) a correct password flips the button into the running state with `processed / total`.

- [ ] **Step 6: Commit**

```bash
git add frontend/src/lib/api.js frontend/src/components/SnapshotButton.jsx frontend/src/pages/Stats.jsx
git commit -m "feat(ui): add password-gated snapshot button with live progress

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Task 8: Compose, env, and docs

**Files:**
- Modify: `docker-compose.yml`
- Modify: `.env.example`
- Modify: `CLAUDE.md`

**Interfaces:** none (ops/config only).

- [ ] **Step 1: Add env wiring to `docker-compose.yml`**

In the `crawler` service `environment:` list, add:

```yaml
      - CRAWLER_TOKEN=${CRAWLER_TOKEN}
      - CONTROL_PORT=7070
```

In the `website` service `environment:` list, add:

```yaml
      - SNAPSHOT_PASSWORD=${SNAPSHOT_PASSWORD}
      - CRAWLER_URL=http://gluetun-eorganizations:7070
      - CRAWLER_TOKEN=${CRAWLER_TOKEN}
```

(Do **not** add a `ports:` mapping for `7070` — it stays inside the gluetun netns.)

- [ ] **Step 2: Document new vars in `.env.example`**

Append to `.env.example`:

```bash
# Internal shared secret between website and crawler control API
CRAWLER_TOKEN=change-me-long-random
# Password that gates the "collect snapshot" button on the public site
SNAPSHOT_PASSWORD=change-me
```

- [ ] **Step 3: Update `CLAUDE.md` "How It Works"**

In `CLAUDE.md`, update the architecture/how-it-works section to note:
- The crawler now runs as a **daemon** exposing a control API on `:7070` (inside gluetun's netns) and stays idle until triggered.
- A **snapshot** re-crawls the known org IDs (`SELECT id FROM orgs`), writing latest state to `orgs` (+`snapshot_id`) and append-only rows to `org_history`; each run is tracked in `snapshots`.
- The website's **password-gated** `POST /api/snapshot/run` proxies to the crawler; `GET /api/snapshot/status` reports progress.
- Legacy one-time CSV backfill still runs via `node app.js --backfill`.

Add the two new tables to the SQLite schema section (`snapshots`, `org_history`) and the `orgs.snapshot_id` column.

- [ ] **Step 4: Verify compose config is valid**

Run: `docker compose config >/dev/null && echo OK`
Expected: `OK` (no YAML/interpolation errors; requires the new vars present in your local `.env` or exported).

- [ ] **Step 5: Commit**

```bash
git add docker-compose.yml .env.example CLAUDE.md
git commit -m "chore(ops): wire snapshot control env + document daemon mode

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Deployment (after merge)

Not a coding task — run when ready to ship:

1. On the server, add `CRAWLER_TOKEN` and `SNAPSHOT_PASSWORD` to `~/docker/eorganizations/.env`.
2. Build + push both images: `./release.sh` and `./release-web.sh`.
3. `ssh erepublik@192.168.10.18 "cd ~/docker/eorganizations && docker compose pull && docker compose up -d"`.
4. Verify: `curl` the site's `/api/snapshot/status`; trigger a run from the UI with the password; watch `docker compose logs crawler`.

---

## Self-Review Notes

- **Spec coverage:** schema (Task 1) ✔; daemon + control API (Tasks 4–5) ✔; known-orgs-only scope (Task 3 `getAllOrgIds`) ✔; 404→dead handling (Task 3) ✔; password + rate-limit + constant-time (Task 6) ✔; internal token (Tasks 4–6) ✔; read-only DB for web preserved (no write in Task 6) ✔; frontend button + progress + freshness label (Task 7) ✔; compose/env/docs + HTTPS-only via existing Traefik (Task 8) ✔; legacy backfill preserved (Task 5) ✔.
- **Type consistency:** `parseOrg` output shape flows into `saveOrgSnapshot`/`org_history`; `createRunner.start()` throws `{code:'ALREADY_RUNNING', snapshotId}` consumed by control server → `409`; `runSnapshot` deps names match across Tasks 3 and 5.
- **Deferred to future work (per spec, out of scope):** history retention/pruning; trend charts consuming `org_history`; new-ID discovery.
