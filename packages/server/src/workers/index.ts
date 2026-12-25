// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { BackgroundJobContext, WithId } from '@medplum/core';
import type { Resource } from '@medplum/fhirtypes';
import type { Worker } from 'bullmq';
import type { MedplumServerConfig, WorkerName } from '../config/types';
import { getLogger, globalLogger } from '../logger';
import { initBatchWorker } from './batch';
import { initCronWorker } from './cron';
import { addDispatchJobs, initDispatchWorker } from './dispatch';
import { initDownloadWorker } from './download';
import { initPostDeployMigrationWorker } from './post-deploy-migration';
import { initReindexWorker } from './reindex';
import { initSetAccountsWorker } from './set-accounts';
import { initSubscriptionWorker } from './subscription';
import type { WorkerInitializer } from './utils';
import { queueRegistry } from './utils';

const workerDefs: { name: WorkerName; init: WorkerInitializer }[] = [
  { name: 'dispatch', init: initDispatchWorker },
  { name: 'subscription', init: initSubscriptionWorker },
  { name: 'download', init: initDownloadWorker },
  { name: 'cron', init: initCronWorker },
  { name: 'reindex', init: initReindexWorker },
  { name: 'batch', init: initBatchWorker },
  { name: 'post-deploy-migration', init: initPostDeployMigrationWorker },
  { name: 'set-accounts', init: initSetAccountsWorker },
];

/** Workers started on this instance, for {@link drainWorkers}. */
const startedWorkers: { queueName: string; worker: Worker }[] = [];

/**
 * Initializes all background workers.
 * @param config - The config to initialize the workers with. Should contain `redis` and optionally `bullmq` fields.
 */
export function initWorkers(config: MedplumServerConfig): void {
  globalLogger.debug('Initializing workers...');
  startedWorkers.length = 0;
  const enabledWorkers = config.workers?.enabled;
  const enableAll = config.workers?.enabled?.includes('*');

  for (const { name, init } of workerDefs) {
    const workerEnabled = enableAll || enabledWorkers === undefined || enabledWorkers.includes(name);
    const { name: queueName, queue, worker } = init(config, { workerEnabled });
    queueRegistry.add(queueName, queue, worker);
    if (worker) {
      startedWorkers.push({ queueName, worker });
    }
  }
  globalLogger.debug('Workers initialized');
}

/**
 * Shuts down all background workers.
 */
export async function closeWorkers(): Promise<void> {
  startedWorkers.length = 0;
  await Promise.all(queueRegistry.closeAll());
}

export interface DrainWorkersOptions {
  /** Stop taking new jobs after this long. Jobs already running are always allowed to finish. */
  maxDurationMs: number;
  /** How often to check whether the queues are empty. */
  pollIntervalMs?: number;
}

export interface DrainWorkersResult {
  durationMs: number;
  /** True when every queue was empty before maxDurationMs ran out. */
  drained: boolean;
  /** Jobs completed and failed during this run, per queue. */
  completed: Record<string, number>;
  failed: Record<string, number>;
  /** Jobs still waiting when the run ended, per queue. */
  remaining: Record<string, number>;
}

/**
 * Runs the background workers for a bounded time, then pauses them.
 *
 * For hosts that freeze an instance between requests (Vercel): a worker that keeps running there is frozen
 * mid-job, its job lock expires, and the job is retried or lost. Call this from a scheduled request instead:
 * the workers only take jobs while that request is open, and `pause()` waits for running jobs to finish
 * before the request returns, so no job is ever frozen.
 * @param options - Time budget and poll interval.
 * @returns What was processed and what is left.
 */
export async function drainWorkers(options: DrainWorkersOptions): Promise<DrainWorkersResult> {
  const start = Date.now();
  const pollIntervalMs = options.pollIntervalMs ?? 1000;
  const completed: Record<string, number> = {};
  const failed: Record<string, number> = {};
  const listeners: (() => void)[] = [];

  for (const { queueName, worker } of startedWorkers) {
    completed[queueName] = 0;
    failed[queueName] = 0;
    const onCompleted = (): void => {
      completed[queueName]++;
    };
    const onFailed = (): void => {
      failed[queueName]++;
    };
    worker.on('completed', onCompleted);
    worker.on('failed', onFailed);
    listeners.push(() => {
      worker.off('completed', onCompleted);
      worker.off('failed', onFailed);
    });
    if (worker.isPaused()) {
      worker.resume();
    }
  }

  let drained = false;
  let remaining: Record<string, number> = {};
  try {
    while (Date.now() - start < options.maxDurationMs) {
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      remaining = await countPendingJobs();
      if (Object.values(remaining).every((n) => n === 0)) {
        drained = true;
        break;
      }
    }
  } finally {
    // Stop taking jobs and wait for the running ones, so nothing is left holding a lock when the request ends.
    await Promise.all(startedWorkers.map(({ worker }) => worker.pause()));
    listeners.forEach((off) => off());
  }

  if (!drained) {
    remaining = await countPendingJobs();
  }
  return { durationMs: Date.now() - start, drained, completed, failed, remaining };
}

async function countPendingJobs(): Promise<Record<string, number>> {
  const result: Record<string, number> = {};
  for (const { queueName } of startedWorkers) {
    const queue = queueRegistry.get(queueName);
    if (!queue) {
      continue;
    }
    const counts = await queue.getJobCounts('active', 'waiting', 'prioritized');
    result[queueName] = (counts?.active ?? 0) + (counts?.waiting ?? 0) + (counts?.prioritized ?? 0);
  }
  return result;
}

/**
 * Adds all background jobs for a given resource.
 * @param resource - The resource that was created or updated.
 * @param previousVersion - The previous version of the resource, if available.
 * @param context - The background job context.
 */
export async function addBackgroundJobs(
  resource: WithId<Resource>,
  previousVersion: Resource | undefined,
  context: BackgroundJobContext
): Promise<void> {
  try {
    await addDispatchJobs(resource, previousVersion, context);
  } catch (err) {
    getLogger().error('Error adding dispatch jobs', {
      resourceType: resource.resourceType,
      resource: resource.id,
      err,
    });
  }
}
