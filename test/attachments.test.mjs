import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
  mkdir,
  mkdtemp,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { bindings } from "../dist/generated.js";
import {
  chatAttachmentInputSchema,
  chatAttachmentToolName,
  chatImageMimeTypes,
  createPinnedLookup,
  deriveAttachmentFilename,
  fetchRemoteImage,
  isChatAttachmentBinding,
  isPublicIpAddress,
  isSafeAttachmentFilename,
  isTrustedAttachmentUrl,
  matchesAllowedHost,
  maxChatAttachmentBytes,
  readConfinedLocalImage,
  resolveChatAttachmentArgs,
  sniffImageMimeType,
  trustedAttachmentHostPatterns,
  validateRemoteMediaUrl,
  withChatAttachmentSources,
} from "../dist/attachments.js";

const validators = createRequire(import.meta.url)("../dist/validators.cjs");

// Valid 1x1 GIF89a (35 bytes) with Logical Screen Descriptor + trailer 0x3B.
const VALID_GIF89A = Buffer.from(
  "47494638396101000100800000000000ffffff2c00000000010001000002024401003b",
  "hex",
);
// Valid 1x1 GIF87a (35 bytes).
const VALID_GIF87A = Buffer.from(
  "47494638376101000100800000000000ffffff2c00000000010001000002024401003b",
  "hex",
);
// Valid 1x1 PNG (IHDR width=1, height=1).
const VALID_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);
// Minimal valid JPEG header.
const VALID_JPEG = Buffer.from(
  "ffd8ffe000104a46494600010100000100010000ffd9",
  "hex",
);
// Minimal valid WebP RIFF + WEBP + VP8L header.
const VALID_WEBP = Buffer.from(
  "5249464610000000574542505650384c040000002f000000",
  "hex",
);
// Valid PDF header.
const VALID_PDF = Buffer.from("%PDF-1.7\n%EOF\n", "ascii");

const PUBLIC_DNS = async () => [{ address: "93.184.216.34", family: 4 }];
const ROOM_ARGS = {
  community_id: "0197f3c2-5a1b-7c3d-8e4f-0123456789ab",
  room_id: "room_123",
};

function chatAttachmentBinding() {
  const binding = bindings.find((b) => b.tool.name === chatAttachmentToolName);
  assert.ok(binding, "live_upload_chat_attachment binding must exist");
  return binding;
}

function compileSchema(schema) {
  const ajv = new Ajv({ strict: false, ownProperties: true });
  addFormats(ajv);
  return ajv.compile(schema);
}

test("sniffs valid GIF89a, GIF87a, PNG, JPEG, WebP and rejects fakes and pixel bombs", () => {
  assert.equal(sniffImageMimeType(VALID_GIF89A), "image/gif");
  assert.equal(sniffImageMimeType(VALID_GIF87A), "image/gif");
  assert.equal(sniffImageMimeType(VALID_PNG), "image/png");
  assert.equal(sniffImageMimeType(VALID_JPEG), "image/jpeg");
  assert.equal(sniffImageMimeType(VALID_WEBP), "image/webp");

  // Fake GIF prefix without logical screen descriptor / trailer.
  assert.equal(sniffImageMimeType(Buffer.from("GIF89a hello")), undefined);
  // Zero-width GIF.
  const zeroWidthGif = Buffer.from(VALID_GIF89A);
  zeroWidthGif[6] = 0;
  zeroWidthGif[7] = 0;
  assert.equal(sniffImageMimeType(zeroWidthGif), undefined);
  // Decompression-bomb PNG (10000 x 10000 = 100M > 25M pixels).
  const bombPng = Buffer.from(VALID_PNG);
  bombPng.writeUInt32BE(10_000, 16);
  bombPng.writeUInt32BE(10_000, 20);
  assert.equal(sniffImageMimeType(bombPng), undefined);
  // SVG, HTML, plain text.
  assert.equal(sniffImageMimeType(Buffer.from("<svg></svg>")), undefined);
  assert.equal(sniffImageMimeType(Buffer.from("<html>hi</html>")), undefined);
  assert.equal(sniffImageMimeType(Buffer.from("plain text")), undefined);
});

