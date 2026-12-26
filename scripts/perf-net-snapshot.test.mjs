/**
 * Script tests for scripts/perf-net-snapshot.mjs.
 *
 * Run with: node --test scripts/perf-net-snapshot.test.mjs
 * (or `npm run test:scripts` from the repository root).
 *
 * These tests exercise the exported pure parsers and argument validation only;
 * the docker/exec side effects are deliberately not unit tested here.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ALLOWED_CONTAINERS,
  parseNetDev,
  diffSnapshots,
  parseCliArgs,
} from './perf-net-snapshot.mjs';

// ---------------------------------------------------------------------------
// parseNetDev
// ---------------------------------------------------------------------------

test('parses eth0 RX and TX bytes from proc net dev', () => {
  const sample = 'eth0: 123 1 0 0 0 0 0 0 456 2 0 0 0 0 0 0';
  assert.deepEqual(parseNetDev(sample, 'eth0'), { rxBytes: 123, txBytes: 456 });
});

test('ignores /proc/net/dev header lines and per-line padding', () => {
  const text = [
    'Inter-|   Receive                                                |  Transmit',
    ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
    '    lo: 10 1 0 0 0 0 0 0 20 2 0 0 0 0 0 0',
    '  eth0: 123 1 0 0 0 0 0 0 456 2 0 0 0 0 0 0',
    '',
  ].join('\n');
  assert.deepEqual(parseNetDev(text, 'eth0'), { rxBytes: 123, txBytes: 456 });
  assert.deepEqual(parseNetDev(text, 'lo'), { rxBytes: 10, txBytes: 20 });
});

test('matches the interface name exactly, not by substring', () => {
  const sample = 'eth0: 123 1 0 0 0 0 0 0 456 2 0 0 0 0 0 0';
  assert.throws(() => parseNetDev(sample, 'eth'), /not found/i);
  assert.throws(() => parseNetDev(sample, 'eth0x'), /not found/i);
});

test('throws when the requested interface is absent', () => {
  const sample = 'eth0: 123 1 0 0 0 0 0 0 456 2 0 0 0 0 0 0';
  assert.throws(() => parseNetDev(sample, 'wlan0'), /not found/i);
});

test('rejects negative, fractional, and oversized counter values', () => {
  const negative = 'eth0: -5 1 0 0 0 0 0 0 456 2 0 0 0 0 0 0';
  assert.throws(() => parseNetDev(negative, 'eth0'));

  const fractional = 'eth0: 12.5 1 0 0 0 0 0 0 456 2 0 0 0 0 0 0';
  assert.throws(() => parseNetDev(fractional, 'eth0'));

  // 2^63 and MAX_SAFE_INTEGER+1 are not safe integers even after rounding.
  const oversized = 'eth0: 9223372036854775808 1 0 0 0 0 0 0 456 2 0 0 0 0 0 0';
  assert.throws(() => parseNetDev(oversized, 'eth0'));

  // Digits that round to a different safe integer must not be silently accepted.
  const rounding = 'eth0: 9007199254740993 1 0 0 0 0 0 0 456 2 0 0 0 0 0 0';
  assert.throws(() => parseNetDev(rounding, 'eth0'));
});

test('rejects malformed rows and empty input', () => {
  const shortRow = 'eth0: 123 1 0 0';
  assert.throws(() => parseNetDev(shortRow, 'eth0'));

  const headerOnly = [
    'Inter-|   Receive                                                |  Transmit',
    ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
  ].join('\n');
  assert.throws(() => parseNetDev(headerOnly, 'eth0'), /not found/i);

  assert.throws(() => parseNetDev('', 'eth0'), /not found/i);
  assert.throws(() => parseNetDev(null, 'eth0'));
  assert.throws(() => parseNetDev('eth0: 1 2 3', ''));
});

// ---------------------------------------------------------------------------
// diffSnapshots
// ---------------------------------------------------------------------------

const before = {
  version: 1,
  capturedAtUtc: '2026-12-26T00:00:00.000Z',
  gitSha: 'a'.repeat(40),
  containers: {
    'wall-e-bot': { rxBytes: 1000, txBytes: 500 },
    'wall-e-redis': { rxBytes: 10, txBytes: 20 },
  },
};

const after = {
  version: 1,
  capturedAtUtc: '2026-12-26T06:00:00.000Z',
  gitSha: 'a'.repeat(40),
  containers: {
    'wall-e-bot': { rxBytes: 1500, txBytes: 900 },
    'wall-e-redis': { rxBytes: 10, txBytes: 20 },
  },
};

test('computes non-negative deltas for identical container sets', () => {
  assert.deepEqual(diffSnapshots(before, after), {
    containers: {
      'wall-e-bot': { rxBytes: 500, txBytes: 400 },
      'wall-e-redis': { rxBytes: 0, txBytes: 0 },
    },
  });
});

test('throws when the container sets differ', () => {
  const missing = {
    containers: { 'wall-e-bot': { rxBytes: 2000, txBytes: 900 } },
  };
  assert.throws(() => diffSnapshots(before, missing));

  const extra = {
    containers: {
      ...after.containers,
      'wall-e-extra': { rxBytes: 1, txBytes: 1 },
    },
  };
  assert.throws(() => diffSnapshots(after, extra));
});

test('throws when a counter decreases instead of hiding a reset or restart', () => {
  const restarted = {
    containers: {
      'wall-e-bot': { rxBytes: 10, txBytes: 5 },
      'wall-e-redis': { rxBytes: 10, txBytes: 20 },
    },
  };
  assert.throws(() => diffSnapshots(before, restarted), /decreas|reset|restart/i);
});

test('rejects invalid snapshot shapes and counter values', () => {
  assert.throws(() => diffSnapshots(null, after));
  assert.throws(() => diffSnapshots(before, null));
  assert.throws(() => diffSnapshots({}, after));
  assert.throws(() => diffSnapshots(before, {}));

  const negative = {
    containers: { 'wall-e-bot': { rxBytes: -1, txBytes: 0 } },
  };
  assert.throws(() => diffSnapshots(negative, after));

  const textValue = {
    containers: { 'wall-e-bot': { rxBytes: '1500', txBytes: 0 } },
  };
  assert.throws(() => diffSnapshots(textValue, after));

  const fractional = {
    containers: { 'wall-e-bot': { rxBytes: 1.5, txBytes: 0 } },
  };
  assert.throws(() => diffSnapshots(fractional, after));
});

// ---------------------------------------------------------------------------
// parseCliArgs
// ---------------------------------------------------------------------------

test('exposes exactly the five allowlisted containers', () => {
  assert.deepEqual([...ALLOWED_CONTAINERS], [
    'wall-e-bot',
    'wall-e-backend',
    'wall-e-frontend',
    'wall-e-postgres',
    'wall-e-redis',
  ]);
});

test('requires an explicit --output for capture mode', () => {
  assert.throws(() => parseCliArgs([]), /--output/i);
  assert.throws(() => parseCliArgs(['wall-e-bot']), /--output/i);
  assert.throws(() => parseCliArgs(['--output']), /--output/i);
  assert.throws(() => parseCliArgs(['--output', '']), /--output/i);
});

test('accepts capture mode with an explicit output path and containers', () => {
  assert.deepEqual(parseCliArgs(['--output', '/tmp/snapshot.json', 'wall-e-bot']), {
    mode: 'capture',
    containers: ['wall-e-bot'],
    outputPath: '/tmp/snapshot.json',
  });
  assert.deepEqual(parseCliArgs(['--output=/tmp/snapshot.json']), {
    mode: 'capture',
    containers: [...ALLOWED_CONTAINERS],
    outputPath: '/tmp/snapshot.json',
  });
});

test('refuses unknown containers, unknown flags, and duplicates', () => {
  assert.throws(
    () => parseCliArgs(['--output', '/tmp/snapshot.json', 'wall-e-other']),
    /allowlist|unknown container/i,
  );
  assert.throws(
    () => parseCliArgs(['--output', '/tmp/snapshot.json', '--force']),
    /unknown/i,
  );
  assert.throws(
    () => parseCliArgs(['--output', '/tmp/snapshot.json', 'wall-e-bot', 'wall-e-bot']),
    /duplicate/i,
  );
  assert.throws(
    () => parseCliArgs(['--output', '/tmp/one.json', '--output=/tmp/two.json']),
    /--output was already supplied/,
  );
});

test('supports diff mode reading two existing snapshot files', () => {
  assert.deepEqual(parseCliArgs(['--diff', '/tmp/before.json', '/tmp/after.json']), {
    mode: 'diff',
    before: '/tmp/before.json',
    after: '/tmp/after.json',
  });
  assert.throws(() => parseCliArgs(['--diff', '/tmp/before.json']), /--diff/i);
  assert.throws(() => parseCliArgs(['--diff', '/tmp/b.json', '/tmp/a.json', 'wall-e-bot']), /--diff/i);
  assert.throws(
    () => parseCliArgs(['--diff', '/tmp/b.json', '/tmp/a.json', '--output', '/tmp/x.json']),
    /cannot be combined|mutually exclusive/i,
  );
});

test('supports --help without requiring --output', () => {
  assert.deepEqual(parseCliArgs(['--help']), { mode: 'help' });
  assert.deepEqual(parseCliArgs(['-h']), { mode: 'help' });
});
