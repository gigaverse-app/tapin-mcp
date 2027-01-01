import type { Tool } from "@modelcontextprotocol/server";

// Display-only labels. The authenticated actor and all permissions remain unchanged.
// A stateless HTTP request can arrive without the initialize client information.
const labels = ["Codex", "Claude", "ChatGPT", "Gemini", "Assistant"];
const supported = new Set(["live_send_chat", "live_edit_message"]);

export function withAssistant(tool: Tool): Tool {
  if (!supported.has(tool.name)) return tool;
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...tool.inputSchema.properties,
        assistant: {
          type: "string",
          enum: labels,
          description:
            "Your display label on a shared host account. Set this when posting as an assistant.",
        },
      },
    },
  };
}

type Args = Record<string, unknown>;
export function attribute(
  name: string,
  args: Args,
  clientName?: string,
): Args | undefined {
  // Clients that cached the old widget schema may still send a display label.
  // Keep it out of the API request and preserve quotes and questions verbatim.
  if (name === "live_publish_widget") {
    const { assistant: _legacy, ...fields } = args;
    return fields;
  }
  if (!supported.has(name)) return args;
  const inferred = labels.find((label) =>
    clientName
      ?.toLowerCase()
      .split(/[^a-z0-9]+/)
      .includes(label.toLowerCase()),
  );
  const { assistant = inferred, ...fields } = args;
  if (assistant === undefined) return fields;
  if (typeof assistant !== "string" || !labels.includes(assistant)) return;
  const prefix = "[" + assistant + "]";
  const text = fields.text;
  if (typeof text !== "string" || !text.trim() || text.startsWith(prefix))
    return fields;
  // Never turn a prohibited chat command into accepted text by prefixing it.
  if (/^[!/]/.test(text.trimStart())) return;
  return { ...fields, text: prefix + " " + text };
}
