import assert from "node:assert/strict";
import test from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/server";
import { bindings } from "../dist/generated.js";
import { compactTool } from "../dist/catalog.js";
import { supportsCompactChat } from "../dist/compact.js";
import {
  chatImageToolName,
  handleLiveGetChatImage,
  liveGetChatImageTool,
  maxChatAttachmentIndex,
  maxChatImageBytes,
  resolveTrustedMediaHosts,
  validateChatImageUrl,
} from "../dist/chat-image.js";

const COMMUNITY_ID = "0197f3c2-5a1b-7c3d-8e4f-0123456789ab";
const ROOM_ID = "room_live_1";
const MESSAGE_ID = "msg-chat-42";
const SECRET_API_KEY = "tapin_secret_api_key_do_not_leak";
const SIGNED_TOKEN = "SigSecretTokenValue987654321";
const TRUSTED_GIF_URL = `https://us-east.stream-io-cdn.com/12345/images/wave.gif?Expires=1893456000&Signature=${SIGNED_TOKEN}`;
const TRUSTED_PNG_URL = `https://eu-west.stream-io-cdn.com/12345/images/chart.png?Signature=${SIGNED_TOKEN}`;
const TRUSTED_JPG_URL = `https://chat.getstream.io/12345/images/photo.jpg?Signature=${SIGNED_TOKEN}`;
const TRUSTED_WEBP_URL = `https://stream-io-cdn.com/12345/images/sticker.webp?Signature=${SIGNED_TOKEN}`;

const messageBinding = bindings.find((b) => b.tool.name === "live_get_message");
assert.ok(messageBinding, "live_get_message binding must exist");

const sendChatBinding = bindings.find((b) => b.tool.name === "live_send_chat");
assert.ok(sendChatBinding, "live_send_chat binding must exist");

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

function makePng(width = 2, height = 2) {
  const buf = Buffer.alloc(24);
  Buffer.from("89504e470d0a1a0a", "hex").copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeJpeg() {
  return Buffer.from("ffd8ffe000104a46494600010100000100010000ffd9", "hex");
}

function makeWebp() {
  const buf = Buffer.alloc(20);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(12, 4);
  buf.write("WEBPVP8 ", 8, "ascii");
  return buf;
}

// Minimal two-frame animated GIF89a with NETSCAPE2.0 loop block and 0x3b trailer.
function makeAnimatedGif(width = 2, height = 2) {
  const header = Buffer.alloc(13);
  header.write("GIF89a", 0, "ascii");
  header.writeUInt16LE(width, 6);
  header.writeUInt16LE(height, 8);
  header[10] = 0x80; // Global color table flag (2 colors)
  header[11] = 0x00;
  header[12] = 0x00;
  const gct = Buffer.from([0x00, 0x00, 0x00, 0xff, 0xff, 0xff]);
  const appExt = Buffer.from([
    0x21, 0xff, 0x0b, 0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32,
    0x2e, 0x30, 0x03, 0x01, 0x00, 0x00, 0x00,
  ]);
  const frame1 = Buffer.from([
    0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00, 0x2c, 0x00, 0x00, 0x00,
    0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00,
  ]);
  const frame2 = Buffer.from([
    0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00, 0x2c, 0x00, 0x00, 0x00,
    0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x4c, 0x01, 0x00,
  ]);
  const trailer = Buffer.from([0x3b]);
  return Buffer.concat([header, gct, appExt, frame1, frame2, trailer]);
}

function makeMessage(attachments, overrides = {}) {
  return {
    messageId: MESSAGE_ID,
    createdAt: "2026-12-31T18:00:00Z",
    text: "Check out this media",
    attachments,
    ...overrides,
  };
}

function assertNoSensitiveLeak(result, extras = []) {
  const serialized = JSON.stringify(result);
  for (const needle of [
    SECRET_API_KEY,
    SIGNED_TOKEN,
    "stream-io-cdn.com",
    "getstream.io",
    "evil.example",
    "169.254.169.254",
    "/etc/passwd",
    ...extras,
  ]) {
    assert.equal(
      serialized.includes(needle),
      false,
      `Result must not expose "${needle}": ${serialized}`,
    );
  }
}

test("tool definition is read-only, schema-strict, catalog-compatible, and avoids invalid tool refs", () => {
  assert.equal(liveGetChatImageTool.name, chatImageToolName);
  assert.equal(liveGetChatImageTool.name, "live_get_chat_image");
  assert.deepEqual(liveGetChatImageTool.annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  });
  assert.equal(liveGetChatImageTool.outputSchema, undefined);
  assert.equal(liveGetChatImageTool.inputSchema.additionalProperties, false);
  assert.deepEqual(liveGetChatImageTool.inputSchema.required, [
    "community_id",
    "room_id",
    "message_id",
  ]);
  assert.deepEqual(
    Object.keys(liveGetChatImageTool.inputSchema.properties ?? {}).sort(),
    ["attachment_index", "community_id", "message_id", "room_id"],
  );
  assert.equal(supportsCompactChat(chatImageToolName), false);

  // Description only references tools present on both read-only and full grants.
  const readLiveNames = new Set(
    bindings
      .filter((b) => b.method === "GET" && b.tool.name.startsWith("live_"))
      .map((b) => b.tool.name),
  );
  const serialized = JSON.stringify(liveGetChatImageTool);
  for (const [, ref] of serialized.matchAll(/`(live_[a-z_]+)`/g)) {
    assert.ok(
      readLiveNames.has(ref),
      `Unknown read-only live tool ref: ${ref}`,
    );
  }
  assert.match(liveGetChatImageTool.description ?? "", /may not animate GIFs/i);

  const compacted = compactTool(liveGetChatImageTool);
  assert.equal(compacted.name, "live_get_chat_image");
  assert.equal(compacted.annotations?.readOnlyHint, true);
});

