import { homedir } from "node:os";
import { readFile } from "node:fs/promises";
import type { Grant, Profile } from "./bindings.js";

export class SetupError extends Error {}
export function parseCode(value: string): Grant {
  const match = /^(read-only|full):([!-~]+)$/.exec(value.trim());
  if (!match)
    throw new SetupError("Copy the complete connection code from TapIn.");
  return { access: match[1] as Grant["access"], apiKey: match[2]! };
}
export function resolveAccess(
  granted: Grant["access"],
  requested?: Grant["access"],
) {
  if (requested === "full" && granted !== "full")
    throw new SetupError(
      "Sign in again and approve full access in TapIn first.",
    );
  return requested ?? granted;
}
export async function readPat(env = process.env) {
  const file = env.TAPIN_API_KEY_FILE;
  if (env.TAPIN_API_KEY === undefined && !file)
    throw new SetupError(
      "Set TAPIN_API_KEY_FILE to a private Developer API key file.",
    );
  const value =
    env.TAPIN_API_KEY ??
    (await readFile(
      file!.replace(/^~(?=[/\\])/, () => homedir()),
      "utf8",
    ).catch(() => {
      throw new SetupError("Cannot read the selected Developer API key file.");
    }));
  const key = value.trim();
  if (!key || !/^[!-~]+$/.test(key))
    throw new SetupError("The selected Developer API key is empty or invalid.");
  return key;
}
export async function credentialStore(profile: Profile) {
  const { AsyncEntry } = await import("@napi-rs/keyring");
  return new AsyncEntry("io.tapin.mcp", profile);
}
