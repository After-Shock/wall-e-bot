/**
 * pg Pool boundary instrumentation (measurement ledger, Task 2).
 *
 * Attaches to the Pool `connect` event and wraps each new client's `query`
 * exactly once. SQL is classified only into select/insert/update/delete/
 * transaction/other — SQL text, table names, and parameter values are never
 * stored. Every promise and callback query is timed with
 * `process.hrtime.bigint()`; the first call and every 100th call per operation
 * sample a transient request byte-length estimate (SQL plus parameters).
 * Overloads, callback behavior, and exact result/rejection identity pass
 * through untouched.
 */

import type { Pool } from 'pg';
import { shouldSample } from '@wall-e/shared';
import { observeDatastoreOperation, recordBotOperation } from './perfMetrics.js';

const SAMPLE_EVERY = 100;
const POOL_INSTRUMENTED = Symbol('wall-e-bot-pg-pool-instrumented');
const CLIENT_INSTRUMENTED = Symbol('wall-e-bot-pg-client-instrumented');

type PgOperation = 'select' | 'insert' | 'update' | 'delete' | 'transaction' | 'other';

/** Attach the connect hook once per pool; safe to call repeatedly. */
export function instrumentPgPool(pool: Pool): void {
  try {
    const target = pool as unknown as { [POOL_INSTRUMENTED]?: boolean; on?: unknown };
    if (target[POOL_INSTRUMENTED] === true) {
      return;
    }
    if (typeof target.on !== 'function') {
      return;
    }
    (target.on as (event: string, listener: (client: unknown) => void) => void).call(
      pool,
      'connect',
      (client: unknown) => {
        wrapClientQuery(client);
      },
    );
    target[POOL_INSTRUMENTED] = true;
  } catch {
    // Instrumentation must never break the database pool.
  }
}

function wrapClientQuery(client: unknown): void {
  try {
    if (client === null || typeof client !== 'object') {
      return;
    }
    const target = client as { [CLIENT_INSTRUMENTED]?: boolean; query?: unknown };
    if (target[CLIENT_INSTRUMENTED] === true) {
      return;
    }
    const original = target.query;
    if (typeof original !== 'function') {
      return;
    }
    // Per-client, per-operation sampling sequences (first call and every 100th).
    const sequences = new Map<string, number>();
    target.query = function wrappedQuery(this: unknown, ...args: unknown[]): unknown {
      return runWrappedQuery(
        original as (...queryArgs: unknown[]) => unknown,
        this,
        args,
        sequences,
      );
    };
    target[CLIENT_INSTRUMENTED] = true;
  } catch {
    // Never break a client.
  }
}

function runWrappedQuery(
  original: (...queryArgs: unknown[]) => unknown,
  thisArg: unknown,
  args: unknown[],
  sequences: Map<string, number>,
): unknown {
  const sql = extractSql(args[0]);
  const operation = classifyOperation(sql);
  const sequence = sequences.get(operation) ?? 0;
  sequences.set(operation, sequence + 1);
  const sampled = shouldSample(sequence, SAMPLE_EVERY);
  const started = process.hrtime.bigint();
  const finish = (failed: boolean): void => {
    const milliseconds = Number((process.hrtime.bigint() - started) / 1_000_000n);
    if (failed) {
      recordBotOperation('postgres', operation);
      observeDatastoreOperation('postgres', operation, milliseconds);
      return;
    }
    const bytes = sampled
      ? { bytes: estimateQueryBytes(sql, args), sampled: true as const }
      : undefined;
    recordBotOperation('postgres', operation, bytes);
    observeDatastoreOperation('postgres', operation, milliseconds);
  };
  try {
    const callbackIndex = findCallbackIndex(args);
    if (callbackIndex >= 0) {
      const callback = args[callbackIndex] as (...callbackArgs: unknown[]) => void;
      const replacedArgs = args.slice();
      replacedArgs[callbackIndex] = function wrappedCallback(
        this: unknown,
        ...callbackArgs: unknown[]
      ): unknown {
        const failed =
          callbackArgs.length > 0 && callbackArgs[0] !== null && callbackArgs[0] !== undefined;
        finish(failed);
        return callback.apply(this, callbackArgs);
      };
      // The pg callback form returns undefined; pass the driver's return through.
      return original.apply(thisArg, replacedArgs);
    }
    const result = original.apply(thisArg, args);
    if (result !== null && typeof result === 'object') {
      const thenable = result as PromiseLike<unknown>;
      if (typeof thenable.then === 'function') {
        return thenable.then(
          (value) => {
            finish(false);
            return value;
          },
          (error: unknown) => {
            finish(true);
            throw error;
          },
        );
      }
    }
    finish(false);
    return result;
  } catch (error) {
    finish(true);
    throw error;
  }
}

function extractSql(source: unknown): string {
  if (typeof source === 'string') {
    return source;
  }
  if (source !== null && typeof source === 'object') {
    const text = (source as { text?: unknown }).text;
    if (typeof text === 'string') {
      return text;
    }
  }
  return '';
}

/** Fixed-grammar classification: the SQL text itself is never stored. */
function classifyOperation(sql: string): PgOperation {
  const match = /^[A-Za-z]+/.exec(sql.trimStart());
  const word = match === null ? '' : match[0].toLowerCase();
  if (word === 'begin' || word === 'commit' || word === 'rollback') {
    return 'transaction';
  }
  if (word === 'select') {
    return 'select';
  }
  if (word === 'insert') {
    return 'insert';
  }
  if (word === 'update') {
    return 'update';
  }
  if (word === 'delete') {
    return 'delete';
  }
  return 'other';
}

function findCallbackIndex(args: unknown[]): number {
  for (let i = args.length - 1; i >= 0; i -= 1) {
    if (typeof args[i] === 'function') {
      return i;
    }
  }
  return -1;
}

/** Transient request estimate: SQL length plus parameter value lengths. */
function estimateQueryBytes(sql: string, args: unknown[]): number {
  let bytes = Buffer.byteLength(sql);
  const params = args[1];
  if (params === undefined || params === null || typeof params === 'function') {
    return bytes;
  }
  if (Array.isArray(params)) {
    for (const element of params) {
      bytes += estimateParamBytes(element);
    }
    return bytes;
  }
  return bytes + estimateParamBytes(params);
}

function estimateParamBytes(value: unknown): number {
  if (typeof value === 'string') {
    return Buffer.byteLength(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return Buffer.byteLength(String(value));
  }
  if (Buffer.isBuffer(value)) {
    return value.length;
  }
  if (value instanceof Uint8Array) {
    return value.length;
  }
  return 0;
}