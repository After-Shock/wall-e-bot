import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeWords } from './guildConfigService.js';
import { WordChangesSchema } from './validationService.js';

test('mergeWords keeps words added elsewhere since the dashboard loaded', () => {
  // DB gained "slashadded" via /wordfilter; dashboard added "dashadded" and removed "old".
  const db = ['old', 'keep', 'slashadded'];
  assert.deepEqual(mergeWords(db, { add: ['dashadded'], remove: ['old'] }), ['keep', 'slashadded', 'dashadded']);
});

test('mergeWords is case-insensitive for removes and dupes', () => {
  assert.deepEqual(mergeWords(['Foo', 'bar'], { add: ['FOO', 'baz', 'Baz'], remove: ['BAR'] }), ['Foo', 'baz']);
});

test('WordChangesSchema rejects empty and oversized entries', () => {
  assert.equal(WordChangesSchema.safeParse({ add: [''], remove: [] }).success, false);
  assert.equal(WordChangesSchema.safeParse({ add: ['x'.repeat(101)], remove: [] }).success, false);
  assert.equal(WordChangesSchema.safeParse({ add: ['ok'], remove: [], extra: 1 }).success, false);
  assert.equal(WordChangesSchema.safeParse({ add: ['ok'], remove: ['gone'] }).success, true);
});
