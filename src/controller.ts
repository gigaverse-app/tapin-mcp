import type { CallToolResult, Tool } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  failure,
  httpStatusFailure,
  origins,
  type Grant,
  type Options,
  type Profile,
} from "./bindings.js";
import {
  buildOperationInputSchema,
  communityHandleSchema,
  controllerOperationNames,
  controllerOperations,
  controllerStateInputSchema,
  isControllerOperationName,
  publishableWidgetTypes,
  roomIdSchema,
  canonicalUuidPattern,
  widgetTypes,
  zodToMcpInputSchema,
  type ControllerOperationName,
  type ControllerOperationSpec,
} from "./controller-catalog.js";

export {
  controllerOperationNames,
  controllerOperations,
  isControllerOperationName,
  type ControllerOperationName,
  type ControllerOperationSpec,
  type ControllerToolName,
} from "./controller-catalog.js";

export interface LiveControllerParticipant {
  readonly userId: string | null;
  readonly username?: string | null;
  readonly displayName?: string | null;
  readonly avatarUrl?: string | null;
  readonly role?: string | null;
  readonly communityRole?: string | null;
  readonly label?: string | null;
  readonly customRoleLabel?: string | null;
  readonly onStage?: boolean;
  readonly isMuted?: boolean;
  readonly stageInvited?: boolean;
  readonly stageRequested?: boolean;
  readonly chatMuted?: boolean;
  readonly isCreator?: boolean;
  readonly isSelf?: boolean;
  readonly joinedAt?: number | string | null;
  readonly [key: string]: unknown;
}

export interface LiveControllerState {
  roomId: string;
  communityHandle: string;
  readOnly?: boolean;
  capabilities: readonly string[];
  participants?: readonly LiveControllerParticipant[];
  title?: string | null;
  description?: string | null;
  roomMode?: string | null;
  openStageMode?: boolean;
  anonymousViewing?: boolean;
  inviteAudienceMode?: string | null;
  isRecording?: boolean;
  recordingVisibility?: string | null;
  rtmpActive?: boolean;
  keepAliveOnHostLeave?: boolean;
  startedAt?: string | null;
  publishedAt?: string | null;
  room?: Record<string, unknown> | null;
  readonly [key: string]: unknown;
}

/**
 * Structural adapter interface compatible with external headless live-controller SDKs
 * without requiring any private package dependency in this public MCP server.
 */
export interface LiveControllerLike {
  readonly communityHandle?: string;
  getState(options?: { signal?: AbortSignal }): Promise<LiveControllerState>;
  execute(
    operation: ControllerOperationName,
    args?: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ): Promise<Record<string, unknown>>;
  executeRaw?(
    operation: string,
    args?: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ): Promise<Record<string, unknown>>;
  getBoundRoomId?(): string | null;
  hasCapability?(operation: string): boolean;
}

export interface LiveControllerFactoryContext {
  communityHandle: string;
  roomId?: string;
  grant: Grant;
  profile: Profile;
  fetch: typeof globalThis.fetch;
}

export type LiveControllerFactory = (
  context: LiveControllerFactoryContext,
) => LiveControllerLike;

export type ControllerRecoveryClass =
  | "thread_replies_disabled"
  | "nested_thread_reply"
  | "uploads_disabled";

export class ControllerHttpError extends Error {
  readonly status: number;
  readonly retryAfter: string | null;
  readonly recoveryClass: ControllerRecoveryClass | null;

  constructor(
    status: number,
    retryAfter: string | null,
    recoveryClass: ControllerRecoveryClass | null = null,
  ) {
    super("TapIn controller HTTP " + status);
    this.name = "ControllerHttpError";
    this.status = status;
    this.retryAfter = retryAfter;
    this.recoveryClass = recoveryClass;
  }
}

export class ControllerRoomMismatchError extends Error {
  readonly expectedRoomId: string;
  readonly actualRoomId: string;

