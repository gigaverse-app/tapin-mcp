import assert from "node:assert/strict";
import test from "node:test";
import { compactChatResult, supportsCompactChat } from "../dist/compact.js";

const longAvatarUrl =
  "https://cdn.tapin.example/avatars/0195a1b4-1234-7890-abcd-ef0123456789/profile.jpg?Expires=1893456000&Signature=veryLongSignedTokenValueHere&Key-Pair-Id=KEXAMPLE";
const longAssetUrl =
  "https://cdn.tapin.example/uploads/room-1/deck-2026-final.pdf?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=abcdef0123456789";
const longImageUrl =
  "https://cdn.tapin.example/uploads/room-1/chart.png?X-Amz-Signature=1234567890abcdef";
const longThumbUrl =
  "https://cdn.tapin.example/uploads/room-1/chart-thumb.png?X-Amz-Signature=fedcba0987654321";

function fullMessage(overrides = {}) {
  return {
    messageId: "msg-1",
    createdAt: "2026-05-01T18:00:00Z",
    updatedAt: null,
    deletedAt: null,
    type: "regular",
    text: "Hello everyone!",
    author: {
      name: "Alice Smith",
      image: longAvatarUrl,
      user: {
        id: "0195a1b4-0000-7000-8000-000000000001",
        handle: "alice",
      },
    },
    attachments: [],
    reactionCounts: {},
    heartCount: 0,
    hostHearted: false,
    hostHeartUserIds: [],
    ownHearted: false,
    replyCount: 0,
    parentId: null,
    quotedMessageId: null,
    quotedMessage: null,
    pinned: false,
    pinnedAt: null,
    pinExpires: null,
    featured: false,
    featuredAt: null,
    label: null,
    shadowed: false,
    silent: false,
    qualityScore: null,
    topMessageType: null,
    ...overrides,
  };
}

test("supportsCompactChat identifies supported live chat tools and rejects others safely", () => {
  for (const name of [
    "live_get_chat",
    "live_get_thread_replies",
    "live_get_pinned_messages",
    "live_search_chat",
    "live_get_message",
    "live_send_chat",
    "live_edit_message",
    "live_get_top_messages",
  ]) {
    assert.equal(supportsCompactChat(name), true, name);
  }

  for (const name of [
    "list_communities",
    "list_event_chat",
    "live_upload_chat_attachment",
    "live_delete_message",
    "live_get_current_room",
    "unknown_tool",
    "toString",
    "constructor",
    "__proto__",
  ]) {
    assert.equal(supportsCompactChat(name), false, name);
  }
});

