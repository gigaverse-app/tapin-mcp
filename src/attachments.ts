import { constants as fsConstants, type Stats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { lookup as dnsLookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Tool } from "@modelcontextprotocol/server";
import type { Binding } from "./bindings.js";

export const maxChatAttachmentBytes = 5 * 1024 * 1024;
export const maxChatAttachmentBase64Length =
  Math.floor((maxChatAttachmentBytes * 4) / 3) + 16;
export const maxImagePixels = 25_000_000;
export const maxAttachmentUrlLength = 2048;
export const defaultRemoteMediaTimeoutMs = 15_000;
export const maxRemoteMediaTimeoutMs = 30_000;
export const defaultMaxRedirects = 3;
export const maxAllowedRedirects = 5;
export const chatAttachmentToolName = "live_upload_chat_attachment";

export const chatAttachmentMimeTypes = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "application/pdf",
  "text/plain",
] as const;
export type ChatAttachmentMimeType = (typeof chatAttachmentMimeTypes)[number];

export const chatImageMimeTypes = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;
export type ChatImageMimeType = (typeof chatImageMimeTypes)[number];

export const trustedAttachmentHostPatterns = [
  ".stream-io-cdn.com",
  ".getstream.io",
] as const;

export type DnsAddress = { address: string; family: 4 | 6 };
export type DnsLookup = (hostname: string) => Promise<readonly DnsAddress[]>;

export type LocalFilePolicy = {
  // Explicit opt-in for local stdio only. NEVER enable for hosted/HTTP servers.
  enabled: boolean;
  // Non-empty list of configured absolute local root directories.
  allowedDirs: readonly string[];
};

export type RemoteMediaPolicy = {
  // Set false to disable remote HTTPS URL ingestion completely. Defaults to true.
  enabled?: boolean;
  // Explicit host patterns ("media.giphy.com", "*.giphy.com", ".stream-io-cdn.com")
  // or "public" (any valid public HTTPS domain passing DNS/IP SSRF checks).
  // An empty array fails closed and denies every remote URL.
  allowedHosts?: readonly string[] | "public";
  // Maximum redirect hops to follow (default 3, hard cap 5; 0 disables redirects).
  maxRedirects?: number;
  // Total wall-clock timeout across DNS, redirects and body read (default 15s, hard cap 30s).
  timeoutMs?: number;
  // Optional cap lower than the tool's maximum byte limit.
  maxBytes?: number;
  // Optional custom fetch (intended for offline tests or custom transports).
  fetch?: typeof globalThis.fetch;
  // Optional custom DNS resolver (intended for offline tests).
  lookup?: DnsLookup;
};

export type AttachmentOptions = {
  localFiles?: LocalFilePolicy;
  remoteMedia?: RemoteMediaPolicy;
  signal?: AbortSignal;
};

export type ResolveResult<T> =
  { ok: true; value: T } | { ok: false; error: string };

export type LoadedImage<TMime extends ChatImageMimeType = ChatImageMimeType> = {
  data: Buffer;
  mimeType: TMime;
  filename: string;
};

export type ChatAttachmentPayload = {
  filename: string;
  contentType: ChatAttachmentMimeType;
  contentBase64: string;
};

export type ResolvedChatAttachmentArgs = Record<string, unknown> &
  ChatAttachmentPayload;

const SAFE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,119}$/;
const SAFE_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_RESERVED_DEVICE_RE =
  /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const FORBIDDEN_HOST_SUFFIXES = [
  "localhost",
  "local",
  "localdomain",
  "internal",
  "home.arpa",
  "arpa",
];
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MIME_EXTENSIONS: Record<ChatAttachmentMimeType, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
};
const ALLOWED_HTTP_MEDIA_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "application/octet-stream",
  "binary/octet-stream",
]);
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

class MediaLoadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MediaLoadError";
  }
}

export function isLocalFilesEnabled(
  policy: LocalFilePolicy | undefined,
): policy is LocalFilePolicy {
  return Boolean(
    policy?.enabled === true &&
    Array.isArray(policy.allowedDirs) &&
    policy.allowedDirs.length > 0,
  );
}

export function isRemoteMediaEnabled(
  policy: RemoteMediaPolicy | undefined,
): boolean {
  if (policy?.enabled === false) return false;
  if (Array.isArray(policy?.allowedHosts) && policy.allowedHosts.length === 0)
    return false;
  return true;
}

export function isSafeAttachmentFilename(
  filename: unknown,
): filename is string {
  if (typeof filename !== "string") return false;
  const trimmed = filename.trim();
  return (
    trimmed.length >= 1 &&
    trimmed.length <= 120 &&
    !trimmed.includes("..") &&
    SAFE_FILENAME_RE.test(trimmed)
  );
}

export function deriveAttachmentFilename(
  hint: string | undefined,
  mimeType: ChatAttachmentMimeType,
): string {
  const ext = MIME_EXTENSIONS[mimeType];
  let raw = (hint ?? "").split(/[\\/]/).at(-1) ?? "";
  try {
    raw = decodeURIComponent(raw);
  } catch {
    // Keep raw segment if percent-encoding is malformed.
  }
  const withoutExt = raw.replace(/\.[A-Za-z0-9]{1,10}$/, "");
  const cleaned = withoutExt
    .replace(/[^A-Za-z0-9._ -]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[^A-Za-z0-9]+/, "")
    .trim();
  const maxStem = 120 - ext.length;
  const stem =
    (cleaned || "attachment").slice(0, maxStem).trim() || "attachment";
  const candidate = stem + ext;
  return isSafeAttachmentFilename(candidate) ? candidate : "attachment" + ext;
}

