#!/usr/bin/env node
/**
 * Authoritative container RX/TX snapshot for the wire ledger.
 *
 * Capture mode reads eth0 receive/transmit byte counters from /proc/net/dev
 * inside each allowlisted container (`docker exec <container> cat
 * /proc/net/dev`, argv form only — never a shell), records the UTC timestamp
 * and the current git SHA, and writes the snapshot JSON exclusively to the
 * explicitly supplied --output path (an existing file is never overwritten).
 *
 * Diff mode reads two existing snapshot files and prints per-container
 * non-negative RX/TX deltas as JSON on stdout. Diffs require identical
 * container sets and non-decreasing counters; a container restart resets
 * /proc/net/dev, and that is surfaced as an error instead of being hidden.
 *
 * Pure parsers (parseNetDev, diffSnapshots, parseCliArgs) are exported for
 * scripts/perf-net-snapshot.test.mjs.
 */

import { execFileSync } from 'node:child_process';
import {
  closeSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The only containers this tool will exec into, in stable capture order. */
export const ALLOWED_CONTAINERS = Object.freeze([
  'wall-e-bot',
  'wall-e-backend',
  'wall-e-frontend',
  'wall-e-postgres',
  'wall-e-redis',
]);

const ALLOWED_CONTAINER_SET = new Set(ALLOWED_CONTAINERS);

// A /proc/net/dev data row is "<iface>: " followed by exactly 16 whitespace-
// separated counters: 8 receive fields (bytes packets errs drop fifo frame
// compressed multicast) then 8 transmit fields (bytes packets errs drop fifo
// colls carrier compressed). RX bytes is field 0, TX bytes is field 8.
const COUNTER_FIELDS = 16;
const RX_BYTES_INDEX = 0;
const TX_BYTES_INDEX = 8;
const INTERFACE = 'eth0';

function errorMessage(error) {
  if (error === null || typeof error !== 'object') return String(error);
  const stderr = typeof error.stderr === 'string' ? error.stderr.trim() : '';
  const message = typeof error.message === 'string' ? error.message : '';
  const detail = stderr || message || 'unknown error';
  return detail.length > 400 ? `${detail.slice(0, 400)}...` : detail;
}

/** One /proc/net/dev counter token: digits only, exactly representable. */
function assertSafeCounterToken(token, field, iface) {
  if (!/^\d+$/.test(token)) {
    throw new Error(`${iface} ${field} counter "${token}" is not a non-negative integer`);
  }
  const value = Number(token);
  if (!Number.isSafeInteger(value) || String(value) !== token) {
    throw new Error(`${iface} ${field} counter "${token}" exceeds the safe integer range`);
  }
  return value;
}

/**
 * Parse the text of /proc/net/dev and return `{ rxBytes, txBytes }` for one
 * interface. Header lines (which carry no colon) are skipped; the interface
 * name must match exactly. Throws when the interface is absent or the row is
 * malformed; never returns a partially validated value.
 */
export function parseNetDev(text, iface) {
  if (typeof text !== 'string') {
    throw new TypeError('proc net dev text must be a string');
  }
  if (typeof iface !== 'string' || iface.length === 0) {
    throw new TypeError('interface name must be a non-empty string');
  }
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const name = line.slice(0, colon).trim();
    if (name !== iface) continue;
    const fields = line.slice(colon + 1).trim().split(/\s+/);
    if (fields.length !== COUNTER_FIELDS) {
      throw new Error(
        `${iface} row has ${fields.length} counter fields, expected ${COUNTER_FIELDS}`,
      );
    }
    return {
      rxBytes: assertSafeCounterToken(fields[RX_BYTES_INDEX], 'RX', iface),
      txBytes: assertSafeCounterToken(fields[TX_BYTES_INDEX], 'TX', iface),
    };
  }
  throw new Error(`interface ${iface} not found in /proc/net/dev output`);
}

function assertSafeByteCount(value, container, field) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(
      `container ${container} ${field} must be a non-negative safe integer`,
    );
  }
  return value;
}

function readContainerCounters(snapshot, label) {
  if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw new TypeError(`${label} must be a snapshot object`);
  }
  const containers = snapshot.containers;
  if (containers === null || typeof containers !== 'object' || Array.isArray(containers)) {
    throw new TypeError(`${label}.containers must be an object`);
  }
  const counters = new Map();
  for (const [name, entry] of Object.entries(containers)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new TypeError(`container ${name} entry must be an object`);
    }
    counters.set(name, {
      rxBytes: assertSafeByteCount(entry.rxBytes, name, 'rxBytes'),
      txBytes: assertSafeByteCount(entry.txBytes, name, 'txBytes'),
    });
  }
  return counters;
}

