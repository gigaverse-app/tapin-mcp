import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { Binding } from "./bindings.js";

export const maxPictureBytes = 10 * 1024 * 1024;

// A local assistant names a file. Typing out a whole image as base64 does not fit in a reply.
export function withPicturePath(binding: Binding): Binding {
  if (binding.body !== "multipart/form-data") return binding;
  const { inputSchema } = binding.tool;
  const { picture, ...properties } = inputSchema.properties ?? {};
  return {
    ...binding,
    tool: {
      ...binding.tool,
      inputSchema: {
        ...inputSchema,
        properties: {
          ...properties,
          picture_path: {
            type: "string",
            description:
              "Absolute path of a JPEG or PNG file on this computer, up to 10 MiB.",
          },
        },
        required: [
          ...(inputSchema.required ?? []).filter((key) => key !== "picture"),
          "picture_path",
        ],
      },
    },
  };
}

// The upload still checks that the content is an image. Network paths are refused
// because opening one can send the user's Windows credentials to another computer.
export async function readPicture(path: unknown): Promise<string | undefined> {
  if (typeof path !== "string" || !isAbsolute(path) || /^[\\/]{2}/.test(path))
    return;
  const file = await open(path).catch(() => undefined);
  if (!file) return;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxPictureBytes) return;
    return (await file.readFile()).toString("base64");
  } catch {
    return;
  } finally {
    await file.close();
  }
}
