import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runSnapshot, createRunner, reconcileStaleRuns } from '../lib/snapshot.js';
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
    getRunningSnapshot: () => raw.prepare("SELECT * FROM snapshots WHERE status='running' ORDER BY id DESC LIMIT 1").get(),
    getLatestSnapshot: () => raw.prepare('SELECT * FROM snapshots ORDER BY id DESC LIMIT 1').get(),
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

const flush = () => new Promise((r) => setImmediate(r));

describe('createRunner', () => {
  let db;
  beforeEach(() => { db = makeDb(); });

  test('start() returns {snapshotId}, creates a running snapshot, and isRunning() is true', async () => {
    const runner = createRunner(baseDeps(db, async (id) => orgData(id)));
    const { snapshotId } = runner.start();
    assert.equal(typeof snapshotId, 'number');
    assert.ok(runner.isRunning());

    const row = db.raw.prepare('SELECT status FROM snapshots WHERE id = ?').get(snapshotId);
    assert.equal(row.status, 'running');

    // let the background run finish cleanly
    await flush(); await flush();
  });

  test('second start() while active throws ALREADY_RUNNING with a numeric snapshotId', async () => {
    const runner = createRunner(baseDeps(db, async (id) => orgData(id)));
    const { snapshotId } = runner.start();
    assert.throws(
      () => runner.start(),
      (err) => {
        assert.equal(err.code, 'ALREADY_RUNNING');
        assert.equal(typeof err.snapshotId, 'number');
        assert.equal(err.snapshotId, snapshotId);
        return true;
      },
    );
    await flush(); await flush();
  });

  test('getStatus() returns the latest snapshot row', async () => {
    const runner = createRunner(baseDeps(db, async (id) => orgData(id)));
    const { snapshotId } = runner.start();
    const status = runner.getStatus();
    assert.ok(status);
    assert.equal(status.id, snapshotId);
    await flush(); await flush();
  });

  test('background failure before any progress marks the snapshot failed', async () => {
    const deps = {
      ...baseDeps(db, async (id) => orgData(id)),
      checkIpLeak: async () => { throw new Error('IP leak: VPN down'); },
    };
    const runner = createRunner(deps);
    const { snapshotId } = runner.start();

    await flush(); await flush();

    const row = db.raw.prepare('SELECT status FROM snapshots WHERE id = ?').get(snapshotId);
    assert.equal(row.status, 'failed');
    assert.equal(runner.isRunning(), false);
  });

  test('background failure AFTER progress preserves the persisted non-zero counts', async () => {
    // snapshotProgressEveryN=1 (from baseDeps) persists progress after every org.
    // First org succeeds -> updateSnapshotProgress({processed:1, saved:1}) is written.
    // Then the loop's post-iteration `sleep` throws, rejecting runSnapshot AFTER
    // that persistence. This guards Fix 1: the .catch must keep the persisted
    // counts, not hardcode zeros. Reverting the fix (processed:0, saved:0) fails here.
    let sleepCalls = 0;
    const deps = {
      ...baseDeps(db, async (id) => orgData(id)),
      sleep: async () => {
        sleepCalls += 1;
        if (sleepCalls === 2) throw new Error('boom after progress');
      },
    };
    const runner = createRunner(deps);
    const { snapshotId } = runner.start();

    await flush(); await flush(); await flush();

    const row = db.raw.prepare('SELECT status, processed, saved FROM snapshots WHERE id = ?').get(snapshotId);
    assert.equal(row.status, 'failed');
    assert.ok(row.processed >= 1, `expected processed >= 1, got ${row.processed}`);
    assert.ok(row.saved >= 1, `expected saved >= 1, got ${row.saved}`);
    assert.equal(runner.isRunning(), false);
  });
});

describe('reconcileStaleRuns', () => {
  let db;
  beforeEach(() => { db = makeDb(); });

  test('marks a stale running snapshot as stopped and returns its id', () => {
    const sid = db.createSnapshot('t');
    assert.ok(db.getRunningSnapshot());

    const result = reconcileStaleRuns(db);

    assert.equal(result, sid);
    assert.equal(db.getRunningSnapshot(), undefined);
    const row = db.raw.prepare('SELECT status FROM snapshots WHERE id = ?').get(sid);
    assert.equal(row.status, 'stopped');
  });

  test('is a no-op when there is no running snapshot', () => {
    assert.equal(db.getRunningSnapshot(), undefined);
    const result = reconcileStaleRuns(db);
    assert.equal(result, null);
  });
});
