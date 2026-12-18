import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const details = {
  name: "tapin",
  version: pkg.version,
  description: pkg.description,
  author: { name: "TapIn", url: "https://tapin.io" },
  homepage: pkg.homepage,
  repository: "https://github.com/gigaverse-app/tapin-mcp",
  license: pkg.license,
};
const mcpServers = {
  tapin: {
    type: "stdio",
    command: "npx",
    args: ["--yes", `--package=${details.repository}/releases/download/v${pkg.version}/tapin.io-tapin-mcp-${pkg.version}.tgz`, "tapin-mcp", "serve", "--pat"],
  },
};
function emit(dir, file, data) {
  const path = "plugins/" + dir + "/" + file;
  const text = JSON.stringify(data, null, 2) + "\n";
  if (process.argv.includes("--check")) {
    if (readFileSync(path, "utf8").replaceAll("\r\n", "\n") !== text)
      throw Error("Stale " + path);
  } else {
    mkdirSync("plugins/" + dir, { recursive: true });
    writeFileSync(path, text);
  }
}
emit("tapin", "plugin.json", {
  $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  ...details,
});
emit("tapin", "mcp.json", {
  $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
  mcpServers,
});
// Older Antigravity releases only read the native server file.
const { command, args } = mcpServers.tapin;
emit("tapin", "mcp_config.json", { mcpServers: { tapin: { command, args } } });
emit("claude/.claude-plugin", "plugin.json", details);
emit("claude", ".mcp.json", { mcpServers });
const readme = readFileSync("README.md", "utf8");
const pinned = readme
  .replace(/(@tapin\.io\/tapin-mcp@|tapin-mcp-)\d+\.\d+\.\d+/g, "$1" + pkg.version)
  .replace(/(releases\/download\/v)\d+\.\d+\.\d+/g, "$1" + pkg.version);
if (process.argv.includes("--check")) {
  if (readme !== pinned) throw Error("Stale README.md");
} else writeFileSync("README.md", pinned);
