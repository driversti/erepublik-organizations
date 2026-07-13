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

  test('POST /run without token → 401 and does not call start()', async () => {
    const runner = makeRunner();
    let startCalls = 0;
    runner.start = () => { startCalls++; return { snapshotId: 42 }; };
    const app = createControlServer({ runner, token });
    const res = await request(app).post('/run');
    assert.equal(res.status, 401);
    assert.equal(startCalls, 0);
  });

  test('POST /run with wrong token → 401 and does not call start()', async () => {
    const runner = makeRunner();
    let startCalls = 0;
    runner.start = () => { startCalls++; return { snapshotId: 42 }; };
    const app = createControlServer({ runner, token });
    const res = await request(app).post('/run').set('X-Crawler-Token', 'nope');
    assert.equal(res.status, 401);
    assert.equal(startCalls, 0);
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

  test('POST /run when start() throws a plain error → 500', async () => {
    const runner = makeRunner();
    runner.start = () => { throw new Error('boom'); };
    const app = createControlServer({ runner, token });
    const res = await request(app).post('/run').set('X-Crawler-Token', token);
    assert.equal(res.status, 500);
  });

  test('GET /status returns runner status', async () => {
    const app = createControlServer({ runner: makeRunner(), token });
    const res = await request(app).get('/status');
    assert.equal(res.status, 200);
    assert.equal(res.body.id, 9);
    assert.equal(res.body.processed, 5);
  });
});
