import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { parse } from "yaml";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import standalone from "ajv/dist/standalone/index.js";

const specText = readFileSync(
  process.env.TAPIN_OPENAPI_FILE ?? "openapi.json",
  "utf8",
).replaceAll("\r\n", "\n");
const spec = JSON.parse(specText);
const policy = parse(readFileSync("mcp-config.yaml", "utf8"));
const { version, mcpName, name, description } = JSON.parse(
  readFileSync("package.json", "utf8"),
);
const ajv = new Ajv({
  strict: false,
  discriminator: true,
  ownProperties: true,
  code: { source: true },
});
addFormats(ajv);
const routes = new Set();
// The API names operations in its descriptions. Assistants only know the tool names.
const toolNames = new Map(
  Object.entries(policy.tools).map(([tool, { path, method }]) => [
    spec.paths[path]?.[method.toLowerCase()]?.operationId,
    tool,
  ]),
);
function withToolNames(value) {
  return JSON.parse(
    JSON.stringify(value).replace(/`([a-z][a-z0-9_]*)`/g, (text, id) =>
      toolNames.has(id) ? "`" + toolNames.get(id) + "`" : text,
    ),
  );
}
const scalars = ["string", "integer", "number", "boolean", "null"];

// Keep every advertised schema self-contained for clients without an OpenAPI resolver.
function resolve(value, seen = []) {
  if (Array.isArray(value)) return value.map((x) => resolve(x, seen));
  if (!value || typeof value !== "object") return value;
  const { $ref, ...rest } = value;
  if ($ref) {
    const key = $ref.split("/").at(-1);
    if (
      $ref !== "#/components/schemas/" + key ||
      !Object.hasOwn(spec.components.schemas, key) ||
      seen.includes(key)
    )
      throw Error("Unsupported reference " + $ref);
    return {
      ...resolve(spec.components.schemas[key], [...seen, key]),
      ...resolve(rest, seen),
    };
  }
  // The mapping points at OpenAPI components. The const of each variant says the same.
  if (rest.discriminator?.propertyName)
    rest.discriminator = { propertyName: rest.discriminator.propertyName };
  if (rest.type === "integer") {
    if (rest.ge !== undefined) {
      rest.minimum = rest.ge;
      delete rest.ge;
    }
    if (rest.le !== undefined) {
      rest.maximum = rest.le;
      delete rest.le;
    }
  }
  return Object.fromEntries(
    Object.entries(rest).map(([k, v]) => [k, resolve(v, seen)]),
  );
}

