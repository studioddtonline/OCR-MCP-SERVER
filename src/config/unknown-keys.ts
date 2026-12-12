import { z } from "zod";
import { ConfigSchema } from "./schema.js";

/** Find keys that Zod's default object parsing would strip from the config. */
export function findUnknownConfigKeys(input: unknown): string[] {
  const unknown: string[] = [];
  const visit = (value: unknown, schema: z.ZodType, path: string): void => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return;
    let current = schema as z.ZodType & { unwrap?: () => z.ZodType; removeDefault?: () => z.ZodType };
    while (true) {
      if (typeof current.unwrap === "function") current = current.unwrap() as typeof current;
      else if (typeof current.removeDefault === "function") current = current.removeDefault() as typeof current;
      else break;
    }
    if (!(current instanceof z.ZodObject)) return;
    const shape = current.shape as Record<string, z.ZodType>;
    for (const [key, childValue] of Object.entries(value)) {
      const childPath = path ? `${path}.${key}` : key;
      const childSchema = shape[key];
      if (!childSchema) unknown.push(childPath);
      else visit(childValue, childSchema, childPath);
    }
  };
  visit(input, ConfigSchema, "");
  return unknown;
}
