import test from "node:test";
import assert from "node:assert/strict";
import {
  Client,
  InMemoryTransport,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { generateKeyPair, SignJWT } from "jose";
import {
  controllerOperations,
  createServer,
} from "../dist/index.js";
import { createHandler } from "../dist/http.js";

const roomId = "uid_live_42";
const hostUserId = "11111111-1111-4111-8111-11111111111a";
const viewerUserId = "c75d1ee3-79d5-47c4-b647-479c772fcfd5";
const inviteeUserId = "33333333-3333-4333-8333-33333333333c";
const baseState = {
  roomId,
  communityHandle: "acme",
  readOnly: false,
  capabilities: [
    "list_participants",
    "invite_to_stage",
    "remove_from_stage",
    "get_chat",
    "heart_message",
    "feature_message",
    "list_widgets",
    "generate_poll",
    "pin_widget",
    "dismiss_widget",
  ],
  participants: [
    {
      userId: hostUserId,
      username: "creator",
      displayName: "Creator",
      avatarUrl: "",
      role: "host",
      communityRole: "owner",
      label: "Host",
      customRoleLabel: "",
      onStage: true,
      isMuted: false,
      stageInvited: false,
      stageRequested: false,
      chatMuted: false,
      isCreator: true,
      isSelf: true,
      joinedAt: 1798390000,
    },
    {
      userId: viewerUserId,
      username: "audience_user",
      displayName: "Audience User",
      avatarUrl: "",
      role: "viewer",
      communityRole: "member",
      label: "",
      customRoleLabel: "",
      onStage: false,
      isMuted: false,
      stageInvited: false,
      stageRequested: false,
      chatMuted: false,
      isCreator: false,
      isSelf: false,
      joinedAt: 1798390010,
    },
    {
      userId: null,
      username: "guest_viewer",
      displayName: "Guest Viewer",
      avatarUrl: null,
      role: "viewer",
      communityRole: null,
      label: "",
      customRoleLabel: "",
      onStage: false,
      isMuted: false,
      stageInvited: false,
      stageRequested: false,
      chatMuted: false,
      isCreator: false,
      isSelf: false,
      joinedAt: 1798390020,
    },
  ],
  title: "Friday Live",
  description: "Weekly live broadcast",
  roomMode: "live",
  openStageMode: false,
  anonymousViewing: false,
  inviteAudienceMode: "invite_all",
  isRecording: false,
  recordingVisibility: "all_members",
  rtmpActive: false,
  keepAliveOnHostLeave: false,
  startedAt: "2026-12-27T18:00:00Z",
  publishedAt: "2026-12-27T18:00:05Z",
};

async function connect(t, { access = "full", respond, options = {} } = {}) {
  const calls = [];
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const server = createServer(
    { access, apiKey: "fake-key" },
    {
      ...options,
      fetch:
        options.fetch ??
        (async (url, init) => {
          assert.ok(
            init.headers instanceof Headers,
            "fetch init.headers must be a Headers instance",
          );
          assert.equal(init.redirect, "error");
          const req = new Request(url, init);
          calls.push(req.clone());
          return respond ? respond(req) : Response.json(baseState);
        }),
    },
  );
  const client = new Client({ name: "controller-test", version: "1" });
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

function nestDeep(depth, leaf) {
  let current = leaf;
  for (let i = 0; i < depth; i++) current = { level: i, child: current };
  return current;
}

test("shared creator live workflow works end-to-end via real MCP calls with exact roomId", async (t) => {
  const { call, calls } = await connect(t, {
    respond: async (req) => {
      if (req.method === "GET") return Response.json(baseState);
      const body = await req.json();
      return Response.json({
        roomId: body.roomId,
        communityHandle: "acme",
        operation: body.operation,
        result: { echoed: body.arguments },
      });
    },
  });

  // 1. Discover exact roomId, capabilities, flat room fields and participant fields
  const stateResult = await call("live_get_controller", {
    community_handle: "acme",
  });
  assert.ok(!stateResult.isError);
  assert.equal(stateResult.structuredContent.roomId, roomId);
  assert.equal(stateResult.structuredContent.participants[0].userId, hostUserId);
  assert.equal(stateResult.structuredContent.participants[1].userId, viewerUserId);
  assert.equal(stateResult.structuredContent.participants[1].role, "viewer");
  assert.equal(stateResult.structuredContent.participants[2].userId, null);
  assert.equal("id" in stateResult.structuredContent.participants[0], false);
  assert.equal(stateResult.structuredContent.title, "Friday Live");
  assert.equal(stateResult.structuredContent.roomMode, "live");
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url, "https://api.tapin.io/v1/communities/acme/controller");

  // 2. Pin roomId on GET sends ?roomId= query param
  const pinnedState = await call("live_get_controller", {
    community_handle: "acme",
    roomId,
  });
  assert.ok(!pinnedState.isError);
  assert.equal(
    calls[1].url,
    "https://api.tapin.io/v1/communities/acme/controller?roomId=" + roomId,
  );

  // 3. Run the shared cross-slice creator actions
  const sequence = [
    ["live_invite_to_stage", { userId: viewerUserId }, "invite_to_stage"],
    ["live_remove_from_stage", { userId: viewerUserId }, "remove_from_stage"],
    ["live_heart_message", { messageId: "msg_1" }, "heart_message"],
    ["live_feature_message", { messageId: "msg_1", durationSeconds: 20 }, "feature_message"],
    ["live_generate_poll", {}, "generate_poll"],
    ["live_pin_widget", { widgetId: "wid_1" }, "pin_widget"],
    ["live_dismiss_widget", { widgetId: "wid_1" }, "dismiss_widget"],
  ];

  for (const [toolName, opArgs, expectedOp] of sequence) {
    const result = await call(toolName, {
      community_handle: "acme",
      roomId,
      ...opArgs,
    });
    assert.ok(!result.isError, toolName + " failed: " + JSON.stringify(result));
    const req = calls.at(-1);
    assert.equal(req.method, "POST");
    assert.equal(req.url, "https://api.tapin.io/v1/communities/acme/controller");
    assert.deepEqual(await req.json(), {
      roomId,
      operation: expectedOp,
      arguments: opArgs,
    });
    assert.deepEqual(result.structuredContent.result, { echoed: opArgs });
  }
});

test("read-only grants expose only read live tools and deny all 49 live write tools without network calls", async (t) => {
  const { client, call, calls } = await connect(t, { access: "read-only" });
  const { tools } = await client.listTools();
  const liveTools = tools.filter((tool) => tool.name.startsWith("live_"));
  const expectedReadCount =
    1 + controllerOperations.filter((op) => op.access === "read").length;
  assert.equal(liveTools.length, expectedReadCount);
  assert.ok(liveTools.every((tool) => tool.annotations.readOnlyHint === true));
  assert.ok(liveTools.every((tool) => tool.annotations.destructiveHint === false));

  for (const writeSpec of controllerOperations.filter(
    (op) => op.access === "full",
  )) {
    assert.ok(
      !liveTools.some((tool) => tool.name === writeSpec.toolName),
      "Write tool leaked in read-only list: " + writeSpec.toolName,
    );
    const result = await call(writeSpec.toolName, {
      community_handle: "acme",
      roomId,
    });
    assert.equal(result.isError, true, writeSpec.toolName);
  }
  assert.equal(calls.length, 0);
});

test("rejects missing/stale roomId, room rollover, missing POST roomId/communityHandle, and cross-community echo", async (t) => {
  let nextResponse = () => Response.json(baseState);
  const { call, calls } = await connect(t, {
    respond: () => nextResponse(),
  });

  // Missing roomId on POST tool -> rejected before fetch
  assert.equal(
    (
      await call("live_invite_to_stage", {
        community_handle: "acme",
        userId: viewerUserId,
      })
    ).isError,
    true,
  );
  // Unknown extra fields rejected (strict Zod)
  assert.equal(
    (
      await call("live_invite_to_stage", {
        community_handle: "acme",
        roomId,
        userId: viewerUserId,
        actor: "spoofed",
      })
    ).isError,
    true,
  );
  assert.equal(calls.length, 0);

  // GET with expected roomId refuses replacement room rollover
  nextResponse = () => Response.json({ ...baseState, roomId: "uid_replacement_99" });
  const rolloverGet = await call("live_get_controller", {
    community_handle: "acme",
    roomId,
  });
  assert.equal(rolloverGet.isError, true);
  assert.match(rolloverGet.content[0].text, /mismatch/i);

  // POST response missing roomId -> fails closed
  nextResponse = () =>
    Response.json({
      communityHandle: "acme",
      operation: "invite_to_stage",
      result: {},
    });
  const missingRoomPost = await call("live_invite_to_stage", {
    community_handle: "acme",
    roomId,
    userId: viewerUserId,
  });
  assert.equal(missingRoomPost.isError, true);
  assert.match(missingRoomPost.content[0].text, /missing required roomId/i);

  // POST response missing communityHandle -> fails closed
  nextResponse = () =>
    Response.json({
      roomId,
      operation: "invite_to_stage",
      result: {},
    });
  const missingCommunityPost = await call("live_invite_to_stage", {
    community_handle: "acme",
    roomId,
    userId: viewerUserId,
  });
  assert.equal(missingCommunityPost.isError, true);
  assert.match(missingCommunityPost.content[0].text, /missing required roomId/i);

  // POST response echoing different roomId -> fails closed
  nextResponse = () =>
    Response.json({
      roomId: "uid_other",
      communityHandle: "acme",
      operation: "invite_to_stage",
      result: {},
    });
  const mismatchPost = await call("live_invite_to_stage", {
    community_handle: "acme",
    roomId,
    userId: viewerUserId,
  });
  assert.equal(mismatchPost.isError, true);
  assert.match(mismatchPost.content[0].text, /mismatch/i);

  // POST response echoing different communityHandle -> fails closed
  nextResponse = () =>
    Response.json({
      roomId,
      communityHandle: "other_community",
      operation: "invite_to_stage",
      result: {},
    });
  const mismatchCommunity = await call("live_invite_to_stage", {
    community_handle: "acme",
    roomId,
    userId: viewerUserId,
  });
  assert.equal(mismatchCommunity.isError, true);
  assert.match(mismatchCommunity.content[0].text, /community handle/i);

  // Server 409 conflict surfaces actionable room-check hint without leaking body
  nextResponse = () =>
    new Response(JSON.stringify({ detail: "secret-internal-detail" }), {
      status: 409,
    });
  const conflict = await call("live_invite_to_stage", {
    community_handle: "acme",
    roomId,
    userId: viewerUserId,
  });
  assert.equal(conflict.isError, true);
  assert.match(conflict.content[0].text, /409/);
  assert.match(conflict.content[0].text, /live_get_controller/);
  assert.doesNotMatch(conflict.content[0].text, /secret-internal-detail/);
});

test("rejects controllerContext and nested private/token keys at depth > 12 on both GET and POST", async (t) => {
  const forbiddenPayloads = [
    { ...baseState, controllerContext: { internal: true } },
    { ...baseState, controllerContext: null },
    { ...baseState, room: nestDeep(20, { controllerContext: { channel: "x" } }) },
    { ...baseState, room: nestDeep(25, { livekitToken: "lk_secret" }) },
    { ...baseState, room: nestDeep(18, { privateKey: "pem-data" }) },
    { ...baseState, room: nestDeep(16, { rtmpKey: "rtmp-secret" }) },
  ];

  let payload = baseState;
  const { call } = await connect(t, {
    respond: () => Response.json(payload),
  });

  for (const candidate of forbiddenPayloads) {
    payload = candidate;
    const res = await call("live_get_controller", {
      community_handle: "acme",
    });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /forbidden/i);
    assert.doesNotMatch(JSON.stringify(res), /lk_secret|pem-data|rtmp-secret/);
  }

  // Also check deeply nested private key in POST result (>12 levels deep)
  payload = {
    roomId,
    communityHandle: "acme",
    operation: "list_rtmp_settings",
    result: nestDeep(22, { streamKey: "secret-stream-key" }),
  };
  const postRes = await call("live_list_rtmp_settings", {
    community_handle: "acme",
    roomId,
  });
  assert.equal(postRes.isError, true);
  assert.match(postRes.content[0].text, /forbidden/i);
  assert.doesNotMatch(JSON.stringify(postRes), /secret-stream-key/);
});