  constructor(expectedRoomId: string, actualRoomId: string) {
    super("Live room mismatch.");
    this.name = "ControllerRoomMismatchError";
    this.expectedRoomId = expectedRoomId;
    this.actualRoomId = actualRoomId;
  }
}

export class ControllerProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ControllerProtocolError";
  }
}

// Normalized (lowercase, underscores and hyphens stripped) forbidden secret,
// credential, and internal/provider identifier key set. Matches camelCase,
// snake_case, kebab-case, and mixed-case variants uniformly.
const forbiddenResponseKeys = new Set([
  "controllercontext",
  "token",
  "authtoken",
  "bearertoken",
  "sessiontoken",
  "linktoken",
  "livekittoken",
  "chattoken",
  "streamtoken",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "apikey",
  "servicekey",
  "privatekey",
  "clientsecret",
  "secret",
  "secretkey",
  "signingkey",
  "password",
  "authorization",
  "cookie",
  "setcookie",
  "streamkey",
  "rtmpkey",
  "rtmpurl",
  "jwt",
  "participantid",
  "channelid",
  "channels",
  "cid",
  "sid",
  "roomsid",
  "participantsid",
  "livekitidentity",
  "livekitid",
  "getstreamid",
  "getstreamuserid",
  "streamuserid",
  "gvuserid",
  "provideruserid",
]);

function normalizeResponseKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, "");
}

function isValidNullableUserId(value: unknown): boolean {
  return (
    value === null ||
    (typeof value === "string" && canonicalUuidPattern.test(value))
  );
}

// INVARIANT: Live controller responses never expose controllerContext, media/chat tokens,
// RTMP stream credentials, private keys, internal/provider IDs (participantId, channelId,
// channels, cid, sid, roomSid, LiveKit/GetStream/numeric user IDs), or legacy roster `id`
// fields at ANY nesting depth (iterative traversal, no depth cutoff, cycle-safe via WeakSet).
// Fail closed on any occurrence.
function assertPublicControllerPayload(root: unknown): void {
  const seen = new WeakSet<object>();
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === null || typeof current !== "object") continue;
    if (seen.has(current)) continue;
    seen.add(current);
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
      continue;
    }
    for (const [key, nested] of Object.entries(current)) {
      const normalized = normalizeResponseKey(key);
      if (forbiddenResponseKeys.has(normalized)) {
        throw new ControllerProtocolError(
          "TapIn controller response contained a forbidden private, credential, or internal identifier field.",
        );
      }
      if (normalized === "userid" && nested !== undefined && !isValidNullableUserId(nested)) {
        throw new ControllerProtocolError(
          "TapIn controller response contained a non-canonical or provider userId.",
        );
      }
      if ((normalized === "mentioneduserids" || normalized === "hostheartuserids") && Array.isArray(nested)) {
        for (const entry of nested) {
          if (typeof entry !== "string" || !canonicalUuidPattern.test(entry)) {
            throw new ControllerProtocolError(
              `TapIn controller response contained a non-canonical ${key} entry.`,
            );
          }
        }
      }
      if (key === "participants" && Array.isArray(nested)) {
        for (const participant of nested) {
          if (
            !isPlainRecord(participant) ||
            !Object.hasOwn(participant, "userId") || participant.userId === undefined ||
            Object.keys(participant).some(
              (field) => normalizeResponseKey(field) === "id",
            )
          ) {
            throw new ControllerProtocolError(
              "TapIn controller roster participant must expose canonical nullable userId without legacy id.",
            );
          }
        }
      }
      if (nested !== null && typeof nested === "object") stack.push(nested);
    }
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateControllerState(
  raw: unknown,
  expectedCommunityHandle: string,
  expectedRoomId?: string,
): LiveControllerState {
  if (!isPlainRecord(raw))
    throw new ControllerProtocolError("Unexpected TapIn controller response.");
  assertPublicControllerPayload(raw);
  const { roomId, communityHandle, capabilities, participants } = raw;
  if (
    typeof roomId !== "string" ||
    !roomIdSchema.safeParse(roomId).success ||
    typeof communityHandle !== "string" ||
    !communityHandle.trim() ||
    !Array.isArray(capabilities) ||
    !capabilities.every((entry) => typeof entry === "string") ||
    (participants !== undefined && !Array.isArray(participants))
  )
    throw new ControllerProtocolError("Unexpected TapIn controller state.");
  // INVARIANT: Never accept state belonging to another community or a rolled-over room.
  if (
    communityHandle.trim().toLowerCase() !==
    expectedCommunityHandle.trim().toLowerCase()
  )
    throw new ControllerProtocolError(
      "TapIn controller community handle did not match the requested community.",
    );
  if (expectedRoomId !== undefined && roomId !== expectedRoomId)
    throw new ControllerRoomMismatchError(expectedRoomId, roomId);
  if (
    isPlainRecord(raw.room) &&
    typeof raw.room.roomId === "string" &&
    raw.room.roomId !== roomId
  )
    throw new ControllerRoomMismatchError(roomId, raw.room.roomId);
  return raw as LiveControllerState;
}

