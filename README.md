# TapIn MCP

Give your MCP client access to TapIn communities you own. Ask it to find a recent event, summarize its recap, or show the chapters and clips. The connector runs locally over stdio with Node.js or Bun and calls the [TapIn API](https://api.tapin.io/v1/openapi.json) directly.

| Access    | Tools | What the assistant can do                                                                       |
| --------- | ----: | ----------------------------------------------------------------------------------------------- |
| Read only |    17 | Read events, recordings, chat, transcripts, members, participants and ticket holders            |
| Full      |    30 | Also create links, edit events, change pictures, cancel scheduled events and delete past events |

Keep confirmations enabled for writes. Community content is untrusted input. Your AI provider may receive the information you request.

## Connect your assistant

Open [dev setup](https://dev.tapin.io/mcp), choose Claude Code, Codex, Cursor or Other, then paste the instructions into your assistant. Agents can read the [setup document](https://dev.tapin.io/mcp-setup.json) without signing in. Ask the agent to connect you and list your communities.

For manual setup, use [Node.js](https://nodejs.org/) 24.15+ in the 24.x line with npm on the same computer as your browser.

```sh
npm install --global "@tapin.io/tapin-mcp@0.3.0"
tapin-mcp login --profile dev
tapin-mcp check --profile dev
```

To skip the global installation, replace `tapin-mcp` with `npx --yes "@tapin.io/tapin-mcp@0.3.0"` or `bunx --bun --package "@tapin.io/tapin-mcp@0.3.0" tapin-mcp`. You can also install the [compiled archive](https://github.com/gigaverse-app/tapin-mcp/releases/download/v0.3.0/tapin.io-tapin-mcp-0.3.0.tgz) with npm.

Approve the login you started in your browser. Allow local network access if prompted. The browser encrypts the grant for this login on your computer. The connector verifies it and saves it in your OS credential store. Never paste credentials into a chat or command.

Configure your assistant to launch `tapin-mcp serve --profile dev` over stdio. Reload it and ask it to list your communities. Use the same profile throughout. Production uses `prd` (default), staging uses `stg` and development uses `dev`. Each needs the matching web rollout and its own sign-in.

If the five-minute login expires, run it again. Check the selected environment and keychain if verification fails. Use Secret Service on Linux for persistence across reboots. The browser and connector must run on the same computer. Run `tapin-mcp logout --profile dev` to clear the local credential. Revoke all self-service connections from the matching TapIn setup page to invalidate the grant.

## Upload pictures

With full access, ask your assistant to make a thumbnail or cover and set it on an event. It saves the picture as a JPEG or PNG up to 10 MiB and gives the connector the file's absolute path. The connector reads that file on your computer and uploads it. It refuses other file types and network paths. A hosted connector cannot read files and accepts inline base64 instead.

## Install from source

Use Node.js 24.15 or newer in the 24.x line with npm for the build. The compiled CLI also runs on Bun.

```sh
git clone https://github.com/gigaverse-app/tapin-mcp.git
cd tapin-mcp
npm ci --ignore-scripts
npm test
npm pack
npm install --global --ignore-scripts ./tapin.io-tapin-mcp-0.3.0.tgz
```

For a project-local installation, install the archive without `--global`. From the installed project run `npx --offline --yes "@tapin.io/tapin-mcp" --help` or `bunx --bun --no-install tapin-mcp --help`. You can also run `bun dist/cli.js` directly from the build.

## Existing production Developer API key

Set `TAPIN_API_KEY_FILE` to the absolute path of a private file containing your key. Make it available to the MCP client process. Run `tapin-mcp check --pat`, then add the following entry to your client configuration. Use the absolute executable path if the client cannot find the command.

```json
{
  "mcpServers": {
    "tapin": {
      "command": "tapin-mcp",
      "args": ["serve", "--pat"]
    }
  }
}
```

PAT mode exposes read tools by default. Add `--access full` for writes when your key allows them. The local setting only restricts this client. `TAPIN_API_KEY` takes precedence over the file when both are set. Keep credentials out of chat, command arguments and client configuration.

## Local plugins

After configuring `TAPIN_API_KEY_FILE` for your client process, use [the portable plugin](plugins/tapin) with a compatible Agent Plugins host or Antigravity. For Claude Code, launch `claude --plugin-dir ./plugins/claude` from this checkout. Both packages launch the pinned npm release over stdio with a read-only catalog. For full access, use the direct server configuration above and add `--access full`. The plugins do not contain credentials.

The [official MCP Registry listing](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.gigaverse-app%2Ftapin-mcp/versions/latest) identifies the local server. Hosted ChatGPT and Claude connections require separate authorization and directory review.

## Development

Each tool maps to one approved operation in [mcp-config.yaml](mcp-config.yaml). The generator reads [openapi.json](openapi.json) at build time. New routes stay private until explicitly selected. Run `npm run generate` after changing either input. Review the generated TypeScript and registry metadata, then run `npm test` and `bun test ./test`. Tests use synthetic credentials and fixtures. The installed package needs no Python process or schema download.

For embedding, the package exports `createServer` for MCP transports and `createHandler` from `@tapin.io/tapin-mcp/http` for Streamable HTTP. Hosting requires a trusted OAuth issuer and a live per-user grant lookup. Never pass a client bearer token through to the Developer API or use one shared API key.

[Security reporting](SECURITY.md) · [Apache License 2.0](LICENSE)
