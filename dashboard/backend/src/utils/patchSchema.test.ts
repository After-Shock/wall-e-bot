import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { patchSchema } from './patchSchema.js';

describe('patchSchema', () => {
  const s = z.object({
    enabled: z.boolean().default(true),
    tags: z.array(z.string()).transform(a => a.map(t => t.trim())).default([]),
    name: z.string().min(1),
  });

  it('leaves absent keys absent instead of filling defaults', () => {
    assert.deepEqual(patchSchema(s).parse({}), {});
    assert.deepEqual(patchSchema(s).parse({ name: 'x' }), { name: 'x' });
  });

  it('still validates and transforms present keys', () => {
    assert.deepEqual(patchSchema(s).parse({ tags: [' a '] }), { tags: ['a'] });
    assert.equal(patchSchema(s).safeParse({ enabled: 'yes' }).success, false);
    assert.equal(patchSchema(s).safeParse({ name: '' }).success, false);
  });
});
