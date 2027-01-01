type Row = Record<string, unknown>;

const modes: Readonly<Record<string, "page" | "message" | "receipt" | "top">> =
  {
    live_get_chat: "page",
    live_get_thread_replies: "page",
    live_get_pinned_messages: "page",
    live_search_chat: "page",
    live_get_message: "message",
    live_send_chat: "receipt",
    live_edit_message: "receipt",
    live_get_top_messages: "top",
  };

export function supportsCompactChat(name: string): boolean {
  return Object.hasOwn(modes, name);
}

function record(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Only omit defaults inside a message. Page-level false, empty arrays and new
// cursor fields are meaningful even when no messages matched the filters.
function sparse(fields: Row): Row {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => {
      if (Array.isArray(value)) return value.length > 0;
      if (record(value)) return Object.keys(value).length > 0;
      return value != null && value !== "" && value !== false;
    }),
  );
}

function author(value: unknown) {
  if (!record(value)) return;
  const { id, handle } = record(value.user) ? value.user : value;
  const { name } = value;
  return sparse({
    id,
    handle,
    name:
      name === handle || (handle && name === "@" + handle) ? undefined : name,
  });
}

function caption(value: unknown) {
  return typeof value === "string" && !/^(?:https?:|data:)/i.test(value.trim())
    ? value
    : undefined;
}

function attachment(item: unknown) {
  if (!record(item)) return [];
  const type =
    item.type ??
    (item.imageUrl || item.thumbUrl
      ? "image"
      : item.assetUrl
        ? "file"
        : undefined);
  if (!type) return [];
  const title = caption(item.title);
  const fallback = caption(item.fallback);
  return [
    sparse({
      type,
      mimeType: item.mimeType,
      title,
      fallback: fallback !== title && fallback !== type ? fallback : undefined,
    }),
  ];
}

function message(item: unknown, receipt = false): unknown {
  if (!record(item) || !item.messageId) return item;
  const { messageId, createdAt, updatedAt, parentId, silent, shadowed, label } =
    item;
  const quote = record(item.quotedMessage) ? item.quotedMessage : undefined;
  const common = {
    messageId,
    createdAt,
    updatedAt: updatedAt !== createdAt ? updatedAt : undefined,
    parentId,
    silent,
    shadowed,
    label,
  };
  if (receipt)
    return sparse({
      ...common,
      quotedMessageId: item.quotedMessageId ?? quote?.messageId,
    });
  const reactions = record(item.reactionCounts)
    ? Object.fromEntries(
        Object.entries(item.reactionCounts).filter(
          ([, n]) => typeof n === "number" && n > 0,
        ),
      )
    : undefined;
  return sparse({
    ...common,
    text: item.text,
    author: author(item.author),
    type: item.type !== "regular" ? item.type : undefined,
    deletedAt: item.deletedAt,
    attachments: Array.isArray(item.attachments)
      ? item.attachments.flatMap(attachment)
      : undefined,
    quotedMessageId:
      item.quotedMessageId !== quote?.messageId
        ? item.quotedMessageId
        : undefined,
    quotedMessage:
      quote &&
      sparse({
        messageId: quote.messageId,
        text: quote.text,
        createdAt: quote.createdAt,
        author: author(quote.author),
      }),
    reactionCounts: reactions,
    replyCount: item.replyCount || undefined,
    heartCount: item.heartCount || undefined,
    hostHearted: item.hostHearted,
    hostHeartUserIds: item.hostHeartUserIds,
    ownHearted: item.ownHearted,
    pinned: item.pinned,
    pinnedAt: item.pinned && item.pinnedAt,
    pinExpires: item.pinned && item.pinExpires,
    featured: item.featured,
    featuredAt: item.featured && item.featuredAt,
    qualityScore: item.qualityScore,
    topMessageType: item.topMessageType,
  });
}

export function compactChatResult(name: string, payload: unknown): unknown {
  if (!supportsCompactChat(name) || !record(payload)) return payload;
  const mode = modes[name];
  if (mode === "message" || mode === "receipt")
    return message(payload, mode === "receipt");
  const page = { ...payload };
  for (const key of mode === "page"
    ? ["items"]
    : ["topMessages", "topQuestions"]) {
    const rows = page[key];
    if (Array.isArray(rows)) page[key] = rows.map((row) => message(row));
  }
  for (const key of Object.keys(page)) if (page[key] == null) delete page[key];
  return page;
}