test("blocks slash/bang chat commands, untrusted attachment URLs, bad base64, and sports card URLs", async (t) => {
  const { call, calls } = await connect(t);

  for (const text of ["/poll hi", "!factcheck", "  /kick u", "\u00b7!promo", "   "]) {
    assert.equal(
      (
        await call("live_send_chat", {
          community_handle: "acme",
          roomId,
          text,
        })
      ).isError,
      true,
      "send_chat should reject: " + JSON.stringify(text),
    );
    assert.equal(
      (
        await call("live_edit_message", {
          community_handle: "acme",
          roomId,
          messageId: "m1",
          text,
        })
      ).isError,
      true,
      "edit_message should reject: " + JSON.stringify(text),
    );
  }

  // Untrusted attachment URL, non-443 port, or non-image attachment missing assetUrl
  for (const attachment of [
    { type: "image", imageUrl: "https://evil.example/a.png" },
    { type: "image", imageUrl: "https://us-east.stream-io-cdn.com:8443/a.png" },
    { type: "file", title: "doc.pdf" },
  ]) {
    assert.equal(
      (
        await call("live_send_chat", {
          community_handle: "acme",
          roomId,
          attachments: [attachment],
        })
      ).isError,
      true,
    );
  }
  // get_chat cursor forbidden with pinnedOnly: true
  assert.equal(
    (
      await call("live_get_chat", {
        community_handle: "acme",
        roomId,
        pinnedOnly: true,
        cursor: "cursor_1",
      })
    ).isError,
    true,
  );
  // Poll option over 100 chars
  assert.equal(
    (
      await call("live_publish_widget", {
        community_handle: "acme",
        roomId,
        widget: {
          type: "poll",
          question: "Pick one",
          options: ["A", "x".repeat(101)],
        },
      })
    ).isError,
    true,
  );
  // Invalid showcase promotionType or sort enum
  assert.equal(
    (
      await call("live_get_showcase", {
        community_handle: "acme",
        roomId,
        promotionType: ["invalid_type"],
      })
    ).isError,
    true,
  );
  assert.equal(
    (
      await call("live_get_showcase", {
        community_handle: "acme",
        roomId,
        sort: "bogus_sort",
      })
    ).isError,
    true,
  );
  // Empty steps map in update_ai_controls rejected (null clears override; non-null needs 1..8 entries)
  assert.equal(
    (
      await call("live_update_ai_controls", {
        community_handle: "acme",
        roomId,
        changes: [{ feature: "polls", steps: {} }],
      })
    ).isError,
    true,
  );
  // Invalid base64 upload
  assert.equal(
    (
      await call("live_upload_chat_attachment", {
        community_handle: "acme",
        roomId,
        filename: "pic.png",
        contentType: "image/png",
        contentBase64: "not-base64!!!",
      })
    ).isError,
    true,
  );
  // Sports card invalid payloads (URLs, legacy object teamStats, missing body, unmatched ids, bad bounds)
  const canonicalGameCard = {
    view: "game",
    leagueCode: "NBA",
    leagueName: "NBA",
    subjectId: "team_bos",
    headline: { subject: "Boston", value: "109-104", context: "Final" },
    title: "QA Sports Card",
    scope: "Regular Season",
    entities: [
      { id: "team_nyk", kind: "team", code: "NYK", name: "New York" },
      { id: "team_bos", kind: "team", code: "BOS", name: "Boston" },
    ],
    game: {
      status: "Final",
      periodLabels: ["1", "2", "3", "4"],
      away: { teamId: "team_nyk", score: "104", periods: ["25", "27", "26", "26"] },
      home: { teamId: "team_bos", score: "109", periods: ["28", "24", "29", "28"] },
      winnerId: "team_bos",
    },
    placement: "compact",
    durationSeconds: 60,
  };
  for (const badSports of [
    // Caller-supplied URLs in text (with or without word boundary) or keys
    { ...canonicalGameCard, takeaway: "Big win", subtitle: "https://evil.example/logo.png" },
    { ...canonicalGameCard, title: "See https://evil.example/box" },
    { ...canonicalGameCard, title: "Seehttps://evil.example/box" },
    {
      ...canonicalGameCard,
      entities: [
        { id: "team_nyk", kind: "team", code: "NYK", name: "New York", logoUrl: "https://evil.example/logo.png" },
        { id: "team_bos", kind: "team", code: "BOS", name: "Boston" },
      ],
    },
    // Legacy single-object teamStats (must be array of groups)
    { ...canonicalGameCard, view: "team_stats", teamStats: { title: "Offense", rows: [] } },
    // Missing required body for view
    { ...canonicalGameCard, view: "team_stats" },
    // Duplicate entity IDs
    {
      ...canonicalGameCard,
      entities: [
        { id: "team_bos", kind: "team", code: "BOS", name: "Boston" },
        { id: "team_bos", kind: "team", code: "NYK", name: "New York" },
      ],
    },
    // Unmatched subjectId
    { ...canonicalGameCard, subjectId: "unknown_team" },
    // Mismatched period counts
    {
      ...canonicalGameCard,
      game: {
        ...canonicalGameCard.game,
        away: { teamId: "team_nyk", score: "104", periods: ["25", "27"] },
      },
    },
    // Empty periodLabels
    {
      ...canonicalGameCard,
      game: {
        ...canonicalGameCard.game,
        periodLabels: [],
        away: { teamId: "team_nyk", score: "104", periods: [] },
        home: { teamId: "team_bos", score: "109", periods: [] },
      },
    },
    // winnerId not away or home
    {
      ...canonicalGameCard,
      game: { ...canonicalGameCard.game, winnerId: "other_team" },
    },
    // subtitle without takeaway (Rule 12)
    { ...canonicalGameCard, subtitle: "Trailed by 10 in Q3" },
    // Equal weights with lead set (Rule 8)
    {
      ...canonicalGameCard,
      view: "team_stats",
      teamStats: [
        {
          title: "Shooting",
          rows: [
            { label: "FG%", away: "45%", home: "45%", awayWeight: 45, homeWeight: 45, lead: "home" },
          ],
        },
      ],
    },
    // Multiple hero rows (Rule 10)
    {
      ...canonicalGameCard,
      view: "team_stats",
      teamStats: [
        {
          title: "Shooting",
          rows: [
            { label: "FG%", away: "44%", home: "48%", awayWeight: 44, homeWeight: 48, lead: "home", role: "hero" },
            { label: "3P%", away: "31%", home: "39%", awayWeight: 31, homeWeight: 39, lead: "home", role: "hero" },
          ],
        },
      ],
    },
    // Exceeding controller max lengths (leagueCode > 24, title > 120)
    { ...canonicalGameCard, leagueCode: "X".repeat(25) },
    { ...canonicalGameCard, title: "T".repeat(121) },
  ]) {
    assert.equal(
      (
        await call("live_publish_widget", {
          community_handle: "acme",
          roomId,
          widget: {
            type: "sports_stat",
            ...badSports,
          },
        })
      ).isError,
      true,
      "Expected sports card rejection for: " + JSON.stringify(badSports),
    );
  }
  // Invalid invite_members combinations & overlong label
  assert.equal(
    (
      await call("live_invite_members", {
        community_handle: "acme",
        roomId,
        mode: "selected",
      })
    ).isError,
    true,
  );
  assert.equal(
    (
      await call("live_invite_members", {
        community_handle: "acme",
        roomId,
        mode: "all",
        invites: [{ userId: inviteeUserId }],
      })
    ).isError,
    true,
  );
  assert.equal(
    (
      await call("live_change_role", {
        community_handle: "acme",
        roomId,
        userId: viewerUserId,
        role: "host",
        label: "x".repeat(51),
      })
    ).isError,
    true,
  );
  // Empty guideline entry without rawGuideline or processedGuideline
  assert.equal(
    (
      await call("live_update_guidelines", {
        community_handle: "acme",
        roomId,
        guidelines: [{ defaultAction: "ACTION_DELETE" }],
      })
    ).isError,
    true,
  );
  // Stale publish_room fields (title/description/inviteAudienceMode) rejected
  assert.equal(
    (
      await call("live_publish_room", {
        community_handle: "acme",
        roomId,
        title: "Old Field",
      })
    ).isError,
    true,
  );
  // Caller-supplied speaker identity on soundbite publish rejected
  assert.equal(
    (
      await call("live_publish_widget", {
        community_handle: "acme",
        roomId,
        widget: {
          type: "soundbite",
          statement: "Quoted line",
          speakerUserId: "spoofed_user",
        },
      })
    ).isError,
    true,
  );
  // Invalid Q&A stage and question cross-field combinations rejected before fetch
  for (const badStage of [
    { phase: "answering" },
    { phase: "voting", messageId: "m1" },
    { phase: "off", messageId: "m1" },
  ]) {
    assert.equal(
      (
        await call("live_update_qna_stage", {
          community_handle: "acme",
          roomId,
          ...badStage,
        })
      ).isError,
      true,
    );
  }
  for (const badQuestion of [
    { messageId: "m1", beforeMessageId: "m2" },
    { messageId: "m1", removed: false, beforeMessageId: "m2" },
  ]) {
    assert.equal(
      (
        await call("live_update_qna_question", {
          community_handle: "acme",
          roomId,
          ...badQuestion,
        })
      ).isError,
      true,
    );
  }
  // Duplicate poll options
  assert.equal(
    (
      await call("live_publish_widget", {
        community_handle: "acme",
        roomId,
        widget: {
          type: "poll",
          question: "Pick one",
          options: ["Yes", "yes"],
        },
      })
    ).isError,
    true,
  );

  assert.equal(calls.length, 0);
});

