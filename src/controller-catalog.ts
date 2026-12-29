import type { Tool } from "@modelcontextprotocol/server";
import { z } from "zod";
import { publishSportsStatWidgetSchema } from "./controller-sports.js";

export const communityHandleSchema = z
  .string()
  .min(1)
  .max(128)
  .refine(
    (value) =>
      value.trim().length > 0 &&
      value !== "." &&
      value !== ".." &&
      !/[\/\\\x00-\x1f]/.test(value),
    "Must be a valid community handle without path separators or control characters.",
  )
  .describe("Community handle that owns the live session.");

// INVARIANT: Path-interpolated IDs (roomId, widgetId, messageId, promotionId,
// rtmpSettingId, guidelineId) reject slashes, query/fragment delimiters,
// whitespace, control chars, and ".." traversal segments before reaching any
// upstream API call.
function safePathIdSchema(maxLength: number, label: string) {
  return z
    .string()
    .min(1)
    .max(maxLength)
    .regex(
      /^[A-Za-z0-9_.:-]+$/,
      `Must be a valid ${label} without path separators, query characters, or whitespace.`,
    )
    .refine(
      (v) => !v.includes(".."),
      `Must not contain path traversal segments in ${label}.`,
    );
}

export const canonicalUuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// ONE public user identifier across all live controller tools: canonical lowercase
// UUID matching community membership, live roster, and chat (never numeric PKs or
// provider-specific participant IDs).
export const userIdSchema = z
  .string()
  .regex(
    canonicalUuidPattern,
    "Must be a canonical lowercase userId UUID from community membership or the live roster.",
  );

const targetUserIdField = userIdSchema.describe(
  "Target userId UUID from community membership, live_get_controller, or live_list_participants.",
);

export const roomIdSchema = safePathIdSchema(128, "roomId").describe(
  "Exact active live room ID returned by live_get_controller.",
);

const widgetIdSchema = safePathIdSchema(256, "widgetId");
const messageIdSchema = safePathIdSchema(128, "messageId");
const qnaMessageIdSchema = safePathIdSchema(256, "messageId");
const promotionIdSchema = safePathIdSchema(128, "promotionId");
const rtmpSettingIdSchema = safePathIdSchema(128, "rtmpSettingId");
const guidelineIdSchema = safePathIdSchema(128, "guidelineId");

const entityIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((v) => !/[\x00-\x1f]/.test(v), "Must not contain control characters.");

const numericIdStringSchema = z
  .string()
  .regex(/^\d+$/, "Must be a numeric identifier string.")
  .max(64);

const isoTimestampSchema = z
  .string()
  .datetime({ offset: true })
  .describe("ISO-8601 timestamp with timezone offset.");

const cursorSchema = z.string().min(1).max(512);
const listLimit100Schema = z.number().int().min(1).max(100);
const listLimit50Schema = z.number().int().min(1).max(50);
const listLimit200Schema = z.number().int().min(1).max(200);
const lookbackMinutesDaySchema = z.number().int().min(1).max(1440);

// INVARIANT: Live chat tools never execute slash/bang commands (even behind whitespace,
// control/format chars, or middle-dot separators); assistants must call explicit tools instead.
function isCommandPrefixed(value: string): boolean {
  const stripped = value.replace(/^[\s\p{Cf}\p{Cc}\u00b7\u2022]+/u, "");
  return stripped.startsWith("/") || stripped.startsWith("!");
}

const safeChatTextSchema = z
  .string()
  .max(2000)
  .refine((v) => v.trim().length > 0, "Text must not be blank.")
  .refine(
    (v) => !isCommandPrefixed(v),
    "Chat text cannot start with '/' or '!'; use explicit live controller tools instead.",
  );

const trustedAttachmentHosts = new Set([
  "stream-io-cdn.com",
  "getstream.io",
]);

function isTrustedStreamCdnUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      (parsed.port !== "" && parsed.port !== "443") ||
      !parsed.hostname
    )
      return false;
    const host = parsed.hostname.toLowerCase();
    for (const allowed of trustedAttachmentHosts) {
      if (host === allowed || host.endsWith("." + allowed)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

const maxChatAttachmentBytes = 5 * 1024 * 1024;

function isValidBase64Attachment(value: string): boolean {
  const normalized = value.replace(/\s+/g, "");
  if (!normalized || normalized.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) return false;
  const decoded = Buffer.from(normalized, "base64");
  return (
    decoded.byteLength >= 1 &&
    decoded.byteLength <= maxChatAttachmentBytes &&
    decoded.toString("base64") === normalized
  );
}

const trustedCdnUrlSchema = z
  .string()
  .max(2048)
  .refine(
    isTrustedStreamCdnUrl,
    "Must be an HTTPS URL on a trusted Stream CDN host without credentials.",
  );

const chatAttachmentInputSchema = z
  .object({
    type: z.enum(["image", "file", "video", "audio"]),
    assetUrl: trustedCdnUrlSchema.optional(),
    imageUrl: trustedCdnUrlSchema.optional(),
    thumbUrl: trustedCdnUrlSchema.optional(),
    title: z
      .string()
      .min(1)
      .max(200)
      .regex(/\S/, "Title must not be blank.")
      .optional(),
    mimeType: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+$/, "Must be a valid MIME type.")
      .optional(),
    fallback: z
      .string()
      .min(1)
      .max(500)
      .regex(/\S/, "Fallback must not be blank.")
      .optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.type === "image"
        ? Boolean(value.imageUrl || value.assetUrl)
        : Boolean(value.assetUrl),
    "Image attachments require imageUrl or assetUrl; file, video, and audio attachments require assetUrl.",
  );

const recordingVisibilitySchema = z.enum([
  "all_members",
  "selected_members",
  "paid_tickets",
  "privileged_members",
]);

const backendStreamRoleSchema = z.enum(["host", "viewer"]);

export const widgetTypes = [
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
] as const;

const widgetTypeSchema = z.enum(widgetTypes);

export const publishableWidgetTypes = [
  "poll",
  "soundbite",
  "sports_stat",
  "showcase",
] as const;

// INVARIANT: Live controller tools operate strictly on the active live room, never
// community-wide defaults; reject any scope other than "live" before any HTTP call.
const liveOnlyScopeSchema = z
  .literal("live")
  .describe(
    "Restricted to the active live room ('live'; omitting defaults to 'live').",
  );

const guidelineActionSchema = z.enum([
  "ACTION_NONE",
  "ACTION_DELETE",
  "ACTION_REPLY",
  "ACTION_PROMOTE",
  "ACTION_FEATURE",
  "ACTION_SUPPRESS",
]);

const guidelineWeightSchema = z.enum([
  "WEIGHT_SUGGEST",
  "WEIGHT_ADVISE",
  "WEIGHT_ESSENTIAL",
  "WEIGHT_STRICT",
  "WEIGHT_MAXIMUM",
]);

const promotionTypeSchema = z.enum([
  "product",
  "donation",
  "offer",
  "ticket",
  "subscription",
]);

const showcaseSortSchema = z.enum([
  "newest",
  "oldest",
  "title_asc",
  "title_desc",
  "price_asc",
  "price_desc",
  "live_activity",
]);

const guidelineInputSchema = z
  .object({
    guidelineId: guidelineIdSchema.optional(),
    rawGuideline: z.string().trim().min(1).max(1000),
    processedGuideline: z.string().trim().min(1).max(1000),
    weight: guidelineWeightSchema.optional(),
    defaultAction: guidelineActionSchema,
    examples: z
      .array(
        z
          .object({
            message: z.string().trim().min(1).max(500),
            action: guidelineActionSchema,
          })
          .strict(),
      )
      .max(10)
      .optional(),
  })
  .strict();

const userTargetArgsSchema = z
  .object({
    userId: targetUserIdField,
  })
  .strict();

const toggleArgsSchema = z
  .object({
    enabled: z.boolean().describe("Set true to enable or false to disable."),
  })
  .strict();

const messageIdArgsSchema = z
  .object({
    messageId: messageIdSchema.describe("Target live chat message ID."),
  })
  .strict();

const widgetIdArgsSchema = z
  .object({
    widgetId: widgetIdSchema.describe(
      "Target live widget ID from live_list_widgets.",
    ),
  })
  .strict();

const rtmpArgsSchema = z
  .object({
    rtmpSettingId: rtmpSettingIdSchema.describe(
      "RTMP destination setting ID from live_list_rtmp_settings.",
    ),
  })
  .strict();

const publishPollWidgetSchema = z
  .object({
    type: z
      .literal("poll")
      .describe("Publish a custom audience poll widget."),
    question: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .describe("Poll question shown on stage (1-200 chars)."),
    options: z
      .array(z.string().trim().min(1).max(100))
      .min(2)
      .max(6)
      .refine(
        (items) =>
          new Set(items.map((item) => item.toLowerCase())).size === items.length,
        "Poll options must be unique.",
      )
      .describe(
        "Between 2 and 6 unique non-empty poll choices (1-100 chars each).",
      ),
    durationSeconds: z
      .number()
      .int()
      .min(16)
      .max(600)
      .optional()
      .describe("Optional total stage display duration in seconds (16-600)."),
  })
  .strict()
  .describe(
    "Publish a custom audience poll with explicit question and unique options to the live stage.",
  );

const publishSoundbiteWidgetSchema = z
  .object({
    type: z
      .literal("soundbite")
      .describe("Publish a highlighted quote soundbite widget."),
    statement: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .describe("Quote text shown on the soundbite card (1-500 chars)."),
    rationale: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .optional()
      .describe("Optional rationale for selecting the quote (1-500 chars)."),
    durationSeconds: z
      .number()
      .int()
      .min(5)
      .max(300)
      .optional()
      .describe("Optional display duration in seconds (5-300)."),
  })
  .strict()
  .describe("Publish a highlighted quote soundbite widget to the live stage.");

const publishShowcaseWidgetSchema = z
  .object({
    type: z
      .literal("showcase")
      .describe("Feature a showcase product widget on the live stage."),
    promotionId: promotionIdSchema.describe(
      "Showcase promotion ID from live_get_showcase.",
    ),
    discountId: numericIdStringSchema
      .optional()
      .describe("Optional numeric discount ID to apply on stage."),
    durationSeconds: z
      .number()
      .int()
      .min(5)
      .max(300)
      .optional()
      .describe("Optional display duration in seconds (5-300)."),
    triggerMessage: z
      .string()
      .trim()
      .min(1)
      .max(300)
      .optional()
      .describe("Optional short trigger message (1-300 chars)."),
  })
  .strict()
  .describe(
    "Feature a showcase product on the live stage with optional discount and display duration.",
  );

const publishWidgetPayloadSchema = z
  .discriminatedUnion("type", [
    publishPollWidgetSchema,
    publishSoundbiteWidgetSchema,
    publishSportsStatWidgetSchema,
    publishShowcaseWidgetSchema,
  ])
  .describe(
    "Typed widget payload discriminated by type ('poll', 'soundbite', 'sports_stat', or 'showcase').",
  );

const emptyArgsSchema = z.object({}).strict();

export type ControllerOperationOwner = "backend" | "ai";
export type ControllerAccess = "read" | "full";

export interface ControllerOperationDefinition {
  readonly operation: string;
  readonly toolName: string;
  readonly owner: ControllerOperationOwner;
  readonly access: ControllerAccess;
  readonly destructive: boolean;
  readonly title: string;
  readonly description: string;
  readonly argsSchema: z.ZodObject<z.ZodRawShape>;
  readonly unwrapControllerArgs?: (
    args: Record<string, unknown>,
  ) => Record<string, unknown>;
}

function op<T extends string>(
  operation: T,
  config: Omit<ControllerOperationDefinition, "operation" | "toolName">,
) {
  return {
    operation,
    toolName: `live_${operation}` as `live_${T}`,
    ...config,
  } as const;
}

export const controllerStateInputSchema = z
  .object({
    community_handle: communityHandleSchema,
    roomId: roomIdSchema
      .optional()
      .describe(
        "Optional expected live room ID; fails if the live room changed or rolled over.",
      ),
  })
  .strict();

export const controllerOperations = [
  // =========================================================================
  // Backend: discovery & roster reads (4)
  // =========================================================================
  op("list_participants", {
    owner: "backend",
    access: "read",
    destructive: false,
    title: "List live participants",
    description:
      "List participants currently connected to the active live room, including roles, stage status and mute state.",
    argsSchema: z
      .object({
        role: backendStreamRoleSchema
          .optional()
          .describe("Optional stream role filter (host or viewer)."),
      })
      .strict(),
  }),
  op("list_invites", {
    owner: "backend",
    access: "read",
    destructive: false,
    title: "List live room invites",
    description: "List active invitations for the current live room.",
    argsSchema: z
      .object({
        q: z.string().max(200).optional(),
        sources: z.array(entityIdSchema).max(20).optional(),
        limit: listLimit200Schema.optional(),
      })
      .strict(),
  }),
  op("list_rtmp_settings", {
    owner: "backend",
    access: "read",
    destructive: false,
    title: "List RTMP destinations",
    description:
      "List configured RTMP restream destinations for the active live room without exposing stream URLs or keys.",
    argsSchema: emptyArgsSchema,
  }),
  op("list_room_roles", {
    owner: "backend",
    access: "read",
    destructive: false,
    title: "List live room roles",
    description:
      "List default and custom room roles available for participants in the active live room.",
    argsSchema: z
      .object({
        q: z.string().max(200).optional(),
        includeDefaults: z.boolean().optional(),
      })
      .strict(),
  }),

  // =========================================================================
  // Backend: stage management (5)
  // =========================================================================
  op("invite_to_stage", {
    owner: "backend",
    access: "full",
    destructive: false,
    title: "Give mic (invite participant to stage)",
    description:
      "Give mic on web and mobile: invite an audience participant to join the live stage (the audience member accepts on their device to take the mic) without interrupting the host broadcast.",
    argsSchema: userTargetArgsSchema,
  }),
  op("cancel_stage_invitation", {
    owner: "backend",
    access: "full",
    destructive: false,
    title: "Cancel mic offer (cancel stage invitation)",
    description:
      "Cancel mic offer: withdraw a pending stage/mic invitation for a participant in the live room.",
    argsSchema: userTargetArgsSchema,
  }),
  op("approve_stage_request", {
    owner: "backend",
    access: "full",
    destructive: false,
    title: "Approve stage request",
    description: "Approve a participant's request to speak on the live stage.",
    argsSchema: userTargetArgsSchema,
  }),
  op("decline_stage_request", {
    owner: "backend",
    access: "full",
    destructive: false,
    title: "Decline stage request",
    description: "Decline a participant's request to speak on the live stage.",
    argsSchema: userTargetArgsSchema,
  }),
  op("remove_from_stage", {
    owner: "backend",
    access: "full",
    destructive: true,
    title: "Revoke mic (remove participant from stage)",
    description:
      "Revoke mic: move a speaker off the live stage back to the audience, revoking their stage and microphone access.",
    argsSchema: userTargetArgsSchema,
  }),

  // =========================================================================
  // Backend: participant moderation & roles (7)
  // =========================================================================
  op("mute_participant", {
    owner: "backend",
    access: "full",
    destructive: false,
    title: "Mute live participant",
    description:
      "Mute an on-stage speaker's microphone in the live room. Already-muted speakers restore their own mic on their device.",
    argsSchema: userTargetArgsSchema,
  }),
  op("remove_participant", {
    owner: "backend",
    access: "full",
    destructive: true,
    title: "Remove participant from live room",
    description: "Remove a participant from the active live room.",
    argsSchema: userTargetArgsSchema,
  }),
  op("mute_chat", {
    owner: "backend",
    access: "full",
    destructive: false,
    title: "Mute participant in live chat",
    description: "Prevent a participant from sending messages in live chat.",
    argsSchema: userTargetArgsSchema,
  }),
  op("unmute_chat", {
    owner: "backend",
    access: "full",
    destructive: false,
    title: "Unmute participant in live chat",
    description: "Restore a participant's ability to post in live chat.",
    argsSchema: userTargetArgsSchema,
  }),
  op("add_host", {
    owner: "backend",
    access: "full",
    destructive: false,
    title: "Add live room co-host",
    description: "Grant co-host permissions to a live room participant.",
    argsSchema: userTargetArgsSchema,
  }),
  op("remove_host", {
    owner: "backend",
    access: "full",
    destructive: true,
    title: "Remove live room co-host",
    description: "Revoke co-host permissions from a live room participant.",
    argsSchema: userTargetArgsSchema,
  }),
  op("change_role", {
    owner: "backend",
    access: "full",
    destructive: false,
    title: "Change live participant role",
    description:
      "Assign a stream role (host or viewer) and optional custom role label to a live participant.",
    argsSchema: z
      .object({
        userId: targetUserIdField,
        role: backendStreamRoleSchema.describe("Target stream role."),
        label: z.string().trim().min(1).max(50).optional(),
      })
      .strict(),
  }),

  // =========================================================================
  // Backend: room settings, recording, RTMP, invites, lifecycle (10)
  // =========================================================================
  op("set_open_stage", {
    owner: "backend",
    access: "full",
    destructive: false,
    title: "Set open stage mode",
    description: "Enable or disable open stage mode on the active live room.",
    argsSchema: toggleArgsSchema,
  }),
  op("set_anonymous_viewing", {
    owner: "backend",
    access: "full",
    destructive: false,
    title: "Set anonymous viewing",
    description:
      "Allow or disallow anonymous visitors to watch the active live room.",
    argsSchema: toggleArgsSchema,
  }),
  op("update_room", {
    owner: "backend",
    access: "full",
    destructive: false,
    title: "Update live room details",
    description: "Update the title or description on the active live room.",
    argsSchema: z
      .object({
        title: z.string().trim().min(1).max(255).optional(),
        description: z.string().max(5000).optional(),
      })
      .strict()
      .refine(
        (value) => value.title !== undefined || value.description !== undefined,
        "Provide at least title or description to update.",
      ),
  }),
  op("start_recording", {
    owner: "backend",
    access: "full",
    destructive: false,
    title: "Start live recording",
    description: "Start recording the active live room.",
    argsSchema: z
      .object({
        recordingVisibility: recordingVisibilitySchema.optional(),
      })
      .strict(),
  }),
  op("set_recording_visibility", {
    owner: "backend",
    access: "full",
    destructive: false,
    title: "Set live recording visibility",
    description: "Change who can view the recording of the active live room.",
    argsSchema: z
      .object({
        recordingVisibility: recordingVisibilitySchema.describe(
          "Desired recording visibility level.",
        ),
      })
      .strict(),
  }),
  op("start_rtmp", {
    owner: "backend",
    access: "full",
    destructive: false,
    title: "Start RTMP restream",
    description:
      "Start RTMP restreaming to a configured destination for the active live room.",
    argsSchema: rtmpArgsSchema,
  }),
  op("stop_rtmp", {
    owner: "backend",
    access: "full",
    destructive: true,
    title: "Stop RTMP restream",
    description: "Stop an active RTMP restream destination for the live room.",
    argsSchema: rtmpArgsSchema,
  }),
  op("invite_members", {
    owner: "backend",
    access: "full",
    destructive: false,
    title: "Invite members to live room",
    description:
      "Invite all members, selected members, or ticket holders and selected members to the active live room.",
    argsSchema: z
      .object({
        mode: z
          .enum(["selected", "tickets_and_selected", "all"])
          .describe("Audience invitation mode."),
        notificationText: z.string().trim().min(1).max(1000).optional(),
        invites: z
          .array(
            z
              .object({
                userId: userIdSchema.describe(
                  "Canonical lowercase userId UUID from community membership.",
                ),
                role: backendStreamRoleSchema.optional(),
                label: z.string().trim().min(1).max(50).optional(),
              })
              .strict(),
          )
          .min(1)
          .max(500)
          .optional(),
      })
      .strict()
      .refine(
        (value) =>
          value.mode !== "selected" ||
          (value.invites !== undefined && value.invites.length > 0),
        "invites must be non-empty when mode is 'selected'.",
      )
      .refine(
        (value) =>
          value.mode !== "all" ||
          value.invites === undefined ||
          value.invites.length === 0,
        "invites cannot be supplied when mode is 'all'.",
      ),
  }),
  op("publish_room", {
    owner: "backend",
    access: "full",
    destructive: false,
    title: "Publish pre-live room",
    description:
      "Transition an active pre-live room to live broadcast with optional publish flags.",
    argsSchema: z
      .object({
        autoRecord: z.boolean().optional(),
        recordingVisibility: recordingVisibilitySchema.optional(),
        openStageMode: z.boolean().optional(),
        anonymousViewing: z.boolean().optional(),
        clearHighlightsAndTranscript: z.boolean().optional(),
        clearChat: z.boolean().optional(),
        customNotification: z.string().trim().min(1).max(1000).optional(),
      })
      .strict(),
  }),
  op("end_room", {
    owner: "backend",
    access: "full",
    destructive: true,
    title: "End live room",
    description:
      "End the active live room for everyone, including the host broadcast.",
    argsSchema: emptyArgsSchema,
  }),

  // =========================================================================
  // AI Chat: reads (6)
  // =========================================================================
  op("get_chat", {
    owner: "ai",
    access: "read",
    destructive: false,
    title: "Read live chat",
    description:
      "Read recent live chat messages from the active room. Pass nextCursor as cursor to fetch another page (cursor is not supported when pinnedOnly is true).",
    argsSchema: z
      .object({
        limit: listLimit100Schema.optional(),
        cursor: cursorSchema.optional(),
        includeDeleted: z.boolean().optional(),
        pinnedOnly: z.boolean().optional(),
      })
      .strict()
      .refine(
        (value) => !(value.pinnedOnly && value.cursor !== undefined),
        "cursor is not supported when pinnedOnly is true.",
      ),
  }),
  op("get_message", {
    owner: "ai",
    access: "read",
    destructive: false,
    title: "Get live chat message",
    description: "Fetch a single chat message from the active live room.",
    argsSchema: messageIdArgsSchema,
  }),
  op("get_thread_replies", {
    owner: "ai",
    access: "read",
    destructive: false,
    title: "Get live chat thread replies (conditional)",
    description:
      "Conditional: read thread replies for a parent message only when thread replies are enabled on the live room (prefer quoted replies via replyTo on live_send_chat). Pass nextCursor as cursor to fetch another page.",
    argsSchema: z
      .object({
        parentId: messageIdSchema.describe(
          "Parent message ID for conditional thread replies (only available when thread replies are enabled; prefer quoted replies via replyTo).",
        ),
        limit: listLimit100Schema.optional(),
        cursor: cursorSchema.optional(),
      })
      .strict(),
  }),
  op("get_top_messages", {
    owner: "ai",
    access: "read",
    destructive: false,
    title: "Get top live chat messages",
    description:
      "Read top messages and top audience questions highlighted in the active live room.",
    argsSchema: z
      .object({
        limit: listLimit50Schema.optional(),
        kind: z.enum(["all", "top_message", "top_question"]).optional(),
      })
      .strict(),
  }),
  op("get_pinned_messages", {
    owner: "ai",
    access: "read",
    destructive: false,
    title: "Get pinned live chat messages",
    description: "List currently pinned chat messages in the active live room.",
    argsSchema: z
      .object({
        limit: listLimit50Schema.optional(),
      })
      .strict(),
  }),
  op("search_chat", {
    owner: "ai",
    access: "read",
    destructive: false,
    title: "Search live chat",
    description: "Search chat messages in the active live room by text query.",
    argsSchema: z
      .object({
        query: z
          .string()
          .max(200)
          .refine((v) => v.trim().length > 0, "Query must not be blank."),
        limit: listLimit50Schema.optional(),
      })
      .strict(),
  }),

  // =========================================================================
  // AI Chat: writes & moderation (11)
  // =========================================================================
  op("send_chat", {
    owner: "ai",
    access: "full",
    destructive: false,
    title: "Send live chat message",
    description:
      "Post a chat message in the active live room as the authorized creator. Prefer replyTo for quoted replies; thread replies via parentId are conditional and only work when thread replies are enabled on the live room. Slash or bang commands are refused.",
    argsSchema: z
      .object({
        text: safeChatTextSchema.optional(),
        replyTo: messageIdSchema
          .optional()
          .describe(
            "Preferred: optional message ID to quote-reply to (distinct from conditional thread replies).",
          ),
        parentId: messageIdSchema
          .optional()
          .describe(
            "Conditional: optional parent message ID for a thread reply only when thread replies are enabled on the live room (prefer replyTo for quoted replies).",
          ),
        showInChannel: z
          .boolean()
          .optional()
          .describe(
            "Conditional (thread replies only; requires parentId): also post the thread reply to the main live chat channel.",
          ),
        attachments: z.array(chatAttachmentInputSchema).min(1).max(5).optional(),
        mentionedUserIds: z
          .array(userIdSchema)
          .max(20)
          .optional()
          .describe(
            "Optional list of canonical lowercase userId UUIDs to mention in the message.",
          ),
      })
      .strict()
      .refine(
        (value) =>
          value.text !== undefined ||
          (value.attachments !== undefined && value.attachments.length > 0),
        "Provide text or at least one attachment.",
      )
      .refine(
        (value) => !value.showInChannel || value.parentId !== undefined,
        "showInChannel requires parentId.",
      ),
  }),
  op("upload_chat_attachment", {
    owner: "ai",
    access: "full",
    destructive: false,
    title: "Upload live chat attachment",
    description:
      "Upload an inline base64 image or file (up to 5 MiB) to attach to a live chat message.",
    argsSchema: z
      .object({
        filename: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .regex(
            /^[A-Za-z0-9][A-Za-z0-9._ -]{0,119}$/,
            "Filename must be a safe basename starting with an alphanumeric character.",
          )
          .refine(
            (v) => !v.includes(".."),
            "Filename must not contain path traversal segments.",
          ),
        contentType: z.enum([
          "image/png",
          "image/jpeg",
          "image/webp",
          "image/gif",
          "application/pdf",
          "text/plain",
        ]),
        contentBase64: z
          .string()
          .min(1)
          .max(7_000_000)
          .refine(
            isValidBase64Attachment,
            "Must be valid base64-encoded content between 1 byte and 5 MiB decoded.",
          )
          .describe("Base64-encoded file contents, up to 5 MiB decoded."),
      })
      .strict(),
  }),
  op("edit_message", {
    owner: "ai",
    access: "full",
    destructive: false,
    title: "Edit live chat message",
    description:
      "Edit one of the creator's own chat messages in the active live room.",
    argsSchema: z
      .object({
        messageId: messageIdSchema.describe("Target chat message ID."),
        text: safeChatTextSchema.optional(),
        attachments: z.array(chatAttachmentInputSchema).max(5).optional(),
      })
      .strict()
      .refine(
        (value) => value.text !== undefined || value.attachments !== undefined,
        "Provide updated text or attachments.",
      ),
  }),
  op("delete_message", {
    owner: "ai",
    access: "full",
    destructive: true,
    title: "Delete live chat message",
    description: "Soft-delete a chat message from the active live room.",
    argsSchema: messageIdArgsSchema,
  }),
  op("flag_message", {
    owner: "ai",
    access: "full",
    destructive: false,
    title: "Flag live chat message",
    description: "Flag a chat message for moderation in the active live room.",
    argsSchema: z
      .object({
        messageId: messageIdSchema.describe("Target chat message ID."),
        reason: z
          .string()
          .max(255)
          .refine((v) => v.trim().length > 0, "Reason must not be blank.")
          .optional(),
      })
      .strict(),
  }),
  op("heart_message", {
    owner: "ai",
    access: "full",
    destructive: false,
    title: "Heart live chat message",
    description: "Add the host's heart reaction to a live chat message.",
    argsSchema: messageIdArgsSchema,
  }),
  op("unheart_message", {
    owner: "ai",
    access: "full",
    destructive: false,
    title: "Remove heart from live chat message",
    description: "Remove the host's heart reaction from a live chat message.",
    argsSchema: messageIdArgsSchema,
  }),
  op("pin_message", {
    owner: "ai",
    access: "full",
    destructive: false,
    title: "Pin live chat message",
    description: "Pin a chat message in the active live room.",
    argsSchema: z
      .object({
        messageId: messageIdSchema.describe("Target chat message ID."),
        expirationSeconds: z.number().int().min(10).max(86400).optional(),
      })
      .strict(),
  }),
  op("unpin_message", {
    owner: "ai",
    access: "full",
    destructive: false,
    title: "Unpin live chat message",
    description: "Unpin a pinned chat message in the active live room.",
    argsSchema: messageIdArgsSchema,
  }),
  op("feature_message", {
    owner: "ai",
    access: "full",
    destructive: false,
    title: "Feature live chat message on stage",
    description:
      "Feature a chat message on the live stage as an interactive widget.",
    argsSchema: z
      .object({
        messageId: messageIdSchema.describe("Target chat message ID."),
        durationSeconds: z.number().int().min(5).max(300).optional(),
      })
      .strict(),
  }),
  op("unfeature_message", {
    owner: "ai",
    access: "full",
    destructive: false,
    title: "Unfeature live chat message",
    description:
      "Remove a featured chat message from the live stage and clear its featured state.",
    argsSchema: messageIdArgsSchema,
  }),

  // =========================================================================
  // AI Widgets: stage widgets (1 read + 5 writes)
  // =========================================================================
  op("list_widgets", {
    owner: "ai",
    access: "read",
    destructive: false,
    title: "List live widgets",
    description:
      "List active and recent stage widgets in the live room, optionally filtered by widgetTypes or expanded with persisted widget history via includeHistory and lookbackMinutes. Items use type, nullable widgetId for history records, and flat widget fields.",
    argsSchema: z
      .object({
        limit: listLimit100Schema
          .optional()
          .describe(
            "Maximum recent stage widgets inspected and history items returned (1-100, default 30).",
          ),
        includeExpired: z
          .boolean()
          .optional()
          .describe(
            "Include unpinned stage widgets past highlightUntil (default false).",
          ),
        includeDismissed: z
          .boolean()
          .optional()
          .describe("Include explicitly dismissed stage widgets (default false)."),
        widgetTypes: z
          .array(widgetTypeSchema)
          .min(1)
          .max(20)
          .optional()
          .describe("Optional filter restricting returned widget types."),
        includeHistory: z
          .boolean()
          .optional()
          .describe(
            "Include persisted widget history (polls, fact-checks, soundbites) without a matching stage card (default false; history items have null widgetId).",
          ),
        lookbackMinutes: lookbackMinutesDaySchema
          .optional()
          .describe(
            "How far back in minutes to read persisted widget history (1-1440, default 180).",
          ),
      })
      .strict(),
  }),
  op("publish_widget", {
    owner: "ai",
    access: "full",
    destructive: false,
    title: "Publish live widget",
    description:
      "Publish a stage widget to the active live room. Pass a typed widget object in widget with type 'poll' (custom audience poll), 'soundbite' (highlighted quote), 'sports_stat' (structured sports stat card without external URLs), or 'showcase' (featured showcase product). Returns a flat typed result with type, widgetId, and widget-specific details.",
    argsSchema: z
      .object({
        widget: publishWidgetPayloadSchema,
      })
      .strict(),
    unwrapControllerArgs: (args) => args.widget as Record<string, unknown>,
  }),
  op("pin_widget", {
    owner: "ai",
    access: "full",
    destructive: false,
    title: "Pin live widget",
    description: "Pin a live widget on the stage so it stays visible.",
    argsSchema: widgetIdArgsSchema,
  }),
  op("unpin_widget", {
    owner: "ai",
    access: "full",
    destructive: false,
    title: "Unpin live widget",
    description: "Unpin a pinned live widget on the stage.",
    argsSchema: widgetIdArgsSchema,
  }),
  op("dismiss_widget", {
    owner: "ai",
    access: "full",
    destructive: true,
    title: "Dismiss live widget",
    description: "Expire and remove a widget from the live stage.",
    argsSchema: widgetIdArgsSchema,
  }),
  op("set_widget_expiry", {
    owner: "ai",
    access: "full",
    destructive: false,
    title: "Set live widget expiry",
    description:
      "Extend or shorten how long a live widget remains highlighted on stage.",
    argsSchema: z
      .object({
        widgetId: widgetIdSchema.describe("Target live widget ID."),
        durationSeconds: z.number().int().min(1).max(600),
      })
      .strict(),
  }),

  // =========================================================================
  // AI Widgets: polls & fact-check (3 writes)
  // =========================================================================
  op("generate_poll", {
    owner: "ai",
    access: "full",
    destructive: false,
    title: "Generate AI live poll",
    description:
      "Ask the AI assistant to generate and publish a poll from the live conversation.",
    argsSchema: z
      .object({
        timestamp: isoTimestampSchema.optional(),
      })
      .strict(),
  }),
  op("reopen_poll", {
    owner: "ai",
    access: "full",
    destructive: false,
    title: "Reopen live poll",
    description: "Reopen an existing poll widget on the live stage.",
    argsSchema: z
      .object({
        widgetId: widgetIdSchema.describe("Existing poll widget ID."),
        durationSeconds: z.number().int().min(16).max(600).optional(),
      })
      .strict(),
  }),
  op("fact_check", {
    owner: "ai",
    access: "full",
    destructive: false,
    title: "Trigger live fact-check",
    description:
      "Run an AI fact-check on the recent live discussion or an explicit statement.",
    argsSchema: z
      .object({
        statement: z.string().trim().min(1).max(500).optional(),
        timestamp: isoTimestampSchema.optional(),
      })
      .strict(),
  }),

  // =========================================================================
  // AI Widgets: showcase / promotions (2 reads + 2 writes)
  // =========================================================================
  op("get_showcase", {
    owner: "ai",
    access: "read",
    destructive: false,
    title: "Get live showcase items",
    description:
      "List products and promotions available in the active live room's showcase. Pass nextCursor as cursor to fetch another page.",
    argsSchema: z
      .object({
        promotionType: z.array(promotionTypeSchema).min(1).max(20).optional(),
        search: z.string().max(100).optional(),
        sort: showcaseSortSchema.optional(),
        limit: listLimit200Schema.optional(),
        cursor: cursorSchema.optional(),
        countTotal: z.boolean().optional(),
      })
      .strict(),
  }),
  op("get_showcase_product", {
    owner: "ai",
    access: "read",
    destructive: false,
    title: "Get live showcase product details",
    description:
      "Inspect a single showcase product in the active live room, with optional discount pricing preview.",
    argsSchema: z
      .object({
        promotionId: promotionIdSchema,
        discountId: numericIdStringSchema.optional(),
      })
      .strict(),
  }),
  op("activate_showcase_item", {
    owner: "ai",
    access: "full",
    destructive: false,
    title: "Activate live showcase item",
    description:
      "Activate a product on the active live room's showcase shelf, optionally with a discount.",
    argsSchema: z
      .object({
        promotionId: promotionIdSchema,
        discountId: numericIdStringSchema.optional(),
      })
      .strict(),
  }),
  op("deactivate_showcase_item", {
    owner: "ai",
    access: "full",
    destructive: false,
    title: "Deactivate live showcase item",
    description: "Remove a product from the active live room's showcase shelf.",
    argsSchema: z
      .object({
        promotionId: promotionIdSchema,
      })
      .strict(),
  }),

  // =========================================================================
  // AI Widgets: Q&A (2 reads + 2 writes)
  // =========================================================================
  op("list_qna", {
    owner: "ai",
    access: "read",
    destructive: false,
    title: "List live Q&A questions",
    description:
      "List Q&A question IDs in the active live room. Pass nextCursor as cursor to fetch another page.",
    argsSchema: z
      .object({
        sort: z.enum(["hearts", "newest"]).optional(),
        mine: z.boolean().optional(),
        approved: z.boolean().nullable().optional(),
        limit: listLimit100Schema.optional(),
        cursor: cursorSchema.optional(),
      })
      .strict(),
  }),
  op("get_qna", {
    owner: "ai",
    access: "read",
    destructive: false,
    title: "Get live Q&A board",
    description:
      "Read the live Q&A board phase, approved queue, removed/answered lists and staged question.",
    argsSchema: emptyArgsSchema,
  }),
  op("update_qna_question", {
    owner: "ai",
    access: "full",
    destructive: false,
    title: "Update live Q&A question",
    description:
      "Approve, reject, restore or reorder a question on the live Q&A host board.",
    argsSchema: z
      .object({
        messageId: qnaMessageIdSchema.describe("Q&A question message ID."),
        approved: z.boolean().optional(),
        removed: z.boolean().optional(),
        beforeMessageId: qnaMessageIdSchema.nullable().optional(),
      })
      .strict()
      .refine(
        (value) => value.approved !== undefined || value.removed !== undefined,
        "Provide approved and/or removed.",
      )
      .refine(
        (value) =>
          value.beforeMessageId === undefined ||
          value.approved !== undefined ||
          value.removed === true,
        "beforeMessageId requires a destination bin (approved or removed: true).",
      ),
  }),
  op("update_qna_stage", {
    owner: "ai",
    access: "full",
    destructive: false,
    title: "Update live Q&A stage",
    description:
      "Set the live Q&A stage phase (off, voting, or answering) and optional staged question.",
    argsSchema: z
      .object({
        phase: z.enum(["off", "voting", "answering"]),
        messageId: qnaMessageIdSchema.optional(),
      })
      .strict()
      .refine(
        (value) =>
          (value.phase === "answering") === (value.messageId !== undefined),
        "Provide messageId when phase is 'answering', and only then.",
      ),
  }),

  // =========================================================================
  // AI Widgets: transcript, AI controls, guidelines & FE session functions
  // =========================================================================
  op("get_transcript", {
    owner: "ai",
    access: "read",
    destructive: false,
    title: "Get live transcript",
    description:
      "Read recent live transcript utterances from the active live session.",
    argsSchema: z
      .object({
        lookbackMinutes: z.number().int().min(1).max(360).optional(),
        limit: z.number().int().min(1).max(500).optional(),
        since: isoTimestampSchema.optional(),
      })
      .strict(),
  }),
  op("get_ai_controls", {
    owner: "ai",
    access: "read",
    destructive: false,
    title: "Get live AI controls",
    description:
      "Read automatic AI feature levels and overrides for the active live room.",
    argsSchema: z
      .object({
        scope: liveOnlyScopeSchema.optional(),
      })
      .strict(),
  }),
  op("update_ai_controls", {
    owner: "ai",
    access: "full",
    destructive: false,
    title: "Update live AI controls",
    description:
      "Adjust automatic AI feature levels for the active live room, or pass steps null to clear a live override.",
    argsSchema: z
      .object({
        scope: liveOnlyScopeSchema.optional(),
        changes: z
          .array(
            z
              .object({
                feature: z
                  .string()
                  .trim()
                  .min(1)
                  .max(64)
                  .describe("AI feature identifier."),
                steps: z
                  .record(z.string().min(1).max(64), z.string().min(1).max(64))
                  .refine(
                    (obj) => {
                      const len = Object.keys(obj).length;
                      return len >= 1 && len <= 8;
                    },
                    "steps must contain 1 to 8 dimension entries (or null to clear).",
                  )
                  .nullable(),
              })
              .strict(),
          )
          .min(1)
          .max(64),
        revision: z.number().int().min(0).optional(),
      })
      .strict(),
  }),
  op("get_guidelines", {
    owner: "ai",
    access: "read",
    destructive: false,
    title: "Get live moderation guidelines",
    description:
      "Read the active AI moderation guidelines for the active live room.",
    argsSchema: z
      .object({
        scope: liveOnlyScopeSchema.optional(),
      })
      .strict(),
  }),
  op("preview_guidelines", {
    owner: "ai",
    access: "full",
    destructive: false,
    title: "Preview live moderation guidelines",
    description:
      "Parse free-text moderation guidelines for the active live room into structured rules without saving.",
    argsSchema: z
      .object({
        freeTextGuideline: z
          .string()
          .max(4000)
          .refine(
            (v) => v.trim().length > 0,
            "freeTextGuideline must not be blank.",
          ),
        scope: liveOnlyScopeSchema.optional(),
      })
      .strict(),
  }),
  op("update_guidelines", {
    owner: "ai",
    access: "full",
    destructive: false,
    title: "Update live moderation guidelines",
    description:
      "Replace the structured AI moderation guidelines for the active live room.",
    argsSchema: z
      .object({
        scope: liveOnlyScopeSchema.optional(),
        guidelines: z.array(guidelineInputSchema).max(50),
        guidelineSetId: guidelineIdSchema.optional(),
      })
      .strict(),
  }),
  op("get_front_row", {
    owner: "ai",
    access: "read",
    destructive: false,
    title: "Get live front row candidates",
    description:
      "Read current front-row audience candidates ranked for the active live session.",
    argsSchema: emptyArgsSchema,
  }),
  op("list_topics", {
    owner: "ai",
    access: "read",
    destructive: false,
    title: "List live community topics",
    description:
      "List discussion topics available for the community hosting the active live session. Pass nextCursor as cursor to fetch another page.",
    argsSchema: z
      .object({
        limit: listLimit100Schema.optional(),
        cursor: z.string().min(1).max(128).optional(),
        countTotal: z.boolean().optional(),
      })
      .strict(),
  }),
  op("get_video_moderation", {
    owner: "ai",
    access: "read",
    destructive: false,
    title: "Get live video moderation state",
    description:
      "Inspect the current video moderation classification for a participant in the active live room.",
    argsSchema: z
      .object({
        userId: targetUserIdField,
        lookbackMinutes: z.number().int().min(1).max(120).optional(),
      })
      .strict(),
  }),
  op("invite_onboarding_assistant", {
    owner: "ai",
    access: "full",
    destructive: false,
    title: "Invite onboarding assistant",
    description:
      "Queue the onboarding AI assistant action for the active live room.",
    argsSchema: emptyArgsSchema,
  }),
] as const;

export type ControllerOperationSpec = (typeof controllerOperations)[number];
export type ControllerOperationName = ControllerOperationSpec["operation"];
export type ControllerToolName =
  | "live_get_controller"
  | ControllerOperationSpec["toolName"];

export const controllerOperationNames: readonly ControllerOperationName[] =
  controllerOperations.map((spec) => spec.operation);

export const controllerOperationMap: ReadonlyMap<
  ControllerOperationName,
  ControllerOperationSpec
> = new Map(controllerOperations.map((spec) => [spec.operation, spec]));

export function isControllerOperationName(
  value: string,
): value is ControllerOperationName {
  return controllerOperationMap.has(value as ControllerOperationName);
}

export function buildOperationInputSchema(spec: ControllerOperationSpec) {
  return z
    .object({
      community_handle: communityHandleSchema,
      roomId: roomIdSchema,
    })
    .merge(spec.argsSchema)
    .strict();
}

export function zodToMcpInputSchema(schema: z.ZodType): Tool["inputSchema"] {
  const json = z.toJSONSchema(schema, {
    target: "draft-2020-12",
    unrepresentable: "any",
  }) as Record<string, unknown>;
  delete json.$schema;
  return json as Tool["inputSchema"];
}