test("IP classification blocks all private, loopback, link-local, metadata, CGNAT, ULA, mapped and reserved ranges", () => {
  const denied = [
    "0.0.0.0",
    "0.1.2.3",
    "10.0.0.1",
    "10.255.255.254",
    "100.64.0.1",
    "100.127.255.254",
    "127.0.0.1",
    "127.255.255.254",
    "169.254.169.254",
    "169.254.0.1",
    "172.16.0.1",
    "172.31.255.254",
    "192.0.0.1",
    "192.0.2.1",
    "192.88.99.1",
    "192.168.0.1",
    "192.168.255.254",
    "198.18.0.1",
    "198.19.255.254",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "239.255.255.255",
    "240.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "::ffff:93.184.216.34",
    "64:ff9b::169.254.169.254",
    "fc00::1",
    "fd00:ec2::254",
    "fe80::1",
    "fe80::1%eth0",
    "ff02::1",
    "2001:db8::1",
    "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    "2002:7f00:1::1",
    "not-an-ip",
    "",
  ];
  for (const ip of denied) {
    assert.equal(isPublicIpAddress(ip), false, `expected ${ip} to be denied`);
  }

  const allowed = [
    "1.1.1.1",
    "8.8.8.8",
    "93.184.216.34",
    "100.63.255.255",
    "100.128.0.1",
    "172.15.255.255",
    "172.32.0.1",
    "2606:2800:220:1:248:1893:25c8:1946",
    "2001:4860:4860::8888",
  ];
  for (const ip of allowed) {
    assert.equal(isPublicIpAddress(ip), true, `expected ${ip} to be allowed`);
  }
});

test("host allowlist and trusted attachment URL checks resist suffix and wildcard bypasses", () => {
  assert.equal(
    isTrustedAttachmentUrl(
      "https://us-east.stream-io-cdn.com/attachments/party.gif",
    ),
    true,
  );
  assert.equal(
    isTrustedAttachmentUrl("https://getstream.io/files/a.png"),
    true,
  );
  assert.equal(
    isTrustedAttachmentUrl("https://evilstream-io-cdn.com/party.gif"),
    false,
  );
  assert.equal(
    isTrustedAttachmentUrl("https://stream-io-cdn.com.evil.com/party.gif"),
    false,
  );
  assert.equal(
    isTrustedAttachmentUrl("http://us-east.stream-io-cdn.com/party.gif"),
    false,
  );

  assert.equal(matchesAllowedHost("media.giphy.com", ["*.giphy.com"]), true);
  assert.equal(matchesAllowedHost("a.b.giphy.com", ["*.giphy.com"]), true);
  assert.equal(matchesAllowedHost("giphy.com", ["*.giphy.com"]), false);
  assert.equal(matchesAllowedHost("evilgiphy.com", ["*.giphy.com"]), false);
  assert.equal(
    matchesAllowedHost("media.giphy.com", ["media.giphy.com"]),
    true,
  );
  assert.equal(
    matchesAllowedHost("sub.media.giphy.com", ["media.giphy.com"]),
    false,
  );
  // Overbroad patterns are rejected.
  assert.equal(matchesAllowedHost("media.giphy.com", ["*", "*.*", "."]), false);
});

test("allowed GIF via HTTPS sourceUrl resolves to valid OpenAPI upload payload without forwarding credentials", async () => {
  const seenRequests = [];
  const fetchMock = async (url, init) => {
    seenRequests.push({ url, init });
    return new Response(VALID_GIF89A, {
      status: 200,
      headers: {
        "content-type": "image/gif",
        "content-length": String(VALID_GIF89A.byteLength),
      },
    });
  };

  const resolved = await resolveChatAttachmentArgs(
    {
      ...ROOM_ARGS,
      sourceUrl: "https://media.giphy.com/media/celebration%20dance.gif?cid=1",
    },
    {
      remoteMedia: {
        allowedHosts: ["*.giphy.com"],
        fetch: fetchMock,
        lookup: PUBLIC_DNS,
      },
    },
  );

  assert.equal(resolved.ok, true);
  assert.equal(resolved.value.contentType, "image/gif");
  assert.equal(resolved.value.filename, "celebration dance.gif");
  assert.equal(resolved.value.contentBase64, VALID_GIF89A.toString("base64"));
  assert.equal("sourceUrl" in resolved.value, false);
  assert.equal("filePath" in resolved.value, false);
  // Resolved payload must pass the pinned OpenAPI AJV validator as-is.
  assert.equal(
    validators[chatAttachmentToolName](resolved.value),
    true,
    JSON.stringify(validators[chatAttachmentToolName].errors),
  );

  assert.equal(seenRequests.length, 1);
  const { init } = seenRequests[0];
  assert.equal(init.redirect, "manual");
  assert.equal(init.credentials, "omit");
  const headers = new Headers(init.headers);
  assert.equal(headers.has("authorization"), false);
  assert.equal(headers.has("cookie"), false);
  assert.equal(headers.has("proxy-authorization"), false);
  assert.equal(headers.has("referer"), false);
});