test("downloads PNG, JPEG, WebP, and animated GIF verbatim as MCP image content on both grants", async () => {
  const gifBytes = makeAnimatedGif();
  const pngBytes = makePng();
  const jpgBytes = makeJpeg();
  const webpBytes = makeWebp();

  const cases = [
    {
      access: "read-only",
      url: TRUSTED_GIF_URL,
      bytes: gifBytes,
      httpType: "image/gif",
      expectedMime: "image/gif",
      attachment: {
        type: "image",
        imageUrl: TRUSTED_GIF_URL,
        thumbUrl: TRUSTED_PNG_URL,
        mimeType: "image/gif",
      },
      attachmentIndex: undefined,
    },
    {
      access: "full",
      url: TRUSTED_PNG_URL,
      bytes: pngBytes,
      httpType: "image/png; charset=binary",
      expectedMime: "image/png",
      attachment: {
        type: "image",
        imageUrl: null,
        assetUrl: TRUSTED_PNG_URL,
        mimeType: "image/png",
      },
      attachmentIndex: 1,
    },
    {
      access: "read-only",
      url: TRUSTED_JPG_URL,
      bytes: jpgBytes,
      httpType: "image/jpg",
      expectedMime: "image/jpeg",
      attachment: {
        type: "image",
        imageUrl: null,
        assetUrl: null,
        thumbUrl: TRUSTED_JPG_URL,
        mimeType: "image/jpg",
      },
      attachmentIndex: 0,
    },
    {
      access: "full",
      url: TRUSTED_WEBP_URL,
      bytes: webpBytes,
      httpType: "application/octet-stream",
      expectedMime: "image/webp",
      attachment: {
        // Omitted type with imageUrl (matches compact.ts inference)
        imageUrl: TRUSTED_WEBP_URL,
      },
      attachmentIndex: 0,
    },
  ];

  for (const tc of cases) {
    const apiRequests = [];
    const mediaRequests = [];
    const attachments =
      tc.attachmentIndex === 1
        ? [
            {
              type: "file",
              assetUrl: "https://us-east.stream-io-cdn.com/12345/files/a.pdf",
              mimeType: "application/pdf",
            },
            tc.attachment,
          ]
        : [tc.attachment];

    const args = {
      community_id: COMMUNITY_ID,
      room_id: ROOM_ID,
      message_id: MESSAGE_ID,
      ...(tc.attachmentIndex !== undefined
        ? { attachment_index: tc.attachmentIndex }
        : {}),
    };

    const result = await handleLiveGetChatImage(
      messageBinding,
      args,
      { access: tc.access, apiKey: SECRET_API_KEY },
      {
        fetch: async (url, init) => {
          apiRequests.push({ url: String(url), init });
          return Response.json(makeMessage(attachments));
        },
        chatImageMedia: {
          lookup: publicLookup,
          fetch: async (url, init) => {
            mediaRequests.push({ url: String(url), init });
            return new Response(tc.bytes, {
              status: 200,
              headers: {
                "content-type": tc.httpType,
                "content-length": String(tc.bytes.byteLength),
              },
            });
          },
        },
      },
    );

    assert.equal(result.isError, undefined, tc.expectedMime);
    assert.equal(result.structuredContent, undefined);
    assert.equal(result.content.length, 1);
    assert.equal(result.content[0]?.type, "image");
    assert.equal(result.content[0]?.mimeType, tc.expectedMime);
    assert.deepEqual(
      Buffer.from(result.content[0]?.data ?? "", "base64"),
      tc.bytes,
      `Original bytes must be preserved for ${tc.expectedMime}`,
    );
    assertNoSensitiveLeak(result);

    // Verify TapIn API call used authorized live_get_message binding cleanly.
    assert.equal(apiRequests.length, 1);
    assert.equal(
      apiRequests[0].url,
      `https://api.tapin.io/v1/communities/${COMMUNITY_ID}/live/${ROOM_ID}/chat/messages/${MESSAGE_ID}`,
    );
    assert.equal(
      new Headers(apiRequests[0].init?.headers).get("authorization"),
      `Api-Key ${SECRET_API_KEY}`,
    );
    assert.equal(apiRequests[0].init?.redirect, "error");

    // Verify media download sent zero credentials, manual redirects, and exact authorized URL.
    assert.equal(mediaRequests.length, 1);
    assert.equal(mediaRequests[0].url, tc.url);
    assert.equal(mediaRequests[0].init?.method, "GET");
    assert.equal(mediaRequests[0].init?.redirect, "manual");
    assert.equal(mediaRequests[0].init?.credentials, "omit");
    const mediaHeaders = new Headers(mediaRequests[0].init?.headers);
    assert.equal(mediaHeaders.get("authorization"), null);
    assert.equal(mediaHeaders.get("cookie"), null);
  }
});

