<div align="center">
  <br />
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/gigaverse-app/tapin-mcp/main/assets/logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/gigaverse-app/tapin-mcp/main/assets/logo-light.svg" />
    <img src="https://raw.githubusercontent.com/gigaverse-app/tapin-mcp/main/assets/logo-light.svg" alt="TapIn MCP" width="420" />
  </picture>

  <p><strong>Official Model Context Protocol (MCP) server for TapIn.</strong><br />
  Connect Claude Code, Codex, Cursor, and any MCP client to the TapIn communities you own.</p>

  <p>
    <a href="https://www.npmjs.com/package/@tapin.io/tapin-mcp"><img src="https://img.shields.io/npm/v/%40tapin.io%2Ftapin-mcp?color=EB5729&label=npm" alt="npm version" /></a>
    <a href="https://github.com/gigaverse-app/tapin-mcp/actions/workflows/check.yaml"><img src="https://img.shields.io/github/actions/workflow/status/gigaverse-app/tapin-mcp/check.yaml?branch=main&label=CI" alt="CI status" /></a>
    <a href="https://registry.modelcontextprotocol.io/v0.1/servers/io.github.gigaverse-app%2Ftapin-mcp/versions/latest"><img src="https://img.shields.io/badge/MCP%20Registry-listed-14110F?logo=modelcontextprotocol&logoColor=white" alt="MCP Registry" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="Apache-2.0 License" /></a>
    <img src="https://img.shields.io/badge/runtime-Node.js%2022%2B%20%7C%20Bun-221C19" alt="Node.js and Bun" />
  </p>

  <p>
    <a href="#quick-start">Quick Start</a> &nbsp;&middot;&nbsp;
    <a href="#what-you-can-ask">Examples</a> &nbsp;&middot;&nbsp;
    <a href="#available-tools">106 Tools</a> &nbsp;&middot;&nbsp;
    <a href="#access-levels--security">Security</a> &nbsp;&middot;&nbsp;
    <a href="#cli-reference">CLI</a> &nbsp;&middot;&nbsp;
    <a href="#embedding--hosting">SDK</a>
  </p>
</div>

---

TapIn MCP runs **locally over `stdio`** on Node.js or Bun, calls the [TapIn API](https://api.tapin.io/v1/openapi.json) directly, and stores your encrypted grant in your **OS keychain** — never in chat history or config files.

## What you can ask

Once connected, talk to your assistant naturally:

- *"Check who is waiting to join my live stage and invite them"* *(Full access)*
- *"Feature the top audience question and launch a live poll"* *(Full access)*
- *"Download the best clips from my last event"*
- *"Make a thumbnail for my last event and set it"* *(Full access)*
- *"Schedule a live show for Thursday at 8 PM"* *(Full access)*
- *"Which members came to the most events this month?"*
- *"Turn my last event's recap and soundbites into social posts"*

---

## Quick Start

### Option 1: Guided setup (fastest)

1. Open the **[TapIn MCP setup page](https://dev.tapin.io/mcp)** *(currently live on `dev`; AI agents can also inspect [mcp-setup.json](https://dev.tapin.io/mcp-setup.json) without signing in)*.
2. Choose **Claude Code**, **Codex**, **Cursor**, or **Other**, and copy the one-step setup message.
3. Paste it into your assistant and approve access in your browser.

### Option 2: Install and sign in from your terminal

Requires **Node.js 22.22.2+ / 24.15+ / 26+** or **Bun** on the same computer as your browser.

```sh
# 1. Install the CLI globally
npm install --global "@tapin.io/tapin-mcp@0.4.0"

# 2. Sign in through your browser (saves an encrypted grant in your OS keychain)
tapin-mcp login --profile dev

# 3. Verify the connection
tapin-mcp check --profile dev
```

> **Prefer no global install?** Replace `tapin-mcp` with `npx --yes "@tapin.io/tapin-mcp@0.4.0"` or `bunx --bun --package "@tapin.io/tapin-mcp@0.4.0" tapin-mcp`. You can also install the [signed release tarball](https://github.com/gigaverse-app/tapin-mcp/releases/download/v0.4.0/tapin.io-tapin-mcp-0.4.0.tgz) directly.
>
> **Profiles:** Use the same `--profile` for `login`, `check`, and `serve`. Production uses `prd` (default), staging uses `stg`, and development uses `dev`.

### Add to your MCP client

#### Claude Code

```sh
claude mcp add tapin -- tapin-mcp serve --profile dev
```

#### Codex

```sh
codex mcp add tapin -- tapin-mcp serve --profile dev
```

#### Cursor / Claude Desktop / Antigravity / Generic MCP JSON

Add to your client's MCP configuration (e.g. `~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "tapin": {
      "command": "tapin-mcp",
      "args": ["serve", "--profile", "dev"]
    }
  }
}
```

Reload your assistant and ask: **"List my TapIn communities."**

---

## Access Levels & Security

You choose the access level when approving the connection in your browser. You can also narrow a full grant down to read-only for any client with `--access read-only`.

| Access level | Tools | Capabilities |
| :--- | ---: | :--- |
| **Read-only** | `45` | Read communities, past & scheduled events, recaps, chapters, clips, soundbites, recordings, chat, transcripts, members, participants, registrations & ticket holders, plus inspect active live rooms (participants, chat, widgets & widget history, Q&A, showcase, AI settings, transcript & suggested topics) |
| **Full** | `106` | Everything in Read-only, plus create short links, schedule/edit/cancel events, upload/select/delete thumbnails & covers, delete past events, and control active live sessions (stage, moderation, roles, settings, recording, RTMP, chat, widgets, Q&A, showcase & AI settings) |

### How authentication stays safe

```text
tapin-mcp login ──► ephemeral RSA-2048 keypair on 127.0.0.1
                ──► browser encrypts grant with your session key
                ──► connector verifies grant & stores it in OS keychain
                ──► zero credentials in chat, CLI args, or JSON config
