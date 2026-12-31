import type { CallToolResult, Tool } from "@modelcontextprotocol/server";
import {
  failure,
  imageResult,
  invoke,
  type Binding,
  type Grant,
  type Options,
} from "./bindings.js";
import {
  chatImageMimeTypes,
  defaultRemoteMediaTimeoutMs,
  fetchRemoteImage,
  maxChatAttachmentBytes,
  maxRemoteMediaTimeoutMs,
  trustedAttachmentHostPatterns,
  validateRemoteMediaUrl,
  type ChatImageMimeType,
  type DnsLookup,
  type ResolveResult,
} from "./attachments.js";

export const chatImageToolName = "live_get_chat_image" as const;
export const maxChatImageBytes = maxChatAttachmentBytes;
export const defaultChatImageTimeoutMs = defaultRemoteMediaTimeoutMs;
export const maxChatImageTimeoutMs = maxRemoteMediaTimeoutMs;
export const maxChatAttachmentIndex = 100;
export const defaultTrustedChatImageHostPatterns =
  trustedAttachmentHostPatterns;

const ALLOWED_ARG_KEYS = new Set([
  "community_id",
  "room_id",
  "message_id",
  "attachment_index",
]);
const IMAGE_ATTACHMENT_TYPES = new Set(["image", "gif", "giphy"]);
const CONTROL_OR_SPACE_RE = /[\x00-\x1f\x7f\s]/;

export type ChatImageMediaOptions = {
  // Exact trusted HTTPS origins (for example "https://us-east.stream-io-cdn.com").
  // When set, overrides the default trusted Stream CDN host patterns with exact
  // origin matching (no subdomains). An empty list fails closed.
  allowedOrigins?: readonly string[];
  // Total download timeout in milliseconds (default 15s, hard cap 30s).
  timeoutMs?: number;
  // Maximum image size in bytes (default 5 MiB, hard cap 5 MiB).
  maxBytes?: number;
  // Optional custom fetch for media downloads (intended for offline tests).
  // Kept separate from TapIn API options.fetch so credentials/proxies never leak.
  fetch?: typeof globalThis.fetch;
  // Optional custom DNS lookup (intended for offline tests).
  lookup?: DnsLookup;
};

export type ChatImageOptions = Options & {
  chatImageMedia?: ChatImageMediaOptions;
};

export const liveGetChatImageTool: Tool = {
  name: chatImageToolName,
  title: "Get chat image",
  description:
    "Read an image or GIF attachment from a live chat message as MCP image content. Use `live_get_chat` or `live_get_message` to find the message_id and zero-based attachment_index. Returns the original validated image bytes (PNG, JPEG, WebP, or GIF; MCP clients may not animate GIFs) without exposing media URLs.",
  inputSchema: {
    type: "object",
    properties: {
      community_id: {
        type: "string",
        pattern: "^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$",
        description:
          "Permanent identifier of a community. It survives a handle change",
      },
      room_id: {
        type: "string",
        pattern: "^[A-Za-z0-9_-]+$",
        description:
          "Permanent, opaque identifier of a livestream, the same while live and afterwards",
      },
      message_id: {
        type: "string",
        minLength: 1,
        maxLength: 128,
        pattern: "^[A-Za-z0-9_:-]+(?:\\.[A-Za-z0-9_:-]+)*$",
        description: "Identifier of a chat message in this live room",
      },
      attachment_index: {
        type: "integer",
        minimum: 0,
        maximum: maxChatAttachmentIndex,
        default: 0,
        description:
          "Zero-based index of the image attachment on the message (default 0).",
      },
    },
    required: ["community_id", "room_id", "message_id"],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  },
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseExactHttpsOriginHost(origin: string): string | undefined {
  if (typeof origin !== "string" || !origin || CONTROL_OR_SPACE_RE.test(origin))
    return undefined;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return undefined;
  }
  const normalizedInput = origin.toLowerCase();
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    (parsed.port !== "" && parsed.port !== "443") ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    (normalizedInput !== parsed.origin &&
      normalizedInput !== `${parsed.origin}:443`)
  ) {
    return undefined;
  }
  const validated = validateRemoteMediaUrl(parsed.origin, "public");
  if (!validated.ok) return undefined;
  return validated.value.hostname.toLowerCase();
}

