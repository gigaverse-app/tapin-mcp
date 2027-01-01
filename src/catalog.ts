import type { Tool } from "@modelcontextprotocol/server";
import type { Binding } from "./bindings.js";

export type CatalogOptions = {
  /**
   * Include compacted `outputSchema` on each advertised tool.
   * Defaults to `false` because MCP clients do not need full response schemas
   * for tool discovery and `outputSchema` accounts for most of the raw payload.
   */
  includeOutputSchema?: boolean;
};

export type CatalogMetrics = {
  toolCount: number;
  beforeBytes: number;
  afterBytes: number;
  savedBytes: number;
  reductionRatio: number;
};

type JsonObject = Record<string, unknown>;

// Keywords whose semantics apply to `null` as well as the non-null branch,
// so collapsing `anyOf: [branch, { type: "null" }]` into `type: [T, "null"]`
// would change validation behavior.
const NULL_UNSAFE_KEYWORDS = new Set([
  "enum",
  "const",
  "oneOf",
  "anyOf",
  "allOf",
  "not",
  "if",
  "then",
  "else",
  "dependentRequired",
  "dependentSchemas",
  "$ref",
]);

const CONST_BRANCH_ALLOWED_KEYS = new Set(["const", "type", "description"]);

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNullOnlySchema(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && value.type === "null";
}

function cloneUnknown(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneUnknown);
  if (isPlainObject(value)) {
    const out: JsonObject = {};
    for (const [k, v] of Object.entries(value)) out[k] = cloneUnknown(v);
    return out;
  }
  return value;
}

function canCollapseConstDescriptions(
  branches: JsonObject[],
  parentDescription: unknown,
): boolean {
  let hasAnyDescription = false;
  let template: string | undefined;
  for (const branch of branches) {
    const desc = branch.description;
    if (desc === undefined) continue;
    if (typeof desc !== "string") return false;
    hasAnyDescription = true;
    const constValue = branch.const as string;
    if (desc === parentDescription) {
      if (template !== undefined && template !== "\u0001") return false;
      template = "\u0001";
      continue;
    }
    if (!constValue || !desc.includes(constValue)) return false;
    const normalized = desc.replaceAll(constValue, "\u0000");
    if (template === undefined) template = normalized;
    else if (normalized !== template) return false;
  }
  if (!hasAnyDescription) return true;
  // Only drop descriptions when every branch followed the same redundant pattern.
  return branches.every((branch) => typeof branch.description === "string");
}

function tryCollapseAnyOf(node: JsonObject): void {
  const branches = node.anyOf;
  if (!Array.isArray(branches)) return;

  // Pattern 1: nullable single-type schema -> `type: [T, "null"]`.
  if (branches.length === 2) {
    const firstIsNull = isNullOnlySchema(branches[0]);
    const secondIsNull = isNullOnlySchema(branches[1]);
    if (firstIsNull !== secondIsNull) {
      const other = firstIsNull ? branches[1] : branches[0];
      if (
        isPlainObject(other) &&
        typeof other.type === "string" &&
        other.type !== "null" &&
        !("type" in node)
      ) {
        const otherKeys = Object.keys(other);
        const hasUnsafeKeyword = otherKeys.some((k) =>
          NULL_UNSAFE_KEYWORDS.has(k),
        );
        const hasCollision = otherKeys.some((k) => k !== "type" && k in node);
        if (!hasUnsafeKeyword && !hasCollision) {
          delete node.anyOf;
          for (const [k, v] of Object.entries(other)) {
            if (k !== "type") node[k] = v;
          }
          node.type = [other.type, "null"];
          return;
        }
      }
    }
  }

  // Pattern 2: `anyOf` of string `const` variants -> `{ type: "string", enum: [...] }`.
  if (
    branches.length >= 2 &&
    !("type" in node) &&
    !("enum" in node) &&
    !("const" in node) &&
    branches.every((branch): branch is JsonObject => {
      if (!isPlainObject(branch)) return false;
      if (typeof branch.const !== "string") return false;
      if (branch.type !== undefined && branch.type !== "string") return false;
      return Object.keys(branch).every((k) => CONST_BRANCH_ALLOWED_KEYS.has(k));
    }) &&
    canCollapseConstDescriptions(branches, node.description)
  ) {
    const values: string[] = [];
    for (const branch of branches) {
      const val = branch.const as string;
      if (!values.includes(val)) values.push(val);
    }
    delete node.anyOf;
    node.type = "string";
    node.enum = values;
  }
}