test("live_get_chat compacts representative mixed events, preserves attribution/pagination, and removes URLs and empty fields", () => {
  const input = {
    items: [
      // 1. Standard regular message
      fullMessage(),
      // 2. Author whose name matches handle (deduped) + reactions and hearts
      fullMessage({
        messageId: "msg-2",
        createdAt: "2026-05-01T18:01:00Z",
        text: "Great point!",
        author: {
          name: "bob",
          image: longAvatarUrl,
          user: { id: "u-bob", handle: "bob" },
        },
        reactionCounts: { fire: 3, clap: 0, 100: 1 },
        heartCount: 5,
        hostHearted: true,
        hostHeartUserIds: ["u-host-1"],
        ownHearted: true,
      }),
      // 3. Media-only message with attachments (long URLs removed, useful indicators kept)
      fullMessage({
        messageId: "msg-3",
        createdAt: "2026-05-01T18:02:00Z",
        text: "",
        author: {
          name: "Guest Speaker",
          image: longAvatarUrl,
          user: null,
        },
        attachments: [
          {
            type: "image",
            title: "chart.png",
            mimeType: "image/png",
            imageUrl: longImageUrl,
            thumbUrl: longThumbUrl,
            assetUrl: null,
            fallback: "chart.png",
          },
          {
            type: "file",
            title: "deck.pdf",
            mimeType: "application/pdf",
            assetUrl: longAssetUrl,
            imageUrl: null,
            thumbUrl: null,
            fallback: longAssetUrl,
          },
          {
            imageUrl: longImageUrl,
          },
          {},
        ],
      }),
      // 4. Thread reply with quoted message (nested author URL removed, quotedMessageId not duplicated)
      fullMessage({
        messageId: "msg-4",
        createdAt: "2026-05-01T18:03:00Z",
        type: "reply",
        text: "Totally agree",
        parentId: "msg-1",
        replyCount: 2,
        quotedMessageId: "msg-2",
        quotedMessage: {
          messageId: "msg-2",
          createdAt: "2026-05-01T18:01:00Z",
          text: "Great point!",
          author: {
            name: "Bob Jones",
            image: longAvatarUrl,
            user: { id: "u-bob", handle: "bob" },
          },
        },
      }),
      // 5. Pinned, featured, ranked message with quotedMessageId only
      fullMessage({
        messageId: "msg-5",
        createdAt: "2026-05-01T18:04:00Z",
        updatedAt: "2026-05-01T18:04:30Z",
        text: "Q&A starts now",
        author: {
          name: null,
          image: longAvatarUrl,
          user: { id: "u-mod", handle: null },
        },
        quotedMessageId: "msg-1",
        quotedMessage: null,
        pinned: true,
        pinnedAt: "2026-05-01T18:04:05Z",
        pinExpires: "2026-05-01T18:34:05Z",
        featured: true,
        featuredAt: "2026-05-01T18:04:10Z",
        label: "Host",
        qualityScore: 0.94,
        topMessageType: "top_message",
      }),
      // 6. System message (null author)
      fullMessage({
        messageId: "msg-6",
        createdAt: "2026-05-01T18:05:00Z",
        type: "system",
        text: "Recording started",
        author: null,
      }),
      // 7. Deleted message (all-null author omitted)
      fullMessage({
        messageId: "msg-7",
        createdAt: "2026-05-01T18:06:00Z",
        deletedAt: "2026-05-01T18:06:15Z",
        type: "deleted",
        text: "",
        author: { name: null, image: longAvatarUrl, user: null },
      }),
      // 8. Sparse message with missing optional/required fields
      {
        messageId: "msg-8",
        text: "Sparse message",
      },
      // 9. Unknown event object inside items preserved safely
      {
        event: "custom_notice",
        code: "slow_mode",
      },
    ],
    nextCursor: "cursor-page-2",
    threadsEnabled: true,
    uploadsEnabled: false,
  };

  const snapshot = structuredClone(input);
  const result = compactChatResult("live_get_chat", input);

  // Input must not be mutated.
  assert.deepEqual(input, snapshot);

  // No long URLs anywhere in the serialized compact output.
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes("https://"), false);

  assert.deepEqual(result, {
    items: [
      {
        messageId: "msg-1",
        createdAt: "2026-05-01T18:00:00Z",
        author: {
          id: "0195a1b4-0000-7000-8000-000000000001",
          handle: "alice",
          name: "Alice Smith",
        },
        text: "Hello everyone!",
      },
      {
        messageId: "msg-2",
        createdAt: "2026-05-01T18:01:00Z",
        author: { id: "u-bob", handle: "bob" },
        text: "Great point!",
        reactionCounts: { fire: 3, 100: 1 },
        heartCount: 5,
        hostHearted: true,
        hostHeartUserIds: ["u-host-1"],
        ownHearted: true,
      },
      {
        messageId: "msg-3",
        createdAt: "2026-05-01T18:02:00Z",
        author: { name: "Guest Speaker" },
        attachments: [
          { type: "image", title: "chart.png", mimeType: "image/png" },
          { type: "file", title: "deck.pdf", mimeType: "application/pdf" },
          { type: "image" },
        ],
      },
      {
        messageId: "msg-4",
        createdAt: "2026-05-01T18:03:00Z",
        type: "reply",
        author: {
          id: "0195a1b4-0000-7000-8000-000000000001",
          handle: "alice",
          name: "Alice Smith",
        },
        text: "Totally agree",
        replyCount: 2,
        parentId: "msg-1",
        quotedMessage: {
          messageId: "msg-2",
          createdAt: "2026-05-01T18:01:00Z",
          author: { id: "u-bob", handle: "bob", name: "Bob Jones" },
          text: "Great point!",
        },
      },
      {
        messageId: "msg-5",
        createdAt: "2026-05-01T18:04:00Z",
        updatedAt: "2026-05-01T18:04:30Z",
        author: { id: "u-mod" },
        text: "Q&A starts now",
        quotedMessageId: "msg-1",
        pinned: true,
        pinnedAt: "2026-05-01T18:04:05Z",
        pinExpires: "2026-05-01T18:34:05Z",
        featured: true,
        featuredAt: "2026-05-01T18:04:10Z",
        label: "Host",
        qualityScore: 0.94,
        topMessageType: "top_message",
      },
      {
        messageId: "msg-6",
        createdAt: "2026-05-01T18:05:00Z",
        type: "system",
        text: "Recording started",
      },
      {
        messageId: "msg-7",
        createdAt: "2026-05-01T18:06:00Z",
        deletedAt: "2026-05-01T18:06:15Z",
        type: "deleted",
      },
      {
        messageId: "msg-8",
        text: "Sparse message",
      },
      {
        event: "custom_notice",
        code: "slow_mode",
      },
    ],
    nextCursor: "cursor-page-2",
    threadsEnabled: true,
    uploadsEnabled: false,
  });
});

