# Working on dsh-asqie-proactive

This is the device-side plugin for the Asqie Proactive service. The Drupal API and the Next.js PWA live in other repositories; their shared contract is [docs/PROACTIVE-AGENT-PLUGIN-CONTRACT.md](docs/PROACTIVE-AGENT-PLUGIN-CONTRACT.md), which supersedes docs/backend-tz.md on any difference.

## Rules

- No runtime dependencies and no build step. `index.js`/`lib/*.js` are plain Node ESM; `client.js` is a classic `window.__ModuleLoader__.load` script. `node --check` and `npm test` are the quick gate.
- Do not add `wait`/long-poll to `/device/inbox`, do not send `user_id`/`device_id`/`workspace_id` in bodies, and never put `status` into a proposal. The device token belongs only in the Authorization header; it must not appear in `state.json`, logs, config or source.
- `content_hash` is canonical JSON (RFC 8785 subset) over exactly the fields in contract §7.1: absent optionals become null; item order is preserved. The vector in test/canonical.test.mjs must stay byte-for-byte.
- Every field validation reports Unicode-character limits for strings and UTF-8 bytes for `details`/bodies.
- State is written atomically under `$DSH_HOME/asqie-proactive/` (default `~/.dsh/asqie-proactive`). Token: Windows DPAPI via PowerShell ProtectedData; macOS Keychain via `/usr/bin/security`; Electron safeStorage when available; otherwise owner-only 0600 file and the UI says so.
- The contract has one unresolved edge: an approval that is invalid before `started` should be acknowledged `failed`, while the strict chain only shows `started → failed`. `_failCommandBeforeStart` tries `failed` directly; on `409 invalid_transition` it marks the command done locally with the reason and never applies it. Confirm with the backend before changing this.
- Host services used directly (`sessionController`, `sessionQuery`, `llm`, `agentDefaultModel`, `agents`, `workspaceRegistry`, `workingDirectory`) must be declared in `export const inject`. `ctx.get()` on an undeclared name returns undefined. Tools are registered via `ctx.inject(['tools'])` and need `@deepseek-ai/dsh-tools` listed as an optional peer dependency (without it the dynamic import fails in the installed bundle; verified live).
- Delivery uses `sessionController.prompt(..., mode:'queue')`. Correlate the matching `session/event` user/message by `data.source.rpcId === requestId`, then wait for `turn/end`. If the original session is gone (`session/not-found`), create a visible fallback chat `Asqie · <project>` and persist its id in `state.fallbackSessions`.
- Live DSH API notes were verified against 0.3.0-rc.3: `sessionQuery.readSurface(id)` returns `{ events }`; only `user/message` with `data.source.kind === 'user'` and text blocks of `assistant/message` enter the debrief prompt. Never log message content, tokens or auth headers.
- Since 0.5.0 analysis is NOT a fixed-interval timer. `lib/analysis-schedule.js` holds the official DeepSeek off-peak rule (UTC; UI/daily cap in Europe/Minsk). Activity is tracked per project from `session/event` timestamps, root-session metadata and live running/queue state. A project is debriefed only after it is non-active and quiet for `analysisQuietMinutes` (default 120), with new fragments and an off-peak window when `analysisOffPeakOnly` (default true). `row.updatedAt` is only max(createdAt,lastPromptAt), so do not use it as the sole activity/idle signal. One pass handles at most one project.
- Debrief and ideas are separate calls. The archivist returns `entries` + compact memory (`done/in_progress/planned/declined/observed`) and never proposals; ignore any proposals in its response. Idea generation uses memory/recent entries/prior feed proposals with statuses, followed by a strict reviewer (only boolean `keep:true` publishes). At most one idea per debrief and `maxIdeasPerProjectPerDay` (default 2) per project per Minsk calendar day. `asqie_submit_proposal` normally queues a local candidate; only explicit `deliver_now:true` bypasses the gate. The first migration suppresses ideas for pre-update activity.
- All model stages are asked for strict JSON but parsed tolerantly: markdown fences/prose, balanced objects (including braces inside strings), trailing commas, several candidate objects. On a debrief parse failure the service logs one bounded raw preview (first ~800 chars + finish kind + length) to local `plugin.log` and retries once with at most 4 sessions and `maxTokens: 4096`. Cursors only advance for sessions included in the successful attempt. Idea/reviewer failures publish nothing and back off 15 minutes. Do not send any raw preview anywhere.

## Verify

```sh
npm test
npm run check
```

`npm test` runs files one by one because `node --test` spawns child processes, which the workspace sandbox may refuse (EPERM). The tests are offline: mock API server (test/mock-server.mjs), in-process service tests (test/service.test.mjs), runtime adapter tests (test/runtime.test.mjs) and test vector tests.

Live check (when a DSH window and permission are available): install the folder in a profile with plugin_manager or Plugins → Add plugin; reload the plugin via disable/enable if a linked checkout changed (set_plugin enabled:true may not remount when already active); open Settings → Asqie Proactive. For a smoke test against a local mock, use a throwaway mock URL and code and clear the state afterwards so the user's profile is left unpaired. Never test messages in the user's real chats.

## Layout