test("restricts AI controls and guidelines scope to 'live' only and rejects 'community' before any upstream call", async (t) => {
  const { call, calls } = await connect(t, {
    respond: async (req) => {
      const body = await req.json();
      return Response.json({
        ok: true,
        roomId: body.roomId,
        communityHandle: "acme",
        operation: body.operation,
        result: { echoed: body.arguments },
      });
    },
  });

  const scopedCalls = [
    ["live_get_ai_controls", {}],
    [
      "live_update_ai_controls",
      { changes: [{ feature: "polls", steps: { frequency: "high" } }] },
    ],
    ["live_get_guidelines", {}],
    ["live_preview_guidelines", { freeTextGuideline: "Keep chat friendly." }],
    [
      "live_update_guidelines",
      {
        guidelines: [
          {
            rawGuideline: "Keep chat friendly.",
            processedGuideline: "Keep chat friendly.",
            defaultAction: "ACTION_DELETE",
          },
        ],
      },
    ],
  ];

  // Community scope MUST fail locally before any fetch call
  for (const [toolName, extraArgs] of scopedCalls) {
    const res = await call(toolName, {
      community_handle: "acme",
      roomId,
      scope: "community",
      ...extraArgs,
    });
    assert.equal(res.isError, true, toolName + " must reject scope: 'community'");
  }
  assert.equal(calls.length, 0);

  // Omitted scope and explicit scope: 'live' both succeed
  for (const [toolName, extraArgs] of scopedCalls) {
    for (const scopeArgs of [{}, { scope: "live" }]) {
      const res = await call(toolName, {
        community_handle: "acme",
        roomId,
        ...scopeArgs,
        ...extraArgs,
      });
      assert.ok(!res.isError, toolName + " failed: " + JSON.stringify(res));
    }
  }
  assert.equal(calls.length, scopedCalls.length * 2);

  // invite_members tickets_and_selected accepts optional invites (both omitted and present)
  for (const inviteArgs of [
    { mode: "tickets_and_selected" },
    {
      mode: "tickets_and_selected",
      invites: [{ userId: inviteeUserId, role: "viewer" }],
    },
  ]) {
    const res = await call("live_invite_members", {
      community_handle: "acme",
      roomId,
      ...inviteArgs,
    });
    assert.ok(!res.isError, JSON.stringify(res));
  }
});

test("hosted fetch wrapper overriding Authorization header via init.headers.set works on every controller call", async (t) => {
  const seenAuth = [];
  const toolStatuses = [];
  let nextStatus = 200;

  // Mirrors a hosted OAuth MCP server fetch wrapper overriding Authorization via Headers.set
  const hostedFetch = async (url, init) => {
    init.headers.set("Authorization", "Bearer oauth-assistant-token");
    seenAuth.push([init.method, new URL(url).pathname, init.headers.get("authorization")]);
    toolStatuses.push(nextStatus);
    if (nextStatus !== 200) return new Response(null, { status: nextStatus });
    if (init.method === "GET") return Response.json(baseState);
    const body = JSON.parse(init.body);
    return Response.json({
      roomId: body.roomId,
      communityHandle: "acme",
      operation: body.operation,
      result: { ok: true },
    });
  };

  const { call } = await connect(t, {
    options: { profile: "dev", localFiles: false, fetch: hostedFetch },
  });

  assert.ok(!(await call("live_get_controller", { community_handle: "acme" })).isError);
  assert.ok(
    !(
      await call("live_list_participants", {
        community_handle: "acme",
        roomId,
      })
    ).isError,
  );
  assert.ok(
    !(
      await call("live_invite_to_stage", {
        community_handle: "acme",
        roomId,
        userId: viewerUserId,
      })
    ).isError,
  );

  nextStatus = 401;
  const expired = await call("live_get_chat", {
    community_handle: "acme",
    roomId,
  });
  assert.equal(expired.isError, true);

  assert.deepEqual(seenAuth, [
    ["GET", "/v1/communities/acme/controller", "Bearer oauth-assistant-token"],
    ["POST", "/v1/communities/acme/controller", "Bearer oauth-assistant-token"],
    ["POST", "/v1/communities/acme/controller", "Bearer oauth-assistant-token"],
    ["POST", "/v1/communities/acme/controller", "Bearer oauth-assistant-token"],
  ]);
  assert.deepEqual(toolStatuses, [200, 200, 200, 401]);
});

test("supports injected liveController SDK adapter and rejects mismatched bound rooms or leaked controllerContext", async (t) => {
  const sdkCalls = [];
  let leakContext = false;
  let wrongBoundRoom = false;
  let wrongCommunityHandle = false;
  let wrongEchoOp = false;

  const { call } = await connect(t, {
    options: {
      controllerOperations: ["list_participants", "invite_to_stage"],
      liveController: ({ communityHandle, roomId: requestedRoomId, profile, fetch }) => {
        assert.equal(profile, "prd");
        assert.equal(typeof fetch, "function");
        return {
          communityHandle: wrongCommunityHandle
            ? "other_community"
            : communityHandle,
          getBoundRoomId: () =>
            wrongBoundRoom ? "uid_other_room" : (requestedRoomId ?? null),
          async getState() {
            sdkCalls.push(["getState", communityHandle, requestedRoomId]);
            return leakContext
              ? { ...baseState, controllerContext: { actor: "internal" } }
              : baseState;
          },
          async execute(operation, args) {
            sdkCalls.push(["execute", communityHandle, requestedRoomId, operation, args]);
            return {
              roomId: requestedRoomId,
              communityHandle,
              operation: wrongEchoOp ? "end_room" : operation,
              result: { via: "sdk", args },
            };
          },
        };
      },
    },
  });

  // Narrowed operation allowlist blocks unenabled operations
  assert.equal(
    (await call("live_end_room", { community_handle: "acme", roomId })).isError,
    true,
  );

  const stateRes = await call("live_get_controller", {
    community_handle: "acme",
    roomId,
  });
  assert.ok(!stateRes.isError);

  const execRes = await call("live_invite_to_stage", {
    community_handle: "acme",
    roomId,
    userId: viewerUserId,
  });
  assert.ok(!execRes.isError);
  assert.deepEqual(execRes.structuredContent.result, {
    via: "sdk",
    args: { userId: viewerUserId },
  });

  // Injected adapter with wrong bound room fails before execute
  wrongBoundRoom = true;
  const mismatch = await call("live_invite_to_stage", {
    community_handle: "acme",
    roomId,
    userId: viewerUserId,
  });
  assert.equal(mismatch.isError, true);
  assert.match(mismatch.content[0].text, /mismatch/i);
  wrongBoundRoom = false;

  // Injected adapter with wrong communityHandle or wrong bound room fails BEFORE getState too
  wrongCommunityHandle = true;
  const wrongCommGet = await call("live_get_controller", {
    community_handle: "acme",
    roomId,
  });
  assert.equal(wrongCommGet.isError, true);
  assert.match(wrongCommGet.content[0].text, /community handle/i);
  wrongCommunityHandle = false;

  wrongBoundRoom = true;
  const wrongRoomGet = await call("live_get_controller", {
    community_handle: "acme",
    roomId,
  });
  assert.equal(wrongRoomGet.isError, true);
  assert.match(wrongRoomGet.content[0].text, /mismatch/i);
  wrongBoundRoom = false;

  // Injected adapter with wrong communityHandle fails BEFORE execute
  wrongCommunityHandle = true;
  const wrongCommRes = await call("live_invite_to_stage", {
    community_handle: "acme",
    roomId,
    userId: viewerUserId,
  });
  assert.equal(wrongCommRes.isError, true);
  assert.match(wrongCommRes.content[0].text, /community handle/i);
  wrongCommunityHandle = false;

  // Injected adapter echoing wrong operation fails closed
  wrongEchoOp = true;
  const wrongOpRes = await call("live_invite_to_stage", {
    community_handle: "acme",
    roomId,
    userId: viewerUserId,
  });
  assert.equal(wrongOpRes.isError, true);
  assert.match(wrongOpRes.content[0].text, /operation did not match/i);
  wrongEchoOp = false;

  // Injected adapter returning controllerContext fails closed
  leakContext = true;
  const leaked = await call("live_get_controller", {
    community_handle: "acme",
  });
  assert.equal(leaked.isError, true);
  assert.match(leaked.content[0].text, /forbidden/i);
  leakContext = false;

  assert.equal(sdkCalls.length, 4);
});

