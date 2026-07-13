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
