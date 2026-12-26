/**
 * API request instrumentation (measurement ledger, Task 3).
 *
 * Registered before Helmet, sessions, and routes so session Redis time is
 * included in request latency. Measurement only — the middleware never
 * changes HTTP status, body, headers, error identity, or control flow:
 *
 * - Timing uses `process.hrtime.bigint()`; the record happens exactly once
 *   per request (finish/close race guarded).
 * - Route labels derive ONLY from Express mount/route templates captured at
 *   registration time (Express 4 does not store the mount template on the
 *   matched layer, and `req.route.path` for mounted routers is relative).
 *   Unmatched requests record the fixed `__unmatched__` sentinel. Raw paths,
 *   query strings, params, IDs, and headers never reach a label.
 * - Status labels carry only the status class (sanitized in the runtime).
 * - Request bytes come only from a valid content-length header — never the
 *   parsed body. Response bytes count the exact bytes handed to
 *   `res.write`/`res.end` (express `res.json`/`res.send` funnel through
 *   `res.end`, so every path is counted exactly once).
 *
 * When metrics are disabled the middleware is a bare `next()` passthrough:
 * no listeners, no wrappers, byte-identical behavior.
 */

import type { Express, NextFunction, Request, Response, Router } from 'express';
import { isApiMetricsEnabled, recordApiRequest } from './runtime.js';

/** Fixed sentinel for requests that matched no route template. */
const UNMATCHED = '__unmatched__';

/**
 * Route → full template map. Express 4 layers do not retain the mount
 * template, so templates are captured at registration time (see
 * `mountApiRoute`) and keyed by the same `Route` object Express later
 * exposes as `req.route`. Bounded by construction: one entry per registered
 * route, no request data.
 */
const routeTemplates = new WeakMap<object, string>();

type AnyFn = (...args: unknown[]) => unknown;

/**
 * Mount a router and capture its route templates for labeling. The mount
 * path must be a literal template (it is; never a value with IDs). Safe to
 * call alongside plain `app.use` — untracked routes fall back to
 * `req.route.path`, which is still a template, never a raw request path.
 */
export function mountApiRoute(app: Express, mountPath: string, router: Router): void {
  app.use(mountPath, router);
  try {
    captureRouteTemplates(router, mountPath, 0);
  } catch {
    // A failed capture must never break routing; the request-time fallback
    // (route's own template) still labels safely.
  }
}

/**
 * HTTP middleware: measures one request end to end. Must run before any
 * route, session, or body parsing so the timing includes them.
 */
export function apiMetricsMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!isApiMetricsEnabled()) {
    // Full no-op: identical bytes, no listeners, no wrappers.
    next();
    return;
  }
  const started = process.hrtime.bigint();
  const requestBytes = readContentLengthBytes(req);
  let responseBytes = 0;
  let recorded = false;

  // Exact-once recording: finish and close can both fire (and may be
  // re-emitted), but only the first one records.
  const record = (): void => {
    if (recorded) {
      return;
    }
    recorded = true;
    try {
      recordApiRequest({
        method: req.method,
        route: resolveRouteTemplate(req),
        statusCode: res.statusCode,
        requestBytes,
        responseBytes,
        milliseconds: Number((process.hrtime.bigint() - started) / 1_000_000n),
      });
    } catch {
      // Telemetry must never affect the response.
    }
  };

  try {
    res.on('finish', record);
    res.on('close', record);

    // Count exact response bytes at the two primitives every Express
    // response path funnels through (json → send → end, sendfile/pipe →
    // write/end). HEAD responses carry no body at the socket, so they
    // count zero. Arguments, callbacks, receivers, and return values pass
    // through untouched.
    const originalWrite = res.write as unknown as AnyFn;
    const originalEnd = res.end as unknown as AnyFn;
    const countable = req.method !== 'HEAD';
    res.write = function wrappedWrite(this: unknown, ...args: unknown[]): boolean {
      if (countable) {
        responseBytes += countChunkBytes(args);
      }
      return originalWrite.apply(this, args) as boolean;
    } as unknown as typeof res.write;
    res.end = function wrappedEnd(this: unknown, ...args: unknown[]): unknown {
      if (countable) {
        responseBytes += countChunkBytes(args);
      }
      return originalEnd.apply(this, args);
    } as unknown as typeof res.end;
  } catch {
    // If wrapping fails for any reason, the request still proceeds.
  }
  next();
}

