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
  roomIdSchema,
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
  id: string;
  username: string;
  displayName?: string;
  avatarUrl?: string | null;
  role?: string;
  communityRole?: string;
  label?: string;
  customRoleLabel?: string;
  onStage?: boolean;
  isMuted?: boolean;
  stageInvited?: boolean;
  stageRequested?: boolean;
  chatMuted?: boolean;
  isCreator?: boolean;
  isSelf?: boolean;
  joinedAt?: number;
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
  roomMode?: string;
  openStageMode?: boolean;
  anonymousViewing?: boolean;
  practiceMode?: boolean;
  inviteAudienceMode?: string;
  isRecording?: boolean;
  recordingVisibility?: string;
  rtmpActive?: boolean;
  keepAliveOnHostLeave?: boolean;
  startedAt?: string;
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

export class ControllerHttpError extends Error {
  readonly status: number;
  readonly retryAfter: string | null;

  constructor(status: number, retryAfter: string | null) {
    super("TapIn controller HTTP " + status);
    this.name = "ControllerHttpError";
    this.status = status;
    this.retryAfter = retryAfter;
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

const forbiddenResponseKeys = new Set([
  "controllercontext",
  "controller_context",
  "token",
  "linktoken",
  "link_token",
  "livekittoken",
  "livekit_token",
  "chattoken",
  "chat_token",
  "streamtoken",
  "stream_token",
  "accesstoken",
  "access_token",
  "refreshtoken",
  "refresh_token",
  "idtoken",
  "id_token",
  "apikey",
  "api_key",
  "servicekey",
  "service_key",
  "privatekey",
  "private_key",
  "clientsecret",
  "client_secret",
  "secret",
  "secretkey",
  "secret_key",
  "signingkey",
  "signing_key",
  "password",
  "authorization",
  "cookie",
  "set-cookie",
  "streamkey",
  "stream_key",
  "rtmpkey",
  "rtmp_key",
  "rtmpurl",
  "rtmp_url",
  "jwt",
]);

// INVARIANT: Live controller responses never expose controllerContext, media/chat tokens,
// RTMP stream credentials, or private keys at ANY nesting depth (iterative traversal,
// no depth cutoff, cycle-safe via WeakSet). Fail closed on any occurrence.
function hasForbiddenResponseField(root: unknown): boolean {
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
      if (forbiddenResponseKeys.has(key.toLowerCase())) return true;
      if (nested !== null && typeof nested === "object") stack.push(nested);
    }
  }
  return false;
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
  if (hasForbiddenResponseField(raw))
    throw new ControllerProtocolError(
      "TapIn controller response contained a forbidden private or credential field.",
    );
  const { roomId, communityHandle, capabilities } = raw;
  if (
    typeof roomId !== "string" ||
    !roomIdSchema.safeParse(roomId).success ||
    typeof communityHandle !== "string" ||
    !communityHandle.trim() ||
    !Array.isArray(capabilities) ||
    !capabilities.every((entry) => typeof entry === "string")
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

function validateExecuteResponse(
  raw: unknown,
  expectedCommunityHandle: string,
  expectedRoomId: string,
  expectedOperation: string,
): Record<string, unknown> {
  if (!isPlainRecord(raw))
    throw new ControllerProtocolError("Unexpected TapIn controller response.");
  if (hasForbiddenResponseField(raw))
    throw new ControllerProtocolError(
      "TapIn controller response contained a forbidden private or credential field.",
    );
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
  return raw;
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
      await response.body?.cancel();
      throw new ControllerHttpError(response.status, retryAfter);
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
      );
      return validateExecuteResponse(
        raw,
        communityHandle,
        boundRoomId,
        operation,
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

function mapControllerError(error: unknown): CallToolResult {
  if (error instanceof ControllerHttpError)
    return httpStatusFailure(
      error.status,
      error.retryAfter,
      controllerStatusHints,
    );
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
      return httpStatusFailure(record.status, retry, controllerStatusHints);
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
        const { community_handle, roomId, ...operationArgs } =
          parsed.data as Record<string, unknown> & {
            community_handle: string;
            roomId: string;
          };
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
          );
          return {
            structuredContent: result,
            content: [{ type: "text", text: JSON.stringify(result) }],
          };
        } catch (error) {
          return mapControllerError(error);
        }
      },
    });
  }

  return tools;
}
