// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Vercel Serverless Function Entry Point
 *
 * This file serves as the entry point for deploying Medplum Server on Vercel.
 * It imports from the pre-bundled esbuild output in dist/ to avoid ESM module
 * resolution issues that occur when running tsc-compiled output in Node.js ESM mode.
 *
 * The traditional deployment (node dist/index.js) remains unchanged.
 *
 * Configuration:
 * Set environment variables with MEDPLUM_ prefix (e.g., MEDPLUM_BASE_URL, MEDPLUM_DATABASE_HOST).
 * The server uses the built-in "env" config loader which reads all MEDPLUM_* env vars.
 *
 * Required environment variables:
 * - MEDPLUM_BASE_URL: The base URL of your deployment (e.g., https://api.example.com/)
 * - MEDPLUM_DATABASE_HOST: PostgreSQL host
 * - MEDPLUM_DATABASE_USERNAME: PostgreSQL username
 * - MEDPLUM_DATABASE_PASSWORD: PostgreSQL password
 * - MEDPLUM_REDIS_HOST: Redis host
 * - MEDPLUM_SIGNING_KEY: RSA private key for JWT signing (PEM format)
 *
 * See src/config/types.ts for all available configuration options.
 */

import { attachDatabasePool } from '@vercel/functions';
import express from 'express';
import { configureRedisForVercel } from './_vercel-redis.js';

// Import from the bundled dist/ folder (created by esbuild)
// This avoids the ESM extensionless import issues since esbuild bundles everything
let initAppPromise = null;
let expressApp = null;

/**
 * Lazy initialization of the Express app.
 * Caches the app instance for warm Vercel function invocations.
 */
async function getApp() {
  // Return cached app if already initialized
  if (expressApp) {
    return expressApp;
  }

  // If initialization is in progress, wait for it
  if (initAppPromise) {
    await initAppPromise;
    return expressApp;
  }

  // Start initialization
  initAppPromise = (async () => {
    // Dynamic import from the bundled dist/index.js
    // IMPORTANT: Both initApp and loadConfig must come from the SAME bundle
    // to share the same cachedConfig variable. Importing from separate bundles
    // causes "Config not loaded" errors because each bundle has its own module scope.
    const { DatabaseMode, getDatabasePool, initApp, loadConfig } = await import('../dist/index.js');

    // Configure Redis for Vercel/Upstash (handles both REDIS_URL and manual MEDPLUM_REDIS_* vars)
    configureRedisForVercel();

    // Load config using the built-in env config loader
    // This reads all MEDPLUM_* environment variables and applies defaults
    // You can also combine sources: "env" or "file:config.json,env" for file + env overlay
    const configSource = process.env.MEDPLUM_CONFIG_SOURCE || 'env';

    // Override settings for serverless environment
    // Heartbeat doesn't work well with cold starts
    process.env.MEDPLUM_HEARTBEAT_ENABLED ??= 'false';

    // Background workers: with WORKERS_VIA_CRON=true they run only in api/workers.js, which a Vercel cron
    // calls every minute. Workers inside request functions are frozen mid-job when Vercel pauses the
    // instance, so their job locks expire. Vercel crons only fire on production deployments, so leave
    // this unset on preview/test deployments or nothing processes their queues.
    if (process.env.WORKERS_VIA_CRON === 'true') {
      process.env.MEDPLUM_WORKERS_ENABLED = '[]';
    }
    
    // Database migrations: Set MEDPLUM_DATABASE_RUN_MIGRATIONS=true to run migrations on startup.
    // Note: In serverless with high concurrency, multiple cold starts may compete for the migration lock.
    // For production, consider running migrations separately via CLI before deploying, then set to false.

    const config = await loadConfig(configSource);

    // Create Express app and initialize Medplum
    const app = express();
    await initApp(app, config);

    // Vercel pauses an idle function instance without closing its sockets. Supavisor's session-mode
    // pool counts every open connection, so paused instances kept slots until Vercel destroyed them.
    // attachDatabasePool closes idle connections before the instance is paused.
    attachDatabasePool(getDatabasePool(DatabaseMode.WRITER));
    const readerPool = getDatabasePool(DatabaseMode.READER);
    if (readerPool !== getDatabasePool(DatabaseMode.WRITER)) {
      attachDatabasePool(readerPool);
    }

    // Cache the initialized app
    expressApp = app;
  })();

  try {
    await initAppPromise;
  } catch (err) {
    // Do not keep a failed start: the next request on this instance must try again,
    // otherwise the instance answers every request with an error until Vercel replaces it.
    initAppPromise = null;
    await shutdownPartialStart();
    throw err;
  }
  return expressApp;
}

/**
 * Closes whatever a failed start opened (database pools, Redis, workers) before the next attempt.
 */
async function shutdownPartialStart() {
  try {
    const { shutdownApp } = await import('../dist/index.js');
    await shutdownApp();
  } catch (err) {
    console.error('[Medplum] Cleanup after failed initialization failed:', err?.message ?? err);
  }
}

/**
 * Vercel Serverless Function Handler
 * Delegates all requests to the Express app
 */
export default async function handler(req, res) {
  try {
    const app = await getApp();
    app(req, res);
  } catch (error) {
    console.error('Medplum Server initialization error:', error);
    // 503 with Retry-After: the start is retried on the next request, so this is temporary
    res.setHeader('Retry-After', '2');
    res.status(503).json({
      error: 'Server initialization failed',
      message: process.env.NODE_ENV === 'development' ? error.message : undefined,
    });
  }
}
