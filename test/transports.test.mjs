import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { generateKeyPair, SignJWT } from "jose";
import { createHandler } from "../dist/http.js";

test("CLI --help and --version print clear usage and package version", () => {
  const { version } = JSON.parse(readFileSync("package.json", "utf8"));
  const help = spawnSync(process.execPath, ["dist/cli.js", "--help"], {
    encoding: "utf8",
  });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Commands:/);
  assert.match(help.stdout, /login/);
  assert.match(help.stdout, /--access/);
  const ver = spawnSync(process.execPath, ["dist/cli.js", "--version"], {
    encoding: "utf8",
  });
  assert.equal(ver.status, 0);
  assert.equal(ver.stdout.trim(), "tapin-mcp " + version);
});

test("stdio launches with the current runtime and no keyring or network", async (t) => {
  for (const [flags, count] of [
    [[], 43],
    [["--access", "full"], 108],
  ]) {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["dist/cli.js", "--pat", ...flags],
      env: { TAPIN_API_KEY: "fixture" },
    });
    const client = new Client({ name: "stdio-test", version: "1" });
    t.after(() => client.close());
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.equal(tools.length, count);
    assert.ok(tools.some((tool) => tool.name === "live_get_controller"));
    assert.ok(!tools.some((tool) => tool.name === "live_unmute_participant"));
    assert.ok(!tools.some((tool) => tool.name === "live_enable_practice_mode"));
    if (count === 108) {
      assert.ok(
        tools.find((tool) => tool.name === "upload_event_thumbnail").inputSchema
          .properties.picture_path,
      );
      assert.ok(tools.some((tool) => tool.name === "live_invite_to_stage"));
    } else {
      assert.ok(!tools.some((tool) => tool.name === "live_invite_to_stage"));
    }
  }
});

const issuer = "https://issuer.example",
  resource = "https://mcp.example/mcp";
const { privateKey, publicKey } = await generateKeyPair("ES256");
async function token(overrides = {}) {
  return new SignJWT({
    iss: issuer,
    sub: "owner",
    client_id: "app",
    grant_id: "grant",
    scope: "tapin:read tapin:write",
    aud: resource,
    exp: Math.floor(Date.now() / 1000) + 120,
    ...overrides,
  })
    .setProtectedHeader({ alg: "ES256", typ: "at+jwt" })
    .sign(privateKey);
}
function post(bearer, method = "tools/list", params = {}, headers = {}) {
  return new Request(resource, {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      "MCP-Protocol-Version": "2025-11-25",
      ...(bearer ? { Authorization: "Bearer " + bearer } : {}),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}
const config = { resource, issuer, jwks: async () => publicKey };
test("HTTP advertises metadata, rejects foreign origins and validates tokens before lookup", async () => {
  let lookups = 0;
  const handle = createHandler({
    ...config,
    lookup: async () => {
      lookups++;
      return null;
    },
  });
  const response = await handle(post());
  assert.equal(response.status, 401);
  const metadata = response.headers.get("www-authenticate").split('"')[1];
  assert.deepEqual(
    (await (await handle(new Request(metadata))).json()).authorization_servers,
    [issuer],
  );
  assert.equal(
    (
      await handle(
        post(
          await token(),
          "tools/list",
          {},
          { Origin: "https://evil.example" },
        ),
      )
    ).status,
    403,
  );
  for (const claims of [
    { aud: "elsewhere" },
    { iss: "another" },
    { exp: 1 },
    { grant_id: "" },
  ]) {
    assert.equal((await handle(post(await token(claims)))).status, 401);
  }
  assert.equal(lookups, 0);
});
test("HTTP checks each grant, caps scopes and never forwards the bearer", async () => {
  const calls = [];
  let access = "full";
  const handle = createHandler({
    ...config,
    lookup: async (identity) => {
      assert.deepEqual(identity, {
        subject: "owner",
        clientId: "app",
        grantId: "grant",
      });
      return access ? { access, apiKey: "upstream" } : null;
    },
    fetch: async (url, init) => {
      calls.push(init.headers.get("authorization"));
      return Response.json({ items: [] });
    },
  });
  const full = await token(),
    read = await token({ scope: "tapin:read" });
  async function rpc(...args) {
    const response = await handle(post(...args));
    assert.equal(response.status, 200);
    const text = await response.text();
    return JSON.parse(
      text.startsWith("event:") ? text.split("data: ")[1] : text,
    ).result;
  }
  assert.equal((await rpc(full)).tools.length, 108);
  assert.equal((await rpc(read)).tools.length, 43);
  assert.deepEqual(
    (await rpc(full, "tools/call", { name: "list_communities", arguments: {} }))
      .structuredContent,
    { items: [] },
  );
  access = "read-only";
  assert.equal(
    (
      await rpc(full, "tools/call", {
        name: "delete_event",
        arguments: { community_handle: "a", event_id: "1" },
      })
    ).isError,
    true,
  );
  assert.deepEqual(calls, ["Api-Key upstream"]);
  access = null;
  assert.equal((await handle(post(full))).status, 401);
});
test("current SDK connects to Streamable HTTP with isolated users", async (t) => {
  const upstream = [];
  const handle = createHandler({
    ...config,
    lookup: async ({ subject }) => ({
      access: subject === "owner" ? "full" : "read-only",
      apiKey: "key-" + subject,
    }),
    fetch: async (_, init) => {
      upstream.push(init.headers.get("authorization"));
      return Response.json({ items: [] });
    },
  });
  await Promise.all(
    ["owner", "other"].map(async (sub) => {
      const bearer = await token({ sub });
      const transport = new StreamableHTTPClientTransport(new URL(resource), {
        requestInit: { headers: { authorization: "Bearer " + bearer } },
        fetch: (url, init) => handle(new Request(url, init)),
      });
      const client = new Client({ name: "http-test", version: "1" });
      t.after(() => client.close());
      await client.connect(transport);
      assert.equal(
        (await client.listTools()).tools.length,
        sub === "owner" ? 108 : 43,
      );
      await client.callTool({ name: "list_communities", arguments: {} });
    }),
  );
  assert.deepEqual(upstream.sort(), ["Api-Key key-other", "Api-Key key-owner"]);
});