test("enforces exact HTTPS media origins and fails closed on empty/invalid origin config", () => {
  assert.equal(validateChatImageUrl(TRUSTED_GIF_URL).ok, true);
  assert.equal(validateChatImageUrl(TRUSTED_JPG_URL).ok, true);
  assert.equal(validateChatImageUrl(TRUSTED_WEBP_URL).ok, true);

  for (const badUrl of [
    "https://evil.example/a.png",
    "https://stream-io-cdn.com.evil.example/a.png",
    "https://evil-stream-io-cdn.com/a.png",
    "https://media.giphy.com/media/abc/giphy.gif",
    "http://us-east.stream-io-cdn.com/a.png",
    "https://us-east.stream-io-cdn.com:8443/a.png",
    "https://user:pass@us-east.stream-io-cdn.com/a.png",
    "https://127.0.0.1/a.png",
    "https://[::1]/a.png",
    "https://us-east.stream-io-cdn.com./a.png",
    "file:///etc/passwd",
    "data:image/png;base64,iVBORw0KGgo=",
    "javascript:alert(1)",
    "/12345/images/a.png",
    "//us-east.stream-io-cdn.com/a.png",
    "https://us-east.stream-io-cdn.com/a.png\r\nX-Injected: 1",
    `https://us-east.stream-io-cdn.com/${"a".repeat(2100)}.png`,
  ]) {
    const res = validateChatImageUrl(badUrl);
    assert.equal(res.ok, false, `Expected rejection for ${badUrl}`);
    assertNoSensitiveLeak(res, [badUrl]);
  }

  // Exact origin override matches ONLY that exact HTTPS origin (no sibling or subdomain).
  const exactOnly = { allowedOrigins: ["https://us-east.stream-io-cdn.com"] };
  assert.equal(validateChatImageUrl(TRUSTED_GIF_URL, exactOnly).ok, true);
  assert.equal(
    validateChatImageUrl(
      "https://us-east.stream-io-cdn.com:443/a.png",
      exactOnly,
    ).ok,
    true,
  );
  assert.equal(validateChatImageUrl(TRUSTED_PNG_URL, exactOnly).ok, false);
  assert.equal(
    validateChatImageUrl(
      "https://sub.us-east.stream-io-cdn.com/a.png",
      exactOnly,
    ).ok,
    false,
  );

  // Invalid/empty allowedOrigins fail closed.
  assert.deepEqual(resolveTrustedMediaHosts([]), []);
  assert.deepEqual(
    resolveTrustedMediaHosts([
      "http://us-east.stream-io-cdn.com",
      "https://us-east.stream-io-cdn.com:8443",
      "https://us-east.stream-io-cdn.com/path",
      "https://us-east.stream-io-cdn.com/",
      "https://user:pass@us-east.stream-io-cdn.com",
      "https://127.0.0.1",
      "https://localhost",
    ]),
    [],
  );
  const disabled = validateChatImageUrl(TRUSTED_GIF_URL, {
    allowedOrigins: [],
  });
  assert.equal(disabled.ok, false);
});