test("Streamable HTTP hosted handler serves live controller tools with OAuth scope enforcement", async (t) => {
  const issuer = "https://issuer.example";
  const resource = "https://mcp.example/mcp";
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const sign = (scope) =>
    new SignJWT({
      iss: issuer,
      sub: "creator",
      client_id: "app",
      grant_id: "g1",
      scope,
      aud: resource,
      exp: Math.floor(Date.now() / 1000) + 120,
    })
      .setProtectedHeader({ alg: "ES256", typ: "at+jwt" })
      .sign(privateKey);

  const handle = createHandler({
    resource,
    issuer,
    jwks: async () => publicKey,
    lookup: async () => ({ access: "full", apiKey: "upstream-key" }),
    fetch: async (url, init) => {
      assert.ok(init.headers instanceof Headers);
      if (init.method === "GET") return Response.json(baseState);
      const body = JSON.parse(init.body);
      const result =
        body.operation === "publish_widget"
          ? {
              type: body.arguments.type,
              widgetId: "wid_hosted_1",
              view: body.arguments.view,
              leagueCode: body.arguments.leagueCode,
              title: body.arguments.title,
              component: "featured",
              highlightUntil: "2026-12-27T18:10:00Z",
            }
          : { ok: true };
      return Response.json({
        roomId: body.roomId,
        communityHandle: "acme",
        operation: body.operation,
        result,
      });
    },
  });

  // Read-only OAuth scope cannot call write live tools
  const readBearer = await sign("tapin:read");
  const readClient = new Client({ name: "http-read", version: "1" });
  t.after(() => readClient.close());
  await readClient.connect(
    new StreamableHTTPClientTransport(new URL(resource), {
      requestInit: { headers: { authorization: "Bearer " + readBearer } },
      fetch: (url, init) => handle(new Request(url, init)),
    }),
  );
  const readTools = (await readClient.listTools()).tools;
  assert.equal(readTools.length, 39);
  assert.ok(!(await readClient.callTool({ name: "live_get_controller", arguments: { community_handle: "acme" } })).isError);
  assert.equal(
    (
      await readClient.callTool({
        name: "live_end_room",
        arguments: { community_handle: "acme", roomId },
      })
    ).isError,
    true,
  );

  // Full OAuth scope can call live write tools
  const fullBearer = await sign("tapin:read tapin:write");
  const fullClient = new Client({ name: "http-full", version: "1" });
  t.after(() => fullClient.close());
  await fullClient.connect(
    new StreamableHTTPClientTransport(new URL(resource), {
      requestInit: { headers: { authorization: "Bearer " + fullBearer } },
      fetch: (url, init) => handle(new Request(url, init)),
    }),
  );
  assert.equal((await fullClient.listTools()).tools.length, 101);
  const invited = await fullClient.callTool({
    name: "live_invite_to_stage",
    arguments: {
      community_handle: "acme",
      roomId,
      userId: viewerUserId,
    },
  });
  assert.ok(!invited.isError);
  assert.deepEqual(invited.structuredContent.result, { ok: true });

  // Streamable HTTP transport enforces live-only scope and tickets_and_selected invites parity
  const rejectedCommunityScope = await fullClient.callTool({
    name: "live_get_ai_controls",
    arguments: {
      community_handle: "acme",
      roomId,
      scope: "community",
    },
  });
  assert.equal(rejectedCommunityScope.isError, true);

  const ticketsAndSelected = await fullClient.callTool({
    name: "live_invite_members",
    arguments: {
      community_handle: "acme",
      roomId,
      mode: "tickets_and_selected",
      invites: [{ userId: inviteeUserId, role: "viewer" }],
    },
  });
  assert.ok(!ticketsAndSelected.isError);
  assert.deepEqual(ticketsAndSelected.structuredContent.result, { ok: true });

  // Streamable HTTP transport accepts canonical sports_stat widgets via live_publish_widget
  const hostedSports = await fullClient.callTool({
    name: "live_publish_widget",
    arguments: {
      community_handle: "acme",
      roomId,
      widget: {
        type: "sports_stat",
        view: "team_stats",
        leagueCode: "NBA",
        leagueName: "NBA",
        subjectId: "team_bos",
        headline: { subject: "BOS", value: "109-104", context: "Final" },
        title: "Team shooting",
        scope: "Regular Season",
        entities: [
          { id: "team_nyk", kind: "team", code: "NYK", name: "New York" },
          { id: "team_bos", kind: "team", code: "BOS", name: "Boston" },
        ],
        game: {
          status: "Final",
          periodLabels: ["1", "2", "3", "4"],
          away: { teamId: "team_nyk", score: "104", periods: ["25", "27", "26", "26"] },
          home: { teamId: "team_bos", score: "109", periods: ["28", "24", "29", "28"] },
          winnerId: "team_bos",
        },
        teamStats: [
          {
            title: "Shooting",
            rows: [
              {
                label: "3P%",
                away: "31%",
                home: "41%",
                awayWeight: 31,
                homeWeight: 41,
                lead: "home",
                role: "hero",
              },
            ],
          },
        ],
      },
    },
  });
  assert.ok(!hostedSports.isError);
  assert.deepEqual(hostedSports.structuredContent.result, {
    type: "sports_stat",
    widgetId: "wid_hosted_1",
    view: "team_stats",
    leagueCode: "NBA",
    title: "Team shooting",
    component: "featured",
    highlightUntil: "2026-12-27T18:10:00Z",
  });
});

test("every allowlisted live controller operation maps cleanly to POST /v1/communities/{handle}/controller", async (t) => {
  const examples = {
    list_participants: { role: "viewer" },
    list_invites: { q: "alice", limit: 10 },
    list_rtmp_settings: {},
    list_room_roles: { includeDefaults: true },
    invite_to_stage: { userId: viewerUserId },
    cancel_stage_invitation: { userId: viewerUserId },
    approve_stage_request: { userId: viewerUserId },
    decline_stage_request: { userId: viewerUserId },
    remove_from_stage: { userId: viewerUserId },
    mute_participant: { userId: viewerUserId },
    remove_participant: { userId: viewerUserId },
    mute_chat: { userId: viewerUserId },
    unmute_chat: { userId: viewerUserId },
    add_host: { userId: viewerUserId },
    remove_host: { userId: viewerUserId },
    change_role: { userId: viewerUserId, role: "host", label: "Co-host" },
    set_open_stage: { enabled: true },
    set_anonymous_viewing: { enabled: false },
    update_room: { title: "Updated Live" },
    start_recording: { recordingVisibility: "all_members" },
    set_recording_visibility: { recordingVisibility: "privileged_members" },
    start_rtmp: { rtmpSettingId: "rtmp_1" },
    stop_rtmp: { rtmpSettingId: "rtmp_1" },
    invite_members: {
      mode: "selected",
      invites: [{ userId: inviteeUserId, role: "viewer" }],
    },
    publish_room: {
      autoRecord: true,
      recordingVisibility: "all_members",
      openStageMode: false,
      anonymousViewing: true,
      clearChat: false,
      customNotification: "We are live!",
    },
    end_room: {},
    get_chat: { limit: 20 },
    get_message: { messageId: "m1" },
    get_thread_replies: { parentId: "m1", limit: 10 },
    get_top_messages: { kind: "top_question", limit: 5 },
    get_pinned_messages: { limit: 5 },
    search_chat: { query: "launch" },
    send_chat: { text: "Welcome everyone!", mentionedUserIds: [viewerUserId] },
    upload_chat_attachment: {
      filename: "note.txt",
      contentType: "text/plain",
      contentBase64: Buffer.from("hello").toString("base64"),
    },
    edit_message: { messageId: "m1", text: "Updated message" },
    delete_message: { messageId: "m1" },
    flag_message: { messageId: "m1", reason: "spam" },
    heart_message: { messageId: "m1" },
    unheart_message: { messageId: "m1" },
    pin_message: { messageId: "m1", expirationSeconds: 60 },
    unpin_message: { messageId: "m1" },
    feature_message: { messageId: "m1", durationSeconds: 15 },
    unfeature_message: { messageId: "m1" },
    list_widgets: {
      limit: 10,
      widgetTypes: ["poll", "showcase"],
      includeHistory: true,
      lookbackMinutes: 120,
    },
    publish_widget: {
      widget: { type: "poll", question: "Topic?", options: ["A", "B"] },
    },
    pin_widget: { widgetId: "w1" },
    unpin_widget: { widgetId: "w1" },
    dismiss_widget: { widgetId: "w1" },
    set_widget_expiry: { widgetId: "w1", durationSeconds: 30 },
    generate_poll: {},
    reopen_poll: { widgetId: "w1", durationSeconds: 30 },
    fact_check: { statement: "Water boils at 100C at sea level." },
    get_showcase: { limit: 10 },
    get_showcase_product: { promotionId: "promo_1", discountId: "123" },
    activate_showcase_item: { promotionId: "promo_1" },
    deactivate_showcase_item: { promotionId: "promo_1" },
    list_qna: { sort: "hearts", limit: 10 },
    get_qna: {},
    update_qna_question: { messageId: "m1", approved: true },
    update_qna_stage: { phase: "answering", messageId: "m1" },
    get_transcript: { lookbackMinutes: 15, limit: 50 },
    get_ai_controls: { scope: "live" },
    update_ai_controls: {
      scope: "live",
      changes: [{ feature: "polls", steps: { frequency: "high" } }],
    },
    get_guidelines: { scope: "live" },
    preview_guidelines: { freeTextGuideline: "Keep chat friendly." },
    update_guidelines: {
      scope: "live",
      guidelines: [
        {
          rawGuideline: "Keep chat friendly.",
          processedGuideline: "Keep chat friendly.",
          defaultAction: "ACTION_DELETE",
        },
      ],
    },
    get_front_row: {},
    list_topics: { limit: 10 },
    get_video_moderation: { userId: viewerUserId, lookbackMinutes: 30 },
    invite_onboarding_assistant: {},
  };

  assert.deepEqual(
    Object.keys(examples).sort(),
    controllerOperations.map((s) => s.operation).sort(),
  );

  const { call, calls } = await connect(t, {
    respond: async (req) => {
      const body = await req.json();
      let result = { ok: true };
      if (body.operation === "list_widgets") {
        result = { widgets: [], pinnedWidgetId: null };
      } else if (body.operation === "publish_widget") {
        result = { type: body.arguments.type, widgetId: "w_pub_1" };
      }
      return Response.json({
        roomId: body.roomId,
        communityHandle: "acme",
        operation: body.operation,
        result,
      });
    },
  });

  for (const spec of controllerOperations) {
    const opArgs = examples[spec.operation];
    const res = await call(spec.toolName, {
      community_handle: "acme",
      roomId,
      ...opArgs,
    });
    assert.ok(!res.isError, spec.toolName + ": " + JSON.stringify(res));
    const req = calls.pop();
    assert.equal(req.method, "POST", spec.toolName);
    assert.equal(
      req.url,
      "https://api.tapin.io/v1/communities/acme/controller",
      spec.toolName,
    );
    const expectedWireArgs =
      spec.operation === "publish_widget" ? opArgs.widget : opArgs;
    assert.deepEqual(await req.json(), {
      roomId,
      operation: spec.operation,
      arguments: expectedWireArgs,
    });
  }
  assert.equal(calls.length, 0);
});

