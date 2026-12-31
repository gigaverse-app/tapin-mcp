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
  modified.paths["/v1/unapproved"] = structuredClone(modified.paths[path]);
  const result = generate();
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(
    readFileSync(join(cwd, "src/generated.ts"), "utf8"),
    /unapproved/,
  );
  modified.paths[path].get.parameters[0].schema = {
    type: "array",
    items: { type: "string" },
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
};
test("every approved operation maps to one upstream request with the documented verb and body", async (t) => {
  const requests = [];
  const server = createServer(
    { access: "full", apiKey: "example" },
    {
      fetch: async (url, init) => {
        requests.push(new Request(url, init));
        const path = url.pathname
          .replace(`/${community}/`, "/{community_id}/")
          .replace("/sample", "/{event_id}")
          .replace("/planned", "/{scheduled_event_id}")
          .replace("/image", "/{thumbnail_id}");
        const responses = spec.paths[path][init.method.toLowerCase()].responses;
        if (responses["204"]) return new Response(null, { status: 204 });
        if (path.endsWith("/transcript")) return new Response("WEBVTT");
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
  };
  // Skip client-side output validation here. The fixture inspects the request boundary.
  for (const [name, { method, path }] of Object.entries(policy)) {
    const operation = spec.paths[path][method.toLowerCase()];
    const args = { ...examples[name] };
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
        path.replace(/\{(\w+)\}/g, (_, key) => values[key]),
      name,
    );
    if (operation.requestBody?.content["application/json"])
      assert.deepEqual(await request.json(), examples[name], name);
    else if (operation.requestBody)
      assert.equal(
        (await request.formData()).get("picture").type,
        "image/png",
        name,
      );
    else assert.equal(request.body, null, name);
  }
});
