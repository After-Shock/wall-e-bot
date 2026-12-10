import { z } from 'zod';

type PatchShape<T extends z.ZodRawShape> = {
  [K in keyof T]: z.ZodOptional<T[K] extends z.ZodDefault<infer I> ? I : T[K]>;
};

/**
 * Partial schema for PATCH bodies. zod 4's `.partial()` still applies `.default()`
 * to absent keys, so a PATCH that omits a field would reset it to its default.
 * Strip top-level defaults so absent keys stay absent (zod 3 behaviour).
 */
export function patchSchema<T extends z.ZodRawShape>(schema: z.ZodObject<T>): z.ZodObject<PatchShape<T>> {
  const shape = Object.fromEntries(
    Object.entries(schema.shape).map(([k, v]) => [k, ((v instanceof z.ZodDefault ? v.removeDefault() : v) as z.ZodType).optional()]),
  );
  return z.object(shape) as unknown as z.ZodObject<PatchShape<T>>;
}