test("follows bounded HTTPS redirects across allowed public hosts and strips credentials on every hop", async () => {
  const hops = [];
  const fetchMock = async (url, init) => {
    hops.push({ url: String(url), headers: new Headers(init.headers) });
    if (hops.length === 1) {
      return new Response(null, {
        status: 302,
        headers: { location: "/cdn/final-party" },
      });
    }
    return new Response(VALID_GIF87A, {
      status: 200,
      headers: { "content-type": "application/octet-stream" },
    });
  };

  const resolved = await resolveChatAttachmentArgs(
    {
      ...ROOM_ARGS,
      sourceUrl: "https://us-east.stream-io-cdn.com/start",
      filename: "hype.gif",
      contentType: "image/gif",
    },
    {
      remoteMedia: {
        allowedHosts: trustedAttachmentHostPatterns,
        fetch: fetchMock,
        lookup: PUBLIC_DNS,
      },
    },
  );

  assert.equal(resolved.ok, true);
  assert.equal(hops.length, 2);
  assert.equal(
    hops[1].url,
    "https://us-east.stream-io-cdn.com/cdn/final-party",
  );
  for (const hop of hops) {
    assert.equal(hop.headers.has("authorization"), false);
    assert.equal(hop.headers.has("cookie"), false);
  }
  assert.equal(resolved.value.filename, "hype.gif");
  assert.equal(resolved.value.contentType, "image/gif");
  assert.equal(resolved.value.contentBase64, VALID_GIF87A.toString("base64"));
});