test("live_publish_widget validates all 4 sports_stat views (game, player_game, standings, team_stats) end-to-end", async (t) => {
  const { call, calls } = await connect(t, {
    respond: async (req) => {
      const body = await req.json();
      return Response.json({
        ok: true,
        roomId: body.roomId,
        communityHandle: "acme",
        operation: body.operation,
        result: {
          type: body.arguments.type,
          widgetId: "sports-" + body.arguments.view,
          view: body.arguments.view,
          leagueCode: body.arguments.leagueCode,
          title: body.arguments.title,
          component: body.arguments.placement ?? "compact",
          highlightUntil: "2026-12-27T18:10:00Z",
        },
      });
    },
  });

  const baseEntities = [
    { id: "team_nyk", kind: "team", code: "NYK", name: "New York", color: "#006BB6" },
    { id: "team_bos", kind: "team", code: "BOS", name: "Boston", color: "#007A33" },
  ];
  const baseGame = {
    status: "Final",
    periodLabels: ["1", "2", "3", "4"],
    away: { teamId: "team_nyk", score: "104", periods: ["25", "27", "26", "26"] },
    home: { teamId: "team_bos", score: "109", periods: ["28", "24", "29", "28"] },
    winnerId: "team_bos",
  };

  const validCards = [
    // 1. Canonical game card (matching live QA fixture)
    {
      view: "game",
      leagueCode: "NBA",
      leagueName: "NBA",
      subjectId: "team_bos",
      headline: { subject: "Boston", value: "109-104", context: "Final" },
      title: "QA Sports Card",
      scope: "Regular Season",
      entities: baseEntities,
      game: baseGame,
      placement: "compact",
      durationSeconds: 60,
    },
    // 2. team_stats card with array of groups, weights, lead, and single hero role
    {
      view: "team_stats",
      leagueCode: "NBA",
      leagueName: "NBA",
      subjectId: "team_bos",
      headline: { subject: "BOS 3P%", value: "41.2%", context: "vs 31.0%" },
      title: "Team shooting comparison",
      takeaway: "Boston won from deep",
      subtitle: "Outshot New York by 10.2% from three",
      scope: "Regular Season",
      entities: baseEntities,
      game: baseGame,
      teamStats: [
        {
          title: "Shooting",
          rows: [
            {
              label: "3-Point %",
              away: "31.0%",
              home: "41.2%",
              awayWeight: 31,
              homeWeight: 41.2,
              lead: "home",
              role: "hero",
            },
            {
              label: "Rebounds",
              away: "42",
              home: "42",
              awayWeight: 42,
              homeWeight: 42,
              role: "support",
            },
          ],
        },
      ],
      placement: "featured",
      durationSeconds: 90,
    },
    // 3. player_game card with person entity, hero, game, and table
    {
      view: "player_game",
      leagueCode: "NBA",
      leagueName: "NBA",
      subjectId: "player_jt",
      headline: { subject: "Tatum", value: "34 pts, 8 reb" },
      title: "Player box score",
      scope: "Regular Season",
      entities: [
        ...baseEntities,
        {
          id: "player_jt",
          kind: "person",
          code: "JT",
          name: "Jayson Tatum",
          jersey: "0",
          position: "F",
          teamId: "team_bos",
        },
      ],
      game: baseGame,
      hero: { value: "34", unit: "points" },
      tables: [
        {
          title: "Scoring",
          columns: ["PTS", "REB", "AST"],
          rows: [{ entityId: "player_jt", values: ["34", "8", "5"], priorityScore: 95 }],
          highlight: ["PTS"],
        },
      ],
    },
    // 4. standings card with tables only
    {
      view: "standings",
      leagueCode: "NBA",
      leagueName: "NBA",
      subjectId: "team_bos",
      headline: { subject: "BOS", value: "1st East" },
      title: "Eastern Conference",
      scope: "Regular Season",
      entities: baseEntities,
      tables: [
        {
          title: "Atlantic Division",
          columns: ["W", "L"],
          rows: [
            { entityId: "team_bos", values: ["24", "7"] },
            { entityId: "team_nyk", values: ["20", "11"] },
          ],
        },
      ],
    },
  ];

  for (const card of validCards) {
    const wireWidget = { type: "sports_stat", ...card };
    const res = await call("live_publish_widget", {
      community_handle: "acme",
      roomId,
      widget: wireWidget,
    });
    assert.ok(!res.isError, card.view + " failed: " + JSON.stringify(res));
    const req = calls.pop();
    assert.deepEqual(await req.json(), {
      roomId,
      operation: "publish_widget",
      arguments: wireWidget,
    });
    assert.equal(res.structuredContent.result.type, "sports_stat");
    assert.equal(res.structuredContent.result.widgetId, "sports-" + card.view);
    assert.equal(res.structuredContent.result.view, card.view);
  }
  assert.equal(calls.length, 0);
});

test("blocks path/query/fragment traversal IDs across widgets, showcase, RTMP, participants, mentions, and guidelines with 0 upstream calls", async (t) => {
  const { call, calls } = await connect(t);
  const badIds = [
    "../channels/messaging/other?limit=10",
    "a/b",
    "a\\b",
    "id?limit=1",
    "id#frag",
    "..",
    "bad id",
    "id\x07ctrl",
  ];

  for (const badId of badIds) {
    const stateRes = await call("live_get_controller", {
      community_handle: "acme",
      roomId: badId,
    });
    assert.equal(
      stateRes.isError,
      true,
      `live_get_controller must reject unsafe roomId ${JSON.stringify(badId)}`,
    );
    const badRoomRes = await call("live_pin_widget", {
      community_handle: "acme",
      roomId: badId,
      widgetId: "w1",
    });
    assert.equal(
      badRoomRes.isError,
      true,
      `live_pin_widget must reject unsafe roomId ${JSON.stringify(badId)}`,
    );
    const vectors = [
      ["live_pin_widget", { widgetId: badId }],
      ["live_unpin_widget", { widgetId: badId }],
      ["live_dismiss_widget", { widgetId: badId }],
      ["live_set_widget_expiry", { widgetId: badId, durationSeconds: 30 }],
      ["live_reopen_poll", { widgetId: badId, durationSeconds: 30 }],
      ["live_get_showcase_product", { promotionId: badId }],
      ["live_publish_widget", { widget: { type: "showcase", promotionId: badId } }],
      ["live_activate_showcase_item", { promotionId: badId }],
      ["live_deactivate_showcase_item", { promotionId: badId }],
      ["live_start_rtmp", { rtmpSettingId: badId }],
      ["live_stop_rtmp", { rtmpSettingId: badId }],
      ["live_invite_to_stage", { userId: badId }],
      ["live_get_video_moderation", { userId: badId }],
      ["live_send_chat", { text: "hi", mentionedUserIds: [badId] }],
      ["live_invite_members", { mode: "selected", invites: [{ userId: badId }] }],
      ["live_update_guidelines", { guidelineSetId: badId, guidelines: [] }],
    ];
    for (const [toolName, args] of vectors) {
      const res = await call(toolName, {
        community_handle: "acme",
        roomId,
        ...args,
      });
      assert.equal(
        res.isError,
        true,
        `${toolName} must reject traversal ID ${JSON.stringify(badId)}`,
      );
    }
  }
  assert.equal(calls.length, 0);
});

test("rejects hyphenated, snake_case, and mixed-case secret/private keys at any nesting depth", async (t) => {
  const leakedObjects = [
    { "controller-context": { actor: "internal" } },
    { controller_context: { actor: "internal" } },
    { "rtmp-key": "sk_live_secret" },
    { rtmp_url: "rtmps://live.example/secret" },
    { "stream-key": "stream_secret" },
    { "access-token": "ya29.secret" },
    { bearer_token: "bearer_secret" },
    { "auth-token": "auth_secret" },
    { "private-key": "pem_secret" },
    { "Set-Cookie": "sid=secret" },
  ];

  let nextBody = baseState;
  const { call } = await connect(t, {
    respond: () => Response.json(nextBody),
  });

  for (const leaked of leakedObjects) {
    nextBody = { ...baseState, nested: nestDeep(15, leaked) };
    const getRes = await call("live_get_controller", {
      community_handle: "acme",
    });
    assert.equal(getRes.isError, true, "GET must reject " + JSON.stringify(leaked));
    assert.match(getRes.content[0].text, /forbidden/i);

    nextBody = {
      ok: true,
      roomId,
      communityHandle: "acme",
      operation: "list_rtmp_settings",
      result: nestDeep(15, leaked),
    };
    const postRes = await call("live_list_rtmp_settings", {
      community_handle: "acme",
      roomId,
    });
    assert.equal(postRes.isError, true, "POST must reject " + JSON.stringify(leaked));
    assert.match(postRes.content[0].text, /forbidden/i);
    assert.doesNotMatch(
      JSON.stringify(postRes),
      /sk_live_secret|stream_secret|ya29\.secret|bearer_secret|auth_secret|pem_secret|sid=secret/,
    );
  }
});

test("provides named recovery hints for disabled threads and uploads without leaking server body", async (t) => {
  let nextResponse = () => new Response(null, { status: 400 });
  const { call } = await connect(t, {
    respond: () => nextResponse(),
  });

  // 1. send_chat with parentId -> thread replies disabled (HTTP problem+json with secret marker)
  nextResponse = () =>
    new Response(
      JSON.stringify({
        type: "https://api.tapin.io/problems/invalid-request",
        detail:
          "Threaded replies (parentId) are disabled for this live chat channel type; SECRET_MARKER_1",
      }),
      { status: 400, headers: { "content-type": "application/problem+json" } },
    );
  const sendThreadDisabled = await call("live_send_chat", {
    community_handle: "acme",
    roomId,
    text: "reply",
    parentId: "m1",
  });
  assert.equal(sendThreadDisabled.isError, true);
  assert.match(sendThreadDisabled.content[0].text, /Thread replies are not enabled/);
  assert.match(sendThreadDisabled.content[0].text, /replyTo/);
  assert.doesNotMatch(sendThreadDisabled.content[0].text, /SECRET_MARKER_1/);

  // 2. send_chat with parentId -> nested thread reply unsupported
  nextResponse = () =>
    new Response(
      JSON.stringify({
        detail:
          "Nested thread replies are not supported; parentId must reference a top-level message SECRET_MARKER_2",
      }),
      { status: 400, headers: { "content-type": "application/problem+json" } },
    );
  const nestedThread = await call("live_send_chat", {
    community_handle: "acme",
    roomId,
    text: "reply",
    parentId: "m2",
  });
  assert.equal(nestedThread.isError, true);
  assert.match(nestedThread.content[0].text, /Nested thread replies are not supported/);
  assert.doesNotMatch(nestedThread.content[0].text, /SECRET_MARKER_2/);

  // 3. get_thread_replies -> thread replies disabled
  nextResponse = () =>
    new Response(
      JSON.stringify({
        detail:
          "Threaded replies are disabled for this live chat channel type SECRET_MARKER_3",
      }),
      { status: 400, headers: { "content-type": "application/problem+json" } },
    );
  const getThreadDisabled = await call("live_get_thread_replies", {
    community_handle: "acme",
    roomId,
    parentId: "m1",
  });
  assert.equal(getThreadDisabled.isError, true);
  assert.match(getThreadDisabled.content[0].text, /Thread replies are not enabled/);
  assert.doesNotMatch(getThreadDisabled.content[0].text, /SECRET_MARKER_3/);

  // 4. upload_chat_attachment -> file uploads disabled
  nextResponse = () =>
    new Response(
      JSON.stringify({
        detail:
          "File uploads are disabled for this live chat channel type SECRET_MARKER_4",
      }),
      { status: 400, headers: { "content-type": "application/problem+json" } },
    );
  const uploadDisabled = await call("live_upload_chat_attachment", {
    community_handle: "acme",
    roomId,
    filename: "note.txt",
    contentType: "text/plain",
    contentBase64: Buffer.from("hello").toString("base64"),
  });
  assert.equal(uploadDisabled.isError, true);
  assert.match(uploadDisabled.content[0].text, /attachment uploads are not enabled/);
  assert.match(uploadDisabled.content[0].text, /live_send_chat/);
  assert.doesNotMatch(uploadDisabled.content[0].text, /SECRET_MARKER_4/);

  // 5. upload_chat_attachment 400 for unsupported file type must NOT falsely report uploads_disabled
  nextResponse = () =>
    new Response(
      JSON.stringify({
        detail: "File type .exe is not supported SECRET_MARKER_7",
      }),
      { status: 400, headers: { "content-type": "application/problem+json" } },
    );
  const badFileType = await call("live_upload_chat_attachment", {
    community_handle: "acme",
    roomId,
    filename: "note.txt",
    contentType: "text/plain",
    contentBase64: Buffer.from("hello").toString("base64"),
  });
  assert.equal(badFileType.isError, true);
  assert.doesNotMatch(
    badFileType.content[0].text,
    /attachment uploads are not enabled|SECRET_MARKER_7/,
  );

  // 6. Non-recovery operation 400 immediately cancels body without reading any bytes
  let nonRecoveryBodyRead = false;
  let nonRecoveryBodyCancelled = false;
  nextResponse = () =>
    new Response(
      new ReadableStream(
        {
          pull(controller) {
            nonRecoveryBodyRead = true;
            controller.enqueue(
              new TextEncoder().encode(
                JSON.stringify({ detail: "SECRET_MARKER_8" }),
              ),
            );
            controller.close();
          },
          cancel() {
            nonRecoveryBodyCancelled = true;
          },
        },
        { highWaterMark: 0 },
      ),
      { status: 400, headers: { "content-type": "application/problem+json" } },
    );
  const nonRecovery400 = await call("live_list_rtmp_settings", {
    community_handle: "acme",
    roomId,
  });
  assert.equal(nonRecovery400.isError, true);
  assert.equal(nonRecoveryBodyRead, false);
  assert.equal(nonRecoveryBodyCancelled, true);
  assert.doesNotMatch(nonRecovery400.content[0].text, /SECRET_MARKER_8/);

  // 7. send_chat WITHOUT parentId returning 400 does NOT emit thread recovery hint or leak body
  nextResponse = () =>
    new Response(
      JSON.stringify({
        detail: "Threaded replies are disabled SECRET_MARKER_5",
      }),
      { status: 400, headers: { "content-type": "application/problem+json" } },
    );
  const plainSend400 = await call("live_send_chat", {
    community_handle: "acme",
    roomId,
    text: "plain message",
  });
  assert.equal(plainSend400.isError, true);
  assert.doesNotMatch(plainSend400.content[0].text, /Thread replies|SECRET_MARKER_5/);

  // 6. Injected SDK LiveControllerHttpError maps to same static recovery hint without leaking raw message
  const { call: sdkCall } = await connect(t, {
    options: {
      liveController: ({ communityHandle, roomId: boundRoom }) => ({
        communityHandle,
        getBoundRoomId: () => boundRoom ?? null,
        async getState() {
          return baseState;
        },
        async execute() {
          const err = new Error(
            "File uploads are disabled for this live chat channel type SECRET_MARKER_6",
          );
          Object.assign(err, {
            name: "LiveControllerHttpError",
            status: 400,
            details: {
              detail:
                "File uploads are disabled for this live chat channel type SECRET_MARKER_6",
            },
          });
          throw err;
        },
      }),
    },
  });
  const sdkUploadDisabled = await sdkCall("live_upload_chat_attachment", {
    community_handle: "acme",
    roomId,
    filename: "note.txt",
    contentType: "text/plain",
    contentBase64: Buffer.from("hello").toString("base64"),
  });
  assert.equal(sdkUploadDisabled.isError, true);
  assert.match(sdkUploadDisabled.content[0].text, /attachment uploads are not enabled/);
  assert.doesNotMatch(sdkUploadDisabled.content[0].text, /SECRET_MARKER_6/);
});