- `index.js` — apply(), service inject list, local HTTP routes `/api/asqie-proactive/*`, tool registration, `plugin.log`.
- `lib/api.js` — HTTP client, `AsqieApiError` with status/code/retryAfterMs.
- `lib/service.js` — pairing/config summary, heartbeat, outbox flush, inbox poll, ack state machine (`advanceCommand`), `_executeCommand`, `_validateApprove`, live-approval snapshots/waitings and the priority `advanceLiveCommand` path, project activity scheduler/debrief (`analyze`), idea gate (`_maybeRunIdeas`).
- `lib/live-approvals.js` — deterministic preview/redaction/hash builder for `live_approval`; never touches the real arguments or the network.
- `lib/user-questions.js` — normalization/limits/title and five-field hash for `user_question` plus answer-batch validation.
- `lib/approval-events.js` — public Cordis wiring: `tools/pre-execute` snapshot (always `next()`), `tools/result` cleanup, prepended `approval/request` and `user-questions/request` pass-throughs.
- `lib/runtime.js` — DSH adapter (sessions, model/permission presets, attachments, prompt recovery).
- `lib/transcript.js` — pure visible-transcript normalizer.
- `lib/remote-chats.js` — remote chats sync, capabilities, runs and the parallel `chat.*` queue.
- `lib/activity.js` — message extraction and archivist prompt builder/parser.
- `lib/analysis-schedule.js` — pure DeepSeek off-peak/Minsk-day/config-bound helpers.
- `lib/project-memory.js` — compact bounded memory normalization/formatting.
- `lib/ideas.js` — idea generator/reviewer prompts, candidate/review parsing.
- `lib/payloads.js` + `lib/canonical.js` + `lib/contract.js` + `lib/projects.js` — validation/hash/limits/project keys.
- `lib/store.js`, `lib/token-store.js` — durable state and secret storage.
- `lib/tools.js` — the six agent tools.
- `client.js` — bilingual settings panel registered in plugins.bundle.config, plugins.row.config and settings.section.
- `test/` — see `npm test`; `test/mock-server.mjs` is a helper, not a test file. Live-approval suites: `test/live-preview.test.mjs`, `test/live-events.test.mjs`, `test/live-approval.test.mjs`. User-question suites: `test/user-questions.test.mjs`, `test/user-questions-integration.test.mjs`.
- Live approvals are an extra channel: keep the local DSH card by calling `next()`, use only public events, keep arguments/preview in memory, and persist only the minimal `state.livePending` id list. A live command gets `failed` unless fresh server state, local waiting and snapshot all match.
- User questions follow the same pattern on `user-questions/request`: never upload questions with `intent`, never persist question/answer text (`state.userQuestionsPending` holds only id/session/expiry; incoming command answers are cached in memory and stripped from state), and treat local rejection `NO_PROVIDER` as “keep waiting for the phone”, not as a refusal. Timed/continued late answers are out of scope.

## Remote chats (0.4.0+)

- `lib/transcript.js` is the pure visible-transcript normalizer: only `user/message` with `source.kind === 'user'` and the final visible `assistant/message` of a completed turn. It uses the full raw log (`sessionQuery.readSession`) — not `readSurface` — so history compacted out of the model surface stays visible. Never include reasoning/tool-call/tool-result/attempt/system/developer content.
- `lib/remote-chats.js` (`RemoteChats`) owns capabilities/catalog/transcript sync, visible attachment collection/upload, the `chat.*` command pipeline, per-session FIFO locks and the `max_parallel_runs` semaphore. `service.drainCommands` deliberately skips `chat.*`; `RemoteChats.heartbeat` runs on its own 1 s timer. `service.updateConfig` accepts `remoteChats*` keys; `remoteChatsEnabled` is false by default and the master switch must stay opt-in.
- Commands stay durable in `state.commands` (same inbox/ack chain as before; `chat.*` may ack `received → failed` too). Request ids equal the command/run id so the normalized user message carries `origin_run_id`. After restart always probe `findPromptOutcome`/`waitPromptOutcomeAfterRestart` before sending. Never add `[asqie-cmd:…]` to new commands; that marker is only for the old message-carrying commands.
- Never persist transcript text or attachment bytes/names/paths in `state.json`/logs. Command text is scrubbed after completion; `state.remote` keeps only ids/hashes/revisions/`syncErrors`. Uploads use `POST /device/chat-attachments` (idempotent by sha256); phone attachments are downloaded via `/device/chat-attachments/{id}` + `/content` and imported with public `attachments.saveImages`/`saveFile` before `sessionController.prompt(..., {requestId, content})`.
- `test/transcript.test.mjs` and `test/remote-chats.test.mjs` cover the new module; the mock server has remote chat endpoints and `createChatCommand`. `test/payloads.test.mjs` pins the clock around its fixed contract vector (its expiry is 2026-12-17).
- Launch options: capability snapshots come from public DSH services (`agentPresets.list`, `permissionPresets.catalog`, `modelController.catalog`, `attachments.imageLimits`). Apply preset with `permissionPresets.set(session, name)` and model with `agent.model.select(...)`; never call `sessionController.selectModel` (it changes the global default). Only advertise what the live catalogs expose (`auto` only when registered).

- Project start policy (0.4.2+): every local DSH workspace/session cwd is `can_start: true` by default; `remoteChatDeniedProjects` is an opt-out deny list. Do not bring back the mandatory allowlist tick. `chat.start` still accepts only a `project_key` resolved from local DSH workspaces (never a path from the wire).

- Any host service used by the runtime must be declared in `index.js` `export const inject` — `ctx.get()` returns undefined otherwise (bit us: `attachments`, `agentPresets`, `permissionPresets`, `modelController`). Never run the macOS Keychain round-trip test against the production service `pro.asqie.active`; always pass an isolated `service` to `createMacKeychainCodec` (the global slot would overwrite/delete the real device token).