test("denies unsafe HTTPS URLs, private DNS, redirects to private resources, allowlist escapes, timeouts, oversized bodies and wrong formats", async () => {
  let fetchCalls = 0;
  const neverFetch = async () => {
    fetchCalls++;
    return new Response(VALID_GIF89A, { status: 200 });
  };

  // Pre-network URL validation denials.
  for (const badUrl of [
    "http://media.giphy.com/cat.gif",
    "file:///etc/passwd",
    "data:image/gif;base64," + VALID_GIF89A.toString("base64"),
    "ftp://media.giphy.com/cat.gif",
    "https://user:pass@media.giphy.com/cat.gif",
    "https://media.giphy.com:8443/cat.gif",
    "https://127.0.0.1/cat.gif",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]/cat.gif",
    "https://[::ffff:127.0.0.1]/cat.gif",
    "https://2130706433/cat.gif",
    "https://0x7f000001/cat.gif",
    "https://localhost/cat.gif",
    "https://api.localhost/cat.gif",
    "https://metadata.google.internal/cat.gif",
    "https://printer.local/cat.gif",
    "https://media.giphy.com./cat.gif",
    "https://media.giphy.com/cat.gif\r\nX-Injected: 1",
    "https://media.giphy.com/" + "a".repeat(2049),
  ]) {
    const res = await fetchRemoteImage(
      badUrl,
      { allowedHosts: "public", fetch: neverFetch, lookup: PUBLIC_DNS },
      {
        maxBytes: maxChatAttachmentBytes,
        allowedMimeTypes: chatImageMimeTypes,
      },
    );
    assert.equal(res.ok, false, `expected URL denial for ${badUrl}`);
  }
  assert.equal(fetchCalls, 0);

  // Empty allowlist fails closed.
  const emptyAllowlist = await fetchRemoteImage(
    "https://us-east.stream-io-cdn.com/a.gif",
    { allowedHosts: [], fetch: neverFetch, lookup: PUBLIC_DNS },
    { maxBytes: maxChatAttachmentBytes, allowedMimeTypes: chatImageMimeTypes },
  );
  assert.equal(emptyAllowlist.ok, false);

  // Disabled remote media fails closed.
  const disabledRemote = await fetchRemoteImage(
    "https://us-east.stream-io-cdn.com/a.gif",
    { enabled: false, fetch: neverFetch, lookup: PUBLIC_DNS },
    { maxBytes: maxChatAttachmentBytes, allowedMimeTypes: chatImageMimeTypes },
  );
  assert.equal(disabledRemote.ok, false);

  // DNS resolving to private or mixed public+private IPs is denied before fetch.
  for (const ips of [
    [{ address: "127.0.0.1", family: 4 }],
    [{ address: "169.254.169.254", family: 4 }],
    [{ address: "10.0.0.8", family: 4 }],
    [{ address: "fd00:ec2::254", family: 6 }],
    [
      { address: "93.184.216.34", family: 4 },
      { address: "192.168.1.5", family: 4 },
    ],
  ]) {
    const res = await fetchRemoteImage(
      "https://rebind.example/cat.gif",
      {
        allowedHosts: "public",
        fetch: neverFetch,
        lookup: async () => ips,
      },
      {
        maxBytes: maxChatAttachmentBytes,
        allowedMimeTypes: chatImageMimeTypes,
      },
    );
    assert.equal(res.ok, false);
    assert.match(res.error, /private|non-public/i);
  }
  assert.equal(fetchCalls, 0);

  // Redirect to private IP literal, private-resolving domain, HTTP downgrade, and unlisted host.
  const redirectCases = [
    {
      name: "redirect to metadata IP",
      location: "https://169.254.169.254/latest/meta-data",
      allowedHosts: "public",
    },
    {
      name: "redirect to private DNS target",
      location: "https://private-hop.example/secret.gif",
      allowedHosts: "public",
    },
    {
      name: "redirect to HTTP downgrade",
      location: "http://media.giphy.com/cat.gif",
      allowedHosts: "public",
    },
    {
      name: "redirect leaving allowlist",
      location: "https://other-public.example/cat.gif",
      allowedHosts: ["*.giphy.com"],
    },
  ];
  for (const tc of redirectCases) {
    const requested = [];
    const res = await fetchRemoteImage(
      "https://media.giphy.com/start.gif",
      {
        allowedHosts: tc.allowedHosts,
        lookup: async (host) =>
          host === "private-hop.example"
            ? [{ address: "10.1.2.3", family: 4 }]
            : [{ address: "93.184.216.34", family: 4 }],
        fetch: async (url) => {
          requested.push(String(url));
          return new Response(null, {
            status: 302,
            headers: { location: tc.location },
          });
        },
      },
      {
        maxBytes: maxChatAttachmentBytes,
        allowedMimeTypes: chatImageMimeTypes,
      },
    );
    assert.equal(res.ok, false, tc.name);
    assert.equal(
      requested.length,
      1,
      `second hop must never execute: ${tc.name}`,
    );
  }

  // Redirect loop exceeds maxRedirects.
  let loopCount = 0;
  const loopRes = await fetchRemoteImage(
    "https://media.giphy.com/loop",
    {
      allowedHosts: ["*.giphy.com"],
      maxRedirects: 2,
      lookup: PUBLIC_DNS,
      fetch: async () => {
        loopCount++;
        return new Response(null, {
          status: 302,
          headers: { location: "https://media.giphy.com/loop" },
        });
      },
    },
    { maxBytes: maxChatAttachmentBytes, allowedMimeTypes: chatImageMimeTypes },
  );
  assert.equal(loopRes.ok, false);
  assert.equal(loopCount, 3);

  // maxRedirects: 0 denies even a single redirect, and pre-aborted signal aborts before lookup/fetch.
  const zeroRedirect = await fetchRemoteImage(
    "https://media.giphy.com/once",
    {
      allowedHosts: "public",
      maxRedirects: 0,
      lookup: PUBLIC_DNS,
      fetch: async () =>
        new Response(null, {
          status: 307,
          headers: { location: "https://media.giphy.com/final.gif" },
        }),
    },
    { maxBytes: maxChatAttachmentBytes, allowedMimeTypes: chatImageMimeTypes },
  );
  assert.equal(zeroRedirect.ok, false);

  let abortedLookupCalls = 0;
  const aborted = AbortSignal.abort();
  const preAborted = await fetchRemoteImage(
    "https://media.giphy.com/any.gif",
    {
      allowedHosts: "public",
      lookup: async () => {
        abortedLookupCalls++;
        return PUBLIC_DNS();
      },
      fetch: neverFetch,
    },
    {
      maxBytes: maxChatAttachmentBytes,
      allowedMimeTypes: chatImageMimeTypes,
      signal: aborted,
    },
  );
  assert.equal(preAborted.ok, false);
  assert.equal(abortedLookupCalls, 0);

  // Bounded time: slow DNS lookup and slow fetch are both aborted by timeoutMs.
  const dnsTimedOut = await fetchRemoteImage(
    "https://media.giphy.com/slow-dns.gif",
    {
      allowedHosts: "public",
      timeoutMs: 40,
      lookup: () => new Promise(() => {}),
      fetch: neverFetch,
    },
    { maxBytes: maxChatAttachmentBytes, allowedMimeTypes: chatImageMimeTypes },
  );
  assert.equal(dnsTimedOut.ok, false);
  assert.match(dnsTimedOut.error, /timed out/i);

  const timedOut = await fetchRemoteImage(
    "https://media.giphy.com/slow.gif",
    {
      allowedHosts: "public",
      timeoutMs: 40,
      lookup: PUBLIC_DNS,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () =>
            reject(new Error("aborted")),
          );
        }),
    },
    { maxBytes: maxChatAttachmentBytes, allowedMimeTypes: chatImageMimeTypes },
  );
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.error, /timed out/i);

  // Bounded size: declared Content-Length > maxBytes cancels body without pulling chunks.
  let bodyRead = false;
  let bodyCancelled = false;
  const headerTooBig = await fetchRemoteImage(
    "https://media.giphy.com/huge.gif",
    {
      allowedHosts: "public",
      maxBytes: 100,
      lookup: PUBLIC_DNS,
      fetch: async () =>
        new Response(
          new ReadableStream(
            {
              pull() {
                bodyRead = true;
              },
              cancel() {
                bodyCancelled = true;
              },
            },
            { highWaterMark: 0 },
          ),
          {
            status: 200,
            headers: {
              "content-type": "image/gif",
              "content-length": "101",
            },
          },
        ),
    },
    { maxBytes: maxChatAttachmentBytes, allowedMimeTypes: chatImageMimeTypes },
  );
  assert.equal(headerTooBig.ok, false);
  assert.equal(bodyRead, false);
  assert.equal(bodyCancelled, true);

  // Bounded size: chunked stream without Content-Length exceeding maxBytes aborts mid-stream.
  let chunksPulled = 0;
  const streamTooBig = await fetchRemoteImage(
    "https://media.giphy.com/stream.gif",
    {
      allowedHosts: "public",
      maxBytes: 64,
      lookup: PUBLIC_DNS,
      fetch: async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              chunksPulled++;
              if (chunksPulled <= 10) {
                controller.enqueue(new Uint8Array(40));
              } else {
                controller.close();
              }
            },
          }),
          {
            status: 200,
            headers: { "content-type": "image/gif" },
          },
        ),
    },
    { maxBytes: maxChatAttachmentBytes, allowedMimeTypes: chatImageMimeTypes },
  );
  assert.equal(streamTooBig.ok, false);
  assert.ok(
    chunksPulled <= 3,
    `expected early abort, pulled ${chunksPulled} chunks`,
  );

  // Disallowed content types, magic-byte mismatches, and non-200 error redaction.
  for (const [label, response] of [
    [
      "HTML response",
      new Response("<html>login</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
    ],
    [
      "SVG response",
      new Response("<svg onload=alert(1)/>", {
        status: 200,
        headers: { "content-type": "image/svg+xml" },
      }),
    ],
    [
      "text disguised as image/gif",
      new Response("not-a-gif-payload", {
        status: 200,
        headers: { "content-type": "image/gif" },
      }),
    ],
    [
      "GIF bytes with image/png header mismatch",
      new Response(VALID_GIF89A, {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
    ],
    [
      "upstream 500 with private detail",
      new Response("INTERNAL_DB_SECRET", { status: 500 }),
    ],
  ]) {
    const res = await fetchRemoteImage(
      "https://media.giphy.com/item.gif",
      {
        allowedHosts: "public",
        lookup: PUBLIC_DNS,
        fetch: async () => response,
      },
      {
        maxBytes: maxChatAttachmentBytes,
        allowedMimeTypes: chatImageMimeTypes,
      },
    );
    assert.equal(res.ok, false, label);
    assert.doesNotMatch(res.error, /INTERNAL_DB_SECRET|login|alert/);
  }
});

test("opted-in local stdio reads allowed GIF/images inside allowedDirs and blocks traversal, symlinks and hosted paths", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "tapin-attach-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));

  const allowedDir = join(workspace, "allowed");
  const nestedDir = join(allowedDir, "memes");
  const siblingDir = join(workspace, "allowed-other");
  const outsideDir = join(workspace, "outside");
  await mkdir(nestedDir, { recursive: true });
  await mkdir(siblingDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const goodGif = join(nestedDir, "party.gif");
  const dotdotNameGif = join(allowedDir, "..party.gif");
  const goodWebp = join(allowedDir, "sticker.webp");
  const outsideGif = join(outsideDir, "secret.gif");
  const siblingGif = join(siblingDir, "sibling.gif");
  const secretTxt = join(allowedDir, "secret.txt");
  const svgFile = join(allowedDir, "vector.svg");
  const hugeGif = join(allowedDir, "huge.gif");
  const emptyGif = join(allowedDir, "empty.gif");

  await writeFile(goodGif, VALID_GIF89A);
  await writeFile(dotdotNameGif, VALID_GIF89A);
  await writeFile(goodWebp, VALID_WEBP);
  await writeFile(outsideGif, VALID_GIF89A);
  await writeFile(siblingGif, VALID_GIF89A);
  await writeFile(secretTxt, "SUPER_SECRET_TOKEN_VALUE");
  await writeFile(svgFile, "<svg xmlns='http://www.w3.org/2000/svg'/>");
  await writeFile(hugeGif, VALID_GIF89A);
  await truncate(hugeGif, maxChatAttachmentBytes + 1);
  await writeFile(emptyGif, Buffer.alloc(0));

  const localFiles = { enabled: true, allowedDirs: [allowedDir] };

  // Allowed GIF and WebP inside allowedDir succeed and validate against OpenAPI schema.
  const gifResult = await resolveChatAttachmentArgs(
    { ...ROOM_ARGS, filePath: goodGif },
    { localFiles },
  );
  assert.equal(gifResult.ok, true);
  assert.equal(gifResult.value.contentType, "image/gif");
  assert.equal(gifResult.value.filename, "party.gif");
  assert.equal(gifResult.value.contentBase64, VALID_GIF89A.toString("base64"));
  assert.equal(validators[chatAttachmentToolName](gifResult.value), true);

  const webpResult = await resolveChatAttachmentArgs(
    { ...ROOM_ARGS, filePath: goodWebp, contentType: "image/webp" },
    { localFiles },
  );
  assert.equal(webpResult.ok, true);
  assert.equal(webpResult.value.contentType, "image/webp");

  // File literally named "..party.gif" inside allowedDir is allowed (not traversal).
  const dotdotResult = await resolveChatAttachmentArgs(
    { ...ROOM_ARGS, filePath: dotdotNameGif },
    { localFiles },
  );
  assert.equal(dotdotResult.ok, true);
  assert.equal(dotdotResult.value.filename, "party.gif");

  // Configured allowedDir accessed through a symlinked root (like macOS /var -> /private/var) still works.
  const symlinkedAllowedRoot = join(workspace, "allowed-alias");
  await symlink(
    allowedDir,
    symlinkedAllowedRoot,
    process.platform === "win32" ? "junction" : "dir",
  );
  const viaAliasRoot = await resolveChatAttachmentArgs(
    {
      ...ROOM_ARGS,
      filePath: join(symlinkedAllowedRoot, "memes", "party.gif"),
    },
    { localFiles: { enabled: true, allowedDirs: [symlinkedAllowedRoot] } },
  );
  assert.equal(viaAliasRoot.ok, true);
  assert.equal(viaAliasRoot.value.contentType, "image/gif");

  // Hosted / disabled / empty allowedDirs ALWAYS deny local file reads.
  for (const deniedPolicy of [
    undefined,
    { enabled: false, allowedDirs: [allowedDir] },
    { enabled: true, allowedDirs: [] },
  ]) {
    const res = await resolveChatAttachmentArgs(
      { ...ROOM_ARGS, filePath: goodGif },
      { localFiles: deniedPolicy },
    );
    assert.equal(res.ok, false);
    assert.match(res.error, /disabled/i);
  }

  // Directory symlink/junction escape inside allowedDir is blocked.
  const escapeDirLink = join(allowedDir, "escape-dir");
  await symlink(
    outsideDir,
    escapeDirLink,
    process.platform === "win32" ? "junction" : "dir",
  );
  const dirEscape = await readConfinedLocalImage(
    join(escapeDirLink, "secret.gif"),
    localFiles,
    { maxBytes: maxChatAttachmentBytes, allowedMimeTypes: chatImageMimeTypes },
  );
  assert.equal(dirEscape.ok, false);
  assert.match(dirEscape.error, /symbolic link|outside/i);

  // File symlink escape (and internal file symlink) are blocked when OS allows creating file symlinks.
  const escapeFileLink = join(allowedDir, "escape.gif");
  let createdFileSymlink = false;
  try {
    await symlink(outsideGif, escapeFileLink, "file");
    createdFileSymlink = true;
  } catch (err) {
    assert.equal(err.code, "EPERM");
  }
  if (createdFileSymlink) {
    const fileEscape = await readConfinedLocalImage(
      escapeFileLink,
      localFiles,
      {
        maxBytes: maxChatAttachmentBytes,
        allowedMimeTypes: chatImageMimeTypes,
      },
    );
    assert.equal(fileEscape.ok, false);
    assert.match(fileEscape.error, /symbolic link|outside/i);
  }

  // Traversal, sibling prefix, relative, UNC, device, non-image, oversized, empty, dir paths denied.
  for (const badPath of [
    outsideGif,
    siblingGif,
    `${allowedDir}/../outside/secret.gif`,
    `${allowedDir}\\..\\outside\\secret.gif`,
    relative(process.cwd(), goodGif),
    "party.gif",
    "\\\\127.0.0.1\\share\\party.gif",
    "//127.0.0.1/share/party.gif",
    "\\\\?\\C:\\party.gif",
    join(allowedDir, "CON.gif"),
    allowedDir,
    join(allowedDir, "missing.gif"),
    secretTxt,
    svgFile,
    hugeGif,
    emptyGif,
    ...(process.platform === "win32" ? [`${goodGif}:stream`] : []),
  ]) {
    const res = await readConfinedLocalImage(badPath, localFiles, {
      maxBytes: maxChatAttachmentBytes,
      allowedMimeTypes: chatImageMimeTypes,
    });
    assert.equal(res.ok, false, `expected denial for ${badPath}`);
    assert.doesNotMatch(res.error, /SUPER_SECRET_TOKEN_VALUE/);
  }
});

test("preserves existing contentBase64 byte input across all 6 MIME types and enforces mutual exclusivity", async () => {
  for (const [filename, contentType, bytes] of [
    ["clip.gif", "image/gif", VALID_GIF89A],
    ["frame.png", "image/png", VALID_PNG],
    ["photo.jpg", "image/jpeg", VALID_JPEG],
    ["sticker.webp", "image/webp", VALID_WEBP],
    ["notes.pdf", "application/pdf", VALID_PDF],
    ["hello.txt", "text/plain", Buffer.from("Hello TapIn!", "utf8")],
  ]) {
    const res = await resolveChatAttachmentArgs(
      {
        ...ROOM_ARGS,
        filename,
        contentType,
        contentBase64: bytes.toString("base64"),
      },
      { remoteMedia: { enabled: false } },
    );
    assert.equal(res.ok, true, contentType);
    assert.equal(res.value.filename, filename);
    assert.equal(res.value.contentType, contentType);
    assert.equal(res.value.contentBase64, bytes.toString("base64"));
    assert.equal(
      validators[chatAttachmentToolName](res.value),
      true,
      contentType,
    );
  }

  // Mutual exclusivity and invalid byte-input denials.
  for (const badArgs of [
    { ...ROOM_ARGS },
    {
      ...ROOM_ARGS,
      sourceUrl: "https://media.giphy.com/a.gif",
      contentBase64: VALID_GIF89A.toString("base64"),
      filename: "a.gif",
      contentType: "image/gif",
    },
    {
      ...ROOM_ARGS,
      sourceUrl: "https://media.giphy.com/a.gif",
      filePath: "/tmp/a.gif",
    },
    {
      ...ROOM_ARGS,
      filename: "../evil.gif",
      contentType: "image/gif",
      contentBase64: VALID_GIF89A.toString("base64"),
    },
    {
      ...ROOM_ARGS,
      filename: "mismatch.png",
      contentType: "image/png",
      contentBase64: VALID_GIF89A.toString("base64"),
    },
    {
      ...ROOM_ARGS,
      filename: "bad.pdf",
      contentType: "application/pdf",
      contentBase64: Buffer.from("not pdf").toString("base64"),
    },
    {
      ...ROOM_ARGS,
      filename: "nul.txt",
      contentType: "text/plain",
      contentBase64: Buffer.from([0x61, 0x00, 0x62]).toString("base64"),
    },
    {
      ...ROOM_ARGS,
      filename: "bad.gif",
      contentType: "image/gif",
      contentBase64: "not-valid-base64!!!",
    },
  ]) {
    const res = await resolveChatAttachmentArgs(badArgs, {
      remoteMedia: { allowedHosts: "public", lookup: PUBLIC_DNS },
    });
    assert.equal(res.ok, false, JSON.stringify(badArgs));
  }
});

test("schema helpers expose filePath only when local stdio opt-in is configured and enforce oneOf in AJV", () => {
  const base = chatAttachmentBinding();
  assert.equal(isChatAttachmentBinding(base), true);

  // Hosted schema: has sourceUrl + contentBase64, NEVER filePath.
  const hosted = withChatAttachmentSources(base);
  assert.ok("sourceUrl" in hosted.tool.inputSchema.properties);
  assert.ok("contentBase64" in hosted.tool.inputSchema.properties);
  assert.equal("filePath" in hosted.tool.inputSchema.properties, false);

  const validateHosted = compileSchema(hosted.tool.inputSchema);
  assert.equal(
    validateHosted({
      ...ROOM_ARGS,
      sourceUrl: "https://media.giphy.com/party.gif",
    }),
    true,
  );
  assert.equal(
    validateHosted({
      ...ROOM_ARGS,
      filename: "a.txt",
      contentType: "text/plain",
      contentBase64: "YQ==",
    }),
    true,
  );
  // Rejects filePath in hosted mode, mixed sources, or contentBase64 without filename/contentType.
  assert.equal(validateHosted({ ...ROOM_ARGS, filePath: "/tmp/a.gif" }), false);
  assert.equal(
    validateHosted({
      ...ROOM_ARGS,
      sourceUrl: "https://media.giphy.com/party.gif",
      contentBase64: "YQ==",
    }),
    false,
  );
  assert.equal(validateHosted({ ...ROOM_ARGS, contentBase64: "YQ==" }), false);

  // Opted-in local stdio schema: exposes filePath alongside sourceUrl and contentBase64.
  const local = withChatAttachmentSources(base, {
    localFiles: { enabled: true, allowedDirs: ["/srv/allowed"] },
  });
  assert.ok("filePath" in local.tool.inputSchema.properties);
  const validateLocal = compileSchema(local.tool.inputSchema);
  assert.equal(
    validateLocal({ ...ROOM_ARGS, filePath: "/srv/allowed/party.gif" }),
    true,
  );
  assert.equal(
    validateLocal({
      ...ROOM_ARGS,
      filePath: "/srv/allowed/party.gif",
      sourceUrl: "https://media.giphy.com/party.gif",
    }),
    false,
  );

  // Direct schema helper respects remoteMedia: { enabled: false }.
  const noRemoteSchema = chatAttachmentInputSchema(base.tool.inputSchema, {
    remoteMedia: { enabled: false },
  });
  assert.equal("sourceUrl" in noRemoteSchema.properties, false);
  assert.equal("filePath" in noRemoteSchema.properties, false);
});

test("filename helpers produce safe OpenAPI-compliant filenames and createPinnedLookup handles single and all modes", async () => {
  assert.equal(isSafeAttachmentFilename("party.gif"), true);
  assert.equal(isSafeAttachmentFilename("../party.gif"), false);
  assert.equal(isSafeAttachmentFilename("sub/party.gif"), false);
  assert.equal(isSafeAttachmentFilename("sub\\party.gif"), false);

  assert.equal(
    deriveAttachmentFilename("/media/cool..gif.html", "image/gif"),
    "cool.gif.gif",
  );
  assert.equal(deriveAttachmentFilename("///", "image/gif"), "attachment.gif");
  assert.equal(
    isSafeAttachmentFilename(
      deriveAttachmentFilename("x".repeat(200), "image/png"),
    ),
    true,
  );

  const pinned = createPinnedLookup([
    { address: "93.184.216.34", family: 4 },
    { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
  ]);
  const single = await new Promise((resolve, reject) =>
    pinned("example.com", {}, (err, address, family) =>
      err ? reject(err) : resolve({ address, family }),
    ),
  );
  assert.deepEqual(single, { address: "93.184.216.34", family: 4 });

  const all = await new Promise((resolve, reject) =>
    pinned("example.com", { all: true }, (err, list) =>
      err ? reject(err) : resolve(list),
    ),
  );
  assert.equal(all.length, 2);
  assert.equal(all[0].address, "93.184.216.34");
  assert.equal(all[1].family, 6);
});
