import test from "node:test";
import assert from "node:assert/strict";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createServer } from "../dist/index.js";

const room = {
  community_id: "0197f3c2-5a1b-7c3d-8e4f-0123456789ab",
  room_id: "room",
};
async function connect(t, respond = () => Response.json({ items: [] })) {
  const calls = [];
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const server = createServer(
    { access: "full", apiKey: "fake-key" },
    {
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
  assert.equal(ai.length, 6);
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
