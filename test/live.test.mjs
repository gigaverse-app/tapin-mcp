import test from "node:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createServer } from "../dist/index.js";

const room = {
  community_id: "0197f3c2-5a1b-7c3d-8e4f-0123456789ab",
  room_id: "room",
};
async function connect(
  t,
  respond = () => Response.json({ items: [] }),
  options = {},
) {
  const calls = [];
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const server = createServer(
    { access: "full", apiKey: "fake-key" },
    {
      ...options,
      fetch: async (url, init) => {
        calls.push(new Request(url, init));
        return respond();
      },
    },
  );
  const client = new Client({ name: "test", version: "1" });
  await server.connect(remote);
  await client.connect(local);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const { tools } = await client.listTools();
  return {
    calls,
    tools: tools.filter(({ name }) => name.startsWith("live_")),
    call: (name, args) => client.callTool({ name, arguments: args }),
  };
}

test("descriptions only name tools the assistant can call", async (t) => {
  const { tools } = await connect(t);
  const names = new Set(tools.map((tool) => tool.name));
  const operations = [...names].map((name) => name.slice("live_".length));
  for (const tool of tools) {
    const text = JSON.stringify(tool);
    for (const operation of operations)
      assert.ok(!text.includes("`" + operation + "`"), tool.name);
    for (const [, name] of text.matchAll(/`(live_[a-z_]+)`/g))
      assert.ok(names.has(name), tool.name + " names " + name);
  }
});

test("descriptions of AI tools say whether AI runs now", async (t) => {
  const { tools } = await connect(t);
  const ai = tools.filter((tool) => tool.name.startsWith("live_ai_"));
  assert.equal(ai.length, 7);
  for (const { name, description } of ai)
    assert.match(
      description,
      /^(Runs AI now|Changes what AI does later|Reads AI settings)/,
      name,
    );
});

test("a list filter becomes one query value per item", async (t) => {
  const { call, calls } = await connect(t);
  await call("live_list_widgets", {
    ...room,
    widgetTypes: ["poll", "showcase"],
    includeHistory: false,
  });
  assert.equal(
    calls[0].url,
    `https://api.tapin.io/v1/communities/${room.community_id}/live/room/widgets?includeHistory=false&widgetTypes=poll&widgetTypes=showcase`,
  );
  assert.equal(
    (await call("live_list_widgets", { ...room, widgetTypes: ["unknown"] }))
      .isError,
    true,
  );
  assert.equal(calls.length, 1);
});

test("a card of the wrong shape never reaches the API", async (t) => {
  const { call, calls } = await connect(t);
  const poll = { type: "poll", question: "Who wins?", options: ["Us", "Them"] };
  for (const [name, args, problem] of [
    ["live_publish_widget", {}, /widget/],
    // The error is about the poll, not about the other kinds of card.
    [
      "live_publish_widget",
      { widget: { ...poll, options: ["Us"] } },
      /options/,
    ],
    ["live_publish_widget", { widget: { ...poll, statement: "x" } }, /widget/],
    [
      "live_publish_widget",
      { widget: { ...poll, type: "fact_check" } },
      /type/,
    ],
    ["live_publish_widget", poll, /widget/],
    ["live_ai_generate_widget", { widget: { type: "poll" } }, /source/],
    [
      "live_ai_generate_widget",
      { widget: { type: "poll", source: { type: "custom", text: "x" } } },
      /source/,
    ],
  ]) {
    const result = await call(name, { ...room, ...args });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, problem);
  }
  assert.equal(calls.length, 0);
});

test("a known problem gives the next step and never repeats server text", async (t) => {
  let problem;
  const { call } = await connect(
    t,
    () =>
      new Response(problem.body, {
        status: problem.status,
        headers: { "content-type": problem.type ?? "application/problem+json" },
      }),
  );
  const body = (slug) =>
    JSON.stringify({
      type: "https://api.tapin.io/problems/" + slug,
      detail: "private",
    });
  for (const [status, text, expected, type] of [
    [409, body("stale-room"), /409.*live_get_current_room/],
    [403, body("key-read-only"), /403.*full access/],
    [400, body("thread-replies-disabled"), /400.*replyTo/],
    [400, body("nested-thread-reply"), /400.*top-level/],
    [400, body("uploads-disabled"), /400.*attachments/],
    [409, body("conflict"), /HTTP 409\.$/],
    [400, body("constructor"), /HTTP 400\.$/],
    [403, "null", /403.*community access/],
    [502, "{private", /HTTP 502\.$/],
    [502, "<p>private</p>", /HTTP 502\.$/, "text/html"],
  ]) {
    problem = { status, body: text, type };
    const result = await call("live_send_chat", { ...room, text: "Hi" });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, expected);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
});

test("chat defaults to short results and full is a connector-only option", async (t) => {
  const message = {
    messageId: "m1",
    createdAt: "2026-12-31T18:00:00Z",
    text: "Should we go for it?",
    author: {
      name: "Alex",
      image: "https://cdn.example.com/" + "p".repeat(600),
    },
    attachments: [{ type: "image", imageUrl: "https://cdn.example.com/gif" }],
    pinnedAt: null,
    reactionCounts: {},
    replyCount: 0,
  };
  const page = { items: [message], nextCursor: "more" };
  let body = page;
  const { tools, calls, call } = await connect(t, () => Response.json(body));
  const chat = tools.find((tool) => tool.name === "live_get_chat");
  assert.equal(chat.inputSchema.properties.full?.type, "boolean");
  const short = await call("live_get_chat", room);
  assert.deepEqual(JSON.parse(short.content[0].text), short.structuredContent);
  assert.equal(short.structuredContent.nextCursor, "more");
  assert.equal(short.structuredContent.items[0].messageId, "m1");
  assert.equal(short.structuredContent.items[0].text, message.text);
  assert.doesNotMatch(JSON.stringify(short), /cdn\.example|pinnedAt/);
  assert.deepEqual(
    (await call("live_get_chat", { ...room, full: true })).structuredContent,
    page,
  );
  assert.equal(calls[0].url, calls[1].url);
  body = message;
  const write = { ...room, text: message.text };
  const receipt = await call("live_send_chat", write);
  assert.equal(receipt.structuredContent.messageId, "m1");
  assert.doesNotMatch(JSON.stringify(receipt), /cdn\.example|Should we/);
  assert.deepEqual(
    (await call("live_send_chat", { ...write, full: true })).structuredContent,
    message,
  );
  assert.deepEqual(await calls[3].json(), { text: message.text });
  assert.equal(
    (await call("live_send_chat", { ...write, full: "true" })).isError,
    true,
  );
  assert.equal(
    (await call("live_get_room", { ...room, full: true })).isError,
    true,
  );
  assert.equal(calls.length, 4);
});

