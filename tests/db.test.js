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
