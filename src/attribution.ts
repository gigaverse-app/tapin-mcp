import type { Tool } from "@modelcontextprotocol/server";

// Display-only labels. The authenticated actor and all permissions remain unchanged.
// A stateless HTTP request can arrive without the initialize client information.
const labels = ["Codex", "Claude", "ChatGPT", "Gemini", "Assistant"];
const supported = new Set([
  "live_send_chat",
  "live_edit_message",
  "live_publish_widget",
]);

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
  function tag(obj: Args, key: string): Args | undefined {
    const value = obj[key];
    if (typeof value !== "string" || !value.trim() || value.startsWith(prefix))
      return obj;
    // Never turn a prohibited chat command into accepted text by prefixing it.
    if (key === "text" && /^[!/]/.test(value.trimStart())) return;
    return { ...obj, [key]: prefix + " " + value };
  }
  if (name !== "live_publish_widget") return tag(fields, "text");
  const widget = fields.widget;
  if (!widget || typeof widget !== "object" || Array.isArray(widget))
    return fields;
  const card = widget as Args;
  switch (card.type) {
    case "poll":
      fields.widget = tag(card, "question");
      break;
    case "soundbite":
      fields.widget = tag(card, "statement");
      break;
    case "sports_stat":
      fields.widget = tag(card, card.takeaway ? "takeaway" : "title");
      break;
    case "showcase":
      fields.widget =
        card.triggerMessage == null
          ? { ...card, triggerMessage: prefix }
          : tag(card, "triggerMessage");
      break;
  }
  // The generated API validator applies the actual length limits after tagging.
  return fields;
}