test("room discovery and a filtered resume use the generated read endpoints", async (t) => {
  const { call, calls } = await connect(t);
  await call("live_find_my_rooms", {});
  assert.equal(calls[0].headers.get("Prefer"), null);
  assert.equal(new URL(calls[0].url).pathname, "/v1/live/rooms");
  const args = {
    ...room,
    cursor: "a+b=",
    events: ["chat", "transcript"],
    hostOnly: true,
    skipScreenShare: true,
    timeoutSeconds: 25,
  };
  await call("live_wait_for_activity", args);
  assert.equal(calls[1].headers.get("Prefer"), "short-cursor");
  const url = new URL(calls[1].url);
  assert.equal(
    url.pathname,
    "/v1/communities/" + room.community_id + "/live/room/activity",
  );
  assert.deepEqual(url.searchParams.getAll("events"), args.events);
  for (const key of ["cursor", "hostOnly", "skipScreenShare", "timeoutSeconds"])
    assert.equal(url.searchParams.get(key), String(args[key]));
  assert.equal(
    (await call("live_wait_for_activity", { ...args, timeoutSeconds: 26 }))
      .isError,
    true,
  );
  assert.equal(calls.length, 2);
});

test("assistant display label stays out of the API fields", async (t) => {
  const { call, calls, tools } = await connect(t, () =>
    Response.json({ messageId: "msg" }),
  );
  await call("live_send_chat", {
    ...room,
    assistant: "Codex",
    text: "Drum roll!",
  });
  assert.deepEqual(await calls[0].json(), { text: "[Codex] Drum roll!" });
  assert.equal(
    tools.find((t) => t.name === "live_publish_widget").inputSchema.properties
      .assistant,
    undefined,
  );
});

test("local GIF upload requires an explicit directory and never transmits the file path", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tapin-gif-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filePath = join(directory, "party.gif");
  const bytes = Buffer.from(
    "47494638396101000100800000000000ffffff2c00000000010001000002024401003b",
    "hex",
  );
  await writeFile(filePath, bytes);
  const hosted = await connect(t);
  const name = "live_upload_chat_attachment";
  assert.equal((await hosted.call(name, { ...room, filePath })).isError, true);
  assert.equal(hosted.calls.length, 0);
  const attachment = {
    type: "image",
    title: "party.gif",
    mimeType: "image/gif",
    sizeBytes: bytes.length,
    imageUrl: "https://us-east.stream-io-cdn.com/images/party.gif",
    assetUrl: "https://us-east.stream-io-cdn.com/images/party.gif",
  };
  const local = await connect(t, () => Response.json(attachment), {
    localFiles: true,
    attachmentDirectories: [directory],
  });
  const result = await local.call(name, { ...room, filePath });
  assert.ok(!result.isError, JSON.stringify(result.content));
  const payload = await local.calls[0].json();
  assert.equal(payload.contentType, "image/gif");
  assert.equal(payload.contentBase64, bytes.toString("base64"));
  assert.match(payload.filename, /\.gif$/);
  assert.ok(!JSON.stringify(payload).includes(directory));
  assert.ok(!("filePath" in payload));
  const sent = await local.call("live_send_chat", {
    ...room,
    attachments: [result.structuredContent],
  });
  assert.ok(!sent.isError, JSON.stringify(sent.content));
  assert.deepEqual((await local.calls[1].json()).attachments, [attachment]);
});

test("schema-aware clients accept compact chat receipts", async (t) => {
  const { tools, call } = await connect(
    t,
    () => Response.json({ messageId: "m1", text: "Hello" }),
    { includeOutputSchema: true },
  );
  assert.equal(
    tools.find((t) => t.name === "live_send_chat").outputSchema,
    undefined,
  );
  assert.equal(
    tools.find((t) => t.name === "live_upload_chat_attachment").annotations
      .openWorldHint,
    true,
  );
  const result = await call("live_send_chat", { ...room, text: "Hello" });
  assert.deepEqual(result.structuredContent, { messageId: "m1" });
});

test("the stage picture is an image that says when it was taken", async (t) => {
  const jpeg = Buffer.from([255, 216, 255, 224]);
  const taken = "Thu, 31 Dec 2026 18:12:21 GMT";
  const { call, calls } = await connect(
    t,
    () => new Response(jpeg, { headers: { "Last-Modified": taken } }),
  );
  const result = await call("live_get_stage_picture", room);
  assert.deepEqual(result.content, [
    { type: "image", data: jpeg.toString("base64"), mimeType: "image/jpeg" },
    { type: "text", text: `Taken at ${taken}.` },
  ]);
  // Some clients drop the image when a result also has structured content.
  assert.equal(result.structuredContent, undefined);
  assert.equal(calls[0].headers.get("accept"), "image/jpeg");
});