test("rejects arbitrary user URLs, invalid args, wrong binding, invalid grant, and invalid config before any network call", async () => {
  let apiCalls = 0;
  let mediaCalls = 0;
  const opts = {
    fetch: async () => {
      apiCalls++;
      return Response.json(makeMessage([]));
    },
    chatImageMedia: {
      lookup: publicLookup,
      fetch: async () => {
        mediaCalls++;
        return new Response(makePng(), { status: 200 });
      },
    },
  };
  const validArgs = {
    community_id: COMMUNITY_ID,
    room_id: ROOM_ID,
    message_id: MESSAGE_ID,
  };
  const grant = { access: "read-only", apiKey: SECRET_API_KEY };

  // Wrong or missing binding
  assert.equal(
    (await handleLiveGetChatImage(undefined, validArgs, grant, opts)).isError,
    true,
  );
  assert.equal(
    (await handleLiveGetChatImage(sendChatBinding, validArgs, grant, opts))
      .isError,
    true,
  );

  // Invalid grant
  assert.equal(
    (
      await handleLiveGetChatImage(
        messageBinding,
        validArgs,
        { access: "admin", apiKey: SECRET_API_KEY },
        opts,
      )
    ).isError,
    true,
  );
  assert.equal(
    (
      await handleLiveGetChatImage(
        messageBinding,
        validArgs,
        { access: "read-only", apiKey: "bad key" },
        opts,
      )
    ).isError,
    true,
  );

  // Arbitrary user URLs / extra keys / local file params / connector flags
  for (const badArgs of [
    null,
    [],
    { ...validArgs, url: TRUSTED_GIF_URL },
    { ...validArgs, imageUrl: TRUSTED_GIF_URL },
    { ...validArgs, image_url: TRUSTED_GIF_URL },
    { ...validArgs, sourceUrl: TRUSTED_GIF_URL },
    { ...validArgs, filePath: "/etc/passwd" },
    { ...validArgs, picture_path: "/etc/passwd" },
    { ...validArgs, full: true },
    { ...validArgs, attachment_index: -1 },
    { ...validArgs, attachment_index: 0.5 },
    { ...validArgs, attachment_index: Number.NaN },
    { ...validArgs, attachment_index: Number.POSITIVE_INFINITY },
    { ...validArgs, attachment_index: "0" },
    { ...validArgs, attachment_index: null },
    { ...validArgs, attachment_index: true },
    { ...validArgs, attachment_index: maxChatAttachmentIndex + 1 },
    { community_id: "not-a-uuid", room_id: ROOM_ID, message_id: MESSAGE_ID },
    {
      community_id: COMMUNITY_ID,
      room_id: "../escape",
      message_id: MESSAGE_ID,
    },
    { community_id: COMMUNITY_ID, room_id: ROOM_ID, message_id: "bad/id" },
    { room_id: ROOM_ID, message_id: MESSAGE_ID },
  ]) {
    const res = await handleLiveGetChatImage(
      messageBinding,
      badArgs,
      grant,
      opts,
    );
    assert.equal(res.isError, true, JSON.stringify(badArgs));
    assertNoSensitiveLeak(res);
  }

  // Disabled / invalid media config fails closed before API call
  for (const badMedia of [
    { allowedOrigins: [] },
    { timeoutMs: 0 },
    { timeoutMs: -5 },
    { timeoutMs: Number.NaN },
    { maxBytes: 0 },
    { maxBytes: -10 },
  ]) {
    const res = await handleLiveGetChatImage(messageBinding, validArgs, grant, {
      ...opts,
      chatImageMedia: { ...opts.chatImageMedia, ...badMedia },
    });
    assert.equal(res.isError, true, JSON.stringify(badMedia));
    assertNoSensitiveLeak(res);
  }

  assert.equal(apiCalls, 0);
  assert.equal(mediaCalls, 0);
});

