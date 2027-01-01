import assert from "node:assert/strict";
import test from "node:test";
import { problemHint } from "../dist/problems.js";

const SECRET_SAMPLES = [
  "Api-Key tapin_secret_1234567890",
  "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
  "X-Gigaverse-Service-Key=svc_secret_987",
  "rtmp://live.example/stream_key_secret",
];

function problemResponse(
  status,
  slug,
  detail = `internal ${SECRET_SAMPLES.join(" ")}`,
  contentType = "application/problem+json",
) {
  return new Response(
    JSON.stringify({
      type: `https://api.tapin.io/problems/${slug}`,
      title: "Problem",
      status,
      detail,
    }),
    { status, headers: { "content-type": contentType } },
  );
}

function assertRedacted(hint) {
  if (hint === undefined) return;
  assert.ok(
    hint.startsWith(" "),
    `hint must start with space: ${JSON.stringify(hint)}`,
  );
  for (const secret of SECRET_SAMPLES) {
    assert.ok(!hint.includes(secret), `leaked secret ${secret} in ${hint}`);
  }
  assert.ok(!hint.includes("internal"), `leaked server prose in ${hint}`);
}

test("bad checkpoints and full speech queues get safe, scoped recovery instructions", async () => {
  const wait = "live_wait_for_activity";
  const speak = "live_ai_generate_speech";
  const cursor = await problemHint(problemResponse(400, "invalid-request", "Invalid cursor"), wait);
  assert.match(cursor, /nextCursor.*without.*cursor/i);
  assert.match(await problemHint(problemResponse(503, "unavailable"), wait), /same cursor/);
  const full = "The AI voice still has 5 lines to say. Wait until it has said some of them";
  for (const response of [problemResponse(409, "conflict", full), problemResponse(409, "speech-queue-full")]) {
    const hint = await problemHint(response, speak);
    assertRedacted(hint);
    assert.match(hint, /queue.*full.*wait/i);
  }
  assert.equal(await problemHint(problemResponse(409, "conflict", full), "live_send_chat"), undefined);
  assert.equal(await problemHint(problemResponse(409, "conflict", full + SECRET_SAMPLES[0]), speak), undefined);
  assert.equal(await problemHint(problemResponse(400, "invalid-request"), wait), undefined);
});

test("distinguishes no-current-room between room discovery and room-scoped live tools", async () => {
  const discovery = await problemHint(
    problemResponse(404, "no-current-room"),
    "live_get_current_room",
  );
  assertRedacted(discovery);
  assert.match(discovery ?? "", /No live room is currently active/);

  const noTool = await problemHint(problemResponse(404, "no-current-room"));
  assertRedacted(noTool);
  assert.match(noTool ?? "", /No live room is currently active/);

  const roomScoped = await problemHint(
    problemResponse(404, "no-current-room"),
    "live_send_chat",
  );
  assertRedacted(roomScoped);
  assert.match(roomScoped ?? "", /no longer active.*ended/i);
  assert.match(roomScoped ?? "", /live_get_current_room/);
});

test("distinguishes room-ended, stale-room, room-closure-in-progress, and room-chat-unavailable", async () => {
  const ended404 = await problemHint(
    problemResponse(404, "room-ended"),
    "live_get_room",
  );
  assertRedacted(ended404);
  assert.match(ended404 ?? "", /live room has ended.*live_get_current_room/i);

  const ended409 = await problemHint(
    problemResponse(409, "room-ended"),
    "live_end_room",
  );
  assertRedacted(ended409);
  assert.equal(ended409, ended404);

  const stale = await problemHint(
    problemResponse(409, "stale-room"),
    "live_send_chat",
  );
  assertRedacted(stale);
  assert.match(stale ?? "", /no longer the live room.*live_get_current_room/);

  const closing = await problemHint(
    problemResponse(409, "room-closure-in-progress"),
    "live_end_room",
  );
  assertRedacted(closing);
  assert.match(closing ?? "", /already ending.*live_get_current_room/);

  const noChat = await problemHint(
    problemResponse(404, "room-chat-unavailable"),
    "live_get_chat",
  );
  assertRedacted(noChat);
  assert.match(noChat ?? "", /chat channel is not available/);
});

