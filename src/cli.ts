#!/usr/bin/env node
import { parseArgs } from "node:util";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createServer } from "./index.js";
import { origins, invoke, type Profile, type Grant } from "./bindings.js";
import { bindings } from "./generated.js";
import {
  credentialStore,
  parseCode,
  readPat,
  resolveAccess,
  SetupError,
} from "./credentials.js";

const usage =
  "tapin-mcp [serve|login|check|logout] [--pat] [--access read-only|full]";
async function verify(grant: Grant, profile: Profile) {
  const list = bindings.find((b) => b.tool.name === "list_communities")!;
  const result = await invoke(list, { limit: 1 }, grant, { profile });
  const page = result.structuredContent;
  if (
    result.isError ||
    !page ||
    typeof page !== "object" ||
    !("items" in page) ||
    !Array.isArray(page.items)
  ) {
    const message = result.content[0];
    throw new SetupError(
      result.isError && message?.type === "text"
        ? message.text
        : "Unexpected TapIn response. Check the connection.",
    );
  }
}
async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      access: { type: "string" },
      pat: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const command = positionals[0] ?? "serve",
    profile: Profile = "prd";
  const access = values.access;
  if (
    positionals.length > 1 ||
    !["serve", "login", "check", "logout"].includes(command) ||
    (access !== undefined && access !== "read-only" && access !== "full") ||
    (["login", "logout"].includes(command) && (values.pat || access))
  )
    throw new SetupError(usage);
  let grant: Grant;
  if (values.pat) {
    grant = { access: access ?? "read-only", apiKey: await readPat() };
  } else {
    const store = await credentialStore(profile);
    const url = origins[profile].web + "/mcp";
    if (command === "logout") {
      await store.deleteCredential();
      console.log(
        "Local credential removed. Stop running clients and revoke access at " +
          url +
          ".",
      );
      return;
    }
    if (command === "login") {
      if (!process.stdin.isTTY)
        throw new SetupError("Run login in an interactive terminal.");
      const [{ default: open }, { default: password }] = await Promise.all([
        import("open"),
        import("@inquirer/password"),
      ]);
      console.log(
        "Sign in at " + url + ", choose access and copy your connection code.",
      );
      await open(url).catch(() =>
        console.error("Open the link above to sign in."),
      );
      const code = (
        await password({ message: "TapIn connection code" })
      ).trim();
      grant = parseCode(code);
      await verify(grant, profile);
      await store.setPassword(code);
      console.log(
        "Connected to TapIn (" +
          profile +
          ", " +
          grant.access +
          "). Restart your MCP client.",
      );
      return;
    }
    const stored = await store.getPassword();
    if (!stored) throw new SetupError("Run tapin-mcp login first.");
    grant = parseCode(stored);
    grant.access = resolveAccess(grant.access, access);
  }
  if (command === "check") {
    await verify(grant, profile);
    console.log(
      "TapIn reachable (" + profile + ", " + grant.access + " catalog).",
    );
    return;
  }
  serveStdio(() => createServer(grant, { profile }));
}
main().catch((error) => {
  console.error(
    error instanceof SetupError
      ? error.message
      : "TapIn setup failed. Check arguments and system credential store. Run tapin-mcp --help for usage.",
  );
  process.exitCode = 1;
});