// magic-byte and dimension inspection is the final authority for image formats.
export function sniffImageMimeType(
  bytes: Uint8Array,
): ChatImageMimeType | undefined {
  if (
    bytes.byteLength >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    if (
      bytes.byteLength >= 24 &&
      bytes[12] === 0x49 &&
      bytes[13] === 0x48 &&
      bytes[14] === 0x44 &&
      bytes[15] === 0x52
    ) {
      const view = new DataView(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      );
      const width = view.getUint32(16, false);
      const height = view.getUint32(20, false);
      if (width === 0 || height === 0 || width * height > maxImagePixels)
        return undefined;
    }
    return "image/png";
  }
  if (
    bytes.byteLength >= 14 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    const width = (bytes[6] ?? 0) | ((bytes[7] ?? 0) << 8);
    const height = (bytes[8] ?? 0) | ((bytes[9] ?? 0) << 8);
    if (width === 0 || height === 0 || width * height > maxImagePixels)
      return undefined;
    if (!bytes.includes(0x3b)) return undefined;
    return "image/gif";
  }
  if (
    bytes.byteLength >= 16 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50 &&
    bytes[12] === 0x56 &&
    bytes[13] === 0x50 &&
    bytes[14] === 0x38 &&
    (bytes[15] === 0x20 || bytes[15] === 0x4c || bytes[15] === 0x58)
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const riffSize = view.getUint32(4, true);
    if (riffSize < 4) return undefined;
    return "image/webp";
  }
  return undefined;
}

export function decodeStrictBase64(
  value: unknown,
  maxBytes: number,
): Buffer | undefined {
  if (typeof value !== "string" || !value || value.length % 4 !== 0)
    return undefined;
  const maxEncodedLength = Math.ceil(maxBytes / 3) * 4;
  if (value.length > maxEncodedLength || !BASE64_RE.test(value))
    return undefined;
  const data = Buffer.from(value, "base64");
  if (
    data.byteLength === 0 ||
    data.byteLength > maxBytes ||
    data.toString("base64") !== value
  )
    return undefined;
  return data;
}

function validateDeclaredBytes(
  data: Buffer,
  contentType: ChatAttachmentMimeType,
): string | undefined {
  if (contentType === "application/pdf") {
    if (
      data.byteLength < 5 ||
      data[0] !== 0x25 ||
      data[1] !== 0x50 ||
      data[2] !== 0x44 ||
      data[3] !== 0x46 ||
      data[4] !== 0x2d
    )
      return "PDF attachment must start with a valid %PDF- header.";
    return undefined;
  }
  if (contentType === "text/plain") {
    if (data.includes(0x00))
      return "Text attachment cannot contain null bytes.";
    try {
      utf8Decoder.decode(data);
    } catch {
      return "Text attachment must be valid UTF-8.";
    }
    return undefined;
  }
  const sniffed = sniffImageMimeType(data);
  if (!sniffed)
    return "Image attachment must be a valid PNG, JPEG, WebP, or GIF.";
  if (sniffed !== contentType)
    return `Attachment bytes (${sniffed}) do not match contentType (${contentType}).`;
  return undefined;
}

// --- IP & Host Destination Validation ---

function parseIpv4Octets(
  ip: string,
): [number, number, number, number] | undefined {
  const parts = ip.split(".");
  if (parts.length !== 4) return undefined;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return undefined;
    const value = Number(part);
    if (value < 0 || value > 255) return undefined;
    octets.push(value);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isPublicIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) return false;
  const [a, b, c] = octets;
  if (a === 0) return false; // 0.0.0.0/8
  if (a === 10) return false; // 10.0.0.0/8 RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 CGNAT
  if (a === 127) return false; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12 RFC 1918
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && c === 2) return false; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false; // 192.88.99.0/24 6to4 relay
  if (a === 192 && b === 168) return false; // 192.168.0.0/16 RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return false; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return true;
}

function parseIpv6Groups(ip: string): number[] | undefined {
  if (ip.includes("%")) return undefined;
  let working = ip.toLowerCase();
  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const octets = parseIpv4Octets(working.slice(lastColon + 1));
    if (!octets) return undefined;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = working.slice(0, lastColon + 1) + hi + ":" + lo;
  }
  const halves = working.split("::");
  if (halves.length > 2) return undefined;
  const parsePart = (part: string): number[] | undefined => {
    if (!part) return [];
    const tokens = part.split(":");
    const values: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return undefined;
      values.push(parseInt(token, 16));
    }
    return values;
  };
  const left = parsePart(halves[0] ?? "");
  const right = halves.length === 2 ? parsePart(halves[1] ?? "") : [];
  if (!left || !right) return undefined;
  if (halves.length === 1) return left.length === 8 ? left : undefined;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return undefined;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function isPublicIpv6(ip: string): boolean {
  const groups = parseIpv6Groups(ip);
  if (!groups || groups.length !== 8) return false;
  const g0 = groups[0]!;
  const g1 = groups[1]!;
  // Allowlist approach: only global unicast 2000::/3 is publicly routable.
  // This automatically excludes ::, ::1, ::ffff:0:0/96, NAT64, fc00::/7 (ULA), fe80::/10, ff00::/8.
  if ((g0 & 0xe000) !== 0x2000) return false;
  if (g0 === 0x2001 && g1 === 0x0000) return false; // 2001::/32 Teredo
  if (g0 === 0x2001 && g1 === 0x0002 && groups[2] === 0) return false; // 2001:2::/48 benchmarking
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0010) return false; // 2001:10::/28 ORCHID
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0020) return false; // 2001:20::/28 ORCHIDv2
  if (g0 === 0x2001 && g1 === 0x0db8) return false; // 2001:db8::/32 documentation
  if (g0 === 0x2002) return false; // 2002::/16 6to4 (can embed private IPv4)
  return true;
}

