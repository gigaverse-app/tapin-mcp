import { Server, type Tool } from "@modelcontextprotocol/server";
import { attribute, withAssistant } from "./attribution.js";
import { compactTool } from "./catalog.js";
import {
  chatImageToolName,
  liveGetChatImageTool,
  handleLiveGetChatImage,
} from "./chat-image.js";
import {
  isChatAttachmentBinding,
  resolveChatAttachmentArgs,
  withChatAttachmentSources,
  type AttachmentOptions,
} from "./attachments.js";
import { supportsCompactChat } from "./compact.js";
import { bindings, version } from "./generated.js";
import { failure, invoke, type Grant, type Options } from "./bindings.js";
import { readPicture, withPicturePath } from "./pictures.js";
export type { Grant, Options, Profile } from "./bindings.js";

function listedTool(tool: Tool): Tool {
  if (!supportsCompactChat(tool.name)) return tool;
  // The API schema describes only full responses. Advertising it for a compact
  // receipt makes validating clients reject successful writes.
  const { outputSchema: _fullOnly, ...chatTool } = tool;
  return {
    ...chatTool,
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...tool.inputSchema.properties,
        full: {
          type: "boolean",
          default: false,
          description:
            "Return the complete chat response, including media URLs and author details.",
        },
      },
    },
  };
}

export function createServer(grant: Grant, options: Options = {}) {
  if (
    !["full", "read-only"].includes(grant.access) ||
    !/^[!-~]+$/.test(grant.apiKey)
  )
    throw Error("Invalid TapIn grant.");
  const media: AttachmentOptions = {
    localFiles:
      options.localFiles && options.attachmentDirectories?.length
        ? { enabled: true, allowedDirs: options.attachmentDirectories }
        : undefined,
    remoteMedia: options.remoteMedia,
  };
  const allowed = new Map(
    bindings
      .filter((b) => grant.access === "full" || b.method === "GET")
      .map((b) => [
        b.tool.name,
        withChatAttachmentSources(
          options.localFiles ? withPicturePath(b) : b,
          media,
        ),
      ]),
  );
  const server = new Server(
    { name: "tapin-mcp", version },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler("tools/list", async () => ({
    tools: [
      ...Array.from(allowed.values(), (b) =>
        compactTool(listedTool(withAssistant(b.tool)), options),
      ),
      ...(allowed.has("live_get_message") ? [liveGetChatImageTool] : []),
    ],
  }));
  server.setRequestHandler("tools/call", async (request, ctx) => {
    const { name, arguments: input = {} } = request.params;
    if (name === chatImageToolName)
      return handleLiveGetChatImage(
        allowed.get("live_get_message"),
        input,
        grant,
        options,
        ctx.mcpReq.signal,
      );
    const binding = allowed.get(name);
    if (!binding) return failure("Unknown tool or insufficient access.");
    let args = attribute(name, input, server.getClientVersion()?.name);
    if (!args)
      return failure("Invalid assistant label or unsupported chat command.");
    if (isChatAttachmentBinding(binding)) {
      const resolved = await resolveChatAttachmentArgs(args, {
        ...media,
        signal: ctx.mcpReq.signal,
      });
      if (!resolved.ok) return failure(resolved.error);
      args = resolved.value;
    }
    if (options.localFiles && binding.body === "multipart/form-data") {
      const { picture_path, ...fields } = args;
      const picture = await readPicture(picture_path);
      if (!picture)
        return failure(
          "Give picture_path as the absolute path of a JPEG or PNG on this computer, up to 10 MiB.",
        );
      args = { ...fields, picture };
    }
    return invoke(binding, args, grant, options, ctx.mcpReq.signal);
  });
  return server;
}