/**
 * Per-container non-negative RX/TX deltas between two snapshots.
 *
 * Requires identical container sets and non-decreasing counters. A decrease
 * means /proc/net/dev was reset (container restart or host reboot); throwing
 * is the only honest outcome — a silent clamp to zero would fabricate a
 * baseline.
 */
export function diffSnapshots(before, after) {
  const beforeCounters = readContainerCounters(before, 'before snapshot');
  const afterCounters = readContainerCounters(after, 'after snapshot');

  if (beforeCounters.size !== afterCounters.size) {
    throw new Error('container sets differ between snapshots; refusing to diff');
  }

  const deltas = {};
  for (const [name, beforeEntry] of beforeCounters) {
    const afterEntry = afterCounters.get(name);
    if (afterEntry === undefined) {
      throw new Error(`container ${name} is missing from the after snapshot`);
    }
    if (afterEntry.rxBytes < beforeEntry.rxBytes || afterEntry.txBytes < beforeEntry.txBytes) {
      throw new Error(
        `container ${name} counters decreased between snapshots ` +
          '(a reset or restart moved /proc/net/dev backwards); refusing to report a delta',
      );
    }
    deltas[name] = {
      rxBytes: afterEntry.rxBytes - beforeEntry.rxBytes,
      txBytes: afterEntry.txBytes - beforeEntry.txBytes,
    };
  }
  return { containers: deltas };
}

const USAGE = `Usage:
  node scripts/perf-net-snapshot.mjs --output <path> [container ...]
  node scripts/perf-net-snapshot.mjs --diff <before.json> <after.json>
  node scripts/perf-net-snapshot.mjs --help

Capture mode reads eth0 RX/TX bytes from /proc/net/dev inside each allowlisted
container (docker exec ... cat /proc/net/dev, argv form only), records the UTC
timestamp and the current git SHA, and writes the snapshot JSON exclusively to
--output; an existing file is never overwritten. Without container arguments
all five allowlisted containers are captured: ${ALLOWED_CONTAINERS.join(', ')}.

Diff mode reads two existing snapshot files and prints per-container
non-negative RX/TX deltas as JSON on stdout. It throws when the container sets
differ or any counter decreased: a container restart resets /proc/net/dev and
must never be reported as a delta.`;

function parseOutputValue(argv, index, flagName) {
  const arg = argv[index];
  if (arg.startsWith(`${flagName}=`)) {
    const value = arg.slice(flagName.length + 1);
    if (value.length === 0 || value.startsWith('--')) {
      throw new Error(`missing value for ${flagName}`);
    }
    return { value, nextIndex: index };
  }
  const next = argv[index + 1];
  if (next === undefined || next.length === 0 || next.startsWith('--')) {
    throw new Error(`missing value for ${flagName}`);
  }
  return { value: next, nextIndex: index + 1 };
}

/**
 * Validate CLI arguments. Capture mode requires an explicit --output and
 * accepts optional allowlisted container names as positionals (default: the
 * full allowlist). Diff mode takes exactly two snapshot paths and never
 * writes. Unknown arguments, unknown containers, duplicates, and mixed modes
 * are rejected.
 */