test("propagates redacted TapIn API failures without attempting media download", async () => {
  let mediaCalls = 0;
  for (const [status, body, expected] of [
    [403, '{"detail":"secret-tenant"}', /HTTP 403/],
    [404, '{"detail":"cross-room-id"}', /HTTP 404/],
    [
      409,
      '{"type":"https://api.tapin.io/problems/stale-room","detail":"secret-room"}',
      /HTTP 409.*live_get_current_room/,
    ],
    [502, "internal stack trace", /HTTP 502/],
  ]) {
    const res = await handleLiveGetChatImage(
      messageBinding,
      { community_id: COMMUNITY_ID, room_id: ROOM_ID, message_id: MESSAGE_ID },
      { access: "read-only", apiKey: SECRET_API_KEY },
      {
        fetch: async () =>
          new Response(body, {
            status,
            headers: { "content-type": "application/problem+json" },
          }),
        chatImageMedia: {
          lookup: publicLookup,
          fetch: async () => {
            mediaCalls++;
            return new Response(makePng(), { status: 200 });
          },
        },
      },
    );
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, expected);
    assertNoSensitiveLeak(res, [
      "secret-tenant",
      "cross-room-id",
      "secret-room",
      "stack trace",
    ]);
  }
  assert.equal(mediaCalls, 0);
});

test("rejects missing, out-of-range, non-image, and untrusted-origin attachments without fetching media", async () => {
  let mediaCalls = 0;
  const cases = [
    { name: "empty attachments", attachments: [], match: /no attachments/i },
    {
      name: "out-of-range index",
      attachments: [{ type: "image", imageUrl: TRUSTED_GIF_URL }],
      index: 1,
      match: /out of range/i,
    },
    {
      name: "non-object attachment entry",
      attachments: [null],
      match: /requested index is invalid/i,
    },
    {
      name: "pdf file attachment",
      attachments: [
        {
          type: "file",
          assetUrl: "https://us-east.stream-io-cdn.com/12345/files/deck.pdf",
          mimeType: "application/pdf",
        },
      ],
      match: /not an image/i,
    },
    {
      name: "video attachment with thumbUrl",
      attachments: [
        {
          type: "video",
          assetUrl: "https://us-east.stream-io-cdn.com/12345/video/clip.mp4",
          thumbUrl: TRUSTED_PNG_URL,
          mimeType: "video/mp4",
        },
      ],
      match: /not an image/i,
    },
    {
      name: "svg mimeType",
      attachments: [
        {
          type: "image",
          imageUrl: "https://us-east.stream-io-cdn.com/12345/images/x.svg",
          mimeType: "image/svg+xml",
        },
      ],
      match: /not a supported image type/i,
    },
    {
      name: "image with no url",
      attachments: [{ type: "image", title: "missing.png" }],
      match: /no downloadable image URL/i,
    },
    {
      name: "untrusted primary imageUrl does not fall back to trusted thumbUrl",
      attachments: [
        {
          type: "image",
          imageUrl: "https://evil.example/payload.png",
          thumbUrl: TRUSTED_PNG_URL,
        },
      ],
      match: /trusted HTTPS media origin/i,
    },
    {
      name: "local file URL rejected even when localFiles is true",
      attachments: [{ type: "image", imageUrl: "file:///etc/passwd" }],
      localFiles: true,
      match: /trusted HTTPS media origin/i,
    },
  ];

  for (const tc of cases) {
    const res = await handleLiveGetChatImage(
      messageBinding,
      {
        community_id: COMMUNITY_ID,
        room_id: ROOM_ID,
        message_id: MESSAGE_ID,
        ...(tc.index !== undefined ? { attachment_index: tc.index } : {}),
      },
      { access: "full", apiKey: SECRET_API_KEY },
      {
        localFiles: tc.localFiles ?? false,
        fetch: async () => Response.json(makeMessage(tc.attachments)),
        chatImageMedia: {
          lookup: publicLookup,
          fetch: async () => {
            mediaCalls++;
            return new Response(makePng(), { status: 200 });
          },
        },
      },
    );
    assert.equal(res.isError, true, tc.name);
    assert.match(res.content[0].text, tc.match, tc.name);
    assertNoSensitiveLeak(res);
  }
  assert.equal(mediaCalls, 0);
});

