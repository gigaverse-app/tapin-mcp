import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/server";

import {
  buildToolCatalog,
  compactJsonSchema,
  compactTool,
  measureCatalog,
} from "../dist/catalog.js";
import { bindings, version } from "../dist/generated.js";
import { invoke } from "../dist/bindings.js";
import { withPicturePath } from "../dist/pictures.js";

const validators = createRequire(import.meta.url)("../dist/validators.cjs");

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
  }
  return value;
}

function createAjv() {
  const ajv = new Ajv({ strict: false, ownProperties: true });
  addFormats(ajv);
  return ajv;
}

test("reduces full 101-tool catalog bytes substantially while preserving all tools and order", () => {
  const rawTools = bindings.map((b) => b.tool);
  const compactTools = buildToolCatalog(bindings);
  const metrics = measureCatalog(rawTools, compactTools);

  assert.equal(metrics.toolCount, 101);
  assert.deepEqual(
    compactTools.map((t) => t.name),
    rawTools.map((t) => t.name),
  );
  assert.ok(metrics.beforeBytes > 300_000, `baseline=${metrics.beforeBytes}`);
  assert.ok(
    metrics.reductionRatio >= 0.6,
    `expected >=60% reduction, got ${(metrics.reductionRatio * 100).toFixed(1)}% (${metrics.beforeBytes} -> ${metrics.afterBytes})`,
  );

  // Also verify inputSchema-only reduction independent of omitting outputSchema.
  const rawInBytes = Buffer.byteLength(
    JSON.stringify(rawTools.map((t) => t.inputSchema)),
    "utf8",
  );
  const compactInBytes = Buffer.byteLength(
    JSON.stringify(compactTools.map((t) => t.inputSchema)),
    "utf8",
  );
  assert.ok(
    compactInBytes < rawInBytes * 0.88,
    `expected >=12% inputSchema reduction, got ${rawInBytes} -> ${compactInBytes}`,
  );

  // Opt-in includeOutputSchema still compacts both input and output schemas.
  const withOutput = buildToolCatalog(bindings, { includeOutputSchema: true });
  const withOutputMetrics = measureCatalog(rawTools, withOutput);
  assert.ok(
    withOutputMetrics.reductionRatio >= 0.15,
    `expected >=15% reduction with outputSchema, got ${(withOutputMetrics.reductionRatio * 100).toFixed(1)}%`,
  );
  for (let i = 0; i < rawTools.length; i++) {
    assert.equal(
      Boolean(withOutput[i]?.outputSchema),
      Boolean(rawTools[i]?.outputSchema),
    );
    assert.equal(compactTools[i]?.outputSchema, undefined);
  }
});

test("preserves auth boundaries, annotations, descriptions, and localFiles picture_path", () => {
  const readOnlyBindings = bindings.filter((b) => b.method === "GET");
  const readOnlyCatalog = buildToolCatalog(readOnlyBindings);

  assert.equal(readOnlyCatalog.length, 42);
  assert.ok(
    readOnlyCatalog.every((tool) => tool.annotations?.readOnlyHint === true),
  );
  assert.ok(!readOnlyCatalog.some((tool) => tool.name === "delete_event"));
  assert.ok(
    !readOnlyCatalog.some((tool) => tool.name === "live_invite_to_stage"),
  );

  const localBindings = bindings.map((b) => withPicturePath(b));
  const localCatalog = buildToolCatalog(localBindings);
  for (const name of ["upload_event_thumbnail", "set_scheduled_event_cover"]) {
    const tool = localCatalog.find((t) => t.name === name);
    assert.ok(tool, name);
    const props = tool.inputSchema.properties;
    assert.ok("picture_path" in props, `${name} should expose picture_path`);
    assert.ok(!("picture" in props), `${name} should not expose picture`);
    assert.ok(tool.inputSchema.required?.includes("picture_path"));
  }

  const fullCatalog = buildToolCatalog(bindings);
  for (let i = 0; i < bindings.length; i++) {
    const raw = bindings[i].tool;
    const compacted = fullCatalog[i];
    assert.equal(compacted.name, raw.name);
    assert.equal(compacted.title, raw.title);
    assert.equal(compacted.description, raw.description);
    assert.deepEqual(compacted.annotations, raw.annotations);
  }
});

test("never mutates input bindings, tool schemas, or precompiled validators", () => {
  const frozenBindings = deepFreeze(structuredClone(bindings));
  const beforeSnapshot = JSON.stringify(bindings);

  const catalog = buildToolCatalog(frozenBindings);
  assert.equal(catalog.length, bindings.length);
  assert.equal(JSON.stringify(bindings), beforeSnapshot);

  // Mutating the returned catalog must not leak back into source bindings.
  const first = catalog[0];
  first.description = "mutated";
  if (first.annotations) first.annotations.readOnlyHint = false;
  first.inputSchema.properties.injected = {
    type: "string",
  };
  assert.notEqual(frozenBindings[0].tool.description, "mutated");
  assert.equal(frozenBindings[0].tool.annotations?.readOnlyHint, true);
  assert.ok(
    !("injected" in (frozenBindings[0].tool.inputSchema.properties ?? {})),
  );

  // Precompiled runtime validators remain intact after compaction.
  const community = "0197f3c2-5a1b-7c3d-8e4f-0123456789ab";
  assert.equal(
    validators.list_events({ community_id: community, limit: 10 }),
    true,
  );
  assert.equal(
    validators.list_events({ community_id: "bad-id", limit: 10 }),
    false,
  );
  assert.equal(
    validators.list_events({ community_id: community, limit: 101 }),
    false,
  );
});