test("MCP tools/list exposes accurate mic-offer and conditional thread-reply guidance", async (t) => {
  const { client } = await connect(t, { access: "full" });
  const { tools } = await client.listTools();
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  assert.equal(tools.length, 101);
  assert.equal(tools.filter((tool) => tool.name.startsWith("live_")).length, 71);

  const invite = byName.get("live_invite_to_stage");
  assert.ok(invite, "live_invite_to_stage tool must remain present");
  assert.match(invite.description ?? "", /Give mic on web and mobile/i);
  assert.match(invite.description ?? "", /accepts/i);

  const cancelOffer = byName.get("live_cancel_stage_invitation");
  assert.ok(cancelOffer, "live_cancel_stage_invitation tool must remain present");
  assert.match(cancelOffer.description ?? "", /Cancel mic offer/i);

  const revokeMic = byName.get("live_remove_from_stage");
  assert.ok(revokeMic, "live_remove_from_stage tool must remain present");
  assert.match(revokeMic.description ?? "", /Revoke mic/i);

  const mute = byName.get("live_mute_participant");
  assert.ok(mute, "live_mute_participant tool must remain present");
  assert.match(mute.description ?? "", /restore their own mic/i);

  assert.ok(byName.has("live_unmute_chat"), "live_unmute_chat must remain present");
  assert.ok(byName.has("live_publish_room"), "live_publish_room must remain present");

  const sendChat = byName.get("live_send_chat");
  assert.ok(sendChat, "live_send_chat tool must remain present");
  assert.match(sendChat.description ?? "", /Prefer replyTo for quoted replies/i);
  assert.match(sendChat.description ?? "", /thread replies.*conditional/i);
  const sendChatProps = sendChat.inputSchema?.properties ?? {};
  assert.match(sendChatProps.replyTo?.description ?? "", /Preferred.*quote-reply/i);
  assert.match(sendChatProps.parentId?.description ?? "", /Conditional.*prefer replyTo/i);
  assert.match(
    sendChatProps.showInChannel?.description ?? "",
    /Conditional.*requires parentId/i,
  );

  const getThread = byName.get("live_get_thread_replies");
  assert.ok(getThread, "live_get_thread_replies tool must remain present");
  assert.match(getThread.description ?? "", /Conditional/i);
  assert.match(getThread.description ?? "", /prefer quoted replies via replyTo/i);
  const getThreadProps = getThread.inputSchema?.properties ?? {};
  assert.match(getThreadProps.parentId?.description ?? "", /conditional thread replies/i);

  // Read-only grant stays at 39 tools (22 live read), exposing conditional thread reader while hiding writes.
  const { client: roClient } = await connect(t, { access: "read-only" });
  const { tools: roTools } = await roClient.listTools();
  const roByName = new Map(roTools.map((tool) => [tool.name, tool]));
  assert.equal(roTools.length, 39);
  assert.equal(roTools.filter((tool) => tool.name.startsWith("live_")).length, 22);
  assert.match(roByName.get("live_get_thread_replies")?.description ?? "", /Conditional/i);
  assert.equal(roByName.has("live_invite_to_stage"), false);
});

test("enforces one canonical lowercase userId UUID schema across all live tools and rejects participantId, numeric PKs, and provider IDs", async (t) => {
  const { client, call, calls } = await connect(t, { access: "full" });
  const { tools } = await client.listTools();
  const liveTools = tools.filter((tool) => tool.name.startsWith("live_"));
  const byName = new Map(liveTools.map((tool) => [tool.name, tool]));
  const uuidPattern =
    "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

  // No live tool exposes participantId or internal Room.uid descriptions.
  for (const tool of liveTools) {
    const props = tool.inputSchema?.properties ?? {};
    assert.equal(
      "participantId" in props,
      false,
      tool.name + " must not expose participantId",
    );
    assert.doesNotMatch(
      JSON.stringify(tool),
      /Room\.uid/,
      tool.name + " must not mention internal Room.uid",
    );
  }

  // All 13 user-targeted live operations expose canonical lowercase UUID userId.
  const userTargetTools = [
    "live_invite_to_stage",
    "live_cancel_stage_invitation",
    "live_approve_stage_request",
    "live_decline_stage_request",
    "live_remove_from_stage",
    "live_mute_participant",
    "live_remove_participant",
    "live_mute_chat",
    "live_unmute_chat",
    "live_add_host",
    "live_remove_host",
    "live_change_role",
    "live_get_video_moderation",
  ];
  for (const toolName of userTargetTools) {
    const props = byName.get(toolName)?.inputSchema?.properties ?? {};
    assert.equal(props.userId?.type, "string", toolName + ".userId type");
    assert.equal(props.userId?.pattern, uuidPattern, toolName + ".userId pattern");
  }

  // invite_members invites[].userId and send_chat mentionedUserIds[] share the same UUID schema.
  const inviteItemUserId =
    byName.get("live_invite_members")?.inputSchema?.properties?.invites?.items
      ?.properties?.userId;
  assert.equal(inviteItemUserId?.type, "string");
  assert.equal(inviteItemUserId?.pattern, uuidPattern);

  const mentionItemSchema =
    byName.get("live_send_chat")?.inputSchema?.properties?.mentionedUserIds?.items;
  assert.equal(mentionItemSchema?.type, "string");
  assert.equal(mentionItemSchema?.pattern, uuidPattern);

  // Reject legacy participantId, numeric PKs, provider IDs, uppercase and unhyphenated UUIDs with 0 network calls.
  const invalidUserIds = [
    42,
    "42",
    "viewer_2",
    "stream-viewer-99",
    "livekit:viewer-1",
    viewerUserId.toUpperCase(),
    viewerUserId.replaceAll("-", ""),
    "",
    "  " + viewerUserId + "  ",
  ];

  for (const toolName of userTargetTools) {
    const extra = toolName === "live_change_role" ? { role: "host" } : {};
    // Legacy participantId field rejected even when given a valid UUID.
    assert.equal(
      (
        await call(toolName, {
          community_handle: "acme",
          roomId,
          participantId: viewerUserId,
          ...extra,
        })
      ).isError,
      true,
      toolName + " must reject participantId",
    );
    // Mixed userId + participantId rejected.
    assert.equal(
      (
        await call(toolName, {
          community_handle: "acme",
          roomId,
          userId: viewerUserId,
          participantId: viewerUserId,
          ...extra,
        })
      ).isError,
      true,
      toolName + " must reject mixed userId + participantId",
    );
    for (const badUserId of invalidUserIds) {
      assert.equal(
        (
          await call(toolName, {
            community_handle: "acme",
            roomId,
            userId: badUserId,
            ...extra,
          })
        ).isError,
        true,
        toolName + " must reject invalid userId " + JSON.stringify(badUserId),
      );
    }
  }

  for (const badUserId of invalidUserIds) {
    assert.equal(
      (
        await call("live_invite_members", {
          community_handle: "acme",
          roomId,
          mode: "selected",
          invites: [{ userId: badUserId }],
        })
      ).isError,
      true,
      "live_invite_members must reject invalid invites[].userId " +
        JSON.stringify(badUserId),
    );
    assert.equal(
      (
        await call("live_send_chat", {
          community_handle: "acme",
          roomId,
          text: "hello",
          mentionedUserIds: [badUserId],
        })
      ).isError,
      true,
      "live_send_chat must reject invalid mentionedUserIds entry " +
        JSON.stringify(badUserId),
    );
  }

  assert.equal(calls.length, 0);
});