const widgetTypeSet: ReadonlySet<string> = new Set(widgetTypes);
const publishableWidgetTypeSet: ReadonlySet<string> = new Set(
  publishableWidgetTypes,
);

function hasLegacyWidgetKeys(record: Record<string, unknown>): boolean {
  return Object.keys(record).some((field) => {
    const normalized = normalizeResponseKey(field);
    return normalized === "widgettype" || normalized === "summary";
  });
}

function validateListWidgetsResult(result: unknown): void {
  if (!isPlainRecord(result) || !Array.isArray(result.widgets)) {
    throw new ControllerProtocolError(
      "TapIn controller list_widgets result must expose a widgets array.",
    );
  }
  if (
    result.pinnedWidgetId !== undefined &&
    result.pinnedWidgetId !== null &&
    (typeof result.pinnedWidgetId !== "string" ||
      result.pinnedWidgetId.trim().length === 0)
  ) {
    throw new ControllerProtocolError(
      "TapIn controller list_widgets result contained an invalid pinnedWidgetId.",
    );
  }
  for (const widget of result.widgets) {
    if (!isPlainRecord(widget)) {
      throw new ControllerProtocolError(
        "TapIn controller list_widgets item must be an object.",
      );
    }
    if (hasLegacyWidgetKeys(widget)) {
      throw new ControllerProtocolError(
        "TapIn controller list_widgets item must use flat fields with type instead of legacy widgetType or summary.",
      );
    }
    if (typeof widget.type !== "string" || !widgetTypeSet.has(widget.type)) {
      throw new ControllerProtocolError(
        "TapIn controller list_widgets item must expose a valid widget type.",
      );
    }
    if (
      widget.widgetId !== undefined &&
      widget.widgetId !== null &&
      (typeof widget.widgetId !== "string" ||
        widget.widgetId.trim().length === 0)
    ) {
      throw new ControllerProtocolError(
        "TapIn controller list_widgets item widgetId must be a non-empty string or null.",
      );
    }
  }
}

function validatePublishWidgetResult(
  result: unknown,
  expectedWidgetType?: string,
): void {
  if (!isPlainRecord(result)) {
    throw new ControllerProtocolError(
      "TapIn controller publish_widget result must be an object.",
    );
  }
  if (hasLegacyWidgetKeys(result)) {
    throw new ControllerProtocolError(
      "TapIn controller publish_widget result must use flat fields with type instead of legacy widgetType or summary.",
    );
  }
  if (
    typeof result.type !== "string" ||
    !publishableWidgetTypeSet.has(result.type)
  ) {
    throw new ControllerProtocolError(
      "TapIn controller publish_widget result must expose a valid published widget type.",
    );
  }
  if (
    expectedWidgetType !== undefined &&
    result.type !== expectedWidgetType
  ) {
    throw new ControllerProtocolError(
      "TapIn controller publish_widget result type did not match the requested widget type.",
    );
  }
  if (
    typeof result.widgetId !== "string" ||
    result.widgetId.trim().length === 0
  ) {
    throw new ControllerProtocolError(
      "TapIn controller publish_widget result must expose a non-empty widgetId.",
    );
  }
}