test("every compacted inputSchema compiles in AJV and preserves validation semantics", () => {
  const ajv = createAjv();
  const compactTools = buildToolCatalog(bindings);

  for (const tool of compactTools) {
    assert.doesNotThrow(
      () => ajv.compile(tool.inputSchema),
      `compacted inputSchema failed to compile for ${tool.name}`,
    );
  }

  const community = "0197f3c2-5a1b-7c3d-8e4f-0123456789ab";
  const cases = [
    {
      name: "list_communities",
      valid: [
        {},
        { handle: null, cursor: null, limit: 1 },
        { handle: "tapin", limit: 100 },
      ],
      invalid: [{ limit: 0 }, { limit: 101 }, { handle: "" }, { extra: true }],
    },
    {
      name: "list_events",
      valid: [
        { community_id: community },
        {
          community_id: community,
          createdAfter: null,
          cursor: null,
          limit: 25,
        },
        { community_id: community, createdAfter: "2027-01-01T12:00:00Z" },
      ],
      invalid: [
        {},
        { community_id: "not-a-uuid" },
        { community_id: community, createdAfter: "not-a-date" },
        { community_id: community, limit: 101 },
        { community_id: community, unknownField: 1 },
      ],
    },
    {
      name: "create_short_link",
      valid: [
        { type: "communityProfile", communityId: community },
        {
          type: "communityEvent",
          communityId: community,
          scheduledEventId: "evt_1",
          utmContent: null,
        },
        {
          type: "streamClip",
          communityId: community,
          activityId: "a1",
          clipId: "c1",
        },
      ],
      invalid: [
        { type: "unknownKind", communityId: community },
        { type: "streamClip", communityId: community },
        { type: "communityProfile", communityId: "bad-id" },
        { type: "communityProfile", communityId: community, extra: "nope" },
      ],
    },
    {
      name: "live_list_participants",
      valid: [
        { community_id: community, room_id: "room_1" },
        { community_id: community, room_id: "room_1", role: null },
        { community_id: community, room_id: "room_1", role: "host" },
      ],
      invalid: [
        { community_id: community, room_id: "room_1", role: "superadmin" },
      ],
    },
    {
      name: "live_publish_widget",
      valid: [
        {
          community_id: community,
          room_id: "room_1",
          widget: {
            type: "poll",
            question: "Who wins?",
            options: ["Us", "Them"],
            durationSeconds: null,
          },
        },
        {
          community_id: community,
          room_id: "room_1",
          widget: {
            type: "poll",
            question: "Who wins?",
            options: ["Us", "Them"],
            durationSeconds: 60,
          },
        },
      ],
      invalid: [
        {
          community_id: community,
          room_id: "room_1",
          widget: {
            type: "poll",
            question: "Who wins?",
            options: ["Only one"],
          },
        },
        {
          community_id: community,
          room_id: "room_1",
          widget: {
            type: "poll",
            question: "Who wins?",
            options: ["Us", "Them"],
            durationSeconds: 5,
          },
        },
      ],
    },
  ];

  for (const tc of cases) {
    const rawTool = bindings.find((b) => b.tool.name === tc.name).tool;
    const compact = compactTools.find((t) => t.name === tc.name);
    const validateRaw = createAjv().compile(rawTool.inputSchema);
    const validateCompact = createAjv().compile(compact.inputSchema);

    for (const input of tc.valid) {
      assert.equal(
        validateRaw(input),
        true,
        `raw rejected valid ${tc.name}: ${JSON.stringify(input)}`,
      );
      assert.equal(
        validateCompact(input),
        true,
        `compact rejected valid ${tc.name}: ${JSON.stringify(input)}`,
      );
    }
    for (const input of tc.invalid) {
      assert.equal(
        validateRaw(input),
        false,
        `raw accepted invalid ${tc.name}: ${JSON.stringify(input)}`,
      );
      assert.equal(
        validateCompact(input),
        false,
        `compact accepted invalid ${tc.name}: ${JSON.stringify(input)}`,
      );
    }
  }
});

