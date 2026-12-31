import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createServer } from "../dist/index.js";
import { parseCode, resolveAccess, readPat } from "../dist/credentials.js";

const community = "0197f3c2-5a1b-7c3d-8e4f-0123456789ab";
const event = { community_id: community, event_id: "123" };
const scheduledEvent = { community_id: community, scheduled_event_id: "123" };
const uploadTargets = {
  upload_event_thumbnail: event,
  set_scheduled_event_cover: scheduledEvent,
};
const uploads = Object.keys(uploadTargets);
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
  options = {},
) {
  const calls = [];
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const server = createServer(
    { access, apiKey: "fake-key" },
    {
      ...options,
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
  assert.equal(tools.length, 40);
  assert.ok(tools.every((tool) => tool.annotations.readOnlyHint));
  assert.equal((await call("delete_event", event)).isError, true);
  assert.equal(
    (
      await call("live_invite_to_stage", {
        community_id: community,
        room_id: "uid_1",
        user_id: "22222222-2222-4222-8222-222222222222",
      })
    ).isError,
    true,
  );
  assert.equal(calls.length, 0);
});
test("live discovery uses the permanent community ID even when the handle changes", async (t) => {
  const { call, calls } = await connect(t, "full", () =>
    Response.json({
      roomId: "room",
      community: { id: community, handle: "new_name" },
      readOnly: false,
    }),
  );
  const lookup = "live_get_current_room";
  for (const args of [
    { community_handle: "old_name" },
    { community_id: "old_name" },
  ])
    assert.equal((await call(lookup, args)).isError, true);
  assert.equal(calls.length, 0);
  const result = await call(lookup, { community_id: community });
  assert.equal(result.structuredContent.roomId, "room");
  assert.equal(
    calls[0].url,
    `https://api.tapin.io/v1/communities/${community}/live`,
  );
});
test("full catalog, encoded cursor, safe path and request headers", async (t) => {
  const { client, call, calls } = await connect(t);
  const { tools } = await client.listTools();
  assert.equal(tools.length, 101);
  assert.equal(
    tools.find((x) => x.name === "delete_event").annotations.destructiveHint,
    true,
  );
  assert.deepEqual(
    (
      await call("list_events", {
        community_id: community,
        cursor: "a+b&=?",
        limit: 1,
      })
    ).structuredContent,
    { items: [] },
  );
  assert.equal(
    calls[0].url,
    `https://api.tapin.io/v1/communities/${community}/events?cursor=a%2Bb%26%3D%3F&limit=1`,
  );
  assert.equal(calls[0].headers.get("authorization"), "Api-Key fake-key");
  for (const args of [
    { limit: 101 },
    { limit: 0 },
    { authorization: "replace" },
  ])
    assert.equal((await call("list_communities", args)).isError, true);
  for (const id of ["..", "a/b", "", "a b?"])
    assert.equal(
      (await call("delete_event", { ...event, event_id: id })).isError,
      true,
    );
  assert.equal(calls.length, 1);
  await call("live_get_thread_replies", {
    community_id: community,
    room_id: "room",
    message_id: "chat:42",
  });
  assert.equal(
    calls[1].url,
    `https://api.tapin.io/v1/communities/${community}/live/room/chat/messages/chat%3A42/replies`,
  );
});
test("a community handle or a mismatched event ID never reaches the API", async (t) => {
  const { call, calls } = await connect(t);
  for (const [name, args] of [
    ["list_events", { community_id: "acme_football" }],
    ["list_events", { community_handle: "acme_football" }],
    ["get_scheduled_event", event],
    ["get_event", scheduledEvent],
    [
      "create_short_link",
      { type: "communityProfile", communityId: "acme_football" },
    ],
  ])
    assert.equal((await call(name, args)).isError, true, name);
  assert.equal(calls.length, 0);
});
test("JSON preserves explicit null, omits absent PATCH fields and separates request headers", async (t) => {
  const { call, calls } = await connect(t);
  await call("update_event", { ...event, description: null });
  assert.equal(calls[0].method, "PATCH");
  assert.deepEqual(await calls[0].json(), { description: null });
  await call("create_scheduled_event", {
    ...schedule,
    community_id: community,
    "Idempotency-Key": "key",
  });
  assert.equal(calls[1].headers.get("idempotency-key"), "key");
  assert.deepEqual(await calls[1].json(), schedule);
  await call("create_short_link", {
    communityId: community,
    type: "communityProfile",
  });
  assert.deepEqual(await calls[2].json(), {
    communityId: community,
    type: "communityProfile",
  });
  assert.equal(
    (
      await call("create_short_link", {
        communityId: community,
        type: "communityEvent",
      })
    ).isError,
    true,
  );
  assert.equal(
    (
      await call("create_scheduled_event", {
        ...schedule,
        community_id: community,
        "Idempotency-Key": "bad\r\nkey",
      })
    ).isError,
    true,
  );
  assert.equal(
    (
      await call("update_scheduled_event", {
        ...scheduledEvent,
        maxAttendees: 2001,
      })
    ).isError,
    true,
  );
  assert.equal(calls.length, 3);
});
test("scheduling sends a fresh idempotency key when the caller gives none", async (t) => {
  const { call, calls } = await connect(t);
  const args = { ...schedule, community_id: community };
  await call("create_scheduled_event", args);
  await call("create_scheduled_event", { ...args, "Idempotency-Key": null });
  const keys = calls.map((x) => x.headers.get("idempotency-key"));
  assert.match(keys[0] ?? "", /^[0-9a-f-]{36}$/);
  assert.match(keys[1] ?? "", /^[0-9a-f-]{36}$/);
  assert.notEqual(keys[0], keys[1]);
  await call("update_event", { ...event, title: "New" });
  assert.equal(calls[2].headers.has("idempotency-key"), false);
});
test("multipart uploads only accept inline image data", async (t) => {
  const { call, calls } = await connect(t);
  for (const [name, picture, type] of [
    ["upload_event_thumbnail", "/9j/", "image/jpeg"],
    ["set_scheduled_event_cover", "iVBORw0KGgo=", "image/png"],
  ]) {
    await call(name, { ...uploadTargets[name], picture });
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
test("a local connector uploads the image file at a path", async (t) => {
  const respond = (request) =>
    Response.json(
      request.url.endsWith("/thumbnails")
        ? { thumbnails: [], thumbnailUrl: "https://example.org/new.jpg" }
        : { id: 1, file: "https://example.org/new.png" },
    );
  const { client, call, calls } = await connect(t, "full", respond, {
    localFiles: true,
  });
  const dir = await mkdtemp(join(tmpdir(), "tapin images "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { tools } = await client.listTools();
  for (const [name, hex, type] of [
    [uploads[0], "ffd8ff00", "image/jpeg"],
    [uploads[1], "89504e470d0a1a0a00", "image/png"],
  ]) {
    const { properties, required } = tools.find(
      (tool) => tool.name === name,
    ).inputSchema;
    assert.ok(required.includes("picture_path"));
    assert.ok(!("picture" in properties) && !required.includes("picture"));
    // The content decides the type, whatever the file is called.
    const picture_path = join(dir, name + ".image");
    await writeFile(picture_path, Buffer.from(hex, "hex"));
    assert.ok(
      !(await call(name, { ...uploadTargets[name], picture_path })).isError,
    );
    const file = (await calls.at(-1).formData()).get("picture");
    assert.equal(file.type, type);
    assert.equal(Buffer.from(await file.arrayBuffer()).toString("hex"), hex);
  }
  assert.equal(calls.length, 2);
});
test("a local connector never sends a file that is not a small image", async (t) => {
  const { call, calls } = await connect(t, "full", undefined, {
    localFiles: true,
  });
  const dir = await mkdtemp(join(tmpdir(), "tapin-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const image = join(dir, "image.png"),
    secret = join(dir, "secret.png"),
    huge = join(dir, "huge.png");
  await writeFile(image, Buffer.from("89504e470d0a1a0a", "hex"));
  await writeFile(secret, "private-key");
  await writeFile(huge, Buffer.from("89504e470d0a1a0a", "hex"));
  await truncate(huge, 10 * 1024 * 1024 + 1);
  for (const picture_path of [
    secret,
    huge,
    dir,
    join(dir, "missing.png"),
    relative(process.cwd(), image),
    "\\\\127.0.0.1\\share\\image.png",
    "//127.0.0.1/share/image.png",
    "https://example.org/image.png",
    "",
    7,
    undefined,
  ]) {
    const result = await call(uploads[0], { ...event, picture_path });
    assert.equal(result.isError, true, String(picture_path));
    assert.match(result.content[0].text, /JPEG or PNG/);
    assert.doesNotMatch(JSON.stringify(result), /private-key/);
  }
  assert.equal(calls.length, 0);
});
test("a hosted connector never reads a file path", async (t) => {
  const { client, call, calls } = await connect(t);
  const { tools } = await client.listTools();
  for (const name of uploads) {
    const { properties } = tools.find((tool) => tool.name === name).inputSchema;
    assert.ok("picture" in properties && !("picture_path" in properties));
    assert.equal(
      (
        await call(name, {
          ...uploadTargets[name],
          picture_path: process.execPath,
        })
      ).isError,
      true,
    );
  }
  assert.equal(calls.length, 0);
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