// every resolved IPv4/IPv6 destination must be globally routable.
export function isPublicIpAddress(ip: string): boolean {
  if (typeof ip !== "string" || !ip || ip.includes("%")) return false;
  const family = isIP(ip);
  if (family === 4) return isPublicIpv4(ip);
  if (family === 6) return isPublicIpv6(ip);
  return false;
}

function isValidDomainHostname(hostname: string): boolean {
  if (!hostname || hostname.length > 253 || !SAFE_HOSTNAME_RE.test(hostname))
    return false;
  const tld = hostname.split(".").at(-1) ?? "";
  if (/^\d+$/.test(tld)) return false;
  return !FORBIDDEN_HOST_SUFFIXES.some(
    (suffix) => hostname === suffix || hostname.endsWith("." + suffix),
  );
}

export function matchesAllowedHost(
  hostname: string,
  patterns: readonly string[],
): boolean {
  const normalized = hostname.toLowerCase();
  if (!isValidDomainHostname(normalized)) return false;
  for (const rawPattern of patterns) {
    const pattern = rawPattern.trim().toLowerCase();
    if (!pattern) continue;
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(2);
      if (isValidDomainHostname(suffix) && normalized.endsWith("." + suffix))
        return true;
    } else if (pattern.startsWith(".")) {
      const suffix = pattern.slice(1);
      if (
        isValidDomainHostname(suffix) &&
        (normalized === suffix || normalized.endsWith("." + suffix))
      )
        return true;
    } else if (isValidDomainHostname(pattern) && normalized === pattern) {
      return true;
    }
  }
  return false;
}

export function validateRemoteMediaUrl(
  rawUrl: unknown,
  allowedHosts: readonly string[] | "public" = "public",
): ResolveResult<URL> {
  if (
    typeof rawUrl !== "string" ||
    !rawUrl ||
    rawUrl.length > maxAttachmentUrlLength ||
    CONTROL_CHARS_RE.test(rawUrl) ||
    /\s/.test(rawUrl)
  ) {
    return {
      ok: false,
      error: "Media URL must be a valid HTTPS URL up to 2048 characters.",
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: "Media URL is not a valid URL." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, error: "Media URL must use https." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Media URL must not contain credentials." };
  }
  if (parsed.port !== "" && parsed.port !== "443") {
    return { ok: false, error: "Media URL must use the standard HTTPS port." };
  }
  const hostname = parsed.hostname.toLowerCase();
  const bareHost =
    hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1)
      : hostname;
  if (!bareHost || bareHost.endsWith(".") || isIP(bareHost) !== 0) {
    return {
      ok: false,
      error: "Media URL must use a public domain name, not an IP address.",
    };
  }
  if (!isValidDomainHostname(bareHost)) {
    return {
      ok: false,
      error: "Media URL host is invalid or points to a private/local domain.",
    };
  }
  if (
    allowedHosts !== "public" &&
    !matchesAllowedHost(bareHost, allowedHosts)
  ) {
    return {
      ok: false,
      error: "Media URL host is not in the configured allowlist.",
    };
  }
  return { ok: true, value: parsed };
}

export function isTrustedAttachmentUrl(url: string): boolean {
  return validateRemoteMediaUrl(url, trustedAttachmentHostPatterns).ok;
}

// --- Hardened Local File Reader ---

function isStrictlyInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(".." + sep) &&
    !rel.startsWith("../") &&
    !isAbsolute(rel)
  );
}

function formatByteLimit(maxBytes: number): string {
  return maxBytes >= 1024 * 1024 && maxBytes % (1024 * 1024) === 0
    ? `${maxBytes / (1024 * 1024)} MiB`
    : `${maxBytes} bytes`;
}

export function isSafeLocalPathSyntax(filePath: unknown): filePath is string {
  if (typeof filePath !== "string" || !filePath) return false;
  if (CONTROL_CHARS_RE.test(filePath)) return false;
  // Reject UNC/network/device paths (\\server\share, //server/share, \\?\..., \\.\...).
  if (/^[\\/]{2}/.test(filePath)) return false;
  // Reject Windows drive-relative paths like "C:foo.png".
  if (/^[A-Za-z]:(?![\\/])/.test(filePath)) return false;
  if (!isAbsolute(filePath)) return false;
  // Reject Windows alternate data streams (any colon after drive prefix "C:").
  if (process.platform === "win32" && filePath.indexOf(":", 2) !== -1)
    return false;
  const segments = filePath.split(/[\\/]+/).filter(Boolean);
  for (const segment of segments) {
    if (segment === "..") return false;
    if (WINDOWS_RESERVED_DEVICE_RE.test(segment)) return false;
  }
  return true;
}

export async function readBoundedHandle(
  handle: FileHandle,
  maxBytes: number,
): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let total = 0;
  const chunkSize = 64 * 1024;
  while (true) {
    const remaining = maxBytes - total;
    const buffer = Buffer.allocUnsafe(Math.min(chunkSize, remaining + 1));
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) return undefined;
    chunks.push(buffer.subarray(0, bytesRead));
  }
  return total === 0 ? undefined : Buffer.concat(chunks, total);
}

