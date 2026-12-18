import test from "node:test";
import assert from "node:assert/strict";
import { createHash, publicEncrypt } from "node:crypto";
import { browserLogin } from "../dist/login.js";

test("only the chosen browser origin can deliver a single encrypted grant to its login session", async () => {
  const origin = "https://dev.tapin.io";
  let saved;
  await browserLogin(
    "dev",
    async (code) => {
      saved = code;
    },
    async (address) => {
      const url = new URL(address);
      assert.equal(url.origin, origin);
      assert.equal(url.pathname, "/mcp/connect");
      const endpoint =
        "http://127.0.0.1:" + url.searchParams.get("port") + "/tapin";
      const send = (data, source = origin) =>
        fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: source },
          body: JSON.stringify(data),
        });
      assert.equal((await send({}, "https://tapin.io")).status, 403);
      const key = Buffer.from((await (await send({})).json()).key, "base64");
      assert.equal(
        createHash("sha256").update(key).digest("hex"),
        url.searchParams.get("session"),
      );
      assert.equal((await send({ sealed: "bad" })).status, 400);
      assert.equal(saved, undefined);
      const sealed = publicEncrypt(
        { key, format: "der", type: "spki", oaepHash: "sha256" },
        Buffer.from("read-only:fixture"),
      ).toString("base64");
      assert.equal((await send({ sealed })).status, 204);
    },
  );
  assert.equal(saved, "read-only:fixture");
});
