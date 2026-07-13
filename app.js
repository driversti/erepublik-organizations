import { readFileSync } from 'fs';
import config from './lib/config.js';
import { sendTelegram } from './lib/telegram.js';
import { checkIpLeak, rotateVpn } from './lib/vpn.js';
import * as db from './lib/db.js';
import { fetchOrg, parseOrg, is404, isRetryableError } from './lib/fetch.js';
import { createRunner, reconcileStaleRuns } from './lib/snapshot.js';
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
  reconcileStaleRuns(db);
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