export function resolveTrustedMediaHosts(
  allowedOrigins?: readonly string[],
): readonly string[] {
  if (allowedOrigins === undefined) {
    return defaultTrustedChatImageHostPatterns;
  }
  const hosts: string[] = [];
  for (const origin of allowedOrigins) {
    const host = parseExactHttpsOriginHost(origin);
    if (host && !hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}

export function validateChatImageUrl(
  rawUrl: unknown,
  media?: Pick<ChatImageMediaOptions, "allowedOrigins">,
): ResolveResult<URL> {
  const allowedHosts = resolveTrustedMediaHosts(media?.allowedOrigins);
  if (allowedHosts.length === 0) {
    return {
      ok: false,
      error: "Chat image downloads are disabled by configuration.",
    };
  }
  const validated = validateRemoteMediaUrl(rawUrl, allowedHosts);
  if (!validated.ok) {
    return {
      ok: false,
      error: "Image attachment URL is not on a trusted HTTPS media origin.",
    };
  }
  return validated;
}

function normalizeDeclaredMime(value: string): string {
  const base = value.split(";")[0]?.trim().toLowerCase() ?? "";
  return base === "image/jpg" ? "image/jpeg" : base;
}

function selectAttachmentImageUrl(
  attachment: Record<string, unknown>,
): ResolveResult<string> {
  const rawType = attachment.type;
  let normalizedType = "";
  if (rawType !== undefined && rawType !== null) {
    if (typeof rawType !== "string") {
      return { ok: false, error: "Attachment is not an image." };
    }
    normalizedType = rawType.trim().toLowerCase();
  }

  if (normalizedType && !IMAGE_ATTACHMENT_TYPES.has(normalizedType)) {
    return { ok: false, error: "Attachment is not an image." };
  }

  const rawMime = attachment.mimeType;
  if (rawMime !== undefined && rawMime !== null) {
    if (typeof rawMime !== "string") {
      return { ok: false, error: "Attachment is not a supported image type." };
    }
    const trimmedMime = rawMime.trim();
    if (trimmedMime) {
      const normalizedMime = normalizeDeclaredMime(trimmedMime);
      if (!chatImageMimeTypes.includes(normalizedMime as ChatImageMimeType)) {
        return {
          ok: false,
          error: "Attachment is not a supported image type.",
        };
      }
    }
  }

  // Without an explicit image/gif type, only imageUrl/thumbUrl indicate an image
  // attachment (matching src/compact.ts); assetUrl alone indicates a generic file.
  const urlKeys = normalizedType
    ? (["imageUrl", "assetUrl", "thumbUrl"] as const)
    : (["imageUrl", "thumbUrl"] as const);

  for (const key of urlKeys) {
    const value = attachment[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") {
      return {
        ok: false,
        error: "Image attachment URL is not on a trusted HTTPS media origin.",
      };
    }
    if (value.trim() === "") continue;
    return { ok: true, value };
  }

  if (!normalizedType) {
    return { ok: false, error: "Attachment is not an image." };
  }
  return {
    ok: false,
    error: "Image attachment has no downloadable image URL.",
  };
}

function clampPositiveInt(
  value: number | undefined,
  fallback: number,
  hardMax: number,
): number | undefined {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.min(Math.floor(value), hardMax);
}

function mapMediaDownloadError(error: string): string {
  if (error === "Media URL exceeded maximum redirects.") {
    return "Image attachment redirects are not allowed.";
  }
  if (error === "Remote media URL uploads are disabled by configuration.") {
    return "Chat image downloads are disabled by configuration.";
  }
  if (error === "Media URL host is not in the configured allowlist.") {
    return "Image attachment URL is not on a trusted HTTPS media origin.";
  }
  return error;
}

export async function handleLiveGetChatImage(
  messageBinding: Binding | undefined,
  args: Record<string, unknown>,
  grant: Grant,
  options: ChatImageOptions = {},
  signal?: AbortSignal,
): Promise<CallToolResult> {
  if (
    !messageBinding ||
    messageBinding.tool.name !== "live_get_message" ||
    messageBinding.method !== "GET"
  ) {
    return failure("Unknown tool or insufficient access.");
  }
  if (
    !["full", "read-only"].includes(grant.access) ||
    !/^[!-~]+$/.test(grant.apiKey)
  ) {
    return failure("Invalid TapIn grant.");
  }
  if (!isPlainRecord(args)) {
    return failure("Invalid input. Arguments must be an object.");
  }
  for (const key of Object.keys(args)) {
    if (!ALLOWED_ARG_KEYS.has(key)) {
      return failure("Invalid input. Unexpected argument.");
    }
  }

  const rawIndex = Object.hasOwn(args, "attachment_index")
    ? args.attachment_index
    : undefined;
  let attachmentIndex = 0;
  if (rawIndex !== undefined) {
    if (
      typeof rawIndex !== "number" ||
      !Number.isInteger(rawIndex) ||
      rawIndex < 0 ||
      rawIndex > maxChatAttachmentIndex
    ) {
      return failure(
        `Invalid input. attachment_index must be an integer between 0 and ${maxChatAttachmentIndex}.`,
      );
    }
    attachmentIndex = rawIndex === 0 ? 0 : rawIndex;
  }

  const media = options.chatImageMedia;
  const remoteMedia = options.remoteMedia;
  if (remoteMedia?.enabled === false) {
    return failure("Chat image downloads are disabled by configuration.");
  }
  const allowedHosts = resolveTrustedMediaHosts(media?.allowedOrigins);
  if (allowedHosts.length === 0) {
    return failure("Chat image downloads are disabled by configuration.");
  }
  const timeoutMs = clampPositiveInt(
    media?.timeoutMs ?? remoteMedia?.timeoutMs,
    defaultChatImageTimeoutMs,
    maxChatImageTimeoutMs,
  );
  if (timeoutMs === undefined) {
    return failure("Invalid chat image timeout configuration.");
  }
  const maxBytes = clampPositiveInt(
    media?.maxBytes ?? remoteMedia?.maxBytes,
    maxChatImageBytes,
    maxChatImageBytes,
  );
  if (maxBytes === undefined) {
    return failure("Invalid chat image size configuration.");
  }

  if (signal?.aborted) {
    return failure("Request timed out or was cancelled.");
  }

  // Always authorize and read the message via the caller's live_get_message binding.
  // Strip localFiles so receive-side image reads never touch the local filesystem.
  const messageArgs: Record<string, unknown> = { full: true };
  for (const key of ["community_id", "room_id", "message_id"] as const) {
    if (Object.hasOwn(args, key) && args[key] !== undefined) {
      messageArgs[key] = args[key];
    }
  }
  const messageResult = await invoke(
    messageBinding,
    messageArgs,
    grant,
    {
      profile: options.profile,
      fetch: options.fetch,
      localFiles: false,
    },
    signal,
  );
  if (messageResult.isError) return messageResult;

  const message = messageResult.structuredContent;
  if (!isPlainRecord(message)) {
    return failure("Unexpected TapIn response.");
  }
  const attachments = message.attachments;
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return failure("Message has no attachments.");
  }
  if (attachmentIndex >= attachments.length) {
    return failure("Attachment index is out of range.");
  }
  const selected = attachments[attachmentIndex];
  if (!isPlainRecord(selected)) {
    return failure("Attachment at the requested index is invalid.");
  }

  const selectedUrl = selectAttachmentImageUrl(selected);
  if (!selectedUrl.ok) return failure(selectedUrl.error);

  const validatedUrl = validateChatImageUrl(selectedUrl.value, media);
  if (!validatedUrl.ok) return failure(validatedUrl.error);

  // Use media-scoped transport hooks only (never TapIn API options.fetch).
  // Never inherit send-side allowedHosts ("public") or maxRedirects (> 0).
  const mediaFetch = media?.fetch ?? remoteMedia?.fetch;
  const mediaLookup = media?.lookup ?? remoteMedia?.lookup;
  // Guard custom fetch implementations against silently following redirects even
  // when redirect: "manual" is requested.
  const guardedFetch: typeof globalThis.fetch | undefined = mediaFetch
    ? async (input, init) => {
        const response = await mediaFetch(input, init);
        if (response.redirected) {
          await response.body?.cancel().catch(() => undefined);
          return new Response(null, { status: 302 });
        }
        return response;
      }
    : undefined;

  const loaded = await fetchRemoteImage(
    validatedUrl.value.href,
    {
      enabled: true,
      allowedHosts,
      maxRedirects: 0,
      timeoutMs,
      maxBytes,
      fetch: guardedFetch,
      lookup: mediaLookup,
    },
    {
      maxBytes,
      allowedMimeTypes: chatImageMimeTypes,
      signal,
    },
  );
  if (!loaded.ok) {
    return failure(mapMediaDownloadError(loaded.error));
  }

  return imageResult(loaded.value.data, loaded.value.mimeType);
}