function validateExecuteResponse(
  raw: unknown,
  expectedCommunityHandle: string,
  expectedRoomId: string,
  expectedOperation: string,
  operationArgs?: Record<string, unknown>,
): Record<string, unknown> {
  if (!isPlainRecord(raw))
    throw new ControllerProtocolError("Unexpected TapIn controller response.");
  assertPublicControllerPayload(raw);
  // INVARIANT: Every POST controller response MUST echo both roomId and communityHandle
  // matching the exact pinned live room and community (fail closed if missing or mismatched).
  if (
    typeof raw.roomId !== "string" ||
    !roomIdSchema.safeParse(raw.roomId).success ||
    typeof raw.communityHandle !== "string" ||
    !raw.communityHandle.trim()
  )
    throw new ControllerProtocolError(
      "TapIn controller response is missing required roomId or communityHandle.",
    );
  if (raw.roomId !== expectedRoomId)
    throw new ControllerRoomMismatchError(expectedRoomId, raw.roomId);
  if (
    raw.communityHandle.trim().toLowerCase() !==
    expectedCommunityHandle.trim().toLowerCase()
  )
    throw new ControllerProtocolError(
      "TapIn controller community handle did not match the requested community.",
    );
  if (typeof raw.operation === "string" && raw.operation !== expectedOperation)
    throw new ControllerProtocolError(
      "TapIn controller operation did not match the requested operation.",
    );
  if (
    expectedOperation === "list_participants" &&
    isPlainRecord(raw.result) &&
    raw.result.participants !== undefined &&
    !Array.isArray(raw.result.participants)
  )
    throw new ControllerProtocolError(
      "TapIn controller list_participants result contained an invalid participants field.",
    );
  if (expectedOperation === "list_widgets") {
    validateListWidgetsResult(raw.result);
  }
  if (expectedOperation === "publish_widget") {
    const expectedWidgetType =
      typeof operationArgs?.type === "string" ? operationArgs.type : undefined;
    validatePublishWidgetResult(raw.result, expectedWidgetType);
  }
  return raw;
}

const maxErrorInspectBytes = 4096;

function isRecoveryEligibleOperation(
  operation: string | undefined,
  operationArgs?: Record<string, unknown>,
): boolean {
  return (
    operation === "get_thread_replies" ||
    operation === "upload_chat_attachment" ||
    (operation === "send_chat" && operationArgs?.parentId !== undefined)
  );
}

// INVARIANT: Error recovery classification reads at most 4 KiB of JSON ONLY for
// recovery-eligible 400/403 responses, maps to a closed static enum, and NEVER
// echoes raw server error text to MCP callers.
function classifyRecoveryFromFields(
  operation: string | undefined,
  status: number,
  fields: {
    type?: string;
    code?: string;
    detail?: string;
    message?: string;
  },
  operationArgs?: Record<string, unknown>,
): ControllerRecoveryClass | null {
  if (status !== 400 && status !== 403) return null;
  const slug = `${fields.type ?? ""} ${fields.code ?? ""}`.toLowerCase();
  const prose = `${fields.detail ?? ""} ${fields.message ?? ""}`.toLowerCase();

  const isThreadOp =
    operation === "get_thread_replies" ||
    (operation === "send_chat" && operationArgs?.parentId !== undefined);
  if (isThreadOp) {
    if (
      slug.includes("nested-thread") ||
      slug.includes("nested_thread") ||
      (prose.includes("nested") && prose.includes("thread")) ||
      prose.includes("top-level message")
    )
      return "nested_thread_reply";
    if (
      slug.includes("thread-replies-disabled") ||
      slug.includes("thread_replies_disabled") ||
      slug.includes("replies-disabled") ||
      slug.includes("replies_disabled") ||
      ((prose.includes("thread") || prose.includes("repl")) &&
        (prose.includes("disabled") ||
          prose.includes("not enabled") ||
          prose.includes("not supported")))
    )
      return "thread_replies_disabled";
  }

  if (operation === "upload_chat_attachment") {
    if (
      slug.includes("uploads-disabled") ||
      slug.includes("uploads_disabled") ||
      slug.includes("file-uploads-disabled") ||
      slug.includes("file_uploads_disabled") ||
      (prose.includes("upload") &&
        (prose.includes("disabled") ||
          prose.includes("not enabled") ||
          prose.includes("not supported")))
    )
      return "uploads_disabled";
  }

  return null;
}