test("live chat page tools omit null nextCursor and null room flags", () => {
  const page = {
    items: [fullMessage({ messageId: "p-1", text: "Pinned" })],
    nextCursor: null,
    threadsEnabled: null,
    uploadsEnabled: null,
  };
  for (const toolName of [
    "live_get_chat",
    "live_get_thread_replies",
    "live_get_pinned_messages",
    "live_search_chat",
  ]) {
    assert.deepEqual(compactChatResult(toolName, page), {
      items: [
        {
          messageId: "p-1",
          createdAt: "2026-05-01T18:00:00Z",
          author: {
            id: "0195a1b4-0000-7000-8000-000000000001",
            handle: "alice",
            name: "Alice Smith",
          },
          text: "Pinned",
        },
      ],
    });
  }
});

test("live_send_chat and live_edit_message return IDs without echoing the sent message", () => {
  const sent = fullMessage({
    messageId: "msg-sent-1",
    createdAt: "2026-05-01T18:10:00Z",
    updatedAt: "2026-05-01T18:10:00Z",
    text: "Welcome!",
    parentId: "msg-root",
    quotedMessage: {
      messageId: "msg-quote",
      text: "Hello?",
      author: {
        name: "Viewer",
        image: longAvatarUrl,
        user: { id: "u-v", handle: "viewer" },
      },
    },
    attachments: [
      {
        type: "image",
        title: "banner.png",
        mimeType: "image/png",
        imageUrl: longImageUrl,
        fallback: "Event banner",
      },
    ],
    reactionCounts: { love: 2 },
    heartCount: 2,
    pinned: true,
    featured: true,
    silent: true,
    qualityScore: 0.8,
  });

  assert.deepEqual(compactChatResult("live_send_chat", sent), {
    messageId: "msg-sent-1",
    createdAt: "2026-05-01T18:10:00Z",
    parentId: "msg-root",
    quotedMessageId: "msg-quote",
    silent: true,
  });

  const edited = fullMessage({
    messageId: "msg-sent-1",
    createdAt: "2026-05-01T18:10:00Z",
    updatedAt: "2026-05-01T18:11:00Z",
    text: "Welcome everyone!",
  });

  assert.deepEqual(compactChatResult("live_edit_message", edited), {
    messageId: "msg-sent-1",
    createdAt: "2026-05-01T18:10:00Z",
    updatedAt: "2026-05-01T18:11:00Z",
  });
});

