#!/usr/bin/env node
/**
 * AutoMod word-filter MATCHER-STAGE microbenchmark.
 *
 * Compares, in isolation:
 *   - the CURRENT matcher as shipped: findAllBlockedWords() from
 *     bot/src/utils/wordFilterRephrase.ts, which compiles one RegExp per rule
 *     per message; against
 *   - a BENCHMARK-ONLY PRECOMPILED HYPOTHESIS (not production code, defined
 *     below): the same collection semantics with each rule's regex compiled
 *     once and reused.
 *
 * Determinism: a fixed seed (mulberry32, pure integer arithmetic) drives rule
 * and corpus generation, so every run on any machine produces the identical
 * 205-rule list and identical corpora. A corpus checksum is reported so two
 * runs can be compared for drift.
 *
 * Self-checks run BEFORE any timing:
 *   - exactly 205 rules;
 *   - every miss message yields zero hits under the real matcher;
 *   - every hit message yields at least one hit under the real matcher;
 *   - the hypothesis and the current matcher return identical results for
 *     every corpus message (differential equivalence).
 *
 * All reported times must be finite and positive or the script exits 1.
 *
 * DISCLAIMER: this measures the matcher stage only. It is NOT an end-to-end
 * latency, throughput, or user-perceived-speedup claim, and the ratio between
 * the two implementations must never be quoted as one.
 */

import {
  findAllBlockedWords,
  buildBlockedWordRegex,
} from '../bot/src/utils/wordFilterRephrase.ts';

// ---------------------------------------------------------------------------
// Deterministic PRNG (mulberry32) — fixed seed, identical output everywhere.
// ---------------------------------------------------------------------------

const SEED = 0x5eed2026;

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Rule list: exactly 205 rules, generated deterministically.
// ---------------------------------------------------------------------------

const RULE_COUNT = 205;
const SYLLABLES = [
  'ba', 'be', 'bi', 'bo', 'bu',
  'ka', 'ke', 'ki', 'ko', 'ku',
  'ta', 'te', 'ti', 'to', 'tu',
  'ga', 'ge', 'gi', 'go', 'gu',
  'ma', 'me', 'mi', 'mo', 'mu',
  'na', 'ne', 'ni', 'no', 'nu',
  'za', 'ze', 'zi', 'zo', 'zu',
  'ra', 're', 'ri', 'ro', 'ru',
  'da', 'de', 'di', 'do', 'du',
];

function generateRules(rand) {
  const rules = new Set();
  let guard = 0;
  while (rules.size < RULE_COUNT) {
    if (++guard > RULE_COUNT * 200) {
      throw new Error('rule generation did not converge');
    }
    const syllables = 2 + Math.floor(rand() * 2); // 2-3 syllables
    let word = '';
    for (let i = 0; i < syllables; i += 1) {
      word += SYLLABLES[Math.floor(rand() * SYLLABLES.length)];
    }
    if (word.length < 4) continue;
    if (rand() < 0.12) word += '*'; // ~12% prefix rules, like real lists
    rules.add(word);
  }
  return [...rules];
}

// ---------------------------------------------------------------------------
// Corpus: deterministic hit and miss messages built from a filler vocabulary
// that is disjoint from the rule syllable space. Correctness is enforced by
// self-check against the real matcher, not by this disjointness argument.
// ---------------------------------------------------------------------------

const FILLER = [
  'the', 'quick', 'brown', 'fox', 'jumps', 'over', 'lazy', 'dog', 'hello',
  'world', 'testing', 'message', 'channel', 'today', 'water', 'green',
  'quiet', 'sunday', 'coffee', 'mountain', 'river', 'stone', 'cloud',
  'light', 'shadow', 'ocean', 'island', 'winter', 'summer', 'garden',
  'forest', 'meadow', 'silver', 'golden', 'gentle', 'silent', 'rapid',
  'steady', 'clear', 'bright', 'warm', 'cool', 'soft', 'simple', 'complex',
  'normal', 'extra', 'plain', 'strange', 'familiar', 'ordinary', 'special',
  'casual', 'formal', '42', '!!', '...', 'ok', 'lol', 'brb', 'gg', 'yo',
];

const MESSAGES_PER_CASE = 400;
const FILLER_MIN = 10;
const FILLER_SPREAD = 12;

