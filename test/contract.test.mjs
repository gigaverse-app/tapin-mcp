import assert from "node:assert/strict";
import test from "node:test";
import {
  readFileSync,
  writeFileSync,
  mkdtempSync,
  rmSync,
  copyFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { spawnSync } from "node:child_process";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { parse } from "yaml";
import { createServer } from "../dist/index.js";

const policy = parse(readFileSync("mcp-config.yaml", "utf8")).tools;
const spec = JSON.parse(
  readFileSync(process.env.TAPIN_OPENAPI_FILE ?? "openapi.json", "utf8"),
);
test("generation ignores new routes and detects missing or incompatible approved operations", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "tapin-generator-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const file of ["package.json", "mcp-config.yaml"])
    copyFileSync(file, join(cwd, file));
  const file = join(cwd, "spec.json");
  const modified = structuredClone(spec);
  function generate() {
    writeFileSync(file, JSON.stringify(modified));
    return spawnSync(process.execPath, [resolve("scripts/generate.mjs")], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, TAPIN_OPENAPI_FILE: file },
    });
  }
  const path = "/v1/communities";
  modified.paths["/v1/not-listed"] = structuredClone(modified.paths[path]);
  const result = generate();
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(
    readFileSync(join(cwd, "src/generated.ts"), "utf8"),
    /not-listed/,
  );
  modified.paths[path].get.parameters[0].schema = {
    type: "array",
    items: { type: "object" },
  };
  assert.match(generate().stderr, /Unsupported parameter schema/);
  delete modified.paths[path];
  assert.match(
    generate().stderr,
    /Invalid or duplicate approval for list_communities/,
  );
});
const scheduled = {
  title: "Workshop",
  startTime: "2027-01-01T12:00:00Z",
  endTime: "2027-01-01T13:00:00Z",
  timezone: "UTC",
};
const community = "0197f3c2-5a1b-7c3d-8e4f-0123456789ab";
const picture = { picture: "iVBORw0KGgo=" };
const examples = {
  create_scheduled_event: scheduled,
  replace_scheduled_event: { ...scheduled, tickets: [], invitees: [] },
  update_scheduled_event: { maxAttendees: 3 },
  update_event: { title: "New title" },
  choose_event_thumbnail: { thumbnailId: "choice" },
  upload_event_thumbnail: picture,
  set_scheduled_event_cover: picture,
  create_short_link: { type: "communityProfile", communityId: community },
  live_update_room: { title: "New title" },
  live_ai_update_moderation_settings: {
    guidelines: [
      {
        rawGuideline: "No spoilers",
        processedGuideline: "Remove messages with spoilers",
        defaultAction: "ACTION_DELETE",
      },
    ],
  },
  live_ai_draft_moderation_settings: {
    source: { type: "custom", text: "No spoilers" },
  },
  live_ai_generate_widget: {
    widget: { type: "fact_check", source: { type: "custom", text: "A claim" } },
  },
  live_ai_generate_guest_speech: { source: { type: "custom", text: "Hello" } },
  live_bring_synthetic_guest: { appearance: { type: "voice" } },
  live_ai_update_widget_settings: { changes: [{ feature: "poll" }] },
  live_set_anonymous_viewing: { enabled: true },
  live_upload_chat_attachment: {
    filename: "a.txt",
    contentType: "text/plain",
    contentBase64: "YQ==",
  },
  live_send_chat: { text: "Hello" },
  live_edit_message: { text: "Hello again" },
  live_feature_message: { durationSeconds: 20 },
  live_pin_message: {},
  live_invite_members: { mode: "all" },
  live_set_open_stage: { enabled: false },
  live_change_role: { role: "host" },
  live_publish_room: { autoRecord: true },
  live_update_qna_question: { approved: true },
  live_update_qna_stage: { phase: "voting" },
  live_start_recording: {},
  live_set_recording_visibility: { recordingVisibility: "all_members" },
  live_activate_showcase_item: { discountId: "7" },
  live_publish_widget: {
    widget: { type: "poll", question: "Who wins?", options: ["Us", "Them"] },
  },
  live_set_widget_expiry: { durationSeconds: 60 },
  live_reopen_poll: {},
};
const queries = { live_search_chat: { query: "goal" } };
test("every approved operation maps to one upstream request with the documented verb and body", async (t) => {
  const requests = [];
  let approved;
  const server = createServer(
    { access: "full", apiKey: "example" },
    {
      fetch: async (url, init) => {
        requests.push(new Request(url, init));
        const { path, method } = approved;
        const responses = spec.paths[path][method.toLowerCase()].responses;
        if (responses["204"]) return new Response(null, { status: 204 });
        if (responses["200"]?.content["text/vtt"])
          return new Response("WEBVTT");
        if (responses["200"]?.content["image/jpeg"])
          return new Response(new Uint8Array([255, 216, 255]));
        return Response.json({});
      },
    },
  );
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "contract", version: "1" });
  await server.connect(remote);
  await client.connect(local);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const values = {
    community_id: community,
    event_id: "sample",
    scheduled_event_id: "planned",
    thumbnail_id: "image",
    room_id: "room",
    message_id: "message",
    user_id: "22222222-2222-4222-8222-222222222222",
    widget_id: "widget",
    output_id: "4",
    promotion_id: "5",
    guest_id: "alice",
  };
  // Skip client-side output validation here. The fixture inspects the request boundary.
  for (const [name, operationPolicy] of Object.entries(policy)) {
    approved = operationPolicy;
    const { method, path, bodyField } = approved;
    const operation = spec.paths[path][method.toLowerCase()];
    const args = { ...examples[name], ...queries[name] };
    for (const parameter of operation.parameters ?? [])
      if (parameter.in === "path")
        args[parameter.name] = values[parameter.name];
    const response = await client.callTool({ name, arguments: args });
    assert.ok(!response.isError, name);
    assert.equal(requests.length, 1, name);
    const request = requests.pop();
    assert.equal(request.method, method, name);
    assert.equal(
      request.url,
      "https://api.tapin.io" +
        path.replace(/\{(\w+)\}/g, (_, key) => values[key]) +
        (queries[name] ? "?" + new URLSearchParams(queries[name]) : ""),
      name,
    );
    if (operation.requestBody?.content["application/json"])
      assert.deepEqual(
        await request.json(),
        bodyField ? examples[name][bodyField] : examples[name],
        name,
      );
    else if (operation.requestBody)
      assert.equal(
        (await request.formData()).get("picture").type,
        "image/png",
        name,
      );
    else assert.equal(request.body, null, name);
  }
});