type MatchedRoot = {
  canonicalRoot: string;
  segments: string[];
};

async function matchAllowedRoot(
  filePath: string,
  allowedDirs: readonly string[],
): Promise<MatchedRoot | undefined> {
  const resolvedTarget = resolve(filePath);
  for (const dir of allowedDirs) {
    if (!isSafeLocalPathSyntax(dir)) continue;
    let canonicalRoot: string;
    try {
      const stat = await lstat(dir);
      canonicalRoot = await realpath(dir);
      const realStat = stat.isSymbolicLink()
        ? await lstat(canonicalRoot)
        : stat;
      if (!realStat.isDirectory()) continue;
    } catch {
      continue;
    }
    const resolvedRoot = resolve(dir);
    for (const candidateRoot of [canonicalRoot, resolvedRoot]) {
      if (!isStrictlyInside(candidateRoot, resolvedTarget)) continue;
      const rel = relative(candidateRoot, resolvedTarget);
      const segments = rel.split(/[\\/]+/).filter(Boolean);
      if (
        segments.length === 0 ||
        segments.some((s) => s === "." || s === "..")
      )
        continue;
      return { canonicalRoot, segments };
    }
  }
  return undefined;
}

async function verifyNoSymlinksBelowRoot(
  canonicalRoot: string,
  segments: readonly string[],
): Promise<ResolveResult<{ canonicalTarget: string; leafStat: Stats }>> {
  let current = canonicalRoot;
  let leafStat: Stats | undefined;
  for (let i = 0; i < segments.length; i++) {
    current = join(current, segments[i]!);
    let stat: Stats;
    try {
      stat = await lstat(current);
    } catch {
      return { ok: false, error: "File could not be read." };
    }
    if (stat.isSymbolicLink()) {
      return {
        ok: false,
        error: "Symbolic links are not allowed for local media uploads.",
      };
    }
    if (i < segments.length - 1) {
      if (!stat.isDirectory()) {
        return { ok: false, error: "File could not be read." };
      }
    } else {
      leafStat = stat;
    }
  }
  if (!leafStat || !leafStat.isFile()) {
    return { ok: false, error: "Local path must point to a regular file." };
  }
  let canonicalTarget: string;
  try {
    canonicalTarget = await realpath(current);
  } catch {
    return { ok: false, error: "File could not be read." };
  }
  if (!isStrictlyInside(canonicalRoot, canonicalTarget)) {
    return {
      ok: false,
      error: "File path resolves outside the configured allowed directories.",
    };
  }
  return { ok: true, value: { canonicalTarget, leafStat } };
}

// explicit opt-in, configured allowedDirs confinement, per-segment
// symlink rejection, realpath verification, O_NOFOLLOW open, dev/ino check and bounded read.
export async function readConfinedLocalImage<
  TMime extends ChatImageMimeType = ChatImageMimeType,
>(
  filePath: unknown,
  policy: LocalFilePolicy | undefined,
  options: { maxBytes: number; allowedMimeTypes: readonly TMime[] },
): Promise<ResolveResult<LoadedImage<TMime>>> {
  if (!isLocalFilesEnabled(policy)) {
    return {
      ok: false,
      error:
        "Local file access is disabled. Opt in with an allowed local directory in stdio mode or pass an HTTPS URL.",
    };
  }
  if (!isSafeLocalPathSyntax(filePath)) {
    return {
      ok: false,
      error:
        "File path must be a safe absolute path inside a configured allowed directory.",
    };
  }
  const matched = await matchAllowedRoot(filePath, policy.allowedDirs);
  if (!matched) {
    return {
      ok: false,
      error: "File path is outside the configured allowed directories.",
    };
  }
  const verified = await verifyNoSymlinksBelowRoot(
    matched.canonicalRoot,
    matched.segments,
  );
  if (!verified.ok) return verified;
  const { canonicalTarget, leafStat } = verified.value;

  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle: FileHandle;
  try {
    handle = await open(canonicalTarget, openFlags);
  } catch {
    return { ok: false, error: "File could not be opened safely." };
  }
  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      return { ok: false, error: "Local path must point to a regular file." };
    }
    if (
      leafStat.ino !== 0 &&
      fdStat.ino !== 0 &&
      (fdStat.dev !== leafStat.dev || fdStat.ino !== leafStat.ino)
    ) {
      return { ok: false, error: "File changed while opening." };
    }
    if (fdStat.size === 0 || fdStat.size > options.maxBytes) {
      return {
        ok: false,
        error: `File must be non-empty and at most ${formatByteLimit(options.maxBytes)}.`,
      };
    }
    const data = await readBoundedHandle(handle, options.maxBytes);
    if (!data) {
      return {
        ok: false,
        error: `File must be non-empty and at most ${formatByteLimit(options.maxBytes)}.`,
      };
    }
    const sniffed = sniffImageMimeType(data);
    if (!sniffed || !options.allowedMimeTypes.includes(sniffed as TMime)) {
      return {
        ok: false,
        error: `File content must be a valid image (${options.allowedMimeTypes.join(", ")}).`,
      };
    }
    const mimeType = sniffed as TMime;
    return {
      ok: true,
      value: {
        data,
        mimeType,
        filename: deriveAttachmentFilename(basename(canonicalTarget), mimeType),
      },
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

// --- Hardened Remote HTTPS Media Fetcher ---

async function defaultDnsLookup(
  hostname: string,
): Promise<readonly DnsAddress[]> {
  const entries = await dnsLookup(hostname, { all: true, verbatim: true });
  return entries
    .filter(
      (entry): entry is DnsAddress =>
        typeof entry.address === "string" &&
        (entry.family === 4 || entry.family === 6),
    )
    .map((entry) => ({ address: entry.address, family: entry.family }));
}

function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(
      new MediaLoadError("Remote media request timed out."),
    );
  }
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = () =>
      rejectPromise(new MediaLoadError("Remote media request timed out."));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        rejectPromise(err);
      },
    );
  });
}

