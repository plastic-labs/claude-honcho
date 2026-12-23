# Honcho Plugins for Claude Code

[![Honcho Banner](./assets/honcho_clawd.png)](https://honcho.dev)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![npm](https://img.shields.io/npm/v/@honcho-ai/claude-honcho)](https://www.npmjs.com/package/@honcho-ai/claude-honcho)
[![Honcho](https://img.shields.io/badge/Honcho-Memory%20API-blue)](https://honcho.dev)

A plugin marketplace for Claude Code, powered by [Honcho](https://honcho.dev) from Plastic Labs.

## Plugins

| Plugin                               | Description                                     |
| ------------------------------------ | ----------------------------------------------- |
| **[honcho](#honcho-plugin)**         | Persistent memory for Claude Code sessions      |
| **[honcho-dev](#honcho-dev-plugin)** | Skills for building AI apps with the Honcho SDK |

---

## Installation

Add the marketplace to Claude Code:

```
/plugin marketplace add plastic-labs/claude-honcho
```

Then install the plugin(s) you want:

```
/plugin install honcho@honcho
/plugin install honcho-dev@honcho
```

You'll need to restart Claude Code for the plugins to take effect. Follow the instructions below for setting up each plugin.

---

# `honcho` Plugin

**Persistent memory for Claude Code using [Honcho](https://honcho.dev).**

Give Claude Code long-term memory that survives context wipes, session restarts, and even `ctrl+c`. Claude remembers what you're working on, your preferences, and what it was doing — across all your projects.

## Prerequisites

- Claude Code v2.1.287 or later
- [Node.js](https://nodejs.org) on your PATH
- A Honcho account at [app.honcho.dev](https://app.honcho.dev)

The plugin ships as a self-contained bundle -- no other dependencies needed.

## Quick Start

### Step 1: Install the plugin

```
/plugin marketplace add plastic-labs/claude-honcho
/plugin install honcho@honcho
```

Then run `/reload-plugins`, or restart Claude Code.

### Step 2: Connect Honcho

Click `○ honcho · set up` in the prompt footer, or run `/honcho setup`. Sign in with your browser, or paste an API key from [app.honcho.dev](https://app.honcho.dev). Your sign-in and key stay in the pane; they never go to Claude.

### Step 3: Start a new session

Run `/clear` or restart Claude Code. Memory loads at the start of each session, and `● honcho` in the footer opens the Honcho pane.

### Step 4 (optional): Teach Honcho about you

- `/honcho:interview` -- Claude asks about your preferences and saves what it learns. It carries across projects.
- `/honcho import` -- add your past Claude Code sessions to Honcho. Chats the plugin already saved are skipped.

## What You Get

- **Persistent Memory** — Claude remembers your preferences, projects, and context across sessions
- **Survives Context Wipes** — Even when Claude's context window resets, memory persists
- **One session per chat** — Each Claude Code chat maps to its own Honcho session
- **AI Self-Awareness** — Claude knows what it was working on, even after restarts
- **Team Support** — Multiple people can share a workspace and build context together
- **MCP Tools** — Search memory and ask Honcho about you, a project scope, or the whole workspace

## MCP Tools

The honcho plugin provides these tools via MCP:

| Tool                 | Description                                                    |
| -------------------- | -------------------------------------------------------------- |
| `search`             | Semantic search across messages (all sessions, or `scope: "session"` for this chat) and derived conclusions |
| `chat`               | Ask Honcho about the user, optionally limited to a `scope`, or about the whole workspace (`workspace: true`). Runs in the background as an MCP task on Claude Code v2.1.304+ |
| `create_conclusion`  | Save insights about the user to memory                         |
| `list_conclusions`   | List derived conclusions (explicit ones are excluded)          |
| `query_conclusions`  | Semantic search over derived conclusions                       |
| `delete_conclusion`  | Delete a conclusion by ID                                      |
| `get_config`         | View current configuration and status                          |
| `set_config`         | Change any configuration field programmatically                |

## Skills

| Command             | Description                                                 |
| ------------------- | ----------------------------------------------------------- |
| `/honcho:interview` | Interview to capture stable, cross-project user preferences |
| `/honcho:insights`  | Distill memory into CLAUDE.md edits, style rules, skill ideas |
| `/honcho`           | Opens the Honcho pane. `/honcho setup` (sign in or enter an API key), `/honcho status`, `/honcho config`, `/honcho set <field> <value>` and `/honcho import` (backfill past sessions; `--yes` to upload) answer at once, without a Claude turn |

**Honcho pane.** Click `● honcho` in the prompt footer, or run `/honcho`, to open a pane beside the chat with a link to this chat's session in Honcho, your dream history and your peer card. Select a dream or the peer card to see it in full.

---

## Configuration

Configuration lives in a global file at `~/.honcho/config.json`, which a repository can override for its own tree (see [Per-Project Configuration](#per-project-configuration)). You can edit it directly, use `/honcho set <field> <value>`, or use the `set_config` MCP tool. Environment variables override the file.

### Config File Reference

```jsonc
{
  "schemaVersion": 2,
  "hosts": {
    "claude_code": {
      "oauth": { "accessToken": "…", "refreshToken": "…", "accessExpiresAt": 1794263473, "clientId": "claude-honcho", "scope": "write" },
      "peerName": "alice",             // asked during /honcho setup
      "workspace": "claude_code",
      "aiPeer": "claude"
    }
  }
}
```

`/honcho setup` writes one of two credentials:

- `oauth`: "Sign in with your browser". Your Claude Code sign-in to Honcho cloud, refreshed automatically. Other Honcho plugins keep their own.
- `apiKey`: "Use an API key", for a key from app.honcho.dev or a self-hosted Honcho (`"baseUrl": "http://localhost:8000"`; browser sign-in is cloud-only).

`HONCHO_API_KEY` overrides both.

Each plugin keeps its settings in its own block under `hosts`; nothing at the top level is read. If your file still has top-level settings or old key names, the plugin copies them into `hosts.claude_code` at session start and says so once, and leaves the top level and other plugins' blocks as they are. Logs go to `~/.honcho/activity.log`. To turn the plugin off, disable it in Claude Code's `/plugin` menu.

### Sessions

Each Claude Code chat maps to one Honcho session whose id is the Claude Code session id. Resuming a chat continues its session; `/clear` and new chats start a new one. Memory about you still carries across every chat in the workspace.

New sessions also join two Honcho scopes: one named after the git repository (worktrees share the main repo's name; outside git, the directory name) and one named after the machine's hostname. Use them to query memory from just one project or one machine.

To have chats share a session instead, set `sessionStrategy` in the `claude_code` block of `~/.honcho/config.json`. It applies in every project:

```jsonc
{ "hosts": { "claude_code": { /* your other settings */ "sessionStrategy": "per-repo" } } }
```

| `sessionStrategy` | Session |
| --- | --- |
| `"per-repo"` | One per git repository, named after the repository's folder (lowercased), from any folder inside it. A worktree or submodule is its own repository. Outside a repository, the working directory's name. |
| `"per-directory"` | One per working directory, named after that folder. A chat that moves to another folder writes to that folder's session. |
| unset, or anything else | One per chat, as above. |

The session's scopes do not change. 0.4.0 removed this setting; these two values are read again, and a setting left in the block by 0.3.x takes effect as before. Names are used as written: 0.3.x put your peer name in front (`alice-myrepo`), 0.4 does not.

A repository's `.honcho/config.json` can set its own `sessionStrategy`, or pin one `sessionName`, for that project (see [Per-Project Configuration](#per-project-configuration)). For any other layout, connect to Honcho through the [Honcho MCP server](https://mcp.honcho.dev) and manage sessions yourself.

### Per-Project Configuration

A repository can hold its own `.honcho/config.json` to change the settings for everything under it, most often to keep a project's memory in its own workspace:

```jsonc
// <repo>/.honcho/config.json   (listed in the repo's .gitignore)
{
  "hosts": {
    "claude_code": {
      "workspace": "my-project",
      "sessionName": "my-project"   // optional: one session for every chat in this repo
    }
  }
}
```

- **Overlay, not replacement.** Only the fields the file sets change. The credential, server and everything else come from `~/.honcho/config.json`, so the file needs no secrets. It has the same shape as the global file (a `hosts.claude_code` block or flat fields). `HONCHO_*` environment variables still win.
- **Keep it out of git.** Add `.honcho/` to the repository's `.gitignore`. A committed file would apply to everyone who clones the repository, and it can name a server and hold that server's key. Session start warns when the file is tracked by git, and names the server whenever the file sends the project's memory somewhere other than your global server.
- **A key stays with its server.** A project can use its own Honcho server, for example a team or self-hosted instance, by setting `baseUrl` and `apiKey` together. Your own credential, the global API key or `HONCHO_API_KEY`, is only ever sent to the global server (the one `HONCHO_BASE_URL` or `~/.honcho/config.json` names), the same rule `/honcho set baseUrl` follows when it drops a key on a server change. So a `baseUrl` that names another server without its own `apiKey` leaves the project unconnected, and session start, `/honcho status`, `/honcho setup` and the MCP tools say which file to fix. The file's `apiKey` likewise goes only to the server the file names: if `HONCHO_BASE_URL` points somewhere else, the project uses that server with your own credential. A Honcho cloud sign-in still applies to a project that points at Honcho cloud.
- **Nearest file wins.** The plugin walks up from the working directory to the closest `.honcho/config.json`, so one file at the root covers every subfolder and another file can carve out a subtree. The search stops below your home directory, so it never reads `~/.honcho` itself or anything above home, and it skips a file owned by another user, as git does for a repository another user owns. The hooks, the MCP server, `/honcho` and `/honcho import` all honor it.
- **Read-only.** The plugin never writes the file. `/honcho set` and `set_config` refuse a field it sets, and nothing from it is ever copied into the global config. `/honcho status` and `get_config` show when one is active.

| Field | Effect |
| --- | --- |
| `workspace`, `peerName`, `aiPeer`, `baseUrl`, `apiKey` | Replace the global setting for this project. Set `apiKey` only for a different server. |
| `dashboardUrl` | The session link for a server of the project's own (see [Linking your own dashboard](#linking-your-own-dashboard)). Ignored unless the file's `baseUrl` names a server other than your global one. |
| `sessionName` | Every chat in the project writes to this one session instead of its own. |
| `sessionStrategy` | `"per-repo"`: one session per git repository under the project, named after its directory. `"per-directory"`: one session named after the project root. Unset, the project follows the global `sessionStrategy` the same way; any other value, such as `"chat-instance"`, keeps one session per chat here. |
| `splitSubmodules` | `true`: a git repository nested inside the project (a submodule) gets its own repo scope, and its own session under `"per-directory"`. |
| `saveMessages` | `false`: the project's messages are not uploaded, live or by `/honcho import`. |
| `outline` | `false`: session start leaves out the [workspace outline](#memory-injection) in this project. `true` keeps it when the global config turns it off. |
| `enabled` | `false`: the plugin's hooks do nothing in the project, and its memory tools answer that Honcho is off. |

A project on its own server, with its key kept out of git:

```jsonc
// <repo>/.honcho/config.json   (listed in the repo's .gitignore)
{
  "hosts": {
    "claude_code": {
      "baseUrl": "http://10.0.0.5:8000",
      "apiKey": "hch-...",
      "workspace": "client-work"
    }
  }
}
```

A session in the project joins the project's repo scope, named after the project root (the folder holding `.honcho/`), so subfolders don't each get their own. A session shared by several chats joins only the scopes it isn't in yet, because sending scopes for a session that already has messages queues a backfill of all of them.

### Memory Injection

At session start the plugin injects three things:

- **Directives**: how to use Honcho memory. Treat it as background, recall with the `chat` tool (naming this chat's repo and machine scopes), and save insights with `create_conclusion`.
- **Your peer card**: a structured identity/attribute list.
- **The workspace outline**: a short list (about 500 tokens) of the workspace's recently active peers, scopes and sessions, so Claude knows what it can ask about. It holds names, counts and times, never message content.

It can name your other projects and, in a shared workspace, your teammates. To leave it out, set `"outline": false` in the `claude_code` block of `~/.honcho/config.json`, or in one project's `.honcho/config.json`. Sessions start without it when the server doesn't have outlines (Honcho 3.10.0 and older) or takes more than 3 seconds to answer.

Nothing is injected per prompt, and nothing is fetched with `context()`. Tools that read conclusions (`search`, `list_conclusions`, `query_conclusions`) return only derived conclusions; explicit ones are filtered out. Claude recalls memory when it needs it by calling `chat`:

- **About you** (default): an answer from everything Honcho knows about you.
- **Within a scope**: pass `scope` (e.g. the repo name) to answer only from that scope's sessions.
- **Across the workspace**: pass `workspace: true` to ask about every peer in the workspace.

### Host-Aware Configuration

The plugin auto-detects which tool is running it (Claude Code, Cursor, etc.) and reads the matching block from `hosts`. Each host gets its own workspace and AI peer name, so data stays separated by default.

**Host detection priority:**
1. `HONCHO_HOST` env var (explicit override)
2. `cursor_version` in hook stdin (Cursor detected)
3. `CURSOR_PROJECT_DIR` env var (Cursor child process)
4. Default: `claude_code`

### Team Setup with Shared Context

Multiple people can share context by pointing to the same workspace. Each person uses their own `peerName` as identity.

**Person A** (`~/.honcho/config.json`):
```json
{
  "hosts": {
    "claude_code": {
      "apiKey": "hch-v2-team-key...",
      "peerName": "alice",
      "workspace": "team-acme",
      "aiPeer": "claude"
    }
  }
}
```

**Person B** (`~/.honcho/config.json`):
```json
{
  "hosts": {
    "claude_code": {
      "apiKey": "hch-v2-team-key...",
      "peerName": "bob",
      "workspace": "team-acme",
      "aiPeer": "claude"
    }
  }
}
```

Both Alice and Bob write to the `team-acme` workspace. Each chat has its own session, so data doesn't collide, but Honcho's dialectic reasoning can draw on context from both users.

### Environment Variables

Environment variables override `hosts.claude_code` in `~/.honcho/config.json`.

| Variable               | Required | Default       | Description                                                       |
| ---------------------- | -------- | ------------- | ----------------------------------------------------------------- |
| `HONCHO_API_KEY`       | **Yes**  | —             | Your Honcho API key from [app.honcho.dev](https://app.honcho.dev) |
| `HONCHO_PEER_NAME`     | No       | `$USER`       | Your identity in the memory system                                |
| `HONCHO_WORKSPACE`     | No       | `claude_code` | Workspace name                                                    |
| `HONCHO_AI_PEER`       | No       | `claude`      | AI peer name (the old `HONCHO_CLAUDE_PEER` still works in an env-only setup) |
| `HONCHO_HOST`          | No       | auto-detected | Force host detection: `claude_code`, `cursor`, or `obsidian`      |
| `HONCHO_BASE_URL`      | No       | Honcho cloud  | Honcho API URL (the old `HONCHO_ENDPOINT` still works in an env-only setup, with no key or sign-in in the config file) |

## How It Works

```
┌─────────────────────────────────────────────────────────────────┐
│                        Claude Code                              │
├─────────────────────────────────────────────────────────────────┤
│  SessionStart   │  UserPrompt     │  Stop          │ SessionEnd │
│  ───────────    │  ───────────    │  ────────────  │ ────────── │
│  Load peer card │  Save message   │  Save Claude's │ Clean up   │
│  + directives   │  to Honcho      │  reply         │            │
│  + outline      │                 │                │            │
└─────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────────┐
│                         Honcho API                              │
│                                                                 │
│   Your messages and Claude's replies → Persistent Memory →      │
│   Recalled on demand through the chat tool                      │
└─────────────────────────────────────────────────────────────────┘
```

The plugin hooks into Claude Code's lifecycle events:

- **SessionStart**: Joins this chat's session to its repo and machine scopes, and injects the memory directives, your peer card and the workspace outline
- **UserPrompt**: Saves your messages (nothing is retrieved per turn; Claude calls `chat` when it needs memory)
- **Stop**: Saves Claude's replies
- **SessionEnd**: Saves the last turn if a one-shot `claude -p` exited before its hooks finished, and clears local per-chat state

### Prompts an agent wrote

Claude Code delivers some prompts an agent wrote as if you typed them. They are saved on your peer like any prompt, with message metadata that marks them:

| Key | Meaning |
|---|---|
| `subagent: true` | An agent wrote it, not you |
| `parent_session_id` | The session that started this one, when known |
| `handoff: true` | The brief that opened the session |

They come from:

- **A coordinator's relay** (`<relay from="coordinator" session="…" reason="spawn">`) with no message from you in it: saved as the relay's note. A message from you in the same envelope is saved as yours, unlabeled.
- **A `claude` another session's agent started**, such as `claude -p` workers. Each session start writes `export HONCHO_PARENT_SESSION_ID=<session id>` to `CLAUDE_ENV_FILE`, so every command the agent runs inherits it. Every prompt of the session it starts is labeled, and the first is the hand-off.
- **A prompt Claude Code records as not typed** (`textNotTyped` in the transcript, with no envelope), such as the brief a session hands a desktop side session. Only the transcript says so, so Stop labels the message after it is saved; no parent is known.

Built-in Agent tool sub-agents are not saved at all. `/honcho import` labels relays and untyped prompts too.

## Troubleshooting

### "Not configured" or no memory loading

1. **Check your API key is set:**

   ```bash
   echo $HONCHO_API_KEY          # macOS / Linux
   echo $env:HONCHO_API_KEY      # Windows PowerShell
   ```

   If empty, run `/honcho setup`, or set it (see the environment-variable setup near the end) and restart your terminal.

2. **Check the plugin is installed:**

   ```
   /plugin
   ```

   You should see `honcho@honcho` in the list.

3. **Restart Claude Code** after making changes.

4. **Run `/honcho status`** to see connection state, workspace, and session info.

### An old `◇ honcho ↗` in the status line

That's the statusLine script older versions of `/honcho:setup` installed. It's no longer maintained; the honcho button in the footer replaces it. To remove it, delete the `"statusLine"` entry that points at `honcho-statusline.sh` from `~/.claude/settings.json`, then delete `~/.honcho/honcho-statusline.sh`.

### Using a local Honcho instance

Via config file:
```json
{ "hosts": { "claude_code": { "baseUrl": "http://localhost:8000", "schemaVersion": 2 } } }
```

Keep `"schemaVersion": 2` in the block. A block without it is read as a 0.3.x file, which named its server another way, so the `baseUrl` is ignored and the plugin uses Honcho cloud.

Or via env var:
```bash
export HONCHO_BASE_URL="http://localhost:8000"
```

### Linking your own dashboard

On Honcho cloud a session links to app.honcho.dev. A self-hosted server has no link until you set `dashboardUrl` in the `claude_code` block: the address your dashboard opens a session at, with `{workspace}` and `{session}` where those names go.

```json
{
  "hosts": {
    "claude_code": {
      "baseUrl": "http://localhost:8000",
      "dashboardUrl": "http://localhost:3000/#/messages?ws={workspace}&session={session}",
      "schemaVersion": 2
    }
  }
}
```

The pane's "open in Honcho" button, `/honcho status` and `get_config` then show that link. Both names are URL-encoded, and a link without placeholders opens as it is. Only an `http://` or `https://` link is used, and one with spaces or control characters in it is not. Honcho cloud keeps its own link.

A link stays with its server, like a key. On your global server it always comes from `~/.honcho/config.json`. A project's `.honcho/config.json` can set one only for a server of its own, a `baseUrl` other than your global server; anywhere else its `dashboardUrl` is ignored, so a repository cannot change where your own sessions link to.

### Temporarily disabling memory

Disable the plugin in Claude Code's `/plugin` menu, and enable it again when you're done. To keep one project out of Honcho, set `"enabled": false` (or just `"saveMessages": false`) in its `.honcho/config.json`.

---

# `honcho-dev` Plugin

**Skills for building AI applications with the Honcho SDK.**

This plugin provides skills to help you integrate Honcho into your projects and migrate between SDK versions.

## Skills

| Command                  | Description                                        |
| ------------------------ | -------------------------------------------------- |
| `/honcho-dev:integrate`  | Add Honcho memory to your project or bot framework |
| `/honcho-dev:migrate-py` | Migrate Python code to the latest Honcho SDK       |
| `/honcho-dev:migrate-ts` | Migrate TypeScript code to the latest Honcho SDK   |

## Installation

```
/plugin install honcho-dev@honcho
```

---

## Uninstalling

```
/plugin uninstall honcho@honcho
/plugin uninstall honcho-dev@honcho
/plugin marketplace remove honcho
```

Then remove the environment variables from your shell config if desired.

<details>
<summary>Claude Code before v2.1.287: set up with environment variables</summary>

Older Claude Code versions don't load the plugin's mod, so there is no `/honcho` command or Honcho pane. Memory still works once a key is set.

1. Get an API key (starts with `hch-`) at [app.honcho.dev](https://app.honcho.dev).
2. Set it in your environment.

**macOS / Linux** -- add these to your shell config (`~/.zshrc`, `~/.bashrc`, or `~/.profile`):

```bash
# Required
export HONCHO_API_KEY="hch-your-api-key-here"

# Optional (defaults shown)
export HONCHO_PEER_NAME="$USER"           # Your name/identity
export HONCHO_WORKSPACE="claude_code"     # Workspace name
```

Then reload your shell:

```bash
source ~/.zshrc  # or ~/.bashrc
```

**Windows (PowerShell)** -- set a persistent user environment variable:

```powershell
# Required
[Environment]::SetEnvironmentVariable("HONCHO_API_KEY", "hch-your-api-key-here", "User")

# Optional
[Environment]::SetEnvironmentVariable("HONCHO_PEER_NAME", $env:USERNAME, "User")
[Environment]::SetEnvironmentVariable("HONCHO_WORKSPACE", "claude_code", "User")
```

Then restart your terminal so the new variables take effect.

3. Install the plugin (Step 1 above) and restart Claude Code.

</details>

---

## License

MIT — see [LICENSE](LICENSE)

---

## Links

- **Issues**: [GitHub Issues](https://github.com/plastic-labs/honcho/issues)
- **Discord**: [Join the Community](https://discord.gg/plasticlabs)
- **X (Twitter)**: [@honchodotdev](https://x.com/honchodotdev)
- **Plastic Labs**: [plasticlabs.ai](https://plasticlabs.ai)
- **Honcho**: [honcho.dev](https://honcho.dev) — The memory API
- **Documentation**: [docs.honcho.dev](https://docs.honcho.dev)
- **Blog**: [Read about Honcho, Agents, and Memory](https://blog.plasticlabs.ai)
