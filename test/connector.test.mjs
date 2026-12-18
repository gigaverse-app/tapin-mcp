import test from "node:test";
import assert from "node:assert/strict";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createServer } from "../dist/index.js";
import { parseCode, resolveAccess, readPat } from "../dist/credentials.js";

const event = { community_handle: "team", event_id: "123" };
const schedule = {
  title: "Event",
  startTime: "2027-01-01T12:00:00Z",
  endTime: "2027-01-01T13:00:00Z",
  timezone: "UTC",
};
async function connect(
  t,
  access = "full",
  respond = () => Response.json({ items: [] }),
) {
  const calls = [];
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const server = createServer(
    { access, apiKey: "fake-key" },
    {
      fetch: async (url, init) => {
        calls.push(new Request(url, init));
        assert.equal(init.redirect, "error");
        return respond(calls.at(-1));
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
  return {
    calls,
    client,
    call: (name, args = {}) => client.callTool({ name, arguments: args }),
  };
}
test("read-only grants hide and deny writes even if the client cached a full catalog", async (t) => {
  const { client, call, calls } = await connect(t, "read-only");
  const { tools } = await client.listTools();
  assert.equal(tools.length, 17);
  assert.ok(tools.every((tool) => tool.annotations.readOnlyHint));
  assert.equal((await call("delete_event", event)).isError, true);
  assert.equal(calls.length, 0);
});
test("full catalog, encoded cursor, safe path and request headers", async (t) => {
  const { client, call, calls } = await connect(t);
  const { tools } = await client.listTools();
  assert.equal(tools.length, 30);
  assert.equal(
    tools.find((x) => x.name === "delete_event").annotations.destructiveHint,
    true,
  );
  assert.deepEqual(
    (
      await call("list_events", {
        community_handle: "my team",
        cursor: "a+b&=?",
        limit: 1,
      })
    ).structuredContent,
    { items: [] },
  );
  assert.equal(
    calls[0].url,
    "https://api.tapin.io/v1/communities/my%20team/events?cursor=a%2Bb%26%3D%3F&limit=1",
  );
  assert.equal(calls[0].headers.get("authorization"), "Api-Key fake-key");
  for (const args of [
    { limit: 101 },
    { limit: 0 },
    { authorization: "replace" },
  ])
    assert.equal((await call("list_communities", args)).isError, true);
  for (const id of ["..", "a/b", ""])
    assert.equal(
      (await call("delete_event", { ...event, event_id: id })).isError,
      true,
    );
  assert.equal(calls.length, 1);
});
test("JSON preserves explicit null, omits absent PATCH fields and separates request headers", async (t) => {
  const { call, calls } = await connect(t);
  await call("update_event", { ...event, description: null });
  assert.equal(calls[0].method, "PATCH");
  assert.deepEqual(await calls[0].json(), { description: null });
  await call("create_scheduled_event", {
    ...schedule,
    community_handle: "team",
    "Idempotency-Key": "key",
  });
  assert.equal(calls[1].headers.get("idempotency-key"), "key");
  assert.deepEqual(await calls[1].json(), schedule);
  await call("create_short_link", {
    communityHandle: "team",
    type: "communityProfile",
  });
  assert.deepEqual(await calls[2].json(), {
    communityHandle: "team",
    type: "communityProfile",
  });
  assert.equal(
    (
      await call("create_short_link", {
        communityHandle: "team",
        type: "communityEvent",
      })
    ).isError,
    true,
  );
  assert.equal(
    (
      await call("create_scheduled_event", {
        ...schedule,
        community_handle: "team",
        "Idempotency-Key": "bad\r\nkey",
      })
    ).isError,
    true,
  );
  assert.equal(
    (await call("update_scheduled_event", { ...event, maxAttendees: 2001 }))
      .isError,
    true,
  );
  assert.equal(calls.length, 3);
});
test("multipart uploads only accept inline image data", async (t) => {
  const { call, calls } = await connect(t);
  for (const [name, picture, type] of [
    ["upload_event_thumbnail", "/9j/", "image/jpeg"],
    ["set_scheduled_event_cover", "iVBORw0KGgo=", "image/png"],
  ]) {
    await call(name, { ...event, picture });
    const file = (await calls.at(-1).formData()).get("picture");
    assert.equal(file.type, type);
    assert.equal(
      Buffer.from(await file.arrayBuffer()).toString("base64"),
      picture,
    );
  }
  for (const picture of [
    "https://example.org/",
    "/etc/passwd",
    "YWJj",
    "/9j/!!!",
  ])
    assert.equal(
      (await call("upload_event_thumbnail", { ...event, picture })).isError,
      true,
    );
  assert.equal(calls.length, 2);
});
test("handles VTT, empty deletes and redacted rate limits without replaying", async (t) => {
  const responses = [
    new Response("WEBVTT\n"),
    new Response(null, { status: 204 }),
    new Response("private", { status: 429, headers: { "retry-after": "12" } }),
  ];
  const { call, calls } = await connect(t, "full", () => responses.shift());
  assert.equal(
    (await call("get_event_transcript", event)).content[0].text,
    "WEBVTT\n",
  );
  assert.ok(!(await call("delete_event", event)).isError);
  const error = await call("list_communities");
  assert.equal(error.isError, true);
  assert.match(error.content[0].text, /429.*12/);
  assert.doesNotMatch(JSON.stringify(error), /private|fake-key/);
  assert.equal(calls.length, 3);
});
test("credentials cannot be broadened or silently replaced", async () => {
  assert.deepEqual(parseCode("full:secret"), {
    access: "full",
    apiKey: "secret",
  });
  assert.throws(() => parseCode("full:bad key"));
  assert.throws(() => resolveAccess("read-only", "full"));
  assert.equal(resolveAccess("full", "read-only"), "read-only");
  await assert.rejects(
    readPat({
      TAPIN_API_KEY: "",
      TAPIN_API_KEY_FILE: "unused",
    }),
    /empty/,
  );
});
