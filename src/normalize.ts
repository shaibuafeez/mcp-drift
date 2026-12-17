import type { ToolSnapshot } from "./types.js";

const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Sorted, de-duplicated strings. Order in OAuth metadata and JSON Schema lists carries no meaning. */
export function sortedStrings(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  return [...new Set(v.filter((x): x is string => typeof x === "string"))].sort(byCodeUnit);
}

const primitive = (v: unknown) => v === null || ["string", "number", "boolean"].includes(typeof v);

/**
 * A JSON value in one fixed form: object keys sorted, and the lists whose order means nothing in JSON Schema
 * (`required`, `enum`, a `type` list) sorted too. Two servers that publish the same schema give the same bytes.
 */
export function canonical(value: unknown, key?: string): unknown {
  if (Array.isArray(value)) {
    const items = value.map((v) => canonical(v));
    const unordered = (key === "required" || key === "enum" || key === "type") && items.every(primitive);
    return unordered ? [...items].sort((a, b) => byCodeUnit(JSON.stringify(a), JSON.stringify(b))) : items;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value).sort(byCodeUnit)) {
      const v = (value as Record<string, unknown>)[k];
      // Inside `properties` the keys are parameter names, not schema keywords.
      if (v !== undefined) out[k] = canonical(v, key === "properties" ? undefined : k);
    }
    return out;
  }
  return value;
}

/** Deterministic JSON text: the form snapshots are written and compared in. */
export function stableJson(value: unknown): string {
  return JSON.stringify(canonical(value), null, 2) + "\n";
}

export function normalizeTool(tool: { name: string; description?: unknown; inputSchema?: unknown }): ToolSnapshot {
  const schema = tool.inputSchema && typeof tool.inputSchema === "object" ? tool.inputSchema : { type: "object" };
  return {
    name: tool.name,
    description: typeof tool.description === "string" ? tool.description.replace(/\r\n/g, "\n").trim() : null,
    inputSchema: canonical(schema) as Record<string, unknown>,
  };
}

export function normalizeTools(tools: { name: string; description?: unknown; inputSchema?: unknown }[]): ToolSnapshot[] {
  return tools.map(normalizeTool).sort((a, b) => byCodeUnit(a.name, b.name));
}