test("live_get_message and live_get_top_messages compact single and grouped messages", () => {
  const single = fullMessage({
    messageId: "msg-single",
    text: "One message",
    shadowed: true,
  });
  assert.deepEqual(compactChatResult("live_get_message", single), {
    messageId: "msg-single",
    createdAt: "2026-05-01T18:00:00Z",
    author: {
      id: "0195a1b4-0000-7000-8000-000000000001",
      handle: "alice",
      name: "Alice Smith",
    },
    text: "One message",
    shadowed: true,
  });

  const top = {
    topMessages: [
      fullMessage({
        messageId: "top-1",
        text: "Best comment",
        qualityScore: 0.91,
        topMessageType: "top_message",
      }),
    ],
    topQuestions: [
      fullMessage({
        messageId: "q-1",
        text: "How does it work?",
        qualityScore: 0.88,
        topMessageType: "top_question",
      }),
    ],
  };

  assert.deepEqual(compactChatResult("live_get_top_messages", top), {
    topMessages: [
      {
        messageId: "top-1",
        createdAt: "2026-05-01T18:00:00Z",
        author: {
          id: "0195a1b4-0000-7000-8000-000000000001",
          handle: "alice",
          name: "Alice Smith",
        },
        text: "Best comment",
        qualityScore: 0.91,
        topMessageType: "top_message",
      },
    ],
    topQuestions: [
      {
        messageId: "q-1",
        createdAt: "2026-05-01T18:00:00Z",
        author: {
          id: "0195a1b4-0000-7000-8000-000000000001",
          handle: "alice",
          name: "Alice Smith",
        },
        text: "How does it work?",
        qualityScore: 0.88,
        topMessageType: "top_question",
      },
    ],
  });
});

test("keeps error objects, unknown shapes, primitives, and unsupported tools untouched", () => {
  const problem = {
    type: "https://api.tapin.io/problems/stale-room",
    title: "Conflict",
    status: 409,
    detail: "This is no longer the live room.",
  };
  const mcpError = {
    isError: true,
    content: [{ type: "text", text: "TapIn returned HTTP 409." }],
  };
  const genericError = { error: "unauthorized" };
  const unknownShape = { status: "ok", unexpected: { nested: [] } };

  for (const toolName of [
    "live_get_chat",
    "live_send_chat",
    "live_get_message",
    "live_get_top_messages",
  ]) {
    assert.deepEqual(compactChatResult(toolName, problem), problem);
    assert.deepEqual(compactChatResult(toolName, mcpError), mcpError);
    assert.deepEqual(compactChatResult(toolName, genericError), genericError);
    assert.deepEqual(compactChatResult(toolName, unknownShape), unknownShape);
    assert.equal(compactChatResult(toolName, null), null);
    assert.equal(compactChatResult(toolName, undefined), undefined);
    assert.equal(compactChatResult(toolName, "plain text"), "plain text");
    assert.equal(compactChatResult(toolName, 42), 42);
    assert.deepEqual(compactChatResult(toolName, [1, 2]), [1, 2]);
  }

  const page = { items: [fullMessage()], nextCursor: "abc" };
  assert.deepEqual(compactChatResult("list_communities", page), page);
});

test("handles empty pages, non-object items, stale unpinned timestamps, @handle names, and unknown items sharing a default key", () => {
  assert.deepEqual(
    compactChatResult("live_get_chat", {
      items: [],
      nextCursor: "cursor-empty-page",
    }),
    { items: [], nextCursor: "cursor-empty-page" },
  );

  assert.deepEqual(
    compactChatResult("live_get_chat", {
      items: [
        null,
        { featured: false, customData: "keep-me" },
        fullMessage({
          messageId: "msg-at",
          author: {
            name: "@alice",
            image: longAvatarUrl,
            user: { id: "u-1", handle: "alice" },
          },
          pinned: false,
          pinnedAt: "2026-05-01T17:00:00Z",
          featured: false,
          featuredAt: "2026-05-01T17:01:00Z",
        }),
      ],
      nextCursor: null,
    }),
    {
      items: [
        null,
        { featured: false, customData: "keep-me" },
        {
          messageId: "msg-at",
          createdAt: "2026-05-01T18:00:00Z",
          author: { id: "u-1", handle: "alice" },
          text: "Hello everyone!",
        },
      ],
    },
  );
});