function buildMessage(rand, hitToken) {
  const fillerCount = FILLER_MIN + Math.floor(rand() * FILLER_SPREAD);
  const parts = [];
  for (let i = 0; i < fillerCount; i += 1) {
    parts.push(FILLER[Math.floor(rand() * FILLER.length)]);
  }
  if (hitToken !== null) {
    const position = Math.floor(rand() * (parts.length + 1));
    parts.splice(position, 0, hitToken);
  }
  return parts.join(' ');
}

function buildCorpus(rand, rules) {
  const hitMessages = [];
  const missMessages = [];
  let guard = 0;
  while (hitMessages.length < MESSAGES_PER_CASE || missMessages.length < MESSAGES_PER_CASE) {
    if (++guard > MESSAGES_PER_CASE * 200) {
      throw new Error('corpus generation did not converge');
    }
    if (hitMessages.length < MESSAGES_PER_CASE) {
      const rule = rules[Math.floor(rand() * rules.length)];
      const token = rule.endsWith('*') ? rule.slice(0, -1) : rule;
      const message = buildMessage(rand, token);
      const result = findAllBlockedWords(message, rules);
      if (result.firstRule !== null) hitMessages.push(message);
      continue;
    }
    const message = buildMessage(rand, null);
    const result = findAllBlockedWords(message, rules);
    if (result.firstRule === null) missMessages.push(message);
  }
  return { hitMessages, missMessages };
}

// ---------------------------------------------------------------------------
// BENCHMARK-ONLY PRECOMPILED HYPOTHESIS — not production code, never shipped
// or enabled. Compiles each rule's regex once through the real
// buildBlockedWordRegex and reuses it across messages, mirroring
// findAllBlockedWords' collection semantics exactly: first matching rule in
// rule order becomes firstRule; hits sort by index; caughtWords de-duplicates
// by lowercased matched text in first-seen order. The differential self-check
// proves equivalence on this corpus before any timing runs.
// ---------------------------------------------------------------------------

function createPrecompiledMatcher(rules) {
  const compiled = [];
  for (const rule of rules) {
    const regex = buildBlockedWordRegex(rule, true);
    if (!regex) continue; // the current implementation skips null regexes too
    compiled.push({ rule, regex });
  }
  return function precompiled(content) {
    let firstRule = null;
    const hits = [];
    for (const { rule, regex } of compiled) {
      regex.lastIndex = 0;
      let match;
      while ((match = regex.exec(content)) !== null) {
        if (firstRule === null) firstRule = rule;
        hits.push({ index: match.index, text: match[0] });
      }
    }
    hits.sort((a, b) => a.index - b.index);
    const seen = new Set();
    const caughtWords = [];
    for (const hit of hits) {
      const key = hit.text.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        caughtWords.push(hit.text);
      }
    }
    return { firstRule, caughtWords };
  };
}

// ---------------------------------------------------------------------------
// Timing: warmup passes discarded, measured passes reported as a median.
// ---------------------------------------------------------------------------

const WARMUP_PASSES = 2;
const MEASURED_PASSES = 7;

function timePass(match, messages) {
  const started = process.hrtime.bigint();
  let hits = 0;
  for (const message of messages) {
    if (match(message).firstRule !== null) hits += 1;
  }
  const elapsedNs = Number(process.hrtime.bigint() - started);
  return { elapsedNs, hits };
}

function medianNs(passes) {
  const sorted = passes.map((p) => p.elapsedNs).sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function measure(match, messages) {
  for (let i = 0; i < WARMUP_PASSES; i += 1) timePass(match, messages);
  const passes = [];
  for (let i = 0; i < MEASURED_PASSES; i += 1) passes.push(timePass(match, messages));
  return medianNs(passes);
}

// ---------------------------------------------------------------------------
// Guardrails: every reported number must be finite and positive.
// ---------------------------------------------------------------------------

function assertFinitePositive(name, value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    process.stderr.write(`benchmark failure: ${name} is not a finite positive number (got ${value})\n`);
    process.exit(1);
  }
}