function deduplicateVariantProperties(
  variant: unknown,
  parentProps: JsonObject,
): unknown {
  if (!isPlainObject(variant) || !isPlainObject(variant.properties)) {
    return variant;
  }
  const nextProps: JsonObject = {};
  for (const [propName, propSchema] of Object.entries(variant.properties)) {
    const parentProp = parentProps[propName];
    if (
      isPlainObject(propSchema) &&
      isPlainObject(parentProp) &&
      typeof propSchema.description === "string" &&
      propSchema.description === parentProp.description
    ) {
      const { description: _dropped, ...rest } = propSchema;
      nextProps[propName] = rest;
    } else {
      nextProps[propName] = propSchema;
    }
  }
  return { ...variant, properties: nextProps };
}

function compactSchemaNode(node: JsonObject): JsonObject {
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "title" || key === "discriminator") continue;
    if (key === "required" && Array.isArray(value) && value.length === 0) {
      continue;
    }
    if (key === "properties" && isPlainObject(value)) {
      const props: JsonObject = {};
      for (const [propName, propSchema] of Object.entries(value)) {
        props[propName] = isPlainObject(propSchema)
          ? compactSchemaNode(propSchema)
          : cloneUnknown(propSchema);
      }
      out.properties = props;
      continue;
    }
    if (
      (key === "anyOf" || key === "oneOf" || key === "allOf") &&
      Array.isArray(value)
    ) {
      out[key] = value.map((item) =>
        isPlainObject(item) ? compactSchemaNode(item) : cloneUnknown(item),
      );
      continue;
    }
    if (
      (key === "items" ||
        key === "additionalProperties" ||
        key === "not" ||
        key === "if" ||
        key === "then" ||
        key === "else") &&
      isPlainObject(value)
    ) {
      out[key] = compactSchemaNode(value);
      continue;
    }
    out[key] = cloneUnknown(value);
  }

  tryCollapseAnyOf(out);

  if (Array.isArray(out.oneOf) && isPlainObject(out.properties)) {
    const parentProps = out.properties;
    out.oneOf = out.oneOf.map((variant) =>
      deduplicateVariantProperties(variant, parentProps),
    );
  }

  return out;
}

/**
 * Return a new, compacted copy of a JSON Schema without mutating the input.
 */
export function compactJsonSchema<T extends Record<string, unknown>>(
  schema: T,
): T {
  return compactSchemaNode(schema) as T;
}

/**
 * Return a new, discovery-optimized copy of an MCP Tool definition without
 * mutating the input tool or any nested schema objects.
 */
export function compactTool(tool: Tool, options: CatalogOptions = {}): Tool {
  const { inputSchema, outputSchema, annotations, ...rest } = tool;

  const compacted: Tool = {
    ...(cloneUnknown(rest) as Omit<
      Tool,
      "inputSchema" | "outputSchema" | "annotations"
    >),
    inputSchema: compactJsonSchema(inputSchema),
  };

  if (options.includeOutputSchema && outputSchema) {
    compacted.outputSchema = compactJsonSchema(outputSchema);
  }

  if (annotations) {
    compacted.annotations = { ...annotations };
  }

  return compacted;
}

/**
 * Build the `tools/list` catalog from the caller's already-authorized bindings.
 * Preserves tool count, order, names, and access boundaries without mutating
 * any binding or validator schema.
 */
export function buildToolCatalog(
  bindings: Iterable<Binding>,
  options: CatalogOptions = {},
): Tool[] {
  const tools: Tool[] = [];
  for (const binding of bindings) {
    tools.push(compactTool(binding.tool, options));
  }
  return tools;
}

/**
 * Measure UTF-8 serialized byte size of the `tools/list` payload (`{ tools }`)
 * before and after compaction.
 */
export function measureCatalog(
  before: readonly Tool[],
  after: readonly Tool[],
): CatalogMetrics {
  const beforeBytes = Buffer.byteLength(
    JSON.stringify({ tools: before }),
    "utf8",
  );
  const afterBytes = Buffer.byteLength(
    JSON.stringify({ tools: after }),
    "utf8",
  );
  const savedBytes = beforeBytes - afterBytes;
  return {
    toolCount: after.length,
    beforeBytes,
    afterBytes,
    savedBytes,
    reductionRatio: beforeBytes === 0 ? 0 : savedBytes / beforeBytes,
  };
}
