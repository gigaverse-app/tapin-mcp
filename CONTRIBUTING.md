# Contributing to TapIn MCP

Thanks for helping improve TapIn MCP! This repository is intentionally compact, strictly typed, and schema-driven.

## Prerequisites

- **Node.js** `24.15+` (also tested on Node `22.22.2+` and `26+`)
- **Bun** `1.3+` (CI runs the full test suite on both Node and Bun)

## Project layout

```text
tapin-mcp/
├── assets/                 # Vector logos, MCP Registry icon & social preview
├── mcp-config.yaml         # Allowlist of approved TapIn API operations & tool metadata
├── openapi.json            # Pinned upstream TapIn Developer API OpenAPI spec
├── scripts/
│   ├── generate.mjs        # Generates src/generated.ts, server.json & dist/validators.cjs
│   └── plugins.mjs         # Generates plugins/* and syncs pinned versions in README.md
├── src/
│   ├── bindings.ts            # Schema validation, safe URL/header building & HTTP invocation
│   ├── cli.ts                 # CLI entrypoint (serve, login, check, logout)
│   ├── controller-catalog.ts  # Zod allowlist & input schemas for live session controller tools
│   ├── controller-sports.ts   # Typed sports card schemas & cross-field renderer validation
│   ├── controller.ts          # Typed live controller adapter, room binding & tool execution
│   ├── credentials.ts         # Grant parsing, access narrowing, PAT & OS keychain store
│   ├── generated.ts           # Generated tool definitions (do not edit by hand)
│   ├── http.ts                # Streamable HTTP handler with OAuth JWT verification
│   ├── index.ts               # MCP Server factory (createServer)
│   ├── login.ts               # Localhost RSA-OAEP encrypted browser login flow
│   └── pictures.ts            # Safe local JPEG/PNG reader for local stdio uploads
├── plugins/                # Generated Agent Plugin & Claude Code plugin manifests
└── test/                   # Node & Bun test suite using synthetic fixtures
```

## Development workflow

1. Install dependencies without running lifecycle scripts:
   ```sh
   npm ci --ignore-scripts
   ```
2. Make your changes. If you edited `mcp-config.yaml`, `openapi.json`, `package.json`, or `scripts/*`, regenerate derived files:
   ```sh
   npm run generate
   ```
3. Run the full verification suite (matches CI):
   ```sh
   npm test
   bun test ./test
   ```
4. Optionally test the packed npm artifact in isolation:
   ```sh
   npm pack --ignore-scripts
   ```

## Approving or updating MCP tools

New API routes in `openapi.json` remain private until explicitly allowlisted in `mcp-config.yaml`.

When adding or editing an operation:

1. Declare the exact `method`, `path`, `title`, `access` (`read` for `GET`, `full` for writes), `destructive`, `openWorld`, and a concise, helpful `description`.
2. Run `npm run generate` and inspect the diff in `src/generated.ts`.
3. Update `test/contract.test.mjs` if the operation requires a request body example, and add behavioral tests in `test/connector.test.mjs`.
4. Update the tool catalog in `README.md`.

## Security guidelines

- Never commit real API keys, tokens, grants, or live community data. All tests must use synthetic fixtures.
- Never allow hosted/HTTP servers (`localFiles: false`) to read arbitrary local paths.
- Never forward an OAuth client bearer token directly to the TapIn API.
- Report security issues privately per [SECURITY.md](SECURITY.md).

## Pull requests & releases

- Use **Conventional Commit** titles (`feat:`, `fix:`, `docs:`, `ci:`, `chore:`) — [Release Please](RELEASING.md) uses them to calculate version bumps and changelogs.
- Keep pull requests focused and ensure both `npm test` and `bun test ./test` pass.