test("rejects leaked provider IDs, SID, channelId, legacy roster id, and non-UUID userId in GET and POST responses", async (t) => {
  let nextBody = baseState;
  const { call } = await connect(t, {
    respond: () => Response.json(nextBody),
  });

  // 1. Forbidden internal/provider identifier keys fail closed at any depth on GET and POST.
  const leakedInternalKeys = [
    { participantId: viewerUserId },
    { participant_id: viewerUserId },
    { channelId: "acme-uid_live_42" },
    { channel_id: "acme-uid_live_42" },
    { channels: { livestream: "chat:acme-uid_live_42" } },
    { cid: "messaging:acme-uid_live_42" },
    { sid: "PA_livekit_sid" },
    { roomSid: "RM_livekit_sid" },
    { room_sid: "RM_livekit_sid" },
    { participantSid: "PA_123" },
    { livekitIdentity: "lk_user_1" },
    { getstreamUserId: "gs_user_1" },
    { streamUserId: "gs_user_1" },
    { gvUserId: "42" },
    { providerUserId: "prov_42" },
  ];

  for (const leaked of leakedInternalKeys) {
    nextBody = { ...baseState, extra: nestDeep(10, leaked) };
    const getRes = await call("live_get_controller", {
      community_handle: "acme",
    });
    assert.equal(
      getRes.isError,
      true,
      "GET must reject leaked key " + JSON.stringify(leaked),
    );
    assert.match(getRes.content[0].text, /forbidden/i);

    nextBody = {
      ok: true,
      roomId,
      communityHandle: "acme",
      operation: "get_front_row",
      result: nestDeep(10, leaked),
    };
    const postRes = await call("live_get_front_row", {
      community_handle: "acme",
      roomId,
    });
    assert.equal(
      postRes.isError,
      true,
      "POST must reject leaked key " + JSON.stringify(leaked),
    );
    assert.match(postRes.content[0].text, /forbidden/i);
  }

  // 2. Roster participants must expose nullable canonical userId and never legacy id (both GET and list_participants).
  const badRosters = [
    [{ id: "host_1", username: "creator" }],
    [{ id: hostUserId, userId: hostUserId, username: "creator" }],
    [{ username: "creator" }],
    [{ userId: "stream-creator-42", username: "creator" }],
    [{ userId: 7, username: "creator" }],
    [{ userId: hostUserId.toUpperCase(), username: "creator" }],
  ];

  for (const badParticipants of badRosters) {
    nextBody = { ...baseState, participants: badParticipants };
    const getRes = await call("live_get_controller", {
      community_handle: "acme",
    });
    assert.equal(
      getRes.isError,
      true,
      "GET must reject invalid roster " + JSON.stringify(badParticipants),
    );

    nextBody = {
      ok: true,
      roomId,
      communityHandle: "acme",
      operation: "list_participants",
      result: { participants: badParticipants },
    };
    const listRes = await call("live_list_participants", {
      community_handle: "acme",
      roomId,
    });
    assert.equal(
      listRes.isError,
      true,
      "list_participants must reject invalid roster " +
        JSON.stringify(badParticipants),
    );
  }

  // Valid roster with canonical UUID + null userId succeeds on list_participants too.
  nextBody = {
    ok: true,
    roomId,
    communityHandle: "acme",
    operation: "list_participants",
    result: { participants: baseState.participants },
  };
  const goodListRes = await call("live_list_participants", {
    community_handle: "acme",
    roomId,
  });
  assert.ok(!goodListRes.isError, JSON.stringify(goodListRes));
  assert.equal(goodListRes.structuredContent.result.participants[0].userId, hostUserId);
  assert.equal(goodListRes.structuredContent.result.participants[2].userId, null);

  // 3. Non-UUID userId (numeric PK, provider ID, uppercase UUID) fails closed anywhere in POST results.
  for (const badResult of [
    { invites: [{ userId: 7, username: "alice" }] },
    { candidates: [{ userId: "livekit:anon-7", merit: "top_question" }] },
    { userId: "stream-viewer-99", classification: "SAFE", disqualified: false },
    { userId: viewerUserId.toUpperCase() },
    { message: { mentionedUserIds: ["stream-viewer-99"] } },
  ]) {
    nextBody = {
      ok: true,
      roomId,
      communityHandle: "acme",
      operation: "get_front_row",
      result: badResult,
    };
    const res = await call("live_get_front_row", {
      community_handle: "acme",
      roomId,
    });
    assert.equal(
      res.isError,
      true,
      "POST must reject non-canonical userId payload " + JSON.stringify(badResult),
    );
  }
});

