const PROBLEM_TYPE_PREFIX = "https://api.tapin.io/problems/";
const PROBLEM_SLUG_PATTERN = /^[a-z0-9-]+$/;

// Exact Starlette router 404 sentinel for an unmounted /v1/... path.
// Never echo response text; only match this exact constant.
const UNMOUNTED_ROUTE_DETAIL = "Not Found";

const LIVE_NON_ROOM_TOOLS = new Set([
  "live_get_current_room",
  "live_find_my_rooms",
  "live_list_suggested_discussion_topics",
]);

const ROUTE_ABSENT_HINT =
  " This endpoint is not available on the target TapIn server (the route may not be deployed yet or the server profile may be wrong).";

type FixedProblemRule = {
  statuses: readonly number[];
  hint: string;
};

// Static, curated hints keyed by TapIn RFC 9457 problem slug and allowed HTTP status.
// Server free text is never repeated so internal details and credentials cannot leak.
const FIXED_PROBLEM_HINTS = new Map<string, FixedProblemRule>([
  [
    "stale-room",
    {
      statuses: [409],
      hint: " This is no longer the live room. Call live_get_current_room and confirm the new room before retrying.",
    },
  ],
  [
    "room-ended",
    {
      statuses: [404, 409],
      hint: " This live room has ended. Call live_get_current_room to check whether a new live room has started.",
    },
  ],
  [
    "room-closure-in-progress",
    {
      statuses: [409],
      hint: " This live room is already ending. Call live_get_current_room to check whether a new live room has started.",
    },
  ],
  [
    "room-chat-unavailable",
    {
      statuses: [404],
      hint: " This live room's chat channel is not available yet.",
    },
  ],
  [
    "route-not-found",
    {
      statuses: [404],
      hint: " This live room route is not available on the target TapIn server. It may not be deployed to this environment yet.",
    },
  ],
  [
    "key-read-only",
    {
      statuses: [403],
      hint: " This connection is read-only. Reconnect with full access to make changes.",
    },
  ],
  [
    "not-room-creator",
    {
      statuses: [403],
      hint: " Insufficient permissions: only the active live room creator can inspect or control this room.",
    },
  ],
  [
    "creator-not-live",
    {
      statuses: [403],
      hint: " Insufficient permissions: the live room creator must be actively connected to the room as a host.",
    },
  ],
  [
    "insufficient-role",
    {
      statuses: [403],
      hint: " Insufficient permissions: your account lacks the required host, manager, or owner role for this operation.",
    },
  ],
  [
    "forbidden",
    {
      statuses: [403],
      hint: " Insufficient permissions for this operation. Check your connection, key access, and community access.",
    },
  ],
  [
    "thread-replies-disabled",
    {
      statuses: [400],
      hint: " This room does not accept thread replies. Quote a message with replyTo instead.",
    },
  ],
  [
    "nested-thread-reply",
    {
      statuses: [400],
      hint: " Thread replies cannot be nested. Use a top-level message.",
    },
  ],
  [
    "uploads-disabled",
    {
      statuses: [400],
      hint: " This room does not accept attachments.",
    },
  ],
  [
    "guest-limit-reached",
    {
      statuses: [409],
      hint: " This room already has as many AI guests as it takes. Remove one with live_remove_synthetic_guest first.",
    },
  ],
  [
    "guest-not-on-stage",
    {
      statuses: [409],
      hint: " This AI guest is not on stage. Bring it by voice with live_bring_synthetic_guest, then try again. live_list_synthetic_guests shows why a guest left.",
    },
  ],
  [
    "guest-plays-video",
    {
      statuses: [409],
      hint: " This AI guest plays a video, so it cannot speak. Bring it by voice first.",
    },
  ],
  [
    "speech-queue-full",
    {
      statuses: [409],
      hint: " This AI guest still has lines waiting. Wait for it to finish, or silence it with live_stop_guest_speech.",
    },
  ],
  [
    "validation-error",
    {
      statuses: [422],
      hint: " TapIn did not accept one of the values. Check each one against this tool's description and the description of each input.",
    },
  ],
]);

function isLiveRoomScopedTool(toolName?: string): boolean {
  return (
    typeof toolName === "string" &&
    toolName.startsWith("live_") &&
    !LIVE_NON_ROOM_TOOLS.has(toolName)
  );
}

function isJsonContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json" || mediaType.endsWith("+json");
}

function parseTapInProblem(
  payload: unknown,
): { slug: string; detail: string | null } | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const record = payload as Record<string, unknown>;
  if (
    typeof record.type !== "string" ||
    !record.type.startsWith(PROBLEM_TYPE_PREFIX)
  ) {
    return null;
  }
  const slug = record.type.slice(PROBLEM_TYPE_PREFIX.length);
  if (!PROBLEM_SLUG_PATTERN.test(slug)) {
    return null;
  }
  const detail = typeof record.detail === "string" ? record.detail : null;
  return { slug, detail };
}

function noCurrentRoomHint(toolName?: string): string {
  if (isLiveRoomScopedTool(toolName)) {
    return " This live room is no longer active (it may have ended), and no live room is currently active in this community. Call live_get_current_room if a new show starts.";
  }
  return " No live room is currently active in this community.";
}

function ambiguousNotFoundHint(toolName?: string): string {
  if (toolName === "live_get_current_room") {
    return " TapIn returns 404 when the community does not exist or is not granted to this connection, or when no live room is active on an older server. Check list_communities to confirm community access.";
  }
  if (isLiveRoomScopedTool(toolName)) {
    return " TapIn returns 404 when the community, live room, or requested item does not exist, has ended, or is not accessible with this connection. Call live_get_current_room to verify the active room.";
  }
  return " TapIn returns 404 when the requested resource does not exist or is not accessible with this connection.";
}

/**
 * Derive a safe, actionable next-step hint from a failed TapIn HTTP response.
 *
 * Security invariants:
 * - Never repeats server prose, headers, URLs, or credentials.
 * - Preserves non-disclosure on generic 404s by explaining why absent and
 *   inaccessible resources intentionally share HTTP 404.
 * - Returns `undefined` when no specific guidance applies so callers preserve
 *   established fallbacks (such as 429 Retry-After and generic 401/403/5xx).
 */
export async function problemHint(
  response: Response,
  toolName?: string,
): Promise<string | undefined> {
  if (response.status < 400 || response.status >= 500) {
    await response.body?.cancel();
    if (response.status === 503 && toolName === "live_wait_for_activity")
      return " Activity is temporarily unavailable. Retry with the same cursor to avoid skipping events.";
    return undefined;
  }

  if (!isJsonContentType(response.headers.get("content-type"))) {
    await response.body?.cancel();
    return response.status === 404 ? ROUTE_ABSENT_HINT : undefined;
  }

  const payload: unknown = await response.json().catch(() => null);
  const problem = parseTapInProblem(payload);
  if (!problem) {
    return response.status === 404 ? ROUTE_ABSENT_HINT : undefined;
  }

  if (problem.slug === "no-current-room" && response.status === 404) {
    return noCurrentRoomHint(toolName);
  }

  if (
    toolName === "live_wait_for_activity" &&
    response.status === 400 &&
    problem.slug === "invalid-request" &&
    problem.detail === "Invalid cursor"
  ) {
    return " Invalid or expired activity cursor. Copy the last nextCursor exactly for this room. If unavailable, check recent activity and restart without a cursor to follow new events.";
  }

  // Older voice deployments use generic conflict. Match only the known queue
  // message, never interpolate prose returned by the server.
  if (
    toolName === "live_ai_generate_speech" &&
    response.status === 409 &&
    (problem.slug === "speech-queue-full" ||
      (problem.slug === "conflict" &&
        /^The AI voice still has [1-9]\d* lines to say\. Wait until it has said some of them$/.test(
          problem.detail ?? "",
        )))
  ) {
    return " The room's speech queue is full. Wait for a line to finish before retrying.";
  }

  if (problem.slug === "not-found" && response.status === 404) {
    if (problem.detail === UNMOUNTED_ROUTE_DETAIL) {
      return ROUTE_ABSENT_HINT;
    }
    return ambiguousNotFoundHint(toolName);
  }

  const rule = FIXED_PROBLEM_HINTS.get(problem.slug);
  return rule && rule.statuses.includes(response.status)
    ? rule.hint
    : undefined;
}
