# Asqie Proactive

**A proactive assistant for your [time.asqie.pro](https://time.asqie.pro) workspace inside DeepSeek Harness.**

The plugin turns recent DSH chats into short structured work summaries and ideas, sends them to your Asqie workspace, and delivers phone replies, revisions and approvals back into the right local chat on the right computer. The client is open source; the server and PWA are shared, with a separate account and isolated data for every user.

This is the client half. The Drupal backend and the Next.js PWA (including Web Push) live elsewhere; the API contract is in [docs/PROACTIVE-AGENT-PLUGIN-CONTRACT.md](docs/PROACTIVE-AGENT-PLUGIN-CONTRACT.md).

## Features

- **Pair a device** with a one-time code from the PWA. The default API is `https://api.asqie.pro/api/proactive/v1`; the address is editable in settings (for example, for DDEV).
- **Quiet-project background debrief instead of a 15-minute timer.** The plugin tracks activity per project (folder): new chats and messages, replies, tool events and running/queued turns. Only after the whole project has been quiet for 2 hours (configurable) does it make one debrief call for that project's new fragments and update a compact local project memory. There are no background model calls while work is still going on.
- **Rare reviewed ideas.** A debrief never invents ideas. After it, a separate short stage may produce at most one candidate; a strict reviewer drops work already done, in progress, planned or declined, generic advice and paraphrases of earlier ideas. The limit is two ideas per project per Minsk calendar day. Ideas submitted by an agent through `asqie_submit_proposal` are queued locally as candidates and pass the same gate.
- **DeepSeek off-peak hours.** By default background debriefs and idea checks run only off-peak: Mon–Fri Minsk 00:00–04:00, 07:00–09:00 and 13:00–24:00; weekends all day (half-price tokens). Official schedule and prices: <https://api-docs.deepseek.com/quick_start/pricing/> (checked 2026-12-22). Chinese public holidays are deliberately not guessed: the plugin may skip an actually-cheap window on those days, but never runs background work at peak prices. The schedule is defined in UTC and shown in Minsk time; a setting removes the restriction.
- **Shared feed** of work entries and ideas across all computers in the workspace.
- **Phone replies** (`proposal.accept`, `proposal.reply`, `change.*`) arrive through the device inbox and are delivered to the local DSH chat as user-role messages.
- **Change approvals:** an agent can publish a change request with exact before → after items, a version and a canonical `content_hash`. Approval is applied only after checking the local snapshot, server version/hash, expiry against server time, and active access.
- **Live tool approvals:** when DSH pauses a tool call for confirmation, the same call is mirrored to the PWA as a separate `live_approval` entity. “Allow once” returns `allowed-once` to that exact waiting call; “Reject” returns `rejected`. The local DSH card keeps working. The plugin verifies the server version/`content_hash`/expiry/status plus session, tool and the local invocation snapshot; a repeated command never grants twice.
- **Agent questions:** when `ask_user_question` shows its local DSH card, the same question is mirrored to the PWA as a separate `user_question` (up to 20 questions, options, `multiSelect`, custom answers and explicit skips). The phone answer arrives as `user_question.answer` and is returned to DSH as `{answers}` exactly once; the local card keeps working and `NO_PROVIDER` is not treated as a refusal. Questions carrying `intent` (`plan-review`/`approval`) stay local-only.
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

Available controls: background-debrief toggle, project quiet period in minutes (default 120, range 1–1440), “Only during DeepSeek off-peak hours (Minsk time)” (on by default), “Suggest ideas after a debrief” (on by default) and ideas per project per day (default 2, range 0–10), **Analyze now**, **Check now**, **Pause/Resume**, **Disconnect**, the live-approval toggle (“Send approvals to Asqie”, on by default) and lifetime in minutes (default 15, range 1–60), plus the agent-questions toggle (“Send agent questions to Asqie”, on by default; no separate lifetime — the server assigns `expires_at`). A warning states that approving from the phone sends a redacted fragment of the action (command, path, diff and arguments) to the Asqie cloud. Secret-looking values are replaced with `[скрыто]`; the rest of the fragment still leaves the machine. The questions warning says that question text, answer options and the answer leave for the Asqie cloud and that no secret redaction is applied there; oversized questions stay local. Disabling, pausing, being unpaired/inactive or an old server (404/405) leaves only the local DSH card.

**Analyze now** records a manual debrief immediately even in an active project or during peak hours (at current token prices). Its ideas still wait for project quiet, the daily cap and the reviewer. Background work polls about every 30 seconds; during peak hours the heartbeat sleeps until the next off-peak boundary.

### How debriefs and ideas work

1. The plugin combines public session events with the root-session list and live running/queue state. Any activity in any chat of a project moves that project's quiet timer. DSH's session `updatedAt` is only `max(createdAt, lastPromptAt)` and misses the tail of a long answer/tool run, which is why events and live state are also used.
2. Automatic debrief requires: no running/queued work in the project, at least `analysisQuietMinutes` since the latest activity, unprocessed visible fragments after cursors, and an off-peak DeepSeek window when enabled. One pass processes at most one project. Cursors advance only for accepted sessions. No new activity means no more model calls.
3. The first call is an archivist: it returns work `entries` and an updated compact project memory (`done`, `in_progress`, `planned`, `declined`, `observed`). Proposals in this answer are ignored. Only bounded local timestamps, summaries/facts and up to 16 recent entries are persisted in `state.json`; raw dialogs are not.
4. Idea generation runs only after a substantive debrief while the project is still quiet. It sees the memory, recent entries and previous ideas with server statuses from `GET /device/feed?type=proposal&project_key=…` (across devices; `new/dismissed/accepted/in_progress/completed/failed`), not the full transcript. The generator returns zero or one candidate with evidence. A separate reviewer rejects generic advice, already done/in-progress/planned/declined work and semantic duplicates of any earlier idea. Only an explicit boolean `keep: true` publishes; doubt means reject.
5. At most one idea is published per debrief and at most two per project per Minsk calendar day by default. Summaries keep being recorded after the idea cap is reached. The counter resets at Minsk midnight.
6. `asqie_submit_proposal` only stores a local agent candidate by default. It passes the same quiet/off-peak/daily-limit/reviewer gate. `deliver_now: true` publishes immediately and consumes the daily counter; use it only when the person explicitly asks to send now.
7. On the first start after upgrading an existing state, work from before the update may still get debriefs but cannot generate ideas; new activity after the update is eligible again. Manual runs during peak hours spend tokens at the current rate.

## What leaves the machine

Only structured data goes to Asqie:

- work entries: local project key/title/path, device, time, `kind`, title, summary, optional small tags/details;
- ideas: project, source chat, title, summary, why now, suggested action;
- change requests: project, source chat, title, summary, item targets and before/after text, optional markdown preview, version and `content_hash`;
- command acknowledgements and `/device/me`.

Full dialogs, runtime context, system reminders, reasoning, tool calls/results and the token stay local. Auto-summarization reads only real human prompts (`source.kind === 'user'`) and assistant text blocks from ordinary root chats: at most the last 16 messages per chat and 8 chats per project debrief, with bounded prompts. Ideas are generated from the compact memory and recent entries, not from another full transcript. It never reads subagent or side chats. The model is instructed not to include secrets, keys, personal data or full dialogs. State lives under `$DSH_HOME/asqie-proactive/` (`~/.dsh/asqie-proactive/`). `plugin.log` normally contains only service lines, never the token. **When the local model returns an answer that cannot be parsed as JSON**, the plugin appends one local diagnostic line with the reason, finish status, length and the first ~800 characters of the raw model answer (newlines escaped, one line). That preview can contain fragments of the model's personal answer; it stays on this computer, is never uploaded, and the log can be deleted at any time.

## How replies and approvals are delivered

1. The PWA creates a command for the device. The plugin polls `GET /device/inbox` about every 5 seconds (no long-poll), persists the command and only then acknowledges `received`.
2. Before `started` it verifies access via `/device/me`. For `change.approve` it also matches the locally prepared snapshot and the command's version/hash/expiry against server time and requires the server status to be `approved`.
3. The message is admitted with `sessionController.prompt` (`mode: 'queue'`): a cold session is resumed by DSH, a busy agent receives it in its inbox. The plugin waits for the matching `turn/end` event before acknowledging `completed` or `failed`.
4. If the original chat is gone, the plugin creates an ordinary visible **`Asqie · <project>`** chat in the project folder once and remembers it for later commands of that project.

Before any real change the agent must publish a `change_request` via `asqie_request_change` and wait for approval. A revision produces version 2 with a new hash and requires a fresh approval; old approvals do not apply. Expired or mismatched approvals never reach the agent and are acknowledged `failed`.

### Live tool approvals

1. The plugin listens to the public `tools/pre-execute` event (prepended), snapshots the real `name`, `arguments`, `callId`, session/agent id and `host.cwd` in memory (plus the `presentCall` label when present) and always returns `next()`. Snapshots are bounded to 128 entries / 5 minutes and removed by `tools/result`.
2. On the public `approval/request` waterfall the listener is registered with `prepend: true`, before the stock browser answerer. It calls `next()` immediately so the local DSH card appears without delay, and only then builds the `live_approval` deterministically and creates it via `POST /device/live-approvals` (UUID v4, configured lifetime, hash over the nine fields of §5.2). Without a matching snapshot, when disabled/paused/unpaired/inactive, or after a 404/405, it simply delegates to `next()`.
3. A local `allowed-once` / `rejected` answer is a real human decision: the waiting settles with it and a still-`pending` server record is cancelled. `unavailable` is not a refusal: while the remote card is pending, the plugin keeps waiting for its decision. `AbortSignal`, expiry and plugin stop settle safely as `cancelled` without a grant. Multiple calls wait independently.
4. `live_approval.approve` / `live_approval.reject` inbox commands run in a separate priority queue and never wait behind long `proposal.*` / `change.*` deliveries. The plugin persists the command, acknowledges `received`, verifies fresh `/device/me` and `server_time`, active access, the local waiting, session/tool/`callId`/expiry/version/`content_hash`, then reads `GET /device/live-approvals/{id}` and matches the state. Only after a confirmed server `started` does it atomically mark the waiting as used and hand DSH exactly one outcome; `completed` is retried until success. Stale, foreign, mismatched and duplicate commands are acknowledged `failed` with a short message and never grant.
5. Waits are never restored after a restart. The minimal `livePending` list in `state.json` is cancelled on start; late commands for it get `failed`. On stop the plugin best-effort cancels still-pending records.

### Agent questions

1. `user-questions/request` is its own public waterfall; the listener is registered with `prepend: true` and `global`, calls `next()` immediately for the local DSH card and only then creates `user_question` via `POST /device/user-questions`. Normalization fixes `header/detail` to `null`, `options` to `[]`, `multiSelect` to `false` by default and drops `intent`; `content_hash` covers five fields (`local_session_id`, `project_key`, `project_title`, `questions`, `session_title`) and excludes `id`, `expires_at`, `title`, `project_path`.
2. Blocking questions and `wait.timed` within an active signal are supported; continued late answers after a timeout are not. Requests with `intent` (`plan-review`/`approval`) are never sent (plain `next()`), and questions exceeding the server limits (20 questions, 4000 chars, etc.) stay local.
3. A local `{answers}` first cancels the still-pending `user_question` and returns to DSH. Local `NO_PROVIDER` is not a refusal: the plugin keeps waiting for the phone. An aborted signal immediately cancels the remote record and rejects the promise with `signal.reason`. Expiry/stop fail closed without an answer.
4. `user_question.answer` uses the same priority drain as `live_approval.*` and is never blocked by long deliveries. Fresh `/device/me` and access, the local waiting, session, version, `content_hash`, `expires_at`, project and exactly one answer per `question.id` are checked; then `GET /device/user-questions/{id}` (`answered`, version/hash/expiry/device), a server-confirmed `started`, an atomic claim and one `{answers}` return to DSH, then retried `completed`. Invalid, late, foreign or duplicate answers get `failed` with a short message and never return an answer.
5. Question snapshots and answers stay in memory; `state.userQuestionsPending` holds only `id / local_session_id / expires_at`. On start/stop the plugin best-effort cancels; late commands after a restart get `failed`.

## Remote chats (since 0.4.0)

The plugin can act as a remote control for DSH: time.asqie.pro → Chats lists ordinary chats on the computer (including chats created locally), sends text and attachments into them, starts new chats in allowed folders and manages schedules. The feature is **off by default**: enable “Remote chats and control” in Settings → Asqie Proactive.

- **What is uploaded.** Only the visible transcript: real user messages and the final text answer of each completed turn, plus visible attachments (user images/files, attachments of the final answer, local Markdown links inside the workspace and `present` files). Model reasoning, tool calls and results, `assistant/attempt`, system/developer messages and service injections are never uploaded or stored. Full visible text and attachment bytes are stored temporarily on the Asqie server and in the R2 temporary bucket (default TTL 30 days; orphan PWA uploads — 24 hours).
- **Attachments.** Images (png/jpeg/webp/gif) up to 20 MiB, files up to 50 MiB, max 20 attachments / 100 MiB per message. Bytes never go into JSON: the PWA gets metadata and downloads through an authorized endpoint or a short-lived URL. Phone attachments are downloaded by the plugin, imported into DSH through `AttachmentStore` (`saveImages`/`saveFile`) and sent as ordinary user content blocks. If any attachment fails to download or import, the prompt is not sent.
- **New chat and modes.** The New chat dialog selects device, any project/folder already added to DSH on this computer (all are allowed by default; individual folders can be denied in plugin settings), agent preset, access mode (including experimental Auto review when it is really registered in DSH), model and reasoning effort. The model is selected per session (`agent.model.select`); the user's global default is not changed. An unavailable mode/model fails explicitly instead of silently lowering permissions.
- **Launch profiles.** Settings define named profiles (e.g. Standard and Cheap with different model/effort/access mode), the default profile and the parallel-run limit (1–8, default 4). The PWA selects only from published capabilities; a schedule can define cheap-profile windows by day/time/time zone.
- **Queue.** Different chats run in parallel (up to `max_parallel_runs` turns); one chat is strictly sequential and FIFO. Catalog/transcript sync and `chat.refresh` never wait for run slots; live approvals and agent questions keep their priority path. The default turn wait is 240 minutes (configurable); a timeout never resends the prompt.
- **Durable state.** Before creating a chat or sending a prompt the plugin persists `command_id → local_session_id` and `requestId` (equal to the run id). After a restart it looks for a `user/message` with that `rpcId` in the DSH log and never sends the prompt twice. New commands add no service markers to user text.
- **Schedules.** Stored on the Asqie server (Schedule tab in the PWA); the plugin has no scheduler of its own and executes incoming `chat.start`/`chat.message` commands through the same pipeline. The server computes `next_run_at` in the selected time zone and supports one-shot/daily/weekly/interval/cron, TTL and catch-up (`latest`/`none`).
- **Privacy.** `state.json` and `plugin.log` never contain transcript text or attachment bytes/names/paths — only ids, hashes, revisions and service maps. Incoming command text lives in the durable record until execution and is scrubbed afterwards. The token remains in OS-protected storage.

Normative details: `docs/TZ-Asqie-remote-chats-v1.1.md` and section 16 of the contract.

## Contract coverage

All device endpoints are implemented: `POST /devices/pair`, `GET /device/me`, `GET /device/projects`, `POST /device/entries`, `POST /device/proposals`, `POST /device/change-requests`, `GET/PUT /device/change-requests/{id}`, `POST …/cancel`, `POST /device/live-approvals`, `GET /device/live-approvals/{id}`, `POST /device/live-approvals/{id}/cancel`, `POST /device/user-questions`, `GET /device/user-questions/{id}`, `POST /device/user-questions/{id}/cancel`, `GET /device/inbox` (no `wait`), `POST /device/commands/{id}/ack` (with `received → failed` for `live_approval.*` and `user_question.answer`), `GET /device/feed`.

`content_hash` for change requests follows RFC 8785 JCS over exactly the eight fields of §7.1 (including `proposal_id`, `preview_markdown`, item `label/note`; absent optionals become `null`) and excludes `id`, `project_path`, `created_at`, `expires_at`, `base_version`. The contract test vector matches byte-for-byte in `test/canonical.test.mjs`. The live-approval hash uses exactly the nine §5.2 fields (`local_session_id`, `preview_markdown`, `project_key`, `project_title`, `reason`, `session_title`, `summary`, `title`, `tool_name`; absent titles become `null`) and excludes `id`, `project_path`, `expires_at` and server fields. The user-question hash uses exactly five fields (`local_session_id`, `project_key`, `project_title`, normalized `questions`, `session_title`; absent titles become `null`) and excludes `id`, `title`, `project_path`, `expires_at` and answers.

## Development

```sh
npm test        # canonical hash, payload validation, runtime adapter, service integration against a mock API
npm run check   # syntax check every module
```

Everything runs offline. `test/mock-server.mjs` is an in-process HTTP mock of the contract; `test/service.test.mjs` covers pairing, the outbox, replies, approvals, refusal cases, revisions, revocation, inactive access, analysis and cursors. `test/live-preview.test.mjs` covers deterministic previews, secret redaction, truncation and the live-approval hash; `test/live-events.test.mjs` covers the prepended public-event wiring with a fake Cordis context; `test/live-approval.test.mjs` covers create/approve/reject/cancel/expiry/mismatch/restart/race/multiple waitings/priority over a long delivery/unavailable/abort/lost acks/on-off against the mock API and a fake runtime. `test/user-questions.test.mjs` covers normalization/limits/title/answer validation/five-field hash; `test/user-questions-integration.test.mjs` covers create/batch/local-vs-remote/NO_PROVIDER/abort/expiry/mismatch/late/duplicate/priority/on-off/restart/multiple/privacy. `test/runtime.test.mjs` covers the DSH runtime adapter. There are no dependencies; tests use built-in `node:test` and are run file-by-file so a restricted sandbox does not need test-runner child processes.

Main modules: `index.js` (Host plugin, routes, tools wiring), `lib/api.js` (HTTP client), `lib/service.js` (pairing/outbox/inbox/live approvals/user questions/project activity scheduler/debriefs and idea gate), `lib/analysis-schedule.js` (DeepSeek off-peak rules, Minsk day, config bounds), `lib/project-memory.js` (compact local memory), `lib/ideas.js` (generator/reviewer prompts, parsing and validation), `lib/live-approvals.js` (snapshot → payload, redaction, deterministic preview), `lib/user-questions.js` (question/answer normalization, limits, title, payload and five-field hash), `lib/approval-events.js` (public Cordis event wiring with `prepend` for approvals and questions), `lib/runtime.js` (DSH session + LLM adapter), `lib/activity.js` (message extraction + archivist prompt), `lib/payloads.js` / `lib/canonical.js` / `lib/projects.js`, `lib/store.js` / `lib/token-store.js`, `lib/tools.js`, `client.js` (plain browser module for the settings panel).

## Known limitations

- While DSH is closed the plugin does not poll or execute commands; they wait in the PWA. Live approval waits are never restored after a restart: a still-pending server record is cancelled on start and a late command gets `failed`.
- **Live approvals have not been verified on a real DSH Desktop 0.3.0-rc.3 in this iteration**: public event signatures were checked against the installed `dsh-user-approval`/`dsh-tools`/`cordis` package sources, and behaviour was exercised with a fake DSH runtime and the mock API. The responder order (`prepend`), the simultaneous local card and remote card, and the absence of a second `approval/decided` after a phone decision still need a live check.
- After a phone answer/decision the local DSH card is dismissed: the local Web answerer receives a derived AbortSignal which the plugin aborts once the remote outcome wins. This cancels only the local waterfall and removes the card; the real tool/turn signal stays alive. A late local click is ignored and DSH receives the answer/outcome exactly once. Still to be verified on a real DSH Desktop.
- The waiting timer uses the server-time estimate from the latest `server_time`; the actual grant and `started` are always checked against fresh server `server_time` and `GET /device/live-approvals/{id}`. Under heavy clock skew the timer may end a wait early (fail closed, no grant).
- **Agent questions have not been verified on a real DSH Desktop 0.3.0-rc.3 either**: signatures were checked against the installed `dsh-user-questions/src/types.ts`+`index.ts`, `dsh-tool-ask-user/src/index.ts` and `cordis`; behaviour was exercised with a fake runtime and mock API. A live check of `prepend` on `user-questions/request`, the local card and the absence of a second answer/`approval/decided` is still required.
- Timed `wait.timed` questions are supported only inside the active signal; **continued late answers after a timeout are not implemented**. After abort/timeout the remote question is cancelled and the promise rejects (fail closed). Questions carrying `intent` (`plan-review`/`approval`) are deliberately not uploaded.
- Agent-question text is not secret-redacted (it is the question itself); server limits are enforced and oversized/invalid questions stay local. Incoming answers/custom text live in memory and are stripped from the persisted command payload; while waiting they are never written to `state.json` as a snapshot.
- The minimal `userQuestionsPending` list in `state.json` is cancelled on start; if a network failure prevents that, the entry remains for the next cleanup attempt.
- Live commands live in the existing durable `state.commands` queue; their payload contains no arguments or preview. Arguments and `preview_markdown` of an active wait are never written to `state.json`.
- A local agent turn that never ends (for example, an unanswered local approval) times out after 20 minutes; the command is then acknowledged `failed`.
- Commands are delivered sequentially inside one plugin process; an extremely long turn in one chat delays the following commands until it ends. Fine for one owner; per-chat concurrency can be added later.
- A delivered message carries the opaque marker `[asqie-cmd:<id>]` and the plugin persists the `delivering` phase before calling the model. After a restart during a turn, the surface is checked for that marker so the same approval is not delivered twice. A lost `started` acknowledgement is retried idempotently instead of invalidating a valid approval.
- The token is stored in a self-describing envelope naming its protection backend. If the same state directory is opened by another runtime with another backend (for example a CLI after Desktop), the token is refused rather than mistaken for a Keychain marker or plain text; the UI asks to pair again.
- The macOS Keychain branch uses `/usr/bin/security` and has not been exercised on a live Mac; the utility receives the token as a command-line argument, briefly visible to same-user processes. The Windows DPAPI branch is verified live in Desktop.
- Permanently rejected outbox operations stay in the local queue as `failed` (the panel shows the count and last error); 0.1.0 has no automatic discard or retry button for them.
- The summarizer uses a direct `llm.stream` call with bounded excerpts; it does not create a separate session log for that prompt.
- The archivist parser tolerates markdown fences/prose around JSON, balanced objects with braces inside strings, trailing commas and several objects in one answer (the debrief-shaped object wins). On an invalid/truncated answer it logs a bounded raw preview and retries once with at most four sessions and `maxTokens: 4096`. Cursors advance only for sessions that were actually accepted in a successful parse. Idea generator/reviewer answers are parsed tolerantly too, but the reviewer accepts only an explicit boolean `keep`; on an idea-stage error nothing is published and the next attempt waits 15 minutes.
- The contract's strict ack chain allows `failed` only from `started`, while also requiring `failed` for an approval that is invalid before `started`. The plugin attempts `failed` directly; if the server answers `409 invalid_transition`, it marks the command finished locally with the stored reason and never applies the change. Confirm this with the backend team.
- Push notifications and PWA pages deliberately belong to other repositories.
- Two DSH processes sharing one `DSH_HOME` at the same time are not supported (single JSON state with atomic writes, no cross-process lock).

## License

MIT — see [LICENSE](LICENSE).
