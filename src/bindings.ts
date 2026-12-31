import type { Tool, CallToolResult } from "@modelcontextprotocol/server";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import type { ValidateFunction } from "ajv";
import { maxPictureBytes } from "./pictures.js";

const validators = createRequire(import.meta.url)("./validators.cjs") as Record<
  string,
  ValidateFunction
>;
export const origins = {
  dev: { web: "https://dev.tapin.io", api: "https://api.dev.tapin.io" },
  stg: { web: "https://stg.tapin.io", api: "https://api.staging.tapin.io" },
  prd: { web: "https://tapin.io", api: "https://api.tapin.io" },
};
export type Profile = keyof typeof origins;
export type Grant = { access: "read-only" | "full"; apiKey: string };
export type Options = {
  profile?: Profile;
  fetch?: typeof globalThis.fetch;
  // Let upload tools read image files from this computer. Never enable it for remote callers.
  localFiles?: boolean;
};
export type Binding = {
  tool: Tool;
  method: string;
  path: string;
  params: { path: string[]; query: string[]; header: string[] };
  body: "application/json" | "multipart/form-data" | null;
  // The one input field that holds the whole request body, when the body is a union.
  bodyField?: string;
  result: "json" | "vtt" | "empty";
};
export function failure(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}
// The API's own problem types that need a different next step. Its free text is never repeated.
const problemHints: Record<string, string> = {
  "stale-room":
    " This is no longer the live room. Call live_get_current_room and confirm the new room before retrying.",
  "key-read-only":
    " This connection is read-only. Reconnect with full access to make changes.",
  "thread-replies-disabled":
    " This room does not accept thread replies. Quote a message with replyTo instead.",
  "nested-thread-reply":
    " Thread replies cannot be nested. Use a top-level message.",
  "uploads-disabled": " This room does not accept attachments.",
};
async function problemHint(response: Response) {
  if (!response.headers.get("content-type")?.includes("json")) {
    await response.body?.cancel();
    return;
  }
  const problem = await response.json().catch(() => null);
  const slug = String(problem?.type).split("/").at(-1)!;
  return Object.hasOwn(problemHints, slug) ? problemHints[slug] : undefined;
}
function imageForm(picture: unknown) {
  if (typeof picture !== "string") return;
  const data = Buffer.from(picture, "base64");
  if (data.byteLength > maxPictureBytes || data.toString("base64") !== picture)
    return;
  const jpg = data.subarray(0, 3).toString("hex") === "ffd8ff";
  if (!jpg && data.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a")
    return;
  const form = new FormData();
  form.set(
    "picture",
    new Blob([data], { type: jpg ? "image/jpeg" : "image/png" }),
    jpg ? "picture.jpg" : "picture.png",
  );
  return form;
}

export async function invoke(
  binding: Binding,
  args: Record<string, unknown>,
  grant: Grant,
  options: Options,
  signal?: AbortSignal,
): Promise<CallToolResult> {
  const { tool, method, params, result } = binding;
  const validate = validators[tool.name]!;
  if (!validate(args)) {
    const problem = validate.errors?.[0];
    return failure(
      "Invalid input. " +
        (problem?.instancePath || "Arguments") +
        " " +
        (problem?.message ?? "failed validation") +
        ".",
    );
  }
  const fields = { ...args };
  let path = binding.path;
  for (const name of params.path) {
    const value = String(fields[name]);
    if (
      !value.trim() ||
      value === "." ||
      value === ".." ||
      /[\/\\\x00-\x1f]/.test(value)
    )
      return failure("Invalid path field " + name + ".");
    path = path.replace("{" + name + "}", encodeURIComponent(value));
    delete fields[name];
  }
  const url = new URL(path, origins[options.profile ?? "prd"].api);
  const headers = new Headers({
    Authorization: "Api-Key " + grant.apiKey,
    Accept: result === "vtt" ? "text/vtt" : "application/json",
  });
  for (const name of params.query) {
    for (const value of [fields[name] ?? []].flat())
      url.searchParams.append(name, String(value));
    delete fields[name];
  }
  for (const name of params.header) {
    // The API rejects the request without a key, so make one when the caller gives none.
    const value = String(fields[name] ?? randomUUID());
    const trimmed = value.trim();
    if (!/^[ -~]+$/.test(value) || !trimmed || trimmed.length > 255)
      return failure("Invalid idempotency key.");
    headers.set(name, trimmed);
    delete fields[name];
  }
  let body: BodyInit | undefined;
  if (binding.body === "application/json") {
    headers.set("Content-Type", binding.body);
    body = JSON.stringify(
      binding.bodyField ? fields[binding.bodyField] : fields,
    );
  } else if (binding.body === "multipart/form-data") {
    body = imageForm(fields.picture);
    if (!body)
      return failure("The picture must be a JPEG or PNG up to 10 MiB.");
  }
  const timeout = AbortSignal.timeout(30000);
  try {
    const response = await (options.fetch ?? globalThis.fetch)(url, {
      method,
      headers,
      body,
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) {
      const retry = response.headers.get("retry-after");
      const hint =
        (await problemHint(response)) ??
        (response.status === 429 && retry && /^\d+$/.test(retry)
          ? " Retry after " + retry + " seconds."
          : [401, 403].includes(response.status)
            ? " Check your connection and community access."
            : "");
      return failure("TapIn returned HTTP " + response.status + "." + hint);
    }
    if (result === "empty" && response.status === 204)
      return { content: [{ type: "text", text: "Completed." }] };
    if (result === "vtt")
      return { content: [{ type: "text", text: await response.text() }] };
    const data = await response.json();
    if (!data || typeof data !== "object" || Array.isArray(data))
      return failure("Unexpected TapIn response.");
    return {
      structuredContent: data,
      content: [{ type: "text", text: JSON.stringify(data) }],
    };
  } catch {
    return failure(
      "TapIn request failed. Check the connection and verify the result before retrying a change.",
    );
  }
}