function recoveryHintText(
  recoveryClass: ControllerRecoveryClass | null,
  operation: string | undefined,
): string | null {
  if (recoveryClass === "thread_replies_disabled") {
    return operation === "send_chat"
      ? " Thread replies are not enabled for this live room. Retry with replyTo for a quoted reply (without parentId), or send a standard chat message."
      : " Thread replies are not enabled for this live room. Use live_get_chat to read live chat messages and quoted replies.";
  }
  if (recoveryClass === "nested_thread_reply") {
    return " Nested thread replies are not supported. Pass a top-level message ID as parentId.";
  }
  if (recoveryClass === "uploads_disabled") {
    return " Chat attachment uploads are not enabled for this live room. Send a text message with live_send_chat instead.";
  }
  return null;
}

async function readSafeRecoveryClass(
  response: Response,
  operation: string | undefined,
  operationArgs?: Record<string, unknown>,
): Promise<ControllerRecoveryClass | null> {
  if (
    (response.status !== 400 && response.status !== 403) ||
    !isRecoveryEligibleOperation(operation, operationArgs)
  ) {
    await response.body?.cancel();
    return null;
  }
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("json")) {
    await response.body?.cancel();
    return null;
  }
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxErrorInspectBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        const remaining = maxErrorInspectBytes - total;
        chunks.push(
          value.byteLength > remaining ? value.subarray(0, remaining) : value,
        );
        total += Math.min(value.byteLength, remaining);
      }
    }
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!isPlainRecord(parsed)) return null;
    return classifyRecoveryFromFields(
      operation,
      response.status,
      {
        type: typeof parsed.type === "string" ? parsed.type : undefined,
        code: typeof parsed.code === "string" ? parsed.code : undefined,
        detail: typeof parsed.detail === "string" ? parsed.detail : undefined,
        message:
          typeof parsed.message === "string" ? parsed.message : undefined,
      },
      operationArgs,
    );
  } catch {
    return null;
  }
}

const controllerStatusHints: Partial<Record<number, string>> = {
  401: " Check your connection and live host access.",
  403: " Check your live host permissions and access level.",
  404: " Check the community handle and verify a live session is active.",
  409: " The live room changed or conflicted with the requested roomId. Call live_get_controller to verify the active room before retrying.",
};

/**
 * Default zero-private-dependency HTTP implementation of the live session controller
 * wire contract: GET and POST /v1/communities/{community_handle}/controller.
 */