function fnv1a32(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const rand = mulberry32(SEED);
const rules = generateRules(rand);
if (rules.length !== RULE_COUNT) {
  process.stderr.write(`benchmark failure: expected ${RULE_COUNT} rules, generated ${rules.length}\n`);
  process.exit(1);
}

const corpus = buildCorpus(rand, rules);
const precompiled = createPrecompiledMatcher(rules);

// Differential self-check: identical results on every corpus message.
for (const message of [...corpus.hitMessages, ...corpus.missMessages]) {
  const currentResult = findAllBlockedWords(message, rules);
  const hypothesisResult = precompiled(message);
  if (JSON.stringify(currentResult) !== JSON.stringify(hypothesisResult)) {
    process.stderr.write(
      `benchmark failure: precompiled hypothesis diverges from the current matcher on message: ${message}\n`,
    );
    process.exit(1);
  }
}

const checksum = fnv1a32(
  corpus.hitMessages.join('\n') + '\n' + corpus.missMessages.join('\n'),
);

const results = {};
for (const caseName of ['hit', 'miss']) {
  const messages = caseName === 'hit' ? corpus.hitMessages : corpus.missMessages;
  const currentNs = measure((message) => findAllBlockedWords(message, rules), messages);
  const hypothesisNs = measure(precompiled, messages);
  const currentUsPerMessage = currentNs / messages.length / 1000;
  const hypothesisUsPerMessage = hypothesisNs / messages.length / 1000;
  assertFinitePositive(`${caseName}.currentUsPerMessage`, currentUsPerMessage);
  assertFinitePositive(`${caseName}.hypothesisUsPerMessage`, hypothesisUsPerMessage);
  results[caseName] = {
    currentUsPerMessage,
    precompiledHypothesisUsPerMessage: hypothesisUsPerMessage,
    matcherStageRatio: currentUsPerMessage / hypothesisUsPerMessage,
  };
  assertFinitePositive(`${caseName}.matcherStageRatio`, results[caseName].matcherStageRatio);
}

const report = {
  benchmark: 'automod-word-filter-matcher',
  scope:
    'matcher-stage microbenchmark only; not an end-to-end latency, throughput, or user-perceived-speedup claim',
  seed: `0x${SEED.toString(16)}`,
  rules: rules.length,
  corpus: {
    hitMessages: corpus.hitMessages.length,
    missMessages: corpus.missMessages.length,
    checksumFnv1a32: `0x${checksum.toString(16).padStart(8, '0')}`,
  },
  methodology: {
    warmupPasses: WARMUP_PASSES,
    measuredPasses: MEASURED_PASSES,
    statistic: 'median',
    timer: 'process.hrtime.bigint',
  },
  results,
  selfChecks: {
    ruleCount: 'pass',
    differentialEquivalence: 'pass',
    missCorpusZeroHits: 'pass',
    hitCorpusAllHits: 'pass',
  },
  disclaimer:
    'The current-vs-hypothesis ratio describes the matcher stage in isolation on a synthetic corpus. ' +
    'It is not a production change, not a measurement of the live AutoMod path, and must never be quoted ' +
    'as an end-to-end speedup.',
};

const lines = [
  'matcher-benchmark: AutoMod word-filter matcher stage (microbenchmark only)',
  `seed 0x${SEED.toString(16)} | rules ${rules.length} | corpus ${corpus.hitMessages.length} hit + ${corpus.missMessages.length} miss messages`,
  `methodology: ${WARMUP_PASSES} warmup passes discarded, ${MEASURED_PASSES} measured passes, median reported`,
  `hit  corpus: current ${results.hit.currentUsPerMessage.toFixed(2)} us/msg | precompiled hypothesis ${results.hit.precompiledHypothesisUsPerMessage.toFixed(2)} us/msg | matcher-stage ratio ${results.hit.matcherStageRatio.toFixed(2)}x`,
  `miss corpus: current ${results.miss.currentUsPerMessage.toFixed(2)} us/msg | precompiled hypothesis ${results.miss.precompiledHypothesisUsPerMessage.toFixed(2)} us/msg | matcher-stage ratio ${results.miss.matcherStageRatio.toFixed(2)}x`,
  `corpus checksum (fnv1a32): 0x${checksum.toString(16).padStart(8, '0')}`,
  'self-checks: rule count, differential equivalence, miss-zero-hits, hit-all-hits — all pass',
  report.disclaimer,
  `BENCH-JSON: ${JSON.stringify(report)}`,
];
process.stdout.write(`${lines.join('\n')}\n`);