function generate([name, config]) {
  const { path, method, title, access, destructive, openWorld, bodyField } =
    config;
  const route = method + " " + path;
  const op = spec.paths[path]?.[method.toLowerCase()];
  const read = method === "GET";
  if (
    !op ||
    !path.startsWith("/v1/") ||
    routes.has(route) ||
    !/^[a-z][a-z0-9_]{0,63}$/.test(name) ||
    !title ||
    !["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method) ||
    access !== (read ? "read" : "full") ||
    typeof destructive !== "boolean" ||
    typeof openWorld !== "boolean" ||
    (read && destructive)
  )
    throw Error("Invalid or duplicate approval for " + name + " " + route);
  routes.add(route);
  const properties = Object.create(null),
    required = [],
    params = { path: [], query: [], header: [] };
  const inputSchema = {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  };
  function add(key, schema, mandatory) {
    if (Object.hasOwn(properties, key) || !schema)
      throw Error("Invalid or duplicate input " + name + "." + key);
    properties[key] = schema;
    if (mandatory) required.push(key);
  }
  if (spec.paths[path].parameters)
    throw Error("Review path-level parameters on " + route);
  for (const p of op.parameters ?? []) {
    if (
      !Object.hasOwn(params, p.in) ||
      (p.in === "header" && p.name !== "Idempotency-Key") ||
      p.style ||
      p.explode !== undefined
    )
      throw Error("Unsupported parameter " + p.name);
    const field = resolve(p.schema);
    const variants = field?.anyOf ?? [field];
    if (
      !variants.every(
        (v) =>
          scalars.includes(v?.type) ||
          (p.in === "query" &&
            v?.type === "array" &&
            scalars.includes(v.items?.type)),
      ) ||
      (p.in === "path" && !p.required)
    )
      throw Error("Unsupported parameter schema on " + route + " " + p.name);
    params[p.in].push(p.name);
    // The API requires the idempotency key, but the connector makes one when the caller gives none.
    if (p.in === "header") {
      const { type, ...rest } = field;
      add(p.name, type ? { ...rest, type: [type, "null"] } : field, false);
    } else add(p.name, field, p.required);
  }
  if (
    JSON.stringify(
      [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort(),
    ) !== JSON.stringify([...params.path].sort())
  )
    throw Error("Path mismatch " + route);
  const content = op.requestBody?.content;
  const body = content ? Object.keys(content)[0] : null;
  if (content) {
    if (
      Object.keys(content).length !== 1 ||
      !["application/json", "multipart/form-data"].includes(body)
    )
      throw Error("Unsupported body " + route);
    const schema = resolve(content[body].schema);
    if (bodyField) {
      // Clients handle a union better inside one field than spread over the whole input.
      if (!schema.oneOf || !schema.discriminator || body !== "application/json")
        throw Error("Unsupported body field " + route);
      const { title: _, ...union } = schema;
      add(bodyField, { type: "object", ...union }, true);
    } else if (schema.oneOf) {
      if (Object.keys(properties).length || !schema.discriminator)
        throw Error("Unsupported body union " + route);
      inputSchema.oneOf = schema.oneOf;
      const keys = new Set(
        schema.oneOf.flatMap((s) => Object.keys(s.properties)),
      );
      for (const key of keys) {
        const variants = schema.oneOf
          .map((s) => s.properties[key])
          .filter(Boolean);
        const unique = [...new Set(variants.map((x) => JSON.stringify(x)))].map(
          (x) => JSON.parse(x),
        );
        add(
          key,
          unique.length === 1 ? unique[0] : { anyOf: unique },
          schema.oneOf.every((s) => s.required?.includes(key)),
        );
      }
    } else {
      if (
        schema.type !== "object" ||
        !schema.properties ||
        schema.allOf ||
        schema.anyOf
      )
        throw Error("Unsupported schema " + route);
      for (const [key, field] of Object.entries(schema.properties))
        add(key, field, schema.required?.includes(key));
      if (body === "multipart/form-data") {
        if (Object.keys(schema.properties).join() !== "picture")
          throw Error("Unsupported multipart form " + route);
        properties.picture = {
          type: "string",
          contentEncoding: "base64",
          maxLength: 13981016,
          description: "Inline base64 JPEG or PNG, up to 10 MiB.",
        };
      }
    }
  }
  const success = Object.keys(op.responses).filter((code) =>
    /^2\d\d$/.test(code),
  );
  if (success.length !== 1) throw Error("Review response codes " + route);
  const response = op.responses[success[0]].content;
  let outputSchema = resolve(response?.["application/json"]?.schema);
  // MCP requires an object at the top, which a union of objects does not say by itself.
  if (outputSchema?.oneOf?.every((variant) => variant.type === "object"))
    outputSchema = { type: "object", ...outputSchema };
  const result =
    success[0] === "204"
      ? "empty"
      : outputSchema?.type === "object"
        ? "json"
        : response?.["text/vtt"]
          ? "vtt"
          : response?.["image/jpeg"]
            ? "image"
            : null;
  if (!result) throw Error("Unsupported response " + route);
  let description = config.description || op.description || title + ".";
  if (properties.cursor)
    description += " Pass nextCursor as cursor to fetch another page.";
  if (!read)
    description +=
      " Confirm the target and changes with the user before calling.";
  const tool = {
    name,
    title,
    description: withToolNames(description),
    inputSchema: withToolNames(inputSchema),
    outputSchema: outputSchema && withToolNames(outputSchema),
    annotations: {
      readOnlyHint: read,
      destructiveHint: destructive,
      openWorldHint: openWorld,
    },
  };
  ajv.addSchema(inputSchema, name);
  return {
    tool,
    method,
    path,
    params,
    body,
    ...(bodyField ? { bodyField } : {}),
    result,
  };
}
const bindings = Object.entries(policy.tools).map(generate);
if (!bindings.length) throw Error("Empty tool policy");
const digest = createHash("sha256").update(specText).digest("hex");
const source = [
  "// Generated by npm run generate. Edit mcp-config.yaml or the upstream contract.",
  "// OpenAPI SHA-256: " + digest,
  'import type { Binding } from "./bindings.js";',
  "export const version = " + JSON.stringify(version) + ";",
  "export const bindings: Binding[] = " +
    JSON.stringify(bindings, null, 2) +
    ";",
  "",
].join("\n");
mkdirSync("src", { recursive: true });
mkdirSync("dist", { recursive: true });
function emit(target, source) {
  if (process.argv.includes("--check")) {
    if (readFileSync(target, "utf8").replaceAll("\r\n", "\n") !== source)
      throw Error("Generated bindings are stale. Run npm run generate.");
  } else writeFileSync(target, source);
}
emit("src/generated.ts", source);
emit(
  "server.json",
  JSON.stringify(
    {
      $schema:
        "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
      name: mcpName,
      repository: {
        url: "https://github.com/gigaverse-app/tapin-mcp",
        source: "github",
      },
      title: "TapIn",
      description,
      version,
      websiteUrl: "https://tapin.io",
      icons: [
        {
          src: "https://raw.githubusercontent.com/gigaverse-app/tapin-mcp/main/assets/icon.png",
          mimeType: "image/png",
          sizes: ["512x512"],
        },
        {
          src: "https://raw.githubusercontent.com/gigaverse-app/tapin-mcp/main/assets/icon.svg",
          mimeType: "image/svg+xml",
          sizes: ["any"],
        },
      ],
      packages: [
        {
          registryType: "npm",
          identifier: name,
          version,
          transport: { type: "stdio" },
        },
      ],
    },
    null,
    2,
  ) + "\n",
);
writeFileSync("dist/validators.cjs", standalone(ajv));