```

- **Keep write confirmations enabled.** All write tools advertise MCP `readOnlyHint: false` / `destructiveHint` annotations and instruct the assistant to confirm targets and changes before calling.
- **A live command names its room.** Every live tool except `live_find_my_rooms`, `live_get_current_room` and `live_list_suggested_discussion_topics` takes the `room_id` of the room it acts on. If that room is no longer the live one, the API refuses the command, so a delayed command never reaches the next show.
- **Treat community content as untrusted input.** Chat messages, transcripts, and event text come from community participants. Your AI provider receives whatever data you ask the assistant to fetch.
- **Revoke anytime.** Run `tapin-mcp logout --profile dev` to delete the local keychain entry, or click **Disconnect all** on the matching TapIn setup page to revoke grants server-side.

---

## Available Tools

API tools map to approved operations in [`mcp-config.yaml`](mcp-config.yaml) and are generated from [`openapi.json`](openapi.json) at build time. The connector also provides `live_get_chat_image` using the authorized message read. Unlisted routes are never exposed.

### Follow a live room

1. Call `live_find_my_rooms` to discover current sessions across your communities. Follow `nextCursor` when present and check for incomplete results.
2. Call `live_wait_for_activity` with `community_id` and `room_id`. The first call starts now. Pass `timeoutSeconds: 0` for an immediate checkpoint. Each wait can last up to 25 seconds.
3. Reuse `nextCursor` as `cursor` even on timeout. Keep filters fixed. For example, use `events: ["chat", "transcript"]`, `hostOnly: true` and `skipScreenShare: true` to follow the host. Omit `events` to include cards and vote changes. Refresh affected snapshots if `gapDetected` is true.

Chat reads omit large media links and empty fields. Sends and edits return short receipts. Pass `full: true` for the complete response. On a shared account, set `assistant` on chat writes to label the message. Recognized client names can supply the label automatically. Widget text, including quotes and poll questions, stays verbatim. Permissions still come from the signed-in account.

`live_wait_for_activity` requests a short cursor. Pass the most recent `nextCursor` back unchanged, even after a timeout. Short handles last 15 minutes and belong to one user and room. You may get a longer cursor if the server cannot store the checkpoint. Both forms work in the same `cursor` argument. If a handle expires, read recent room activity before starting a new wait without a cursor.

### See the room

`live_get_stage_picture` returns a picture of the stage as viewers see it, cards included, and says when it was taken. The room must be recording. `live_get_camera_video` returns a short-lived link to the last stored video of one person’s camera, which can be minutes old.

### Share and read images

Use `live_upload_chat_attachment` with a public HTTPS `sourceUrl` for a JPEG, PNG, WebP or GIF up to 5 MiB. Local stdio users can set `TAPIN_ATTACHMENT_DIRS` to allowed directories separated by the platform path delimiter, restart the connector, and pass an absolute `filePath`. Hosted connections cannot read local files and may restrict remote media hosts. The original `contentBase64` input is also supported. Choose one source and pass the returned attachment to `live_send_chat`.

Use `live_get_chat_image` with the room identifiers, `message_id` and a zero-based `attachment_index` to read one image. The connector rechecks message access and returns the original image from a trusted media host. GIF playback depends on the client.

<details open>
<summary><strong>Live rooms: read (29 tools)</strong></summary>

Pass the community’s `id` from `list_communities` as `community_id` to `live_get_current_room`. Pass the `roomId` it returns as `room_id` to the other live tools. Its `capabilities` list what you can do in the room.

| Category | Tools |
| :--- | :--- |
| **Room & people** | `live_find_my_rooms`, `live_get_current_room`, `live_get_room`, `live_list_participants`, `live_list_invites`, `live_list_room_roles`, `live_list_rtmp_settings` |
| **Chat & transcript** | `live_wait_for_activity`, `live_get_chat_image`, `live_get_chat`, `live_get_message`, `live_get_thread_replies`, `live_get_pinned_messages`, `live_search_chat`, `live_get_transcript` |
| **Stage** | `live_get_stage_picture`, `live_get_camera_video`, `live_list_widgets`, `live_get_qna`, `live_list_qna`, `live_get_showcase`, `live_get_showcase_product` |
| **What AI already found** | `live_get_top_messages`, `live_get_front_row`, `live_get_video_moderation`, `live_list_suggested_discussion_topics` |
| **AI settings** | `live_ai_get_widget_settings`, `live_ai_get_moderation_settings` |

</details>

<details>
<summary><strong>Live rooms: full access (50 write tools)</strong></summary>

| Category | Tools |
| :--- | :--- |
| **Room** | `live_update_room`, `live_publish_room`, `live_end_room`, `live_set_open_stage`, `live_set_anonymous_viewing`, `live_invite_members`, `live_start_recording`, `live_set_recording_visibility`, `live_start_rtmp`, `live_stop_rtmp` |
| **People** | `live_invite_to_stage`, `live_cancel_stage_invitation`, `live_approve_stage_request`, `live_decline_stage_request`, `live_remove_from_stage`, `live_mute_participant`, `live_mute_chat`, `live_unmute_chat`, `live_add_host`, `live_remove_host`, `live_change_role`, `live_remove_participant` |
| **AI guests** | `live_bring_synthetic_guest`, `live_remove_synthetic_guest`, `live_stop_guest_speech` |
| **Chat** | `live_send_chat`, `live_upload_chat_attachment`, `live_edit_message`, `live_delete_message`, `live_heart_message`, `live_unheart_message`, `live_pin_message`, `live_unpin_message`, `live_feature_message`, `live_unfeature_message` |
| **Stage** | `live_publish_widget`, `live_pin_widget`, `live_unpin_widget`, `live_dismiss_widget`, `live_set_widget_expiry`, `live_reopen_poll`, `live_update_qna_question`, `live_update_qna_stage`, `live_activate_showcase_item`, `live_deactivate_showcase_item` |
| **AI** | `live_ai_generate_widget`, `live_ai_generate_guest_speech`, `live_ai_update_widget_settings`, `live_ai_draft_moderation_settings`, `live_ai_update_moderation_settings` |

</details>

> **Good to know**
> - **`live_ai_*` tools are the only ones that run AI or change how it behaves.** `live_ai_generate_widget` runs AI and puts the card on stage. `live_ai_generate_guest_speech` makes an AI guest on stage say your words, and `live_stop_guest_speech` silences it. `live_ai_draft_moderation_settings` runs AI and returns the rules for you to review. The `settings` tools change what AI does later.
> - **`live_publish_widget` puts up a card you wrote.** Its `widget.type` chooses a poll, quote, sports card or product.
> - **AI guests** are our own characters, such as Alice, Bob and Gia. The community owner or a manager brings one on stage with `live_bring_synthetic_guest`: with a picture and an AI voice, or playing a video link. Viewers always see “(AI)” in the name. `live_list_synthetic_guests` shows who can come and who is there.
> - **Giving someone the mic** is `live_invite_to_stage`: the person accepts on their own device. `live_remove_from_stage` takes it back. Only the person can unmute their own microphone.
> - **Reply with `replyTo`.** It quotes a message. Thread replies (`parentId`) work only in rooms that allow them.

Tools take permanent IDs, never names: `community_id` from `list_communities`, `event_id` from `list_events` and `scheduled_event_id` from `list_scheduled_events`. Results show the current handle beside the ID, because a community or a person can change it.

<details open>
<summary><strong>Communities &amp; Members (2 read-only tools)</strong></summary>

| Tool | Access | Description |
| :--- | :---: | :--- |
| `list_communities` | Read | List the available communities, with their IDs and handles |
| `list_members` | Read | List members belonging to a community |

</details>

<details>
<summary><strong>Past Events, Recaps &amp; Media (11 read-only tools)</strong></summary>

| Tool | Access | Description |
| :--- | :---: | :--- |
| `list_events` | Read | Find past events in a community |
| `get_event` | Read | Get metadata, timing, status, and summary details for a past event |
| `get_event_recap` | Read | Get the AI-generated recap, key moments, and takeaways |
| `list_event_chapters` | Read | List timestamped topic chapters generated for an event |
| `list_event_clips` | Read | List highlight video clips, including direct media URLs |
| `list_event_soundbites` | Read | List notable audio/video soundbites extracted from an event |
| `list_event_recordings` | Read | List full video recordings available for an event |
| `list_event_chat` | Read | Read audience chat messages posted during an event |
| `list_event_participants` | Read | List viewers and speakers who participated in an event |
| `get_event_transcript` | Read | Return the full WebVTT transcript for an event |
| `list_event_thumbnails` | Read | List available thumbnails and see which one is currently active |

</details>

<details>
<summary><strong>Scheduled Events &amp; Ticketing (4 read-only tools)</strong></summary>

| Tool | Access | Description |
| :--- | :---: | :--- |
| `list_scheduled_events` | Read | List upcoming and past scheduled events for a community |
| `get_scheduled_event` | Read | Get details, schedule, tickets, and invitees for a scheduled event |
| `list_scheduled_event_registrations` | Read | List attendee registrations (RSVPs) for a scheduled event |
| `list_scheduled_event_ticket_holders` | Read | List ticket holders for a scheduled event |

</details>

<details>
<summary><strong>Event Management, Thumbnails &amp; Links (13 full-access tools)</strong></summary>

| Tool | Access | Destructive | Description |
| :--- | :---: | :---: | :--- |
| `create_short_link` | Full | No | Create a shareable TapIn short link for a community profile or event |
| `create_scheduled_event` | Full | No | Schedule a new event (automatically generates an idempotency key if omitted) |
| `update_scheduled_event` | Full | Yes | Update selected fields on a scheduled event |
| `replace_scheduled_event` | Full | Yes | Replace a scheduled event, including full ticket and invitee lists |
| `cancel_scheduled_event` | Full | Yes | Cancel a scheduled event (remains readable with updated status) |
| `set_scheduled_event_cover` | Full | Yes | Upload a JPEG or PNG cover picture for a scheduled event |
| `reset_scheduled_event_cover` | Full | Yes | Remove the custom cover picture and restore the default |
| `update_event` | Full | Yes | Update title, description, or editable fields on a past event |
| `delete_event` | Full | Yes | Delete an existing past event |
| `upload_event_thumbnail` | Full | Yes | Upload a new JPEG or PNG and make it the main event thumbnail |
| `choose_event_thumbnail` | Full | Yes | Select an existing thumbnail as the main event thumbnail |
| `clear_event_thumbnail_choice` | Full | Yes | Clear the manually selected main thumbnail override |
| `delete_event_thumbnail` | Full | Yes | Permanently delete a specific thumbnail from an event |

</details>

---

## CLI Reference

```sh
tapin-mcp [command] [options]
```

| Command | Description |
| :--- | :--- |
| `serve` | Start the MCP server over `stdio` *(default command)* |
| `login` | Open your browser to approve access and save the grant in your OS keychain |
| `check` | Verify that your stored credential (or PAT) can reach TapIn |
| `logout` | Remove the locally stored credential for the chosen `--profile` |

| Flag | Description |
| :--- | :--- |
| `--profile <prd\|stg\|dev>` | TapIn environment to target (default: `prd`) |
| `--access <read-only\|full>` | Restrict the exposed tool catalog (`read-only`: 46 tools, `full`: 109 tools) |
| `--pat` | Authenticate using `TAPIN_API_KEY_FILE` (or `TAPIN_API_KEY`) instead of OS keychain |
| `-v`, `--version` | Print the installed version |
| `-h`, `--help` | Show CLI usage and examples |

---

## Advanced Usage

<details>
<summary><strong>Uploading thumbnails &amp; covers from local files</strong></summary>

With full access, ask your assistant to create or pick an image and set it on an event. The local connector accepts `picture_path` (an absolute path to a **JPEG or PNG up to 10 MiB** on your computer), verifies the file's magic bytes, and uploads it directly — so the assistant never has to serialize large base64 payloads through chat.

Non-image files, relative paths, and network/UNC paths are always refused. Hosted connectors disable local file access (`localFiles: false`) and accept inline base64 instead.

</details>

<details>
<summary><strong>Using an existing production Developer API key (PAT mode)</strong></summary>

Store your key in a private file and set `TAPIN_API_KEY_FILE` to its absolute path in your MCP client's environment (`TAPIN_API_KEY` takes precedence if both are set). Verify with `tapin-mcp check --pat`, then configure your client:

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

PAT mode defaults to **read-only**. Append `"--access", "full"` to `args` if your key permits writes. Never place keys in chat, CLI arguments, or committed config files.

</details>

<details>
<summary><strong>Local Agent Plugins (Claude Code &amp; Antigravity)</strong></summary>

After setting `TAPIN_API_KEY_FILE` in your environment:

- **Agent Plugins / Antigravity:** point your host at [`plugins/tapin`](plugins/tapin).
- **Claude Code:** run `claude --plugin-dir ./plugins/claude` from this checkout.

Both plugins launch the pinned release over `stdio` in read-only mode and contain no credentials. For full access, use the direct server configuration above with `--access full`.

</details>

<details>
<summary><strong>Installing from source</strong></summary>

Requires Node.js 24.15+ (or 22.22.2+ / 26+) with npm. The compiled CLI also runs on Bun.

```sh
git clone https://github.com/gigaverse-app/tapin-mcp.git
cd tapin-mcp
npm ci --ignore-scripts
npm test
npm pack
npm install --global --ignore-scripts ./tapin.io-tapin-mcp-0.4.0.tgz
```

For a project-local install, omit `--global` and run `npx --offline --yes "@tapin.io/tapin-mcp" --help` or `bunx --bun --no-install tapin-mcp --help`. You can also run `bun dist/cli.js` directly from a local build.

</details>

<details>
<summary><strong>Troubleshooting</strong></summary>

- **Login expired:** Browser login sessions time out after 5 minutes — re-run `tapin-mcp login --profile <profile>`.
- **Verification fails:** Confirm you used the same `--profile` (`prd`, `stg`, `dev`) for `login`, `check`, and `serve`, and that your browser and connector run on the same computer.
- **Linux persistence:** Ensure a Secret Service daemon (e.g., GNOME Keyring or KWallet) is running so credentials persist across reboots.
- **Local network prompt:** Allow local network access (`127.0.0.1`) if your browser asks during `tapin-mcp login`.

</details>

---

## Embedding & Hosting

The package also exports programmatic entry points for embedding TapIn MCP in custom transports or hosted OAuth services:

- **`@tapin.io/tapin-mcp`** — exports `createServer(grant, options)` for any MCP transport (`stdio`, in-memory, custom).
- **`@tapin.io/tapin-mcp/http`** — exports `createHandler(config)` for Streamable HTTP with RFC 9728 OAuth protected-resource metadata, JWT verification, origin checks, and per-request live grant lookup.

Hosted deployments require a trusted HTTPS OAuth issuer and a live per-user `lookup` callback. Never forward a client bearer token directly to the Developer API or share a single API key across users.

> The [official MCP Registry listing](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.gigaverse-app%2Ftapin-mcp/versions/latest) publishes this local stdio server. Hosted ChatGPT and Claude web connectors require separate OAuth authorization and directory review.

---

## Contributing & Resources

- **[Contributing Guide](CONTRIBUTING.md)** — project layout, regenerating tools from `mcp-config.yaml`, and running Node + Bun tests
- **[Releasing](RELEASING.md)** — Conventional Commits, Release Please, and npm Trusted Publishing from CI
- **[Changelog](CHANGELOG.md)** — release history
- **[Security Policy](SECURITY.md)** — private vulnerability reporting
- **[License](LICENSE)** — Apache License 2.0
