// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { BackgroundJobContext, WithId } from '@medplum/core';
import type { Patient } from '@medplum/fhirtypes';
import { Queue, Worker } from 'bullmq';
import { addBackgroundJobs, closeWorkers, drainWorkers, initWorkers } from '.';
import { loadTestConfig } from '../config/loader';
import type { WorkerName } from '../config/types';
import { closeDatabase, initDatabase } from '../database';
import { loadStructureDefinitions } from '../fhir/structure';
import { getLogger } from '../logger';
import { closeRedis, initRedis } from '../redis';
import { seedDatabase } from '../seed';
import { initBinaryStorage } from '../storage/loader';
import * as cronModule from './cron';
import * as dispatchModule from './dispatch';
import * as downloadModule from './download';
import * as subscriptionModule from './subscription';
import { queueRegistry } from './utils';

describe('Workers', () => {
  beforeAll(() => {
    loadStructureDefinitions();
  });

  test('Init and close', async () => {
    const config = await loadTestConfig();
    initRedis(config);
    await initDatabase(config);
    await seedDatabase(config);
    initBinaryStorage('file:binary');
    initWorkers(config);
    await closeWorkers();
    await closeDatabase();
    await closeRedis();
  });

  test('Init with workers.enabled = [] (HTTP-only pool)', async () => {
    const config = await loadTestConfig();
    config.workers = { enabled: [] };
    initRedis(config);
    await initDatabase(config);
    await seedDatabase(config);
    initBinaryStorage('file:binary');
    initWorkers(config);

    // Queues should still be available for enqueuing even with no workers enabled
    expect(queueRegistry.get('SubscriptionQueue')).toBeDefined();

    await closeWorkers();
    await closeDatabase();
    await closeRedis();
  });

  test.each([[[]], [['subscription']], [['subscription', '*']]] as [(WorkerName | '*')[]][])(
    'Init with workers.enabled %s',
    async (enabledWorkers) => {
      const config = await loadTestConfig();
      config.workers = { enabled: enabledWorkers };
      initRedis(config);
      await initDatabase(config);
      await seedDatabase(config);
      initBinaryStorage('file:binary');
      initWorkers(config);

      // Queues should still be available regardless of which workers are enabled
      expect(queueRegistry.get('SubscriptionQueue')).toBeDefined();
      expect(queueRegistry.get('DownloadQueue')).toBeDefined();

      await closeWorkers();
      await closeDatabase();
      await closeRedis();
    }
  );

  describe('drainWorkers', () => {
    // bullmq is mocked in the server tests: drive queue counts and worker state through the mock.
    async function withWorkers(enabled: (WorkerName | '*')[], fn: () => Promise<void>): Promise<void> {
      const config = await loadTestConfig();
      config.workers = { enabled };
      initRedis(config);
      await initDatabase(config);
      await seedDatabase(config);
      initBinaryStorage('file:binary');
      initWorkers(config);
      // The bullmq mock shares one jest.fn per method across tests: start each test from zero calls.
      jest.clearAllMocks();
      try {
        await fn();
      } finally {
        jest.restoreAllMocks();
        await closeWorkers();
        await closeDatabase();
        await closeRedis();
      }
    }

    test('Stops when the queues are empty and pauses every worker', () =>
      withWorkers(['*'], async () => {
        jest.spyOn(Queue.prototype, 'getJobCounts').mockResolvedValue({ active: 0, waiting: 0, prioritized: 0 });
        const pause = jest.spyOn(Worker.prototype, 'pause').mockResolvedValue(undefined);

        const result = await drainWorkers({ maxDurationMs: 5_000, pollIntervalMs: 10 });
        expect(result.drained).toBe(true);
        expect(result.remaining.SubscriptionQueue).toBe(0);
        expect(Object.values(result.remaining).every((n) => n === 0)).toBe(true);
        expect(pause).toHaveBeenCalledTimes(Object.keys(result.remaining).length);
      }));

    test('Resumes paused workers and keeps going until the queues are empty', () =>
      withWorkers(['subscription'], async () => {
        jest.spyOn(Worker.prototype, 'isPaused').mockReturnValue(true);
        const resume = jest.spyOn(Worker.prototype, 'resume');
        jest.spyOn(Worker.prototype, 'pause').mockResolvedValue(undefined);
        jest
          .spyOn(Queue.prototype, 'getJobCounts')
          .mockResolvedValueOnce({ active: 1, waiting: 2, prioritized: 0 })
          .mockResolvedValue({ active: 0, waiting: 0, prioritized: 0 });

        const result = await drainWorkers({ maxDurationMs: 5_000, pollIntervalMs: 10 });
        expect(resume).toHaveBeenCalledTimes(1);
        expect(result.drained).toBe(true);
        expect(result.remaining).toEqual({ SubscriptionQueue: 0 });
      }));

    test('Stops at the time limit, still pauses, and reports what is left', () =>
      withWorkers(['subscription'], async () => {
        jest.spyOn(Queue.prototype, 'getJobCounts').mockResolvedValue({ active: 0, waiting: 3, prioritized: 0 });
        const pause = jest.spyOn(Worker.prototype, 'pause').mockResolvedValue(undefined);

        const result = await drainWorkers({ maxDurationMs: 50, pollIntervalMs: 10 });
        expect(result.drained).toBe(false);
        expect(result.remaining).toEqual({ SubscriptionQueue: 3 });
        expect(pause).toHaveBeenCalledTimes(1);
      }));

    test('With no workers enabled it returns at once', () =>
      withWorkers([], async () => {
        const result = await drainWorkers({ maxDurationMs: 5_000, pollIntervalMs: 10 });
        expect(result.drained).toBe(true);
        expect(result.remaining).toEqual({});
      }));
  });

  describe('addBackgroundJobs', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    test.each(['error', 'string'])('Errors handled', async (errorType) => {
      const resource: WithId<Patient> = {
        resourceType: 'Patient',
        id: '123',
        meta: {
          versionId: '1',
        },
      };

      const loggerErrorSpy = jest.spyOn(getLogger(), 'error').mockImplementation(() => {});

      const dispatchSpy = jest.spyOn(dispatchModule, 'addDispatchJobs').mockImplementation(() => {
        throw errorType === 'error' ? new Error('Test error') : 'Test error';
      });

      const subSpy = jest.spyOn(subscriptionModule, 'addSubscriptionJobs').mockImplementation(() => {
        throw errorType === 'error' ? new Error('Test error') : 'Test error';
      });

      const downloadSpy = jest.spyOn(downloadModule, 'addDownloadJobs').mockImplementation(() => {
        throw errorType === 'error' ? new Error('Test error') : 'Test error';
      });

      const cronSpy = jest.spyOn(cronModule, 'addCronJobs').mockImplementation(() => {
        throw errorType === 'error' ? new Error('Test error') : 'Test error';
      });

      await addBackgroundJobs(resource, undefined, {} as BackgroundJobContext);

      expect(dispatchSpy).toHaveBeenCalledTimes(1);
      expect(subSpy).toHaveBeenCalledTimes(0);
      expect(downloadSpy).toHaveBeenCalledTimes(0);
      expect(cronSpy).toHaveBeenCalledTimes(0);
      expect(loggerErrorSpy).toHaveBeenCalledTimes(1);
    });
  });
});
