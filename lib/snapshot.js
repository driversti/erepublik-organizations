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

export function reconcileStaleRuns(db) {
  const stale = db.getRunningSnapshot();
  if (!stale) return null;
  db.finishSnapshot(stale.id, {
    status: 'stopped', finishedAt: new Date().toISOString(),
    processed: stale.processed, saved: stale.saved, errors: stale.errors,
  });
  console.log(`[daemon] reconciled stale running snapshot #${stale.id} -> stopped`);
  return stale.id;
}

export function createRunner(deps) {
  let running = false;
  let currentSnapshotId = null;

  return {
    isRunning: () => running || !!deps.db.getRunningSnapshot(),

    getStatus: () => deps.db.getLatestSnapshot() ?? null,

    start() {
      const active = deps.db.getRunningSnapshot();
      if (running || active) {
        throw Object.assign(new Error('snapshot already running'), {
          code: 'ALREADY_RUNNING', snapshotId: active?.id ?? currentSnapshotId,
        });
      }
      running = true;
      const snapshotId = deps.db.createSnapshot(new Date().toISOString());
      currentSnapshotId = snapshotId;

      runSnapshot(snapshotId, deps)
        .catch(async (err) => {
          console.error(`[snapshot] run #${snapshotId} failed: ${err.message}`);
          const cur = deps.db.getRunningSnapshot();
          deps.db.finishSnapshot(snapshotId, {
            status: 'failed', finishedAt: new Date().toISOString(),
            processed: cur?.processed ?? 0, saved: cur?.saved ?? 0, errors: cur?.errors ?? 0,
          });
          await deps.sendTelegram?.(`💀 Snapshot #${snapshotId} failed: ${err.message}`);
        })
        .finally(() => { running = false; currentSnapshotId = null; });

      return { snapshotId };
    },
  };
}