async function resolvePublicAddresses(
  hostname: string,
  lookupFn: DnsLookup,
  signal: AbortSignal,
): Promise<readonly DnsAddress[]> {
  let addresses: readonly DnsAddress[];
  try {
    addresses = await raceWithSignal(lookupFn(hostname), signal);
  } catch (err) {
    if (err instanceof MediaLoadError) throw err;
    throw new MediaLoadError("Could not resolve media host.");
  }
  if (!addresses.length) {
    throw new MediaLoadError("Could not resolve media host.");
  }
  for (const entry of addresses) {
    if (!isPublicIpAddress(entry.address)) {
      throw new MediaLoadError(
        "Media URL resolves to a private or non-public IP address.",
      );
    }
  }
  return addresses;
}

type HopResponse = {
  status: number;
  location: string | null;
  contentType: string | null;
  contentLength: string | null;
  readBody: (maxBytes: number) => Promise<Buffer>;
  cancel: () => Promise<void>;
};

function buildAcceptHeader(
  allowedMimeTypes: readonly ChatImageMimeType[],
): string {
  return allowedMimeTypes.join(", ");
}

function normalizeHttpContentType(header: string | null): string | undefined {
  if (!header) return undefined;
  const base = header.split(";")[0]?.trim().toLowerCase();
  if (!base) return undefined;
  return base === "image/jpg" ? "image/jpeg" : base;
}

function checkHeaderLimits(
  contentTypeHeader: string | null,
  contentLengthHeader: string | null,
  maxBytes: number,
  allowedMimeTypes: readonly ChatImageMimeType[],
): { declaredImageMime?: ChatImageMimeType; error?: string } {
  let declaredImageMime: ChatImageMimeType | undefined;
  if (contentTypeHeader) {
    const rawMime = contentTypeHeader.split(";")[0]?.trim().toLowerCase() ?? "";
    if (!ALLOWED_HTTP_MEDIA_TYPES.has(rawMime)) {
      return {
        error: "Remote URL did not return a supported image content type.",
      };
    }
    const normalized = normalizeHttpContentType(contentTypeHeader);
    if (normalized && normalized.startsWith("image/")) {
      if (!allowedMimeTypes.includes(normalized as ChatImageMimeType)) {
        return {
          error: "Remote URL returned an unsupported image content type.",
        };
      }
      declaredImageMime = normalized as ChatImageMimeType;
    }
  }
  if (contentLengthHeader !== null && contentLengthHeader.trim() !== "") {
    if (!/^\d+$/.test(contentLengthHeader.trim())) {
      return {
        error: "Remote server returned an invalid Content-Length header.",
      };
    }
    const declaredLength = Number(contentLengthHeader.trim());
    if (!Number.isSafeInteger(declaredLength) || declaredLength > maxBytes) {
      return {
        error: `Remote media exceeds the ${formatByteLimit(maxBytes)} limit.`,
      };
    }
    if (declaredLength === 0) {
      return { error: "Remote media response was empty." };
    }
  }
  return { declaredImageMime };
}

async function readFetchBodyBounded(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer> {
  if (!response.body) {
    throw new MediaLoadError("Remote media response was empty.");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let cancelled = false;
  const cancelOnce = async () => {
    if (cancelled) return;
    cancelled = true;
    await reader.cancel().catch(() => undefined);
  };
  try {
    while (true) {
      if (signal.aborted) {
        throw new MediaLoadError("Remote media request timed out.");
      }
      const { done, value } = await raceWithSignal(reader.read(), signal);
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await cancelOnce();
        throw new MediaLoadError(
          `Remote media exceeds the ${formatByteLimit(maxBytes)} limit.`,
        );
      }
      chunks.push(value);
    }
  } catch (err) {
    await cancelOnce();
    throw err;
  } finally {
    reader.releaseLock();
  }
  if (total === 0) {
    throw new MediaLoadError("Remote media response was empty.");
  }
  return Buffer.concat(chunks, total);
}

async function requestHopWithFetch(
  fetchImpl: typeof globalThis.fetch,
  url: URL,
  accept: string,
  signal: AbortSignal,
): Promise<HopResponse> {
  // manual redirects, no credentials/cookies/auth headers ever forwarded.
  const response = await fetchImpl(url.href, {
    method: "GET",
    headers: new Headers({
      Accept: accept,
      "User-Agent": "tapin-mcp",
    }),
    redirect: "manual",
    credentials: "omit",
    signal,
  });
  return {
    status: response.status,
    location: response.headers.get("location"),
    contentType: response.headers.get("content-type"),
    contentLength: response.headers.get("content-length"),
    readBody: (maxBytes) => readFetchBodyBounded(response, maxBytes, signal),
    cancel: async () => {
      await response.body?.cancel().catch(() => undefined);
    },
  };
}

// Exported for unit testing pinned DNS socket callback compatibility across Node/Bun.
export function createPinnedLookup(
  addresses: readonly DnsAddress[],
): LookupFunction {
  return (_hostname, options, callback): void => {
    const family =
      typeof options === "object" && options !== null
        ? options.family
        : undefined;
    const all =
      typeof options === "object" && options !== null
        ? Boolean(options.all)
        : false;
    const filtered =
      family === 4 || family === 6
        ? addresses.filter((a) => a.family === family)
        : addresses;
    const pool = filtered.length > 0 ? filtered : addresses;
    const first = pool[0];
    if (!first) {
      callback(
        Object.assign(new Error("No validated public IP available."), {
          code: "ENOTFOUND",
        }),
        "",
        4,
      );
      return;
    }
    if (all) {
      callback(
        null,
        pool.map((a) => ({ address: a.address, family: a.family })),
      );
    } else {
      callback(null, first.address, first.family);
    }
  };
}

function readPinnedResponseBody(
  res: IncomingMessage,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer> {
  return new Promise<Buffer>((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      res.destroy();
      rejectBody(err);
    };
    const onAbort = () =>
      fail(new MediaLoadError("Remote media request timed out."));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    res.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        fail(
          new MediaLoadError(
            `Remote media exceeds the ${formatByteLimit(maxBytes)} limit.`,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });
    res.on("end", () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (total === 0) {
        rejectBody(new MediaLoadError("Remote media response was empty."));
        return;
      }
      resolveBody(Buffer.concat(chunks, total));
    });
    res.on("close", () => {
      if (!settled && !res.complete) {
        fail(new MediaLoadError("Remote media download was interrupted."));
      }
    });
    res.on("error", () =>
      fail(new MediaLoadError("Remote media download failed.")),
    );
  });
}

