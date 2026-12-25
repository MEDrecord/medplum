// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
/** Postgres error codes for a database that is refusing or dropping connections. */
const TRANSIENT_PG_ERROR_CODES = new Set([
  '53300', // too_many_connections
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
  '08000', // connection_exception
  '08001', // sqlclient_unable_to_establish_sqlconnection
  '08003', // connection_does_not_exist
  '08004', // sqlserver_rejected_establishment_of_sqlconnection
  '08006', // connection_failure
]);

/**
 * Connection errors that carry no Postgres code (pooler and socket errors).
 * Supavisor reports a full session pool as "(EMAXCONNSESSION) max clients reached" with code XX000.
 */
const TRANSIENT_ERROR_PATTERNS = [
  /EMAXCONNSESSION/,
  /max clients reached/i,
  /remaining connection slots are reserved/i,
  /too many clients already/i,
  /Connection terminated/i,
  /timeout exceeded when trying to connect/i,
  /\bECONNREFUSED\b/,
  /\bECONNRESET\b/,
  /\bETIMEDOUT\b/,
];

/**
 * Returns true if the error means the database is temporarily unreachable or full,
 * as opposed to a problem with the query or the data. Such requests should be retried (HTTP 503).
 * @param err - The error thrown by pg or the pool.
 * @returns True if the error is a temporary connection problem.
 */
export function isTransientDatabaseError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const { code, message } = err as { code?: unknown; message?: unknown };
  if (typeof code === 'string' && (TRANSIENT_PG_ERROR_CODES.has(code) || /^E(CONNREFUSED|CONNRESET|TIMEDOUT)$/.test(code))) {
    return true;
  }
  return typeof message === 'string' && TRANSIENT_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}
