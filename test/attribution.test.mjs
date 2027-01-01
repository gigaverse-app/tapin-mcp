import assert from "node:assert/strict";
import test from "node:test";
import { attribute } from "../dist/attribution.js";

test("assistant labels identify messages without rewriting the author or the source", () => {
  const original = { text: "Hi", replyTo: "m" };
  assert.deepEqual(attribute("live_send_chat", original, "codex-cli"), {
    text: "[Codex] Hi",
    replyTo: "m",
  });
  assert.deepEqual(attribute("live_send_chat", original, "unknown"), original);
  assert.deepEqual(
    attribute("live_send_chat", { ...original, assistant: "Claude" }),
    { text: "[Claude] Hi", replyTo: "m" },
  );
  assert.equal(
    attribute("live_send_chat", { ...original, assistant: "Owner" }),
    undefined,
  );
  assert.equal(
    attribute("live_send_chat", { text: "/ban bob" }, "codex"),
    undefined,
  );
  assert.equal(original.text, "Hi");
  assert.deepEqual(
    attribute("live_edit_message", { text: "[Claude] Hi" }, "claude"),
    { text: "[Claude] Hi" },
  );
});

test("inferred and legacy explicit labels never change widget content", () => {
  for (const [type, key] of [
    ["poll", "question"],
    ["soundbite", "statement"],
    ["sports_stat", "takeaway"],
    ["sports_stat", "title"],
    ["showcase", "triggerMessage"],
  ]) {
    const widget = { type, [key]: "Launch?", id: "original" };
    assert.deepEqual(
      attribute("live_publish_widget", { widget, assistant: "Codex" }),
      { widget },
    );
    assert.deepEqual(attribute("live_publish_widget", { widget }, "Claude"), {
      widget,
    });
  }
});