export function createHttpLiveController(
  context: LiveControllerFactoryContext,
): LiveControllerLike {
  const handleCheck = communityHandleSchema.safeParse(context.communityHandle);
  if (!handleCheck.success)
    throw new ControllerProtocolError("Invalid community_handle.");
  let boundRoomId: string | null = null;
  if (context.roomId !== undefined) {
    const roomCheck = roomIdSchema.safeParse(context.roomId);
    if (!roomCheck.success)
      throw new ControllerProtocolError("Invalid roomId.");
    boundRoomId = roomCheck.data;
  }
  const communityHandle = handleCheck.data;
  const endpoint = new URL(
    "/v1/communities/" + encodeURIComponent(communityHandle) + "/controller",
    origins[context.profile].api,
  );

  async function requestJson(
    method: "GET" | "POST",
    body: Record<string, unknown> | undefined,
    signal?: AbortSignal,
    query?: Record<string, string>,
    operationMeta?: {
      operation?: string;
      arguments?: Record<string, unknown>;
    },
  ): Promise<unknown> {
    const url = new URL(endpoint);
    if (query) {
      for (const [key, value] of Object.entries(query))
        url.searchParams.set(key, value);
    }
    // INVARIANT: Always pass a Headers instance so hosted fetch wrappers can call
    // init.headers.set("Authorization", "Bearer ...") on every controller request.
    const headers = new Headers({
      Authorization: "Api-Key " + context.grant.apiKey,
      Accept: "application/json",
    });
    let payload: string | undefined;
    if (body !== undefined) {
      headers.set("Content-Type", "application/json");
      payload = JSON.stringify(body);
    }
    const timeout = AbortSignal.timeout(30000);
    const response = await context.fetch(url, {
      method,
      headers,
      body: payload,
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) {
      const retryAfter = response.headers.get("retry-after");
      const recoveryClass = await readSafeRecoveryClass(
        response,
        operationMeta?.operation,
        operationMeta?.arguments,
      );
      throw new ControllerHttpError(response.status, retryAfter, recoveryClass);
    }
    return response.json();
  }

  let lastCapabilities: ReadonlySet<string> | null = null;

  return {
    communityHandle,
    getBoundRoomId: () => boundRoomId,
    hasCapability: (operation: string) =>
      lastCapabilities ? lastCapabilities.has(operation) : false,
    async getState(callOptions) {
      const raw = await requestJson(
        "GET",
        undefined,
        callOptions?.signal,
        boundRoomId !== null ? { roomId: boundRoomId } : undefined,
      );
      const state = validateControllerState(
        raw,
        communityHandle,
        boundRoomId ?? undefined,
      );
      boundRoomId ??= state.roomId;
      lastCapabilities = new Set(state.capabilities);
      return state;
    },
    async execute(operation, args = {}, callOptions) {
      if (boundRoomId === null)
        throw new ControllerProtocolError(
          "Live room is not bound. Call live_get_controller first and pass the exact roomId.",
        );
      if (!isControllerOperationName(operation))
        throw new ControllerProtocolError(
          "Unsupported live controller operation.",
        );
      const raw = await requestJson(
        "POST",
        {
          roomId: boundRoomId,
          operation,
          arguments: args,
        },
        callOptions?.signal,
        undefined,
        { operation, arguments: args },
      );
      return validateExecuteResponse(
        raw,
        communityHandle,
        boundRoomId,
        operation,
        args,
      );
    },
  };
}

function formatZodIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "Invalid input.";
  const path = issue.path.length ? issue.path.join(".") : "Arguments";
  return `Invalid input. ${path}: ${issue.message}`;
}

