// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
// Shared by api/index.js and api/workers.js. The leading underscore keeps Vercel from deploying it as a function.

/**
 * Configure Redis for Vercel/Upstash environment.
 * 
 * Handles two scenarios:
 * 1. Vercel's Upstash integration provides REDIS_URL or KV_URL - parses and sets MEDPLUM_REDIS_* vars
 * 2. Manual MEDPLUM_REDIS_* vars are set - ensures TLS is enabled for Upstash hosts
 *
 * Medplum expects individual MEDPLUM_REDIS_HOST, MEDPLUM_REDIS_PORT, MEDPLUM_REDIS_PASSWORD vars.
 */
export function configureRedisForVercel() {
  const redisUrl = process.env.REDIS_URL || process.env.KV_URL;
  
  // If REDIS_URL is provided, parse it into individual MEDPLUM vars
  if (redisUrl) {
    try {
      const url = new URL(redisUrl);
      
      // Set individual MEDPLUM_REDIS_* vars if not already set
      process.env.MEDPLUM_REDIS_HOST ??= url.hostname;
      process.env.MEDPLUM_REDIS_PORT ??= url.port || '6379';
      process.env.MEDPLUM_REDIS_PASSWORD ??= decodeURIComponent(url.password);
    } catch (e) {
      console.error('[Medplum] Failed to parse REDIS_URL:', e.message);
    }
  }

  // Enable TLS for Upstash hosts (they require TLS/SSL connections)
  // Upstash hostnames contain "upstash.io"
  const redisHost = process.env.MEDPLUM_REDIS_HOST || '';
  if (redisHost.includes('upstash.io') && !process.env.MEDPLUM_REDIS_TLS) {
    process.env.MEDPLUM_REDIS_TLS = JSON.stringify({});
  }
}