// Prevent DNS rebinding. Pin the TLS socket to the already-validated
// public IP(s) while keeping TLS SNI and certificate verification bound to url.hostname.
async function requestHopWithPinnedHttps(
  url: URL,
  addresses: readonly DnsAddress[],
  accept: string,
  signal: AbortSignal,
): Promise<HopResponse> {
  return new Promise<HopResponse>((resolveHop, rejectHop) => {
    if (signal.aborted) {
      rejectHop(new MediaLoadError("Remote media request timed out."));
      return;
    }
    const req = httpsRequest(
      {
        agent: false,
        protocol: "https:",
        hostname: url.hostname,
        port: 443,
        path: url.pathname + url.search,
        method: "GET",
        servername: url.hostname,
        rejectUnauthorized: true,
        lookup: createPinnedLookup(addresses),
        headers: {
          Accept: accept,
          "User-Agent": "tapin-mcp",
        },
        signal,
      },
      (res) => {
        const locationHeader = res.headers.location;
        const contentTypeHeader = res.headers["content-type"];
        const contentLengthHeader = res.headers["content-length"];
        resolveHop({
          status: res.statusCode ?? 0,
          location: Array.isArray(locationHeader)
            ? (locationHeader[0] ?? null)
            : (locationHeader ?? null),
          contentType: Array.isArray(contentTypeHeader)
            ? (contentTypeHeader[0] ?? null)
            : (contentTypeHeader ?? null),
          contentLength: Array.isArray(contentLengthHeader)
            ? (contentLengthHeader[0] ?? null)
            : (contentLengthHeader ?? null),
          cancel: async () => {
            res.resume();
            res.destroy();
          },
          readBody: (maxBytes) => readPinnedResponseBody(res, maxBytes, signal),
        });
      },
    );
    req.on("error", () => {
      rejectHop(
        new MediaLoadError(
          signal.aborted
            ? "Remote media request timed out."
            : "Remote media request failed.",
        ),
      );
    });
    req.end();
  });
}

function createDeadlineSignal(
  timeoutMs: number,
  callerSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(
    () =>
      controller.abort(new MediaLoadError("Remote media request timed out.")),
    timeoutMs,
  );
  const onCallerAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal) {
    if (callerSignal.aborted) {
      onCallerAbort();
    } else {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    },
  };
}

async function openValidatedHop(
  rawUrl: unknown,
  allowedHosts: readonly string[] | "public",
  maxRedirects: number,
  lookupFn: DnsLookup,
  fetchImpl: typeof globalThis.fetch | undefined,
  accept: string,
  signal: AbortSignal,
): Promise<ResolveResult<{ hop: HopResponse; finalUrl: URL }>> {
  let currentInput: unknown = rawUrl;
  for (let redirects = 0; ; redirects++) {
    if (signal.aborted) {
      return { ok: false, error: "Remote media request timed out." };
    }
    const validated = validateRemoteMediaUrl(currentInput, allowedHosts);
    if (!validated.ok) return validated;
    const url = validated.value;
    const addresses = await resolvePublicAddresses(
      url.hostname.toLowerCase(),
      lookupFn,
      signal,
    );
    const hop = fetchImpl
      ? await requestHopWithFetch(fetchImpl, url, accept, signal)
      : await requestHopWithPinnedHttps(url, addresses, accept, signal);

    if (!REDIRECT_STATUSES.has(hop.status)) {
      return { ok: true, value: { hop, finalUrl: url } };
    }

    const location = hop.location;
    await hop.cancel();
    if (redirects >= maxRedirects) {
      return { ok: false, error: "Media URL exceeded maximum redirects." };
    }
    if (!location) {
      return {
        ok: false,
        error: "Media URL redirect did not provide a Location header.",
      };
    }
    try {
      currentInput = new URL(location, url).href;
    } catch {
      return {
        ok: false,
        error: "Media URL redirected to an invalid location.",
      };
    }
  }
}