test("rejects redirects, DNS SSRF private IPs, oversized responses, timeouts, and invalid/spoofed magic bytes", async () => {
  const callWithMedia = (mediaOverrides, signal) =>
    handleLiveGetChatImage(
      messageBinding,
      { community_id: COMMUNITY_ID, room_id: ROOM_ID, message_id: MESSAGE_ID },
      { access: "read-only", apiKey: SECRET_API_KEY },
      {
        fetch: async () =>
          Response.json(
            makeMessage([{ type: "image", imageUrl: TRUSTED_GIF_URL }]),
          ),
        chatImageMedia: {
          lookup: publicLookup,
          ...mediaOverrides,
        },
      },
      signal,
    );

  // 1. HTTP redirects (301/302/303/307/308) are never followed and Location is never leaked.
  for (const status of [301, 302, 303, 307, 308]) {
    let hops = 0;
    const res = await callWithMedia({
      fetch: async () => {
        hops++;
        return new Response(null, {
          status,
          headers: { location: "https://internal.secret.local/metadata" },
        });
      },
    });
    assert.equal(res.isError, true, `status ${status}`);
    assert.equal(hops, 1, `status ${status} must not follow redirect`);
    assert.match(res.content[0].text, /redirects are not allowed/i);
    assertNoSensitiveLeak(res, ["internal.secret.local", "metadata"]);
  }

  // 2. Non-standard custom fetch that silently followed a redirect (response.redirected === true).
  {
    const fakeRedirected = new Response(makeAnimatedGif(), {
      status: 200,
      headers: { "content-type": "image/gif" },
    });
    Object.defineProperty(fakeRedirected, "redirected", { value: true });
    const res = await callWithMedia({ fetch: async () => fakeRedirected });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /redirects are not allowed/i);
    assertNoSensitiveLeak(res);
  }

  // 3. DNS SSRF: private/loopback/link-local/metadata/IPv6-ULA/IPv4-mapped IPs rejected before fetch.
  for (const entry of [
    { address: "127.0.0.1", family: 4 },
    { address: "10.0.0.5", family: 4 },
    { address: "169.254.169.254", family: 4 },
    { address: "192.168.1.10", family: 4 },
    { address: "::1", family: 6 },
    { address: "fc00::1", family: 6 },
    { address: "::ffff:127.0.0.1", family: 6 },
  ]) {
    let mediaCalls = 0;
    const res = await callWithMedia({
      lookup: async () => [entry],
      fetch: async () => {
        mediaCalls++;
        return new Response(makeAnimatedGif(), { status: 200 });
      },
    });
    assert.equal(res.isError, true, entry.address);
    assert.equal(mediaCalls, 0, entry.address);
    assert.match(res.content[0].text, /private or non-public IP/i);
    assertNoSensitiveLeak(res, [entry.address]);
  }

  // 4. Oversized Content-Length rejected before reading body.
  {
    let bodyRead = false;
    let bodyCancelled = false;
    const stream = new ReadableStream(
      {
        pull() {
          bodyRead = true;
        },
        cancel() {
          bodyCancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const res = await callWithMedia({
      maxBytes: 1024,
      fetch: async () =>
        new Response(stream, {
          status: 200,
          headers: {
            "content-type": "image/gif",
            "content-length": String(maxChatImageBytes + 1),
          },
        }),
    });
    assert.equal(res.isError, true);
    assert.equal(bodyRead, false);
    assert.equal(bodyCancelled, true);
    assert.match(res.content[0].text, /exceeds/i);
    assertNoSensitiveLeak(res);
  }

  // 5. Oversized streamed body (no Content-Length) cancelled mid-stream and rejected.
  {
    let cancelled = false;
    let chunksSent = 0;
    const chunk = Buffer.alloc(600, 0x41);
    const stream = new ReadableStream(
      {
        pull(controller) {
          chunksSent++;
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const res = await callWithMedia({
      maxBytes: 1024,
      fetch: async () =>
        new Response(stream, {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        }),
    });
    assert.equal(res.isError, true);
    assert.equal(cancelled, true);
    assert.equal(chunksSent, 2);
    assert.match(res.content[0].text, /exceeds/i);
    assertNoSensitiveLeak(res);
  }

  // 6. Timeout aborts slow media download cleanly.
  {
    const res = await callWithMedia({
      timeoutMs: 30,
      fetch: async (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        }),
    });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /timed out/i);
    assertNoSensitiveLeak(res);
  }

  // 7. Caller AbortSignal aborts cleanly.
  {
    const controller = new AbortController();
    controller.abort();
    const res = await callWithMedia(
      {
        fetch: async () => new Response(makeAnimatedGif(), { status: 200 }),
      },
      controller.signal,
    );
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /timed out/i);
    assertNoSensitiveLeak(res);
  }

  // 8. Spoofed HTTP Content-Type, MIME mismatch, invalid magic bytes, truncated GIF, pixel bomb.
  for (const [label, body, contentType, expected] of [
    [
      "html payload",
      Buffer.from("<html>secret</html>"),
      "text/html",
      /content type/i,
    ],
    [
      "svg payload",
      Buffer.from("<svg></svg>"),
      "image/svg+xml",
      /content type/i,
    ],
    [
      "html bytes with image/png",
      Buffer.from("<html>not-png</html>"),
      "image/png",
      /valid image/i,
    ],
    [
      "png bytes with image/gif header",
      makePng(),
      "image/gif",
      /did not match/i,
    ],
    [
      "gif bytes with image/png header",
      makeAnimatedGif(),
      "image/png",
      /did not match/i,
    ],
    [
      "truncated gif without trailer",
      makeAnimatedGif().subarray(0, 20),
      "image/gif",
      /valid image/i,
    ],
    ["zero-dimension gif", makeAnimatedGif(0, 2), "image/gif", /valid image/i],
    ["pixel-bomb png", makePng(10_000, 10_000), "image/png", /valid image/i],
    [
      "pixel-bomb gif",
      makeAnimatedGif(6000, 6000),
      "image/gif",
      /valid image/i,
    ],
    ["empty body", Buffer.alloc(0), "image/png", /empty/i],
  ]) {
    const res = await callWithMedia({
      fetch: async () =>
        new Response(body, {
          status: 200,
          headers: { "content-type": contentType },
        }),
    });
    assert.equal(res.isError, true, label);
    assert.match(res.content[0].text, expected, label);
    assertNoSensitiveLeak(res, ["secret"]);
  }

  // 9. Upstream CDN non-200 HTTP error does not leak URL or CDN body.
  {
    const res = await callWithMedia({
      fetch: async () =>
        new Response("private-cdn-error-body", { status: 403 }),
    });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /HTTP 403/);
    assertNoSensitiveLeak(res, ["private-cdn-error-body"]);
  }
});

test("registers cleanly on an MCP Server for both read-only and full grants", async (t) => {
  const gifBytes = makeAnimatedGif();
  for (const access of ["read-only", "full"]) {
    const grant = { access, apiKey: SECRET_API_KEY };
    const allowed = new Map(
      bindings
        .filter((b) => grant.access === "full" || b.method === "GET")
        .map((b) => [b.tool.name, b]),
    );
    const server = new Server(
      { name: "tapin-mcp-test", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler("tools/list", async () => ({
      tools: [
        ...Array.from(allowed.values(), (b) => b.tool),
        ...(allowed.has("live_get_message") ? [liveGetChatImageTool] : []),
      ],
    }));
    server.setRequestHandler("tools/call", async (request, ctx) => {
      if (request.params.name === chatImageToolName) {
        return handleLiveGetChatImage(
          allowed.get("live_get_message"),
          request.params.arguments ?? {},
          grant,
          {
            fetch: async () =>
              Response.json(
                makeMessage([
                  {
                    type: "image",
                    imageUrl: TRUSTED_GIF_URL,
                    mimeType: "image/gif",
                  },
                ]),
              ),
            chatImageMedia: {
              lookup: publicLookup,
              fetch: async () =>
                new Response(gifBytes, {
                  status: 200,
                  headers: { "content-type": "image/gif" },
                }),
            },
          },
          ctx.mcpReq.signal,
        );
      }
      return { isError: true, content: [{ type: "text", text: "Unexpected" }] };
    });

    const [local, remote] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1" });
    await server.connect(remote);
    await client.connect(local);
    t.after(async () => {
      await client.close();
      await server.close();
    });

    const { tools } = await client.listTools();
    const listed = tools.find((tool) => tool.name === chatImageToolName);
    assert.ok(listed, `${access} grant must list ${chatImageToolName}`);
    if (access === "read-only") {
      assert.ok(tools.every((tool) => tool.annotations?.readOnlyHint));
    }

    const res = await client.callTool({
      name: chatImageToolName,
      arguments: {
        community_id: COMMUNITY_ID,
        room_id: ROOM_ID,
        message_id: MESSAGE_ID,
        attachment_index: 0,
      },
    });
    assert.equal(res.isError, undefined, access);
    assert.equal(res.content[0]?.type, "image");
    assert.equal(res.content[0]?.mimeType, "image/gif");
    assert.deepEqual(
      Buffer.from(res.content[0]?.data ?? "", "base64"),
      gifBytes,
    );
    assertNoSensitiveLeak(res);
  }
});

test("coordinates with options.remoteMedia without ever widening host allowlist or enabling redirects", async () => {
  const gifBytes = makeAnimatedGif();
  const grant = { access: "read-only", apiKey: SECRET_API_KEY };
  const validArgs = {
    community_id: COMMUNITY_ID,
    room_id: ROOM_ID,
    message_id: MESSAGE_ID,
  };

  // 1. remoteMedia.enabled === false fails closed before hitting TapIn API.
  {
    let apiCalls = 0;
    const res = await handleLiveGetChatImage(messageBinding, validArgs, grant, {
      fetch: async () => {
        apiCalls++;
        return Response.json(makeMessage([]));
      },
      remoteMedia: { enabled: false },
    });
    assert.equal(res.isError, true);
    assert.equal(apiCalls, 0);
    assert.match(res.content[0].text, /disabled/i);
  }

  // 2. Uses remoteMedia.fetch/lookup for trusted CDN, but NEVER inherits
  //    remoteMedia.allowedHosts ("public") or remoteMedia.maxRedirects (> 0).
  {
    const res = await handleLiveGetChatImage(messageBinding, validArgs, grant, {
      fetch: async () =>
        Response.json(
          makeMessage([{ type: "image", imageUrl: TRUSTED_GIF_URL }]),
        ),
      remoteMedia: {
        allowedHosts: "public",
        maxRedirects: 5,
        lookup: publicLookup,
        fetch: async () =>
          new Response(gifBytes, {
            status: 200,
            headers: { "content-type": "image/gif" },
          }),
      },
    });
    assert.equal(res.isError, undefined);
    assert.equal(res.content[0]?.type, "image");
    assert.equal(res.content[0]?.mimeType, "image/gif");
    assert.deepEqual(
      Buffer.from(res.content[0]?.data ?? "", "base64"),
      gifBytes,
    );
  }

  {
    let mediaCalls = 0;
    const res = await handleLiveGetChatImage(messageBinding, validArgs, grant, {
      fetch: async () =>
        Response.json(
          makeMessage([
            { type: "image", imageUrl: "https://evil.example/public.gif" },
          ]),
        ),
      remoteMedia: {
        allowedHosts: "public",
        maxRedirects: 5,
        lookup: publicLookup,
        fetch: async () => {
          mediaCalls++;
          return new Response(gifBytes, { status: 200 });
        },
      },
    });
    assert.equal(res.isError, true);
    assert.equal(mediaCalls, 0);
    assert.match(res.content[0].text, /trusted HTTPS media origin/i);
    assertNoSensitiveLeak(res);
  }

  {
    let hops = 0;
    const res = await handleLiveGetChatImage(messageBinding, validArgs, grant, {
      fetch: async () =>
        Response.json(
          makeMessage([{ type: "image", imageUrl: TRUSTED_GIF_URL }]),
        ),
      remoteMedia: {
        allowedHosts: "public",
        maxRedirects: 5,
        lookup: publicLookup,
        fetch: async () => {
          hops++;
          return new Response(null, {
            status: 302,
            headers: { location: TRUSTED_PNG_URL },
          });
        },
      },
    });
    assert.equal(res.isError, true);
    assert.equal(hops, 1);
    assert.match(res.content[0].text, /redirects are not allowed/i);
    assertNoSensitiveLeak(res);
  }
});
