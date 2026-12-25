// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Vercel cron entry point for the background workers (dispatch, subscription, cron, reindex, ...).
 *
 * Vercel freezes a function instance between requests. Workers running inside the request functions were
 * frozen mid-job, so their BullMQ job locks expired ("Missing lock for job", "could not renew lock") and the
 * jobs were retried or failed. Here the workers only take jobs while this request is open: each call resumes
 * them, lets them empty the queues for at most WORKERS_DRAIN_MS, then pauses them and waits for running jobs
 * to finish before returning.
 *
 * Called every minute by the cron in vercel.json (production deployments only). Vercel sends
 * `Authorization: Bearer $CRON_SECRET`; any other caller is refused. Set WORKERS_VIA_CRON=true on the same
 * environment so the request functions stop running workers themselves.
 */

import { attachDatabasePool } from '@vercel/functions';
import { timingSafeEqual } from 'node:crypto';
import { configureRedisForVercel } from './_vercel-redis.js';

const DEFAULT_DRAIN_MS = 45_000;

let initPromise = null;
let currentRun = null;

async function initWorkerServices() {
  if (!initPromise) {
    initPromise = (async () => {
      // Same bundle as api/index.js, so config and queues share one module scope.
      const { DatabaseMode, getDatabasePool, initAppServices, loadConfig } = await import('../dist/index.js');
      configureRedisForVercel();
      process.env.MEDPLUM_HEARTBEAT_ENABLED ??= 'false';
      process.env.MEDPLUM_WORKERS_ENABLED = '["*"]';
      const config = await loadConfig(process.env.MEDPLUM_CONFIG_SOURCE || 'env');
      await initAppServices(config);
      attachDatabasePool(getDatabasePool(DatabaseMode.WRITER));
      const readerPool = getDatabasePool(DatabaseMode.READER);
      if (readerPool !== getDatabasePool(DatabaseMode.WRITER)) {
        attachDatabasePool(readerPool);
      }
    })();
    try {
      await initPromise;
    } catch (err) {
      initPromise = null;
      try {
        const { shutdownApp } = await import('../dist/index.js');
        await shutdownApp();
      } catch (cleanupErr) {
        console.error('[Medplum workers] Cleanup after failed initialization failed:', cleanupErr?.message ?? cleanupErr);
      }
      throw err;
    }
  }
  await initPromise;
}

function isAuthorized(req) {
  const secret = process.env.CRON_SECRET;
  const header = req.headers?.authorization;
  if (!secret || typeof header !== 'string') {
    return false;
  }
  const expected = Buffer.from(`Bearer ${secret}`);
  const actual = Buffer.from(header);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

async function runOnce() {
  await initWorkerServices();
  const { drainWorkers } = await import('../dist/index.js');
  const maxDurationMs = Number.parseInt(process.env.WORKERS_DRAIN_MS ?? '', 10) || DEFAULT_DRAIN_MS;
  return drainWorkers({ maxDurationMs });
}

export default async function handler(req, res) {
  if (!isAuthorized(req)) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  // Fluid compute can route two cron calls to one instance; let the second wait for the first.
  if (currentRun) {
    await currentRun.catch(() => undefined);
    res.status(200).json({ skipped: 'a run was already in progress on this instance' });
    return;
  }

  currentRun = runOnce();
  try {
    const result = await currentRun;
    console.log(JSON.stringify({ level: 'INFO', msg: 'Workers drained', ...result }));
    res.status(200).json(result);
  } catch (err) {
    console.error('[Medplum workers] Run failed:', err);
    res.setHeader('Retry-After', '60');
    res.status(503).json({ error: 'Worker run failed' });
  } finally {
    currentRun = null;
  }
}