export async function fetchRemoteImage<
  TMime extends ChatImageMimeType = ChatImageMimeType,
>(
  rawUrl: unknown,
  policy: RemoteMediaPolicy | undefined,
  options: {
    maxBytes: number;
    allowedMimeTypes: readonly TMime[];
    signal?: AbortSignal;
  },
): Promise<ResolveResult<LoadedImage<TMime>>> {
  if (!isRemoteMediaEnabled(policy)) {
    return {
      ok: false,
      error: "Remote media URL uploads are disabled by configuration.",
    };
  }
  const allowedHosts = policy?.allowedHosts ?? "public";
  const maxRedirects = Math.max(
    0,
    Math.min(policy?.maxRedirects ?? defaultMaxRedirects, maxAllowedRedirects),
  );
  const timeoutMs = Math.max(
    1,
    Math.min(
      policy?.timeoutMs ?? defaultRemoteMediaTimeoutMs,
      maxRemoteMediaTimeoutMs,
    ),
  );
  const maxBytes = Math.max(
    1,
    Math.min(policy?.maxBytes ?? options.maxBytes, options.maxBytes),
  );
  const lookupFn = policy?.lookup ?? defaultDnsLookup;
  const deadline = createDeadlineSignal(timeoutMs, options.signal);
  const accept = buildAcceptHeader(options.allowedMimeTypes);
  let activeHop: HopResponse | undefined;

  try {
    const opened = await openValidatedHop(
      rawUrl,
      allowedHosts,
      maxRedirects,
      lookupFn,
      policy?.fetch,
      accept,
      deadline.signal,
    );
    if (!opened.ok) return opened;
    const { hop, finalUrl } = opened.value;
    activeHop = hop;

    if (hop.status !== 200) {
      await hop.cancel();
      activeHop = undefined;
      return {
        ok: false,
        error: `Remote media server returned HTTP ${hop.status}.`,
      };
    }
    const headerCheck = checkHeaderLimits(
      hop.contentType,
      hop.contentLength,
      maxBytes,
      options.allowedMimeTypes,
    );
    if (headerCheck.error) {
      await hop.cancel();
      activeHop = undefined;
      return { ok: false, error: headerCheck.error };
    }
    activeHop = undefined;
    const data = await hop.readBody(maxBytes);
    const sniffed = sniffImageMimeType(data);
    if (!sniffed || !options.allowedMimeTypes.includes(sniffed as TMime)) {
      return {
        ok: false,
        error: `Remote media must be a valid image (${options.allowedMimeTypes.join(", ")}).`,
      };
    }
    if (
      headerCheck.declaredImageMime &&
      headerCheck.declaredImageMime !== sniffed
    ) {
      return {
        ok: false,
        error: "Remote media bytes did not match the server Content-Type.",
      };
    }
    const mimeType = sniffed as TMime;
    return {
      ok: true,
      value: {
        data,
        mimeType,
        filename: deriveAttachmentFilename(finalUrl.pathname, mimeType),
      },
    };
  } catch (err) {
    if (activeHop) await activeHop.cancel().catch(() => undefined);
    if (err instanceof MediaLoadError) {
      return { ok: false, error: err.message };
    }
    return {
      ok: false,
      error: deadline.signal.aborted
        ? "Remote media request timed out."
        : "Remote media request failed.",
    };
  } finally {
    deadline.cleanup();
  }
}

export function buildExclusiveSourceOneOf(
  variants: readonly { key: string; required: readonly string[] }[],
): Record<string, unknown>[] {
  const allKeys = variants.map((v) => v.key);
  return variants.map(({ key, required }) => {
    const others = allKeys.filter((other) => other !== key);
    return others.length === 0
      ? { required: [...required] }
      : {
          required: [...required],
          not: { anyOf: others.map((other) => ({ required: [other] })) },
        };
  });
}

// --- Parent Wiring Helpers for live_upload_chat_attachment ---

export function isChatAttachmentBinding(binding: Binding): boolean {
  return binding.tool.name === chatAttachmentToolName;
}

export function chatAttachmentInputSchema(
  baseSchema: Tool["inputSchema"],
  options: Pick<AttachmentOptions, "localFiles" | "remoteMedia"> = {},
): Tool["inputSchema"] {
  const allowLocal = isLocalFilesEnabled(options.localFiles);
  const allowRemote = isRemoteMediaEnabled(options.remoteMedia);
  const baseProps = { ...(baseSchema.properties ?? {}) };
  const properties: NonNullable<Tool["inputSchema"]["properties"]> = {
    ...baseProps,
    filename: {
      type: "string",
      minLength: 1,
      maxLength: 120,
      description:
        "File name without a path. Required with contentBase64; optional with sourceUrl or filePath.",
    },
    contentType: {
      type: "string",
      enum: [...chatAttachmentMimeTypes],
      title: "AllowedAttachmentMimeType",
      description:
        "MIME type matching the file bytes. Required with contentBase64; optional with sourceUrl or filePath (inferred from image bytes).",
    },
    contentBase64: {
      type: "string",
      minLength: 1,
      maxLength: maxChatAttachmentBase64Length,
      description:
        "Inline base64 file content up to 5 MiB decoded. Prefer sourceUrl or filePath for images/GIFs instead of transcribing bytes.",
    },
  };

  const variants: { key: string; required: readonly string[] }[] = [
    {
      key: "contentBase64",
      required: ["contentBase64", "contentType", "filename"],
    },
  ];
  if (allowRemote) {
    properties.sourceUrl = {
      type: "string",
      format: "uri",
      maxLength: maxAttachmentUrlLength,
      description:
        "Public HTTPS URL of a PNG, JPEG, WebP, or GIF image up to 5 MiB.",
    };
    variants.push({ key: "sourceUrl", required: ["sourceUrl"] });
  }
  if (allowLocal) {
    properties.filePath = {
      type: "string",
      minLength: 1,
      description:
        "Absolute path of a PNG, JPEG, WebP, or GIF file inside a configured allowed local directory, up to 5 MiB.",
    };
    variants.push({ key: "filePath", required: ["filePath"] });
  }

  const oneOf = buildExclusiveSourceOneOf(variants);

  const required = (baseSchema.required ?? []).filter(
    (key) =>
      key !== "contentBase64" && key !== "contentType" && key !== "filename",
  );

  return {
    ...baseSchema,
    properties,
    required,
    additionalProperties: false,
    oneOf,
  };
}