test("distinguishes insufficient permission problem types cleanly", async () => {
  const cases = [
    ["key-read-only", /read-only.*full access/],
    ["not-room-creator", /Insufficient permissions.*creator/],
    ["creator-not-live", /Insufficient permissions.*actively connected/],
    ["insufficient-role", /Insufficient permissions.*role/],
    ["forbidden", /Insufficient permissions.*community access/],
  ];

  for (const [slug, pattern] of cases) {
    const hint = await problemHint(
      problemResponse(403, slug),
      "live_get_current_room",
    );
    assertRedacted(hint);
    assert.match(hint ?? "", pattern, slug);
  }
});

test("says what to do next when an AI guest cannot come or speak", async () => {
  const cases = [
    [409, "guest-limit-reached", /live_remove_synthetic_guest/],
    [409, "guest-not-on-stage", /live_bring_synthetic_guest/],
    [409, "guest-plays-video", /by voice/],
    [409, "speech-queue-full", /live_stop_guest_speech/],
    [422, "validation-error", /tool's description/],
  ];
  for (const [status, slug, pattern] of cases) {
    const hint = await problemHint(problemResponse(status, slug));
    assert.match(hint, pattern, slug);
    assertRedacted(hint);
  }
});

test("identifies route absent when supported by evidence (explicit slug, Starlette sentinel, or non-problem 404)", async () => {
  const explicit = await problemHint(
    problemResponse(404, "route-not-found"),
    "live_get_current_room",
  );
  assertRedacted(explicit);
  assert.match(explicit ?? "", /route is not available.*deployed/i);

  const starletteUnmounted = await problemHint(
    problemResponse(404, "not-found", "Not Found"),
    "live_get_current_room",
  );
  assertRedacted(starletteUnmounted);
  assert.match(
    starletteUnmounted ?? "",
    /endpoint is not available.*deployed/i,
  );

  const htmlGateway = await problemHint(
    new Response(`<html>404 ${SECRET_SAMPLES[0]}</html>`, {
      status: 404,
      headers: { "content-type": "text/html; charset=utf-8" },
    }),
    "live_get_current_room",
  );
  assertRedacted(htmlGateway);
  assert.match(htmlGateway ?? "", /endpoint is not available.*deployed/i);

  const rawJsonNonProblem = await problemHint(
    new Response(JSON.stringify({ detail: `Not Found ${SECRET_SAMPLES[1]}` }), {
      status: 404,
      headers: { "content-type": "application/json" },
    }),
    "live_get_current_room",
  );
  assertRedacted(rawJsonNonProblem);
  assert.match(rawJsonNonProblem ?? "", /endpoint is not available.*deployed/i);

  const malformedJson404 = await problemHint(
    new Response(`{broken ${SECRET_SAMPLES[2]}`, {
      status: 404,
      headers: { "content-type": "application/json" },
    }),
    "live_get_current_room",
  );
  assertRedacted(malformedJson404);
  assert.match(malformedJson404 ?? "", /endpoint is not available.*deployed/i);
});

test("preserves non-disclosure and explains ambiguity for Developer API generic 404s", async () => {
  const currentRoom = await problemHint(
    problemResponse(404, "not-found", "Resource not available"),
    "live_get_current_room",
  );
  assertRedacted(currentRoom);
  assert.match(currentRoom ?? "", /does not exist or is not granted/);
  assert.match(currentRoom ?? "", /list_communities/);

  // Wrong-Host lowercase "Not found" must NOT be mistaken for Starlette's "Not Found".
  const wrongHost = await problemHint(
    problemResponse(404, "not-found", "Not found"),
    "live_get_current_room",
  );
  assertRedacted(wrongHost);
  assert.equal(wrongHost, currentRoom);

  const roomScoped = await problemHint(
    problemResponse(404, "not-found", "Resource not available"),
    "live_send_chat",
  );
  assertRedacted(roomScoped);
  assert.match(
    roomScoped ?? "",
    /does not exist, has ended, or is not accessible/,
  );
  assert.match(roomScoped ?? "", /live_get_current_room/);

  const nonLive = await problemHint(
    problemResponse(404, "not-found", "Resource not available"),
    "get_event",
  );
  assertRedacted(nonLive);
  assert.match(nonLive ?? "", /does not exist or is not accessible/);

  const communityInsights = await problemHint(
    problemResponse(404, "not-found", "Resource not available"),
    "live_list_suggested_discussion_topics",
  );
  assertRedacted(communityInsights);
  assert.equal(communityInsights, nonLive);

  const findMyRooms = await problemHint(
    problemResponse(404, "not-found", "Resource not available"),
    "live_find_my_rooms",
  );
  assertRedacted(findMyRooms);
  assert.equal(findMyRooms, nonLive);
});

test("preserves existing chat hints and falls back cleanly on other errors and untrusted inputs", async () => {
  assert.match(
    (await problemHint(problemResponse(400, "thread-replies-disabled"))) ?? "",
    /replyTo/,
  );
  assert.match(
    (await problemHint(problemResponse(400, "nested-thread-reply"))) ?? "",
    /top-level/,
  );
  assert.match(
    (await problemHint(problemResponse(400, "uploads-disabled"))) ?? "",
    /attachments/,
  );

  // Unknown slugs, prototype keys, untrusted origins, non-problem 403/429/5xx preserve bindings.ts fallbacks.
  assert.equal(
    await problemHint(problemResponse(409, "conflict"), "live_send_chat"),
    undefined,
  );
  assert.equal(
    await problemHint(problemResponse(400, "constructor"), "live_send_chat"),
    undefined,
  );
  assert.equal(
    await problemHint(problemResponse(400, "__proto__"), "live_send_chat"),
    undefined,
  );
  assert.equal(
    await problemHint(problemResponse(429, "rate-limited"), "list_communities"),
    undefined,
  );
  assert.equal(
    await problemHint(
      problemResponse(401, "unauthorized"),
      "live_get_current_room",
    ),
    undefined,
  );
  assert.equal(
    await problemHint(
      new Response("null", {
        status: 403,
        headers: { "content-type": "application/problem+json" },
      }),
      "live_send_chat",
    ),
    undefined,
  );
  assert.equal(
    await problemHint(
      new Response(
        JSON.stringify({
          type: "https://other.example/problems/stale-room",
          detail: SECRET_SAMPLES[0],
        }),
        {
          status: 409,
          headers: { "content-type": "application/problem+json" },
        },
      ),
      "live_send_chat",
    ),
    undefined,
  );
  assert.equal(
    await problemHint(
      new Response(`{broken ${SECRET_SAMPLES[1]}`, {
        status: 502,
        headers: { "content-type": "application/problem+json" },
      }),
      "live_send_chat",
    ),
    undefined,
  );
  assert.equal(
    await problemHint(
      new Response(`<p>${SECRET_SAMPLES[2]}</p>`, {
        status: 502,
        headers: { "content-type": "text/html" },
      }),
      "live_send_chat",
    ),
    undefined,
  );
  assert.equal(
    await problemHint(
      problemResponse(500, "no-current-room"),
      "live_get_current_room",
    ),
    undefined,
  );
  // Status/slug mismatch must not emit a misleading hint.
  assert.equal(
    await problemHint(
      problemResponse(400, "no-current-room"),
      "live_get_current_room",
    ),
    undefined,
  );
  assert.equal(
    await problemHint(
      problemResponse(400, "not-room-creator"),
      "live_send_chat",
    ),
    undefined,
  );
  // Adversarial toolName must never be echoed either.
  const oddTool = await problemHint(
    problemResponse(404, "no-current-room"),
    `live_${SECRET_SAMPLES[0]}`,
  );
  assertRedacted(oddTool);
});
