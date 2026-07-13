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

  test('502 (not 401) when crawler rejects our token, with correct local password', async () => {
    globalThis.fetch = async () => ({ status: 401, json: async () => ({ error: 'unauthorized' }) });
    const res = await request(app).post('/api/snapshot/run').send({ password: 'letmein' });
    assert.equal(res.status, 502);
    assert.equal(res.body.error, 'crawler auth misconfigured');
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
