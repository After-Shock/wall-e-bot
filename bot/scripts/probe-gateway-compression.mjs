#!/usr/bin/env node
/**
 * Gateway compression probe.
 *
 * Verifies that the zlib-sync dependency @discordjs/ws uses for Gateway
 * payload compression is present AND functional in this environment, then
 * prints a single JSON line:
 *
 *   success:  {"compression":"zlib-stream"}
 *   failure:  {"compression":"none","error":"...","detail":"..."} + exit 1
 *
 * The module is loaded with createRequire(import.meta.url) because this file
 * is ESM (bot package "type": "module") and bare `require` does not exist
 * there. @discordjs/ws resolves the same optional dependency lazily via
 * `import("zlib-sync")` and falls back to uncompressed identify payloads when
 * it is missing; this probe must NOT paper over that failure — an
 * unloadable/missing module is a real, reported condition.
 *
 * Checks, mirroring the @discordjs/ws usage (`new zlib.Inflate({ chunkSize,
 * flush: zlib.Z_SYNC_FLUSH })` plus `inflate.push(buf, Z_SYNC_FLUSH)` and
 * reading `inflate.result`):
 *   1. 'zlib-sync' loads.
 *   2. It exposes an Inflate constructor and the Z_SYNC_FLUSH / Z_NO_FLUSH
 *      constants.
 *   3. A functional round-trip: a zlib-wrapped payload deflated with node's
 *      built-in zlib decompresses back byte-identically through zlib-sync.
 *
 * Nothing else is ever printed; stdout carries exactly one JSON object.
 */

import { createRequire } from 'node:module';
import { deflateSync } from 'node:zlib';

const require = createRequire(import.meta.url);

function fail(error, detail) {
  process.stdout.write(`${JSON.stringify({ compression: 'none', error, detail })}\n`);
  process.exit(1);
}

let Zlib;
try {
  Zlib = require('zlib-sync');
} catch (loadError) {
  fail(
    'zlib-sync-unavailable',
    loadError instanceof Error ? loadError.message : String(loadError),
  );
}

try {
  if (typeof Zlib.Inflate !== 'function') {
    fail('zlib-sync-invalid-module', 'zlib-sync loaded but exposes no Inflate constructor');
  }
  if (!Number.isInteger(Zlib.Z_SYNC_FLUSH) || !Number.isInteger(Zlib.Z_NO_FLUSH)) {
    fail(
      'zlib-sync-invalid-module',
      'zlib-sync loaded but is missing the Z_SYNC_FLUSH / Z_NO_FLUSH constants',
    );
  }

  // Functional round-trip through the exact API shape @discordjs/ws uses.
  const payload = Buffer.from('wall-e gateway compression probe '.repeat(64));
  const deflated = deflateSync(payload);
  const inflate = new Zlib.Inflate({ chunkSize: 65536, flush: Zlib.Z_SYNC_FLUSH });
  inflate.push(deflated, Zlib.Z_SYNC_FLUSH);
  if (!inflate.result.equals(payload)) {
    fail('zlib-sync-verify-failed', 'round-trip decompression did not reproduce the input');
  }
} catch (runtimeError) {
  fail(
    'zlib-sync-unloadable',
    runtimeError instanceof Error ? runtimeError.message : String(runtimeError),
  );
}

process.stdout.write(`${JSON.stringify({ compression: 'zlib-stream' })}\n`);