/**
 * Resolve the route label for a request: the captured registration-time
 * template when known, otherwise the matched route's own template, and the
 * fixed `__unmatched__` sentinel when nothing matched. Never reads the
 * original URL, path, query, or params.
 */
function resolveRouteTemplate(req: Request): string {
  const route: unknown = req.route;
  if (route === null || route === undefined) {
    return UNMATCHED;
  }
  if (typeof route === 'object') {
    const captured = routeTemplates.get(route as object);
    if (typeof captured === 'string') {
      return captured;
    }
    const path = (route as { path?: unknown }).path;
    if (typeof path === 'string') {
      return path;
    }
  }
  return UNMATCHED;
}

/** Request bytes: only a valid content-length header, never the body. */
function readContentLengthBytes(req: Request): number {
  try {
    const raw = req.headers['content-length'];
    if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
      return 0;
    }
    const bytes = Number(raw);
    return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : 0;
  } catch {
    return 0;
  }
}

/** Byte length of the chunk argument in a write/end call (first arg). */
function countChunkBytes(args: unknown[]): number {
  const chunk = args[0];
  if (typeof chunk === 'string') {
    // Any encoding Express accepts is a NodeJS.BufferEncoding; an invalid one
    // throws inside Node and the catch below falls back to utf-8, so the cast
    // is safe.
    const encoding =
      typeof args[1] === 'string' ? (args[1] as NodeJS.BufferEncoding) : undefined;
    try {
      return encoding !== undefined ? Buffer.byteLength(chunk, encoding) : Buffer.byteLength(chunk);
    } catch {
      return Buffer.byteLength(chunk);
    }
  }
  if (Buffer.isBuffer(chunk)) {
    return chunk.length;
  }
  if (chunk instanceof Uint8Array) {
    return chunk.byteLength;
  }
  return 0;
}

/**
 * Walk a router's registration stack capturing route templates. Route
 * layers are keyed by their `Route` object (the same object Express exposes
 * as `req.route`); bare nested routers (`router.use(subRouter)`) keep the
 * prefix. Path-mounted nested routers cannot be joined reliably (the mount
 * path is not stored on the layer in Express 4), so their routes are left
 * to the safe route-relative fallback.
 */
function captureRouteTemplates(router: unknown, prefix: string, depth: number): void {
  if (depth > 8) {
    // Bounded recursion: pathological nesting must not stack-overflow.
    return;
  }
  const stack = (router as { stack?: unknown } | null | undefined)?.stack;
  if (!Array.isArray(stack)) {
    return;
  }
  for (const entry of stack) {
    if (entry === null || typeof entry !== 'object') {
      continue;
    }
    const layer = entry as { route?: unknown; handle?: unknown; regexp?: unknown };
    const route = layer.route;
    if (route !== null && route !== undefined && typeof route === 'object') {
      const routePath = (route as { path?: unknown }).path;
      if (typeof routePath === 'string') {
        routeTemplates.set(route as object, joinTemplate(prefix, routePath));
      }
      continue;
    }
    const handle = layer.handle;
    if (typeof handle === 'function' && Array.isArray((handle as { stack?: unknown }).stack)) {
      const regexp = layer.regexp;
      if (regexp instanceof RegExp && isBareMount(regexp)) {
        captureRouteTemplates(handle, prefix, depth + 1);
      }
    }
  }
}

/** A bare mount matches only the empty/root remainder; a path mount does not. */
function isBareMount(regexp: RegExp): boolean {
  try {
    return regexp.test('') && regexp.test('/');
  } catch {
    return false;
  }
}

function joinTemplate(prefix: string, path: string): string {
  if (path === '' || path === '/') {
    return prefix.length > 0 ? prefix : '/';
  }
  const base = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
  return `${base}${path.startsWith('/') ? '' : '/'}${path}`;
}