function mapControllerError(
  error: unknown,
  context?: { operation?: string; arguments?: Record<string, unknown> },
): CallToolResult {
  if (error instanceof ControllerHttpError) {
    const recovery = recoveryHintText(error.recoveryClass, context?.operation);
    return httpStatusFailure(
      error.status,
      error.retryAfter,
      recovery
        ? { ...controllerStatusHints, [error.status]: recovery }
        : controllerStatusHints,
    );
  }
  if (error instanceof ControllerRoomMismatchError)
    return failure(
      "Live room mismatch: the active room no longer matches the requested roomId. Call live_get_controller to confirm the current room before retrying.",
    );
  if (error instanceof ControllerProtocolError) return failure(error.message);
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    if (
      record.name === "LiveControllerRoomMismatchError" ||
      record.code === "room_mismatch"
    )
      return failure(
        "Live room mismatch: the active room no longer matches the requested roomId. Call live_get_controller to confirm the current room before retrying.",
      );
    if (record.name === "LiveControllerCommunityMismatchError")
      return failure(
        "TapIn controller community handle did not match the requested community.",
      );
    if (record.name === "LiveControllerRoomNotBoundError")
      return failure(
        "Live room is not bound. Call live_get_controller first and pass the exact roomId.",
      );
    if (
      typeof record.status === "number" &&
      record.status >= 400 &&
      record.status <= 599
    ) {
      const retry =
        typeof record.retryAfter === "string" ? record.retryAfter : null;
      const details = isPlainRecord(record.details) ? record.details : null;
      const recoveryClass = classifyRecoveryFromFields(
        context?.operation,
        record.status,
        {
          type:
            typeof details?.type === "string" ? details.type : undefined,
          code:
            typeof record.serverCode === "string"
              ? record.serverCode
              : typeof details?.code === "string"
                ? details.code
                : undefined,
          detail:
            typeof details?.detail === "string" ? details.detail : undefined,
          message:
            typeof record.message === "string" ? record.message : undefined,
        },
        context?.arguments,
      );
      const recovery = recoveryHintText(recoveryClass, context?.operation);
      return httpStatusFailure(
        record.status,
        retry,
        recovery
          ? { ...controllerStatusHints, [record.status]: recovery }
          : controllerStatusHints,
      );
    }
  }
  return failure(
    "TapIn controller request failed. Check the connection and verify the live room state before retrying a change.",
  );
}

export interface ControllerToolHandler {
  readonly tool: Tool;
  readonly invoke: (
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<CallToolResult>;
}

interface CompiledControllerOperation {
  readonly spec: ControllerOperationSpec;
  readonly inputSchema: z.ZodType;
  readonly tool: Tool;
}

const controllerStateTool: Tool = {
  name: "live_get_controller",
  title: "Get live session controller state",
  description:
    "Inspect the creator's active live session for a community, returning the exact roomId, supported capabilities, live participants and room settings. Pass optional roomId to assert the session has not rolled over.",
  inputSchema: zodToMcpInputSchema(controllerStateInputSchema),
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  },
};

function buildOperationTool(
  spec: ControllerOperationSpec,
  inputSchema: z.ZodType,
): Tool {
  const read = spec.access === "read";
  let description =
    spec.description +
    " Requires the exact roomId from live_get_controller (never rolls over to a replacement room).";
  if (!read)
    description +=
      " Confirm the target and changes with the user before calling.";
  return {
    name: spec.toolName,
    title: spec.title,
    description,
    inputSchema: zodToMcpInputSchema(inputSchema),
    annotations: {
      readOnlyHint: read,
      destructiveHint: spec.destructive,
      openWorldHint: false,
    },
  };
}

// Precompute merged Zod schemas and MCP JSON Schemas once at module load so stateless
// per-request createServer() calls perform zero schema compilation per HTTP request.
const compiledOperations: readonly CompiledControllerOperation[] =
  controllerOperations.map((spec) => {
    const inputSchema = buildOperationInputSchema(spec);
    return {
      spec,
      inputSchema,
      tool: buildOperationTool(spec, inputSchema),
    };
  });

const compiledOperationMap: ReadonlyMap<
  ControllerOperationName,
  CompiledControllerOperation
> = new Map(compiledOperations.map((entry) => [entry.spec.operation, entry]));

function resolveEnabledOperations(
  requested?: readonly ControllerOperationName[],
): readonly CompiledControllerOperation[] {
  if (!requested) return compiledOperations;
  const seen = new Set<ControllerOperationName>();
  const selected: CompiledControllerOperation[] = [];
  for (const name of requested) {
    const compiled = compiledOperationMap.get(name);
    if (!compiled)
      throw Error("Unsupported controller operation in allowlist: " + name);
    if (seen.has(name)) continue;
    seen.add(name);
    selected.push(compiled);
  }
  return selected;
}