test("live_publish_widget and live_list_widgets expose discriminated MCP schemas, unwrap wire payloads, enforce flat typed outputs, and drop retired widget tools", async (t) => {
  let respondImpl = async (req) => {
    const body = await req.json();
    if (body.operation === "list_widgets") {
      return Response.json({
        roomId: body.roomId,
        communityHandle: "acme",
        operation: "list_widgets",
        result: {
          pinnedWidgetId: "wid_poll_1",
          supportedWidgetTypes: [
            "poll",
            "fact_check",
            "soundbite",
            "namedrop",
            "showcase",
            "sports_stat",
            "prediction",
            "qna_stage",
            "qna_panel_update",
            "featured_message",
            "qna_list",
            "notification",
            "composed",
          ],
          widgets: [
            {
              type: "poll",
              widgetId: "wid_poll_1",
              interactionName: "poll",
              components: ["stage"],
              isPinned: true,
              isActive: true,
              isDismissed: false,
              createdAt: "2026-12-27T18:05:00Z",
              highlightUntil: "2026-12-27T18:07:00Z",
              priority: 1,
              pollId: "poll_1",
              question: "Best language?",
              options: ["TypeScript", "Python"],
              pollClosesAt: "2026-12-27T18:06:45Z",
              votes: { TypeScript: 12, Python: 9 },
              isAutomatic: false,
            },
            {
              type: "fact_check",
              widgetId: null,
              isPinned: false,
              isActive: false,
              isDismissed: false,
              createdAt: "2026-12-27T17:50:00Z",
              soundbiteId: "sb_1",
              statement: "Water boils at 100C at sea level.",
              status: "completed",
              rating: "true",
              supportScore: 0.99,
              sentenceSummary: "True at standard atmospheric pressure.",
              paragraphSummary:
                "At 1 atm, pure water boils at 100 degrees Celsius.",
              requested: true,
              timestamp: "2026-12-27T17:50:00Z",
            },
          ],
        },
      });
    }
    if (body.operation === "publish_widget") {
      const a = body.arguments;
      if (a.type === "poll") {
        return Response.json({
          roomId: body.roomId,
          communityHandle: "acme",
          operation: "publish_widget",
          result: {
            type: "poll",
            widgetId: "wid_poll_2",
            question: a.question,
            options: a.options,
            pollClosesAt: "2026-12-27T18:10:45Z",
            highlightUntil: "2026-12-27T18:11:00Z",
          },
        });
      }
      if (a.type === "soundbite") {
        return Response.json({
          roomId: body.roomId,
          communityHandle: "acme",
          operation: "publish_widget",
          result: {
            type: "soundbite",
            widgetId: "wid_sb_1",
            statement: a.statement,
            highlightUntil: "2026-12-27T18:11:00Z",
          },
        });
      }
      if (a.type === "showcase") {
        return Response.json({
          roomId: body.roomId,
          communityHandle: "acme",
          operation: "publish_widget",
          result: {
            type: "showcase",
            widgetId: "wid_sc_1",
            promotionId: a.promotionId,
            title: "Creator Hoodie",
            displayDurationSeconds: a.durationSeconds ?? 45,
            isPinned: false,
            discount: null,
            discountVariantIds: [],
          },
        });
      }
      if (a.type === "sports_stat") {
        return Response.json({
          roomId: body.roomId,
          communityHandle: "acme",
          operation: "publish_widget",
          result: {
            type: "sports_stat",
            widgetId: "wid_sp_1",
            view: a.view,
            leagueCode: a.leagueCode,
            title: a.title,
            component: a.placement ?? "compact",
            highlightUntil: "2026-12-27T18:11:00Z",
          },
        });
      }
    }
    return Response.json({
      roomId: body.roomId,
      communityHandle: "acme",
      operation: body.operation,
      result: { ok: true },
    });
  };

  const { client, call, calls } = await connect(t, {
    respond: (req) => respondImpl(req),
  });

  // 1. Inspect tools/list: retired widget tools are absent (no aliases), kept tools remain,
  // and live_publish_widget / live_list_widgets expose exact MCP JSON Schemas.
  const { tools } = await client.listTools();
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  const removedTools = [
    "live_list_polls",
    "live_list_fact_checks",
    "live_list_soundbites",
    "live_list_sports_widgets",
    "live_create_poll",
    "live_create_soundbite",
    "live_publish_sports_card",
    "live_push_showcase",
  ];
  for (const retired of removedTools) {
    assert.equal(byName.has(retired), false, retired + " must be removed");
    const callRes = await call(retired, {
      community_handle: "acme",
      roomId,
    });
    assert.equal(callRes.isError, true, retired + " must fail on tools/call");
  }
  assert.equal(calls.length, 0);

  for (const kept of [
    "live_list_widgets",
    "live_publish_widget",
    "live_pin_widget",
    "live_unpin_widget",
    "live_dismiss_widget",
    "live_set_widget_expiry",
    "live_generate_poll",
    "live_reopen_poll",
    "live_fact_check",
    "live_get_showcase",
    "live_get_showcase_product",
    "live_activate_showcase_item",
    "live_deactivate_showcase_item",
  ]) {
    assert.ok(byName.has(kept), kept + " must remain present");
  }

  // live_publish_widget schema is a strict top-level object with discriminated widget.oneOf
  const publishTool = byName.get("live_publish_widget");
  assert.equal(publishTool.annotations.readOnlyHint, false);
  assert.equal(publishTool.annotations.destructiveHint, false);
  assert.equal(publishTool.inputSchema.type, "object");
  assert.equal(publishTool.inputSchema.additionalProperties, false);
  assert.deepEqual(publishTool.inputSchema.required, [
    "community_handle",
    "roomId",
    "widget",
  ]);
  const widgetBranches = publishTool.inputSchema.properties.widget.oneOf;
  assert.ok(Array.isArray(widgetBranches), "widget must expose oneOf branches");
  assert.equal(widgetBranches.length, 4);

  const branchByType = new Map(
    widgetBranches.map((branch) => [branch.properties.type.const, branch]),
  );
  assert.deepEqual(
    [...branchByType.keys()].sort(),
    ["poll", "showcase", "soundbite", "sports_stat"],
  );
  for (const [kind, branch] of branchByType) {
    assert.equal(branch.type, "object", kind + " branch must be object");
    assert.equal(
      branch.additionalProperties,
      false,
      kind + " branch must reject extra fields",
    );
    assert.ok(
      typeof branch.description === "string" && branch.description.length > 0,
      kind + " branch must preserve description",
    );
  }
  assert.deepEqual(branchByType.get("poll").required, [
    "type",
    "question",
    "options",
  ]);
  assert.deepEqual(branchByType.get("soundbite").required, [
    "type",
    "statement",
  ]);
  assert.deepEqual(branchByType.get("showcase").required, [
    "type",
    "promotionId",
  ]);
  assert.deepEqual(branchByType.get("sports_stat").required, [
    "type",
    "view",
    "leagueCode",
    "leagueName",
    "subjectId",
    "headline",
    "title",
    "scope",
    "entities",
  ]);

  // live_list_widgets exposes history params with integer bounds 1..1440
  const listWidgetsTool = byName.get("live_list_widgets");
  assert.equal(listWidgetsTool.annotations.readOnlyHint, true);
  assert.equal(listWidgetsTool.inputSchema.type, "object");
  assert.equal(listWidgetsTool.inputSchema.additionalProperties, false);
  const listProps = listWidgetsTool.inputSchema.properties;
  assert.equal(listProps.includeHistory.type, "boolean");
  assert.equal(listProps.lookbackMinutes.type, "integer");
  assert.equal(listProps.lookbackMinutes.minimum, 1);
  assert.equal(listProps.lookbackMinutes.maximum, 1440);
  assert.equal(listProps.includeExpired.type, "boolean");
  assert.equal(listProps.includeDismissed.type, "boolean");
  assert.equal(listProps.limit.type, "integer");
  assert.equal(listProps.widgetTypes.type, "array");

  // 2. Real MCP calls to live_publish_widget for all 4 widget types unwrap widget onto flat wire payload
  const sampleSports = {
    type: "sports_stat",
    view: "standings",
    leagueCode: "NBA",
    leagueName: "NBA",
    subjectId: "team_bos",
    headline: { subject: "BOS", value: "1st East" },
    title: "Eastern Conference",
    scope: "Regular Season",
    entities: [
      { id: "team_bos", kind: "team", code: "BOS", name: "Boston" },
      { id: "team_nyk", kind: "team", code: "NYK", name: "New York" },
    ],
    tables: [
      {
        title: "Atlantic",
        columns: ["W", "L"],
        rows: [{ entityId: "team_bos", values: ["24", "7"] }],
      },
    ],
    placement: "compact",
    durationSeconds: 45,
  };
  const validWidgets = [
    {
      widget: {
        type: "poll",
        question: "Q?",
        options: ["A", "B"],
        durationSeconds: 60,
      },
      expectedResult: {
        type: "poll",
        widgetId: "wid_poll_2",
        question: "Q?",
        options: ["A", "B"],
        pollClosesAt: "2026-12-27T18:10:45Z",
        highlightUntil: "2026-12-27T18:11:00Z",
      },
    },
    {
      widget: {
        type: "soundbite",
        statement: "Ship clean contracts.",
        rationale: "Key takeaway",
        durationSeconds: 30,
      },
      expectedResult: {
        type: "soundbite",
        widgetId: "wid_sb_1",
        statement: "Ship clean contracts.",
        highlightUntil: "2026-12-27T18:11:00Z",
      },
    },
    {
      widget: {
        type: "showcase",
        promotionId: "promo_42",
        discountId: "99",
        durationSeconds: 60,
        triggerMessage: "Drop now!",
      },
      expectedResult: {
        type: "showcase",
        widgetId: "wid_sc_1",
        promotionId: "promo_42",
        title: "Creator Hoodie",
        displayDurationSeconds: 60,
        isPinned: false,
        discount: null,
        discountVariantIds: [],
      },
    },
    {
      widget: sampleSports,
      expectedResult: {
        type: "sports_stat",
        widgetId: "wid_sp_1",
        view: "standings",
        leagueCode: "NBA",
        title: "Eastern Conference",
        component: "compact",
        highlightUntil: "2026-12-27T18:11:00Z",
      },
    },
  ];

  for (const { widget, expectedResult } of validWidgets) {
    const res = await call("live_publish_widget", {
      community_handle: "acme",
      roomId,
      widget,
    });
    assert.ok(!res.isError, widget.type + " failed: " + JSON.stringify(res));
    const req = calls.pop();
    assert.deepEqual(await req.json(), {
      roomId,
      operation: "publish_widget",
      arguments: widget,
    });
    assert.deepEqual(res.structuredContent.result, expectedResult);
  }
  assert.equal(calls.length, 0);

  // 3. Injected liveController SDK adapter receives unwrapped flat args on publish_widget
  const sdkPublishCalls = [];
  const { call: sdkCall } = await connect(t, {
    options: {
      controllerOperations: ["publish_widget"],
      liveController: ({ communityHandle, roomId: boundRoom }) => ({
        communityHandle,
        getBoundRoomId: () => boundRoom ?? null,
        async getState() {
          return baseState;
        },
        async execute(operation, args) {
          sdkPublishCalls.push([operation, args]);
          return {
            roomId: boundRoom,
            communityHandle,
            operation,
            result: {
              type: args.type,
              widgetId: "wid_sdk_1",
              question: args.question,
              options: args.options,
            },
          };
        },
      }),
    },
  });
  const sdkPubRes = await sdkCall("live_publish_widget", {
    community_handle: "acme",
    roomId,
    widget: { type: "poll", question: "SDK?", options: ["Yes", "No"] },
  });
  assert.ok(!sdkPubRes.isError, JSON.stringify(sdkPubRes));
  assert.deepEqual(sdkPublishCalls, [
    [
      "publish_widget",
      { type: "poll", question: "SDK?", options: ["Yes", "No"] },
    ],
  ]);

  // 4. Reject mismatched fields, unnested flat args, invalid discriminator, and out-of-bounds values with 0 fetches
  const badPublishInputs = [
    // Missing widget wrapper / flat top-level fields
    { community_handle: "acme", roomId },
    {
      community_handle: "acme",
      roomId,
      type: "poll",
      question: "Q?",
      options: ["A", "B"],
    },
    // Missing or invalid widget.type
    {
      community_handle: "acme",
      roomId,
      widget: { question: "Q?", options: ["A", "B"] },
    },
    {
      community_handle: "acme",
      roomId,
      widget: { type: "fact_check", statement: "Claim" },
    },
    // Cross-variant mismatched fields
    {
      community_handle: "acme",
      roomId,
      widget: {
        type: "poll",
        question: "Q?",
        options: ["A", "B"],
        statement: "mismatched",
      },
    },
    {
      community_handle: "acme",
      roomId,
      widget: {
        type: "poll",
        question: "Q?",
        options: ["A", "B"],
        promotionId: "promo_1",
      },
    },
    {
      community_handle: "acme",
      roomId,
      widget: {
        type: "soundbite",
        statement: "Quote",
        question: "mismatched",
      },
    },
    {
      community_handle: "acme",
      roomId,
      widget: {
        type: "showcase",
        promotionId: "promo_1",
        options: ["A", "B"],
      },
    },
    {
      community_handle: "acme",
      roomId,
      widget: {
        ...sampleSports,
        question: "mismatched",
      },
    },
    // Per-variant validation bounds preserved
    {
      community_handle: "acme",
      roomId,
      widget: {
        type: "poll",
        question: "Q?",
        options: ["A", "B"],
        durationSeconds: 15,
      },
    },
    {
      community_handle: "acme",
      roomId,
      widget: {
        type: "poll",
        question: "Q?",
        options: ["Only one"],
      },
    },
    {
      community_handle: "acme",
      roomId,
      widget: {
        type: "soundbite",
        statement: "Quote",
        durationSeconds: 301,
      },
    },
    {
      community_handle: "acme",
      roomId,
      widget: {
        type: "showcase",
        promotionId: "promo_1",
        discountId: "not-numeric",
      },
    },
  ];
  for (const badInput of badPublishInputs) {
    const res = await call("live_publish_widget", badInput);
    assert.equal(
      res.isError,
      true,
      "Expected live_publish_widget rejection for: " + JSON.stringify(badInput),
    );
  }
  assert.equal(calls.length, 0);

  // 5. live_list_widgets with history filters and flat typed results (including widgetId: null)
  const listRes = await call("live_list_widgets", {
    community_handle: "acme",
    roomId,
    widgetTypes: ["poll", "fact_check"],
    includeExpired: true,
    includeDismissed: false,
    includeHistory: true,
    lookbackMinutes: 180,
    limit: 25,
  });
  assert.ok(!listRes.isError, JSON.stringify(listRes));
  assert.deepEqual(await calls.pop().json(), {
    roomId,
    operation: "list_widgets",
    arguments: {
      widgetTypes: ["poll", "fact_check"],
      includeExpired: true,
      includeDismissed: false,
      includeHistory: true,
      lookbackMinutes: 180,
      limit: 25,
    },
  });
  const listedWidgets = listRes.structuredContent.result.widgets;
  assert.equal(listedWidgets.length, 2);
  assert.equal(listedWidgets[0].type, "poll");
  assert.equal(listedWidgets[0].widgetId, "wid_poll_1");
  assert.equal(listedWidgets[0].question, "Best language?");
  assert.equal("widgetType" in listedWidgets[0], false);
  assert.equal("summary" in listedWidgets[0], false);
  assert.equal(listedWidgets[1].type, "fact_check");
  assert.equal(listedWidgets[1].widgetId, null);
  assert.equal(
    listedWidgets[1].sentenceSummary,
    "True at standard atmospheric pressure.",
  );

  // Reject invalid list_widgets history args before fetch
  for (const badListArgs of [
    { lookbackMinutes: 0 },
    { lookbackMinutes: 1441 },
    { lookbackMinutes: 12.5 },
    { includeHistory: "yes" },
  ]) {
    const res = await call("live_list_widgets", {
      community_handle: "acme",
      roomId,
      ...badListArgs,
    });
    assert.equal(
      res.isError,
      true,
      "Expected live_list_widgets rejection for: " + JSON.stringify(badListArgs),
    );
  }
  assert.equal(calls.length, 0);

  // 6. Fail closed on legacy widgetType / summary or invalid type / widgetId in responses
  for (const badListResult of [
    { widgets: [{ widgetType: "poll", widgetId: "w1", question: "Q?" }] },
    {
      widgets: [
        { type: "poll", widgetId: "w1", summary: { question: "Q?" } },
      ],
    },
    { widgets: [{ type: "unknown_type", widgetId: "w1" }] },
    { widgets: [{ type: "poll", widgetId: "" }] },
    { widgets: [{ type: "poll", widgetId: 123 }] },
    { ok: true },
  ]) {
    respondImpl = async (req) => {
      const body = await req.json();
      return Response.json({
        roomId: body.roomId,
        communityHandle: "acme",
        operation: "list_widgets",
        result: badListResult,
      });
    };
    const res = await call("live_list_widgets", {
      community_handle: "acme",
      roomId,
    });
    assert.equal(
      res.isError,
      true,
      "list_widgets must reject invalid response: " +
        JSON.stringify(badListResult),
    );
  }

  for (const badPublishResult of [
    { widgetId: "w1", question: "Q?" },
    { type: "showcase", widgetId: "w1", promotionId: "p1" },
    { type: "poll", widgetId: "" },
    { type: "poll", widgetId: null },
    { type: "poll", widgetId: "w1", widgetType: "poll" },
    { type: "poll", widgetId: "w1", summary: { question: "Q?" } },
  ]) {
    respondImpl = async (req) => {
      const body = await req.json();
      return Response.json({
        roomId: body.roomId,
        communityHandle: "acme",
        operation: "publish_widget",
        result: badPublishResult,
      });
    };
    const res = await call("live_publish_widget", {
      community_handle: "acme",
      roomId,
      widget: { type: "poll", question: "Q?", options: ["A", "B"] },
    });
    assert.equal(
      res.isError,
      true,
      "publish_widget must reject invalid response: " +
        JSON.stringify(badPublishResult),
    );
  }
});
