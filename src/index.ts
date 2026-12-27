import { Server } from "@modelcontextprotocol/server";
import { bindings, version } from "./generated.js";
import { failure, invoke, type Grant, type Options } from "./bindings.js";
import { createControllerTools } from "./controller.js";
import { readPicture, withPicturePath } from "./pictures.js";
export type { Grant, Options, Profile } from "./bindings.js";
export {
  controllerOperationNames,
  controllerOperations,
  createHttpLiveController,
  isControllerOperationName,
  type ControllerOperationName,
  type ControllerOperationSpec,
  type ControllerToolName,
  type LiveControllerFactory,
  type LiveControllerFactoryContext,
  type LiveControllerLike,
  type LiveControllerParticipant,
  type LiveControllerState,
} from "./controller.js";

export function createServer(grant: Grant, options: Options = {}) {
  if (
    !["full", "read-only"].includes(grant.access) ||
    !/^[!-~]+$/.test(grant.apiKey)
  )
    throw Error("Invalid TapIn grant.");
  const allowed = new Map(
    bindings
      .filter((b) => grant.access === "full" || b.method === "GET")
      .map((b) => [b.tool.name, options.localFiles ? withPicturePath(b) : b]),
  );
  const controllerTools = createControllerTools(grant, options);
  const server = new Server(
    { name: "tapin-mcp", version },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler("tools/list", async () => ({
    tools: [
      ...Array.from(allowed.values(), (b) => b.tool),
      ...Array.from(controllerTools.values(), (t) => t.tool),
    ],
  }));
  server.setRequestHandler("tools/call", async (request, ctx) => {
    const args = request.params.arguments ?? {};
    const controllerTool = controllerTools.get(request.params.name);
    if (controllerTool) return controllerTool.invoke(args, ctx.mcpReq.signal);
    const binding = allowed.get(request.params.name);
    if (!binding) return failure("Unknown tool or insufficient access.");
    let resolvedArgs = args;
    if (options.localFiles && binding.body === "multipart/form-data") {
      const { picture_path, ...fields } = resolvedArgs;
      const picture = await readPicture(picture_path);
      if (!picture)
        return failure(
          "Give picture_path as the absolute path of a JPEG or PNG on this computer, up to 10 MiB.",
        );
      resolvedArgs = { ...fields, picture };
    }
    return invoke(binding, resolvedArgs, grant, options, ctx.mcpReq.signal);
  });
  return server;
}