// INVARIANT: Before invoking an injected controller adapter on either GET or POST,
// verify any advertised communityHandle or bound roomId matches the requested target.
function assertControllerBinding(
  controller: LiveControllerLike,
  expectedCommunityHandle: string,
  expectedRoomId?: string,
): void {
  if (
    typeof controller.communityHandle === "string" &&
    controller.communityHandle.trim().toLowerCase() !==
      expectedCommunityHandle.trim().toLowerCase()
  )
    throw new ControllerProtocolError(
      "TapIn controller community handle did not match the requested community.",
    );
  const bound = controller.getBoundRoomId?.();
  if (
    expectedRoomId !== undefined &&
    bound !== undefined &&
    bound !== null &&
    bound !== expectedRoomId
  )
    throw new ControllerRoomMismatchError(expectedRoomId, bound);
}

export function createControllerTools(
  grant: Grant,
  options: Options,
): Map<string, ControllerToolHandler> {
  const profile: Profile = options.profile ?? "prd";
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const makeController: LiveControllerFactory =
    options.liveController ?? createHttpLiveController;
  const enabledOps = resolveEnabledOperations(options.controllerOperations);
  const tools = new Map<string, ControllerToolHandler>();

  // Always available for both read-only and full grants so callers can inspect live
  // roomId, capabilities, and participants before taking any action.
  tools.set(controllerStateTool.name, {
    tool: controllerStateTool,
    async invoke(rawArgs, signal) {
      const parsed = controllerStateInputSchema.safeParse(rawArgs);
      if (!parsed.success) return failure(formatZodIssue(parsed.error));
      const { community_handle, roomId } = parsed.data;
      try {
        const controller = makeController({
          communityHandle: community_handle,
          roomId,
          grant,
          profile,
          fetch: fetchImpl,
        });
        assertControllerBinding(controller, community_handle, roomId);
        const state = validateControllerState(
          await controller.getState({ signal }),
          community_handle,
          roomId,
        );
        return {
          structuredContent: state,
          content: [{ type: "text", text: JSON.stringify(state) }],
        };
      } catch (error) {
        return mapControllerError(error);
      }
    },
  });

  // INVARIANT: Read-only grants only register read controller operations; write tools are
  // excluded from both tools/list and tools/call so zero upstream writes can fire.
  for (const { spec, inputSchema, tool } of enabledOps) {
    if (grant.access !== "full" && spec.access !== "read") continue;
    tools.set(tool.name, {
      tool,
      async invoke(rawArgs, signal) {
        const parsed = inputSchema.safeParse(rawArgs);
        if (!parsed.success) return failure(formatZodIssue(parsed.error));
        const { community_handle, roomId, ...mcpOperationArgs } =
          parsed.data as Record<string, unknown> & {
            community_handle: string;
            roomId: string;
          };
        const operationArgs = spec.unwrapControllerArgs
          ? spec.unwrapControllerArgs(mcpOperationArgs)
          : mcpOperationArgs;
        try {
          const controller = makeController({
            communityHandle: community_handle,
            roomId,
            grant,
            profile,
            fetch: fetchImpl,
          });
          assertControllerBinding(controller, community_handle, roomId);
          const rawResult = controller.executeRaw
            ? await controller.executeRaw(spec.operation, operationArgs, {
                signal,
              })
            : await controller.execute(spec.operation, operationArgs, {
                signal,
              });
          const result = validateExecuteResponse(
            rawResult,
            community_handle,
            roomId,
            spec.operation,
            operationArgs,
          );
          return {
            structuredContent: result,
            content: [{ type: "text", text: JSON.stringify(result) }],
          };
        } catch (error) {
          return mapControllerError(error, {
            operation: spec.operation,
            arguments: operationArgs,
          });
        }
      },
    });
  }

  return tools;
}