export function parseCliArgs(argv) {
  if (!Array.isArray(argv)) {
    throw new TypeError('argv must be an array');
  }

  let help = false;
  let outputPath = null;
  let diff = null;
  const containers = [];
  const seenContainers = new Set();

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (typeof arg !== 'string') {
      throw new TypeError('every argument must be a string');
    }
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--output') {
      if (outputPath !== null) {
        throw new Error('--output was already supplied');
      }
      const { value, nextIndex } = parseOutputValue(argv, index, '--output');
      outputPath = value;
      index = nextIndex;
      continue;
    }
    if (arg.startsWith('--output=')) {
      if (outputPath !== null) {
        throw new Error('--output was already supplied');
      }
      const { value } = parseOutputValue(argv, index, '--output');
      outputPath = value;
      continue;
    }
    if (arg === '--diff') {
      if (diff !== null) {
        throw new Error('--diff was already supplied');
      }
      const first = argv[index + 1];
      const second = argv[index + 2];
      if (
        first === undefined ||
        second === undefined ||
        first.startsWith('--') ||
        second.startsWith('--')
      ) {
        throw new Error('--diff requires exactly two snapshot file paths');
      }
      diff = { before: first, after: second };
      index += 2;
      continue;
    }
    if (arg.startsWith('--')) {
      throw new Error(`unknown argument "${arg}"`);
    }
    if (!ALLOWED_CONTAINER_SET.has(arg)) {
      throw new Error(`container "${arg}" is not in the allowlist`);
    }
    if (seenContainers.has(arg)) {
      throw new Error(`duplicate container argument "${arg}"`);
    }
    seenContainers.add(arg);
    containers.push(arg);
  }

  if (help) {
    if (outputPath !== null || diff !== null || containers.length > 0) {
      throw new Error('--help cannot be combined with other arguments');
    }
    return { mode: 'help' };
  }

  if (diff !== null) {
    if (outputPath !== null) {
      throw new Error('--diff cannot be combined with --output');
    }
    if (containers.length > 0) {
      throw new Error('--diff does not take container arguments');
    }
    return { mode: 'diff', before: diff.before, after: diff.after };
  }

  if (outputPath === null) {
    throw new Error('capture mode requires an explicit --output path');
  }
  return {
    mode: 'capture',
    containers: containers.length > 0 ? containers : [...ALLOWED_CONTAINERS],
    outputPath,
  };
}

function resolveGitSha() {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (!/^[0-9a-f]{7,64}$/i.test(sha)) {
      throw new Error('unexpected git rev-parse output');
    }
    return sha;
  } catch (error) {
    throw new Error(`could not resolve the current git SHA: ${errorMessage(error)}`);
  }
}

function captureContainer(container) {
  let stdout;
  try {
    stdout = execFileSync('docker', ['exec', container, 'cat', '/proc/net/dev'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 1024 * 1024,
    });
  } catch (error) {
    throw new Error(
      `docker exec ${container} cat /proc/net/dev failed: ${errorMessage(error)}`,
    );
  }
  return parseNetDev(stdout, INTERFACE);
}

function writeSnapshotExclusively(outputPath, snapshot) {
  const payload = `${JSON.stringify(snapshot, null, 2)}\n`;
  let fd;
  try {
    // 'wx' = O_WRONLY|O_CREAT|O_EXCL: a snapshot is a point-in-time record and
    // must never be silently replaced.
    fd = openSync(outputPath, 'wx');
  } catch (error) {
    if (error && error.code === 'EEXIST') {
      throw new Error(
        `refusing to overwrite existing file ${outputPath}; choose a new --output path`,
      );
    }
    throw new Error(`could not create ${outputPath}: ${errorMessage(error)}`);
  }
  try {
    writeSync(fd, payload);
    closeSync(fd);
    fd = undefined;
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Preserve the original write/close failure.
      }
    }
    try {
      unlinkSync(outputPath);
    } catch {
      // Best effort: remove only the file this invocation created.
    }
    throw new Error(`could not write snapshot file ${outputPath}: ${errorMessage(error)}`);
  }
}

function readSnapshotFile(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(`could not read snapshot file ${path}: ${errorMessage(error)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`snapshot file ${path} is not valid JSON`);
  }
}

function runCapture({ containers, outputPath }) {
  const gitSha = resolveGitSha();
  const captured = {};
  for (const container of containers) {
    captured[container] = captureContainer(container);
  }
  const snapshot = {
    version: 1,
    capturedAtUtc: new Date().toISOString(),
    gitSha,
    containers: captured,
  };
  writeSnapshotExclusively(outputPath, snapshot);
  process.stdout.write(
    `wrote ${outputPath}: ${containers.length} container(s), ` +
      `git ${gitSha.slice(0, 12)}, ${snapshot.capturedAtUtc}\n`,
  );
}

function runDiff({ before, after }) {
  const delta = diffSnapshots(readSnapshotFile(before), readSnapshotFile(after));
  process.stdout.write(`${JSON.stringify(delta, null, 2)}\n`);
}

function isMainModule() {
  const invoked = process.argv[1];
  if (!invoked) return false;
  try {
    return realpathSync(invoked) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    if (args.mode === 'help') {
      process.stdout.write(`${USAGE}\n`);
    } else if (args.mode === 'capture') {
      runCapture(args);
    } else {
      runDiff(args);
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
