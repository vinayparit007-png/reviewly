import { z } from "zod";

/**
 * Convert a Zod schema to a JSON Schema accepted by OpenAI Structured Outputs (strict mode).
 *
 * Strict mode guarantees the model's output PARSES against the schema, but it only
 * supports a subset of JSON Schema: every object must list all properties as required
 * and set additionalProperties:false, and some validation keywords are not enforced.
 * So we:
 *   - force required/additionalProperties on every object (optional fields are modelled
 *     as `.nullable()` in our Zod schemas, so "required but may be null" is exact);
 *   - strip keywords strict mode may reject (min/max lengths, ranges, patterns, formats).
 * Those constraints are still enforced afterwards by Zod. Two layers: the API makes the
 * shape right, Zod makes the values right.
 */
const STRIP = new Set([
  "$schema",
  "minLength",
  "maxLength",
  "pattern",
  "format",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minItems",
  "maxItems",
  "default",
  "multipleOf",
]);

type Json = Record<string, unknown>;

function walk(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(walk);
  if (!node || typeof node !== "object") return node;
  const out: Json = {};
  for (const [k, v] of Object.entries(node as Json)) {
    if (STRIP.has(k)) continue;
    out[k] =
      k === "properties"
        ? Object.fromEntries(Object.entries(v as Json).map(([pk, pv]) => [pk, walk(pv)]))
        : walk(v);
  }
  if (out.type === "object" && out.properties) {
    out.required = Object.keys(out.properties as Json);
    out.additionalProperties = false;
  }
  return out;
}

export function toStrictJsonSchema(schema: z.ZodType): Json {
  return walk(z.toJSONSchema(schema, { io: "output", unrepresentable: "any" })) as Json;
}
