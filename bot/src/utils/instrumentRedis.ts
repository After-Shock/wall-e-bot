/**
 * ioredis boundary instrumentation (measurement ledger, Task 2).
 *
 * Wraps a constructed client's `sendCommand` exactly once. Classification uses
 * only `command.name`, sanitized into the allowed operation grammar — command
 * arguments and values are never retained. Every operation is timed with
 * `process.hrtime.bigint()`; the first call and every 100th call per operation
 * sample transient request/response byte-length estimates (pre-RESP lengths
 * only). Results, rejections, and command/callback semantics pass through
 * untouched — ioredis `sendCommand` always resolves via a promise, so the
 * promise path also covers callback-style callers.
 */

import type { Redis } from 'ioredis';
import { shouldSample } from '@wall-e/shared';
import {
  observeDatastoreOperation,
  recordBotOperation,
  sanitizeOperation,
} from './perfMetrics.js';

const SAMPLE_EVERY = 100;
const INSTRUMENTED = Symbol('wall-e-bot-redis-instrumented');

type SendCommand = (command: { name?: unknown; args?: unknown[] }, stream?: string) => unknown;

/** Wrap one client's sendCommand; safe to call repeatedly (idempotent). */
export function instrumentRedis(redis: Redis): void {
  try {
    const target = redis as unknown as { [INSTRUMENTED]?: boolean; sendCommand?: unknown };
    if (target[INSTRUMENTED] === true) {
      return;
    }
    const original = target.sendCommand;
    if (typeof original !== 'function') {
      return;
    }
    target.sendCommand = wrapSendCommand(original as SendCommand);
    target[INSTRUMENTED] = true;
  } catch {
    // Instrumentation must never break the datastore connection.
  }
}

function wrapSendCommand(original: SendCommand): SendCommand {
  // Per-client, per-operation sampling sequences (first call and every 100th).
  const sequences = new Map<string, number>();
  return function wrappedSendCommand(this: unknown, command, stream): unknown {
    const rawName = typeof command?.name === 'string' ? command.name : '';
    const operation = sanitizeOperation(rawName);
    const sequence = sequences.get(operation) ?? 0;
    sequences.set(operation, sequence + 1);
    const sampled = shouldSample(sequence, SAMPLE_EVERY);
    const started = process.hrtime.bigint();
    const finish = (value: unknown, failed: boolean): void => {
      const milliseconds = Number((process.hrtime.bigint() - started) / 1_000_000n);
      if (failed) {
        recordBotOperation('redis', operation);
        observeDatastoreOperation('redis', operation, milliseconds);
        return;
      }
      const bytes = sampled
        ? {
            bytes: estimateRequestBytes(command) + estimateResponseBytes(value),
            sampled: true as const,
          }
        : undefined;
      recordBotOperation('redis', operation, bytes);
      observeDatastoreOperation('redis', operation, milliseconds);
    };
    try {
      const result = original.call(this, command, stream);
      if (result !== null && typeof result === 'object') {
        const thenable = result as PromiseLike<unknown>;
        if (typeof thenable.then === 'function') {
          return thenable.then(
            (value) => {
              finish(value, false);
              return value;
            },
            (error: unknown) => {
              finish(undefined, true);
              throw error;
            },
          );
        }
      }
      finish(result, false);
      return result;
    } catch (error) {
      finish(undefined, true);
      throw error;
    }
  };
}

/** Transient pre-RESP request estimate: command name plus scalar argument lengths. */
function estimateRequestBytes(
  command: { name?: unknown; args?: unknown[] } | null | undefined,
): number {
  let bytes = typeof command?.name === 'string' ? Buffer.byteLength(command.name) : 0;
  const args = Array.isArray(command?.args) ? (command?.args as unknown[]) : [];
  for (const arg of args) {
    bytes += estimateValueBytes(arg);
  }
  return bytes;
}

/** Transient pre-RESP response estimate; structures beyond scalars/arrays count as zero. */
function estimateResponseBytes(value: unknown): number {
  if (typeof value === 'string') {
    return Buffer.byteLength(value);
  }
  if (typeof value === 'number') {
    return Buffer.byteLength(String(value));
  }
  if (Buffer.isBuffer(value)) {
    return value.length;
  }
  if (value instanceof Uint8Array) {
    return value.length;
  }
  if (Array.isArray(value)) {
    let total = 0;
    for (const element of value) {
      total += estimateResponseBytes(element);
    }
    return total;
  }
  return 0;
}

function estimateValueBytes(value: unknown): number {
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