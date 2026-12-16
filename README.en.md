# Asqie Proactive

**A proactive assistant for your [time.asqie.pro](https://time.asqie.pro) workspace inside DeepSeek Harness.**

The plugin turns recent DSH chats into short structured work summaries and ideas, sends them to your Asqie workspace, and delivers phone replies, revisions and approvals back into the right local chat on the right computer. The client is open source; the server and PWA are shared, with a separate account and isolated data for every user.

This is the client half. The Drupal backend and the Next.js PWA (including Web Push) live elsewhere; the API contract is in [docs/PROACTIVE-AGENT-PLUGIN-CONTRACT.md](docs/PROACTIVE-AGENT-PLUGIN-CONTRACT.md).

## Features

- **Pair a device** with a one-time code from the PWA. The default API is `https://api.asqie.pro/api/proactive/v1`; the address is editable in settings (for example, for DDEV).
- **Automatic proactive analysis** every 15 minutes by default. The plugin checks whether ordinary root DSH chats have new messages; only then does it call the default model, asking for strict JSON with short entries and, when genuinely useful, an idea for a next step.
- **Shared feed** of work entries and ideas across all computers in the workspace.
- **Phone replies** (`proposal.accept`, `proposal.reply`, `change.*`) arrive through the device inbox and are delivered to the local DSH chat as user-role messages.
- **Change approvals:** an agent can publish a change request with exact before → after items, a version and a canonical `content_hash`. Approval is applied only after checking the local snapshot, server version/hash, expiry against server time, and active access.
- **Durable outbox and command queue:** records and unsent operations survive restarts and offline periods; replays are idempotent; a missing server does not lose data.
- **Agent tools:** `asqie_shared_feed`, `asqie_submit_entry`, `asqie_submit_proposal`, `asqie_request_change`, `asqie_revise_change`, `asqie_cancel_change`.
- **Settings UI** at Settings → Asqie Proactive, on the bundle page in Plugins, and in the row's Configure view.

The plugin does **not** call a server-side LLM, keep model keys, upload complete transcripts, implement Web Push/PWA, change anything on its own, or connect to third-party servers.

## Install

Requires DSH **0.3.0-rc.3** (`^0.3.0-rc.3`) and Node.js ≥ 22.19.

**Plugins → Add plugin**, then choose the local repository folder or `github:naletko/dsh-asqie-proactive`. Restart only if DSH asks. Terminal alternative for a non-Desktop profile:

```sh
dsh plugin --profile web add /absolute/path/to/dsh-asqie-proactive
```

There are no runtime dependencies and no build step.

## Connect

1. Sign in to the time.asqie.pro PWA, open the needed workspace and create an “Add device” code (one-time, valid for 10 minutes).
2. In DSH open **Settings → Asqie Proactive**.
3. Check the API address (production by default), enter the code and press **Connect**.

The device token is stored in **Windows DPAPI** (current user) on Windows, in the login **Keychain** on macOS when available, or in Electron safeStorage if the Host runs inside Electron main. Plain Node/CLI without an OS vault uses an owner-only 0600 file and the panel says so explicitly. The token never appears in `state.json`, configuration, logs or the repository.

Available controls: auto-summarization toggle, analysis interval, **Analyze now**, **Check now**, **Pause/Resume**, **Disconnect**.

## What leaves the machine

Only structured data goes to Asqie:

- work entries: local project key/title/path, device, time, `kind`, title, summary, optional small tags/details;
- ideas: project, source chat, title, summary, why now, suggested action;
- change requests: project, source chat, title, summary, item targets and before/after text, optional markdown preview, version and `content_hash`;
- command acknowledgements and `/device/me`.

Full dialogs, runtime context, system reminders, reasoning, tool calls/results and the token stay local. Auto-summarization reads only real human prompts (`source.kind === 'user'`) and assistant text blocks from ordinary root chats: at most the last 16 messages per chat, 8 chats per run and 3 ideas, with bounded prompts. It never reads subagent or side chats. The model is instructed not to include secrets, keys, personal data or full dialogs. State lives under `$DSH_HOME/asqie-proactive/` (`~/.dsh/asqie-proactive/`). `plugin.log` normally contains only service lines, never the token. **When the local model returns an answer that cannot be parsed as JSON**, the plugin appends one local diagnostic line with the reason, finish status, length and the first ~800 characters of the raw model answer (newlines escaped, one line). That preview can contain fragments of the model's personal answer; it stays on this computer, is never uploaded, and the log can be deleted at any time.

## How replies and approvals are delivered

1. The PWA creates a command for the device. The plugin polls `GET /device/inbox` about every 5 seconds (no long-poll), persists the command and only then acknowledges `received`.
2. Before `started` it verifies access via `/device/me`. For `change.approve` it also matches the locally prepared snapshot and the command's version/hash/expiry against server time and requires the server status to be `approved`.
3. The message is admitted with `sessionController.prompt` (`mode: 'queue'`): a cold session is resumed by DSH, a busy agent receives it in its inbox. The plugin waits for the matching `turn/end` event before acknowledging `completed` or `failed`.
4. If the original chat is gone, the plugin creates an ordinary visible **`Asqie · <project>`** chat in the project folder once and remembers it for later commands of that project.

Before any real change the agent must publish a `change_request` via `asqie_request_change` and wait for approval. A revision produces version 2 with a new hash and requires a fresh approval; old approvals do not apply. Expired or mismatched approvals never reach the agent and are acknowledged `failed`.

## Contract coverage

All device endpoints are implemented: `POST /devices/pair`, `GET /device/me`, `GET /device/projects`, `POST /device/entries`, `POST /device/proposals`, `POST /device/change-requests`, `GET/PUT /device/change-requests/{id}`, `POST …/cancel`, `GET /device/inbox` (no `wait`), `POST /device/commands/{id}/ack`, `GET /device/feed`.

`content_hash` follows RFC 8785 JCS over exactly the eight fields of §7.1 (including `proposal_id`, `preview_markdown`, item `label/note`; absent optionals become `null`) and excludes `id`, `project_path`, `created_at`, `expires_at`, `base_version`. The contract test vector matches byte-for-byte in `test/canonical.test.mjs`.

## Development

```sh
npm test        # canonical hash, payload validation, runtime adapter, service integration against a mock API
npm run check   # syntax check every module
```

Everything runs offline. `test/mock-server.mjs` is an in-process HTTP mock of the contract; `test/service.test.mjs` covers pairing, the outbox, replies, approvals, refusal cases, revisions, revocation, inactive access, analysis and cursors. `test/runtime.test.mjs` covers the DSH runtime adapter with a fake Cordis context. There are no dependencies; tests use built-in `node:test` and are run file-by-file so a restricted sandbox does not need test-runner child processes.

Main modules: `index.js` (Host plugin, routes, tools wiring), `lib/api.js` (HTTP client), `lib/service.js` (pairing/outbox/inbox/analysis), `lib/runtime.js` (DSH session + LLM adapter), `lib/activity.js` (message extraction + prompt), `lib/payloads.js` / `lib/canonical.js` / `lib/projects.js`, `lib/store.js` / `lib/token-store.js`, `lib/tools.js`, `client.js` (plain browser module for the settings panel).

## Known limitations

- While DSH is closed the plugin does not poll or execute commands; they wait in the PWA.
- A local agent turn that never ends (for example, an unanswered local approval) times out after 20 minutes; the command is then acknowledged `failed`.
- Commands are delivered sequentially inside one plugin process; an extremely long turn in one chat delays the following commands until it ends. Fine for one owner; per-chat concurrency can be added later.
- A delivered message carries the opaque marker `[asqie-cmd:<id>]` and the plugin persists the `delivering` phase before calling the model. After a restart during a turn, the surface is checked for that marker so the same approval is not delivered twice. A lost `started` acknowledgement is retried idempotently instead of invalidating a valid approval.
- The token is stored in a self-describing envelope naming its protection backend. If the same state directory is opened by another runtime with another backend (for example a CLI after Desktop), the token is refused rather than mistaken for a Keychain marker or plain text; the UI asks to pair again.
- The macOS Keychain branch uses `/usr/bin/security` and has not been exercised on a live Mac; the utility receives the token as a command-line argument, briefly visible to same-user processes. The Windows DPAPI branch is verified live in Desktop.
- Permanently rejected outbox operations stay in the local queue as `failed` (the panel shows the count and last error); 0.1.0 has no automatic discard or retry button for them.
- The summarizer uses a direct `llm.stream` call with bounded excerpts; it does not create a separate session log for that prompt.
- The summarizer parser tolerates markdown fences/prose around JSON, balanced objects with braces inside strings, trailing commas and several objects in one answer (the analysis-shaped object wins). On an invalid/truncated answer it logs a bounded raw preview and retries once with at most four sessions and `maxTokens: 4096` (up from 1500). Cursors advance only for sessions that were actually accepted in a successful parse.
- The contract's strict ack chain allows `failed` only from `started`, while also requiring `failed` for an approval that is invalid before `started`. The plugin attempts `failed` directly; if the server answers `409 invalid_transition`, it marks the command finished locally with the stored reason and never applies the change. Confirm this with the backend team.
- Push notifications and PWA pages deliberately belong to other repositories.
- Two DSH processes sharing one `DSH_HOME` at the same time are not supported (single JSON state with atomic writes, no cross-process lock).

## License

MIT — see [LICENSE](LICENSE).