test("negative controls: preserves keyword-named properties, nullable enums, distinct const descriptions, examples, and false annotations", () => {
  // 1. Real tools with argument properties literally named `title`, `description`, `type`.
  const compactTools = buildToolCatalog(bindings);
  for (const name of [
    "create_scheduled_event",
    "update_event",
    "live_update_room",
  ]) {
    const tool = compactTools.find((t) => t.name === name);
    const props = tool.inputSchema.properties;

    assert.ok(
      "title" in props,
      `${name} must preserve its 'title' argument property`,
    );
    assert.ok(
      !("title" in props.title),
      `${name}.properties.title should not keep schema-metadata title`,
    );
  }

  // Synthetic schema with properties named `title`, `discriminator`, `required`, and `examples`.
  const synthetic = compactJsonSchema({
    type: "object",
    title: "SyntheticRoot",
    discriminator: { propertyName: "kind" },
    properties: {
      title: { type: "string", title: "Title", examples: ["Launch keynote"] },
      discriminator: {
        type: "string",
        description: "Caller field literally named discriminator",
      },
      required: { type: "boolean", default: false },
      nullableEnum: {
        anyOf: [
          { type: "string", enum: ["a", "b"], title: "KindEnum" },
          { type: "null" },
        ],
      },
      nullableWithTwoDescriptions: {
        description: "Outer field meaning.",
        anyOf: [
          { type: "string", description: "Inner format detail." },
          { type: "null" },
        ],
      },
      distinctConstUnion: {
        anyOf: [
          {
            type: "string",
            const: "fast",
            description: "Skips deep verification.",
          },
          {
            type: "string",
            const: "thorough",
            description: "Runs full verification pass.",
          },
        ],
      },
      sharedConstDescriptionWithoutParent: {
        anyOf: [
          {
            type: "string",
            const: "a",
            description: "Important shared guidance.",
          },
          {
            type: "string",
            const: "b",
            description: "Important shared guidance.",
          },
        ],
      },
    },
    required: ["title"],
    additionalProperties: false,
  });

  assert.equal("title" in synthetic, false);
  assert.equal("discriminator" in synthetic, false);
  const props = synthetic.properties;
  assert.ok("title" in props);
  assert.ok("discriminator" in props);
  assert.ok("required" in props);
  assert.deepEqual(props.title.examples, ["Launch keynote"]);

  // 2. Nullable enum MUST stay as anyOf so null remains valid under JSON Schema.
  assert.ok(Array.isArray(props.nullableEnum.anyOf));
  const validateSynthetic = createAjv().compile(synthetic);
  assert.equal(validateSynthetic({ title: "x", nullableEnum: null }), true);
  assert.equal(validateSynthetic({ title: "x", nullableEnum: "a" }), true);
  assert.equal(validateSynthetic({ title: "x", nullableEnum: "c" }), false);

  // 3. Conflicting descriptions on parent and nullable branch MUST both be preserved.
  assert.ok(Array.isArray(props.nullableWithTwoDescriptions.anyOf));
  assert.equal(
    props.nullableWithTwoDescriptions.description,
    "Outer field meaning.",
  );

  // 4. Distinct or unlifted const descriptions MUST NOT be collapsed away.
  assert.ok(Array.isArray(props.distinctConstUnion.anyOf));
  assert.ok(Array.isArray(props.sharedConstDescriptionWithoutParent.anyOf));

  // 5. Annotations with explicit `false` values MUST NOT be stripped.
  const sampleTool = {
    name: "sample_tool",
    title: "Sample tool",
    description: "Does a thing.",
    inputSchema: { type: "object", properties: {}, required: [] },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
  };
  const compactedSample = compactTool(sampleTool);
  assert.deepEqual(compactedSample.annotations, {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
  });
  assert.equal("required" in compactedSample.inputSchema, false);
});

test("end-to-end MCP server wired with buildToolCatalog lists compact tools and preserves structuredContent", async (t) => {
  const allowed = new Map(bindings.map((b) => [b.tool.name, b]));
  const catalog = buildToolCatalog(allowed.values());
  const server = new Server(
    { name: "tapin-mcp", version },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler("tools/list", async () => ({ tools: catalog }));
  server.setRequestHandler("tools/call", async (request, ctx) => {
    const binding = allowed.get(request.params.name);
    if (!binding)
      return {
        isError: true,
        content: [{ type: "text", text: "Unknown tool." }],
      };
    return invoke(
      binding,
      request.params.arguments ?? {},
      { access: "full", apiKey: "fake-key" },
      {
        fetch: async () =>
          Response.json({
            roomId: "room_123",
            community: {
              id: "0197f3c2-5a1b-7c3d-8e4f-0123456789ab",
              handle: "tapin",
            },
            readOnly: false,
          }),
      },
      ctx.mcpReq.signal,
    );
  });

  const [local, remote] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "catalog-test", version: "1" });
  await server.connect(remote);
  await client.connect(local);
  t.after(async () => {
    await client.close();
    await server.close();
  });

  const { tools } = await client.listTools();
  assert.equal(tools.length, 101);
  assert.ok(tools.every((tool) => tool.outputSchema === undefined));

  const res = await client.callTool({
    name: "live_get_current_room",
    arguments: { community_id: "0197f3c2-5a1b-7c3d-8e4f-0123456789ab" },
  });
  assert.ok(!res.isError);
  assert.deepEqual(res.structuredContent, {
    roomId: "room_123",
    community: {
      id: "0197f3c2-5a1b-7c3d-8e4f-0123456789ab",
      handle: "tapin",
    },
    readOnly: false,
  });
});
