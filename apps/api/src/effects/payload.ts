import { z } from "zod";

/**
 * The schema of a payload that has one of several shapes, told apart by
 * `shapeOf`. Unlike a `z.union`, whose mismatch has an empty path, it
 * reports where the payload differs from the shape it has.
 */
export function payloadOfShape<P>(
  shapeOf: (payload: Record<string, unknown>) => z.ZodType<P>,
): z.ZodType<P> {
  return z.record(z.string(), z.unknown()).transform((payload, ctx): P => {
    const parsed = shapeOf(payload).safeParse(payload);
    if (parsed.success) return parsed.data;
    for (const { path, message } of parsed.error.issues)
      ctx.addIssue({ code: "custom", path, message });
    return z.NEVER;
  });
}