export function withChatAttachmentSources(
  binding: Binding,
  options: Pick<AttachmentOptions, "localFiles" | "remoteMedia"> = {},
): Binding {
  if (!isChatAttachmentBinding(binding)) return binding;
  const allowLocal = isLocalFilesEnabled(options.localFiles);
  const allowRemote = isRemoteMediaEnabled(options.remoteMedia);
  const modes: string[] = [];
  if (allowRemote) modes.push("sourceUrl (HTTPS image/GIF)");
  if (allowLocal) modes.push("filePath (allowed local image/GIF)");
  modes.push("contentBase64");
  return {
    ...binding,
    tool: {
      ...binding.tool,
      description: `Upload a file via ${modes.join(", ")}, then send the returned attachment in a chat message. Confirm the target and changes with the user before calling.`,
      inputSchema: chatAttachmentInputSchema(binding.tool.inputSchema, options),
    },
  };
}

// enforces mutual exclusivity across sourceUrl / filePath / contentBase64,
// preserves existing byte input for all 6 MIME types, and returns the exact OpenAPI payload.
export async function resolveChatAttachmentArgs(
  args: Record<string, unknown>,
  options: AttachmentOptions = {},
): Promise<ResolveResult<ResolvedChatAttachmentArgs>> {
  const { contentBase64, sourceUrl, filePath, filename, contentType, ...rest } =
    args;
  const providedSources = [
    contentBase64 !== undefined ? "contentBase64" : undefined,
    sourceUrl !== undefined ? "sourceUrl" : undefined,
    filePath !== undefined ? "filePath" : undefined,
  ].filter((key): key is string => key !== undefined);

  if (providedSources.length !== 1) {
    return {
      ok: false,
      error:
        "Provide exactly one attachment source: sourceUrl, filePath (when local files are enabled), or contentBase64.",
    };
  }

  const activeSource = providedSources[0]!;

  if (activeSource === "contentBase64") {
    if (!isSafeAttachmentFilename(filename)) {
      return {
        ok: false,
        error: "filename must be a safe basename without path separators.",
      };
    }
    if (
      typeof contentType !== "string" ||
      !chatAttachmentMimeTypes.includes(contentType as ChatAttachmentMimeType)
    ) {
      return {
        ok: false,
        error: `contentType must be one of: ${chatAttachmentMimeTypes.join(", ")}.`,
      };
    }
    const decoded = decodeStrictBase64(contentBase64, maxChatAttachmentBytes);
    if (!decoded) {
      return {
        ok: false,
        error:
          "contentBase64 must be valid non-empty base64 up to 5 MiB decoded.",
      };
    }
    const typedContentType = contentType as ChatAttachmentMimeType;
    const validationError = validateDeclaredBytes(decoded, typedContentType);
    if (validationError) return { ok: false, error: validationError };
    return {
      ok: true,
      value: {
        ...rest,
        filename: filename.trim(),
        contentType: typedContentType,
        contentBase64: contentBase64 as string,
      },
    };
  }

  if (filename !== undefined && !isSafeAttachmentFilename(filename)) {
    return {
      ok: false,
      error: "filename must be a safe basename without path separators.",
    };
  }
  if (
    contentType !== undefined &&
    (typeof contentType !== "string" ||
      !chatImageMimeTypes.includes(contentType as ChatImageMimeType))
  ) {
    return {
      ok: false,
      error: `URL and local file uploads support image formats only: ${chatImageMimeTypes.join(", ")}.`,
    };
  }

  const loaded =
    activeSource === "sourceUrl"
      ? await fetchRemoteImage(sourceUrl, options.remoteMedia, {
          maxBytes: maxChatAttachmentBytes,
          allowedMimeTypes: chatImageMimeTypes,
          signal: options.signal,
        })
      : await readConfinedLocalImage(filePath, options.localFiles, {
          maxBytes: maxChatAttachmentBytes,
          allowedMimeTypes: chatImageMimeTypes,
        });
  if (!loaded.ok) return loaded;

  if (contentType !== undefined && contentType !== loaded.value.mimeType) {
    return {
      ok: false,
      error: `Attachment bytes (${loaded.value.mimeType}) do not match contentType (${contentType}).`,
    };
  }

  return {
    ok: true,
    value: {
      ...rest,
      filename:
        typeof filename === "string" ? filename.trim() : loaded.value.filename,
      contentType: loaded.value.mimeType,
      contentBase64: loaded.value.data.toString("base64"),
    },
  };
}
