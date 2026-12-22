# Changelog

## 0.5.1 — 2026-12-22

- Migration fix found during live install verification: `mergeLoaded` now reads the persisted `analysis.engineVersion` before applying defaults. Previously the fresh-state default already looked like the new version, so an existing 0.4.x state got the new config but `ideaMinActivityAt` stayed 0 and the first post-upgrade debrief could still propose an old idea. The engine marker is now 3, so even a state already opened by the first 0.5.0 build is migrated once correctly; the migration boundary is persisted and not reset on later restarts.
- Added `test/state-migration.test.mjs` (old 0.4.x shape, state touched by the first 0.5.0 build, fresh state) and included it in `npm test`. Version bumped per commit rule.

## 0.5.0 — 2026-12-22

- Background analysis is no longer a global 15-minute timer. Activity is tracked per project from public session events, root-session metadata and live running/queue state; new chats, replies, tools and running turns all reset the project's quiet timer. Default quiet period: 120 minutes (config 1–1440, no fixed interval anymore).
- One project is debriefed per pass, only after it has no active work, has been quiet for the configured period, has unprocessed fragments after cursors, and (by default) only in DeepSeek off-peak hours. Official schedule checked 2026-12-22 at https://api-docs.deepseek.com/quick_start/pricing/: peak 01:00–04:00 and 06:00–10:00 UTC Mon–Fri; in Minsk that is 04:00–07:00 and 09:00–13:00, with the rest of weekdays and all weekends off-peak. Chinese holidays are not guessed (possibly conservative, never peak-priced).
- Debrief and ideas are separate stages. The archivist returns only work entries plus compact local project memory (`done/in_progress/planned/declined/observed`); proposals in its answer are ignored. Idea generation consumes memory, recent entries and prior proposals from `/device/feed` with statuses across devices — not the raw transcript. A strict reviewer rejects generic advice, already done/in-progress/planned/declined work and semantic duplicates of any previous idea; only explicit `keep: true` publishes.
- New config: `analysisQuietMinutes` (default 120), `analysisOffPeakOnly` (default true), `ideasEnabled` (default true), `maxIdeasPerProjectPerDay` (default 2). Daily count is per project and Minsk calendar day; at most one idea per debrief. Legacy `analyzeEveryMinutes`/`maxProposalsPerAnalysis` are ignored. Manual Analyze now records a debrief immediately (even in active/peak time) and its ideas still wait for quiet and pass the daily cap/reviewer.
- `asqie_submit_proposal` now queues a local candidate by default and never sends it straight to the feed. `deliver_now: true` keeps the old immediate public path for an explicit user request and still counts toward the project's daily ideas.
- Existing installations migrating to the new state may still record debriefs for old work, but ideas are suppressed for activity that predates the update (no backlog burst). Unknown old parser defaults are sanitized. Settings UI/READMEs updated; version bumped so installs see the change.
- New `lib/analysis-schedule.js`, `lib/project-memory.js`, `lib/ideas.js`; new tests `test/analysis-schedule.test.mjs`, `test/ideas.test.mjs`, `test/analysis-scheduler.test.mjs`, `test/state-migration.test.mjs` cover quiet boundary, stale row timestamp vs finish event, peak-window deferral, per-project isolation/new-chat reset, two-per-day cap and next-day reset, agent candidate gate, immediate mode, completed/dismissed history, manual debrief deferral, and persisted-state migration (the persisted engine version is read before defaults are merged). Also fixed existing transcript/remote-chat/user-question test fixtures to be platform-neutral on Windows.

## 0.4.3 — 2026-12-20

- CRITICAL root cause of "must re-pair after every update on macOS": `test/token-store.test.mjs` round-tripped the *real* macOS Keychain codec, which uses the global service `pro.asqie.active` + account `device-token`. Running `npm test` overwrote the live device token with a test value and then `store.clear()` DELETED the item. Windows DPAPI is encrypted per user and has no named global slot, so Windows never lost its pairing. The test now passes an isolated `pro.asqie.test.<pid>.<ts>` service (`createMacKeychainCodec({service})`) and leaves no items behind. One more re-pair is needed for the already-deleted token; subsequent updates/tests are safe.
- Fix: declare `attachments`, `agentPresets`, `permissionPresets`, `modelController` in Cordis `inject`. Without declarations `ctx.get()` returned undefined, so DSH image/file attachments could not be read during transcript sync (the server then rejected an attachment-only message as "Пустое сообщение без вложений") and the published capabilities had empty option catalogs. Attachment error codes are now logged (codes only, never names/paths).
- Added a remote-chats test that uploads a DSH image block through the sync pipeline.

## 0.4.2 — 2026-12-20

- UX fix after feedback: no more mandatory per-folder allowlist ticks. Every DSH project/folder already present on this computer (`workspaceRegistry` + session cwds) is `can_start: true` by default; an added DSH project is immediately startable from the PWA. The settings list is now an opt-out deny list (`remoteChatDeniedProjects`, config + `remoteChatDeniedProjects` in `updateConfig`), labelled «Запретить новые чаты в выбранных папках». Legacy `remoteChatProjects` is still accepted but no longer gates starting.
- `chat.start` validates `project_key` only against known local DSH projects and the deny list; still no arbitrary path from the network.
- Tests updated: capabilities/start tests assert default-all + deny; docs (README/README.en, contract §16 both copies) and PWA wording updated.
- Bump 0.4.2 so installs see the change.


## 0.4.0 — 2026-12-20

- Remote chats (TZ v1.1): opt-in master switch; visible transcript sync (full raw-log history, only user messages and the final visible assistant answer per completed turn, no reasoning/tools/attempts/system), attachments in both directions and server-side temporary storage, capability/project/profile publishing, `chat.message`/`chat.start`/`chat.refresh`, new-chat launch options (agent preset, session-local model/effort via `agent.model.select`, permission presets including live Auto review only when registered), and server-side scheduled runs.
- New `lib/transcript.js` pure normalizer and `lib/remote-chats.js` sync + command pipeline; `lib/runtime.js` gained public-API helpers for full session logs, titles, session state, model/permission presets, attachments (`readImage`/`readFileStream`/`saveImages`/`saveFile`) and crash-safe requestId recovery. Tests: `test/transcript.test.mjs`, `test/remote-chats.test.mjs` plus mock-server coverage.
- Parallel queue: per-session FIFO lock, configurable `max_parallel_runs` (default 4, 1–8), priority fast path for live approvals/questions, `chat.refresh` and transcript sync outside the run slots, configurable turn timeout (default 240 min), durable crash recovery without resending accepted prompts. Different chats run independently.
- Attachments: transport metadata only (id/kind/name/mime/bytes/sha256/size), per-message limits (20 items, image ≤20 MiB, file ≤50 MiB, total ≤100 MiB), dedupe by sha256, explicit `attachment_too_large`/`attachment_expired`/`attachment_unavailable` handling, no silent text fallback.
- Settings: remote chats master switch with privacy warning, allowed start folders, profile editor (agent preset/access mode/model/effort + default), parallel limit, turn timeout. State stores only ids/hashes/revisions/service maps; command text is scrubbed after completion.
- Docs: README/README.en sections, AGENTS layout notes, contract §16 (both copies).

## 0.4.1 — 2026-12-20

- Read batch session titles from the public `readTitleSnapshots` result (`value.title.title`); the per-id `readTitle` fallback stays.
- `test/payloads.test.mjs`: pin the clock around the fixed contract hash vector so its `expires_at: 2026-12-17` no longer expires with wall time; `npm test` is fully green again.

## 0.3.2 — 2026-12-17

- A phone answer/decision now also ends the local DSH Web card for both user questions and live tool approvals. The downstream local answerer receives a derived per-request AbortSignal; settling the remote outcome aborts only that local waterfall, so the built-in composer removes its stale card while the real tool-call signal stays alive. Late local submission is still ignored.
- Regression tests assert the derived signal is aborted on a phone answer/decision and the original tool signal is not.

## 0.3.1 — 2026-12-17

- Every device API request now sends `X-Plugin-Version`; the backend updates the device's `plugin_version` from it. After a plugin update the device list no longer shows the old pairing version (no disconnect/re-pair needed for a version refresh).
- Docs/tests unchanged in behaviour otherwise; version bump to make the desktop update visible.

## 0.3.0 — 2026-12-17

- New independent `user_question` entity for free-text agent questions (`ask_user_question`): public `user-questions/request` listener with `prepend`/`global`, immediate `next()` for the local DSH card, in-memory question snapshots, optional project/session context from `tools/pre-execute`.
- Strict normalized question shape (`header`/`detail` null, `options` with `description` null, `multiSelect` false, no `intent`), server limits enforced locally (too large/invalid → local-only), deterministic title and five-field canonical content hash.
- Device APIs: `POST /device/user-questions`, `GET /device/user-questions/{id}`, `POST /device/user-questions/{id}/cancel`; `user_question.answer` handled by the same priority drain as live approvals, never blocked by long chat deliveries.
- Answer validation (exactly one item per question id; selected array; optional custom; skip preserved), fresh `/device/me`/`server_time`, local waiting + session + version + content_hash + expiry + project checks, server `GET` (`answered`, version/hash/expiry/device) before confirmed `started`, atomic claim, one `{answers}` return into DSH, then retried `completed`. Stale/foreign/mismatched/late/duplicate commands get `failed`.
- Local-vs-remote race, local `NO_PROVIDER` fallback to remote, abort with `signal.reason`, expiry fail-closed, stop/restart best-effort cancel, multiple simultaneous questions and privacy separation: question snapshots/answers are memory-only, `state.userQuestionsPending` keeps only `id/local_session_id/expires_at`, persisted command payload has `answers` stripped.
- Settings: «Присылать вопросы агента в Asqie» (`userQuestions`, on by default), privacy warning; disabled/paused/unpaired/inactive/404/405 pass through to the local card. No separate TTL setting (server assigns `expires_at`).
- Tests: new unit suite (`test/user-questions.test.mjs`), integration suite (`test/user-questions-integration.test.mjs`), extended event-wiring suite and mock API; READMEs updated. Version 0.3.0; `engines.dsh`/compatibility unchanged. Real DSH Desktop 0.3.0-rc.3 verification is still pending; timed continued late answers are not supported.

## 0.2.0 — 2026-12-17

- New independent `live_approval` entity: the plugin mirrors DSH's own tool-approval prompt into Asqie without replacing the local DSH card. Decisions from the PWA arrive as `live_approval.approve` / `live_approval.reject` and return `allowed-once` / `rejected` to the exact waiting tool call.
- Public Cordis events only: `tools/pre-execute` snapshots the real arguments in memory (bounded to 128 items / 5 minutes, cleaned on `tools/result`), `approval/request` is registered with `prepend: true` and always calls `next()` immediately, before any preview or network work.
- Deterministic card text from the actual call arguments: command + cwd, file path + content/edit fragments, patch files, URL/queries, or redacted JSON for unknown tools. Secrets (Authorization/Cookie/token/password/*_secret/api_key/private keys, Bearer/Basic, URL credentials, key=value, CLI flags, connection strings, PowerShell `$env:`) become `[скрыто]`; truncation always carries an explicit note and the preview is capped at 16000 characters.
- New device APIs: `POST /device/live-approvals`, `GET /device/live-approvals/{id}`, `POST /device/live-approvals/{id}/cancel`; separate canonical hash over the nine §5.2 fields.
- Live commands run in a priority drain independent of the sequential chat-delivery drain. They are persisted before `received`, validated against fresh `/device/me`, `server_time`, the local waiting snapshot, server status/version/hash/expiry/session/tool, acknowledged `started` only after that, atomically claimed once, and `completed` is retried until success. Stale/foreign/mismatched/duplicate commands get `failed` with a short safe message.
- Race handling for local answer, remote decision, abort, expiry and stop: one atomic transition per `id`, `unavailable` is not a refusal, concurrent waitings are independent. Pending remote records are cancelled after a local decision/abort/expiry/stop; a minimal `livePending` id list (no arguments/preview/token) is cancelled on the next start and late commands for it fail.
- Settings: «Присылать подтверждения в Asqie» (on by default), lifetime 1–60 minutes (default 15), and a warning that the redacted action fragment leaves the machine. Disabled/paused/unpaired/inactive/404/405 simply pass through to the local card.
- Tests: new preview/redaction/hash suite, event-wiring `prepend` suite and a fake-runtime + mock-server live approval integration suite (create/approve/reject/cancel/expiry/mismatch/restart/race/multiple waitings/priority over a long delivery/unavailable/abort/lost acks/secrets/on-off).
- Version 0.2.0; compatibility/engines unchanged. Live DSH Desktop 0.3.0-rc.3 verification is still pending (event signatures were checked against the installed package sources; behaviour was exercised with a fake runtime).

## 0.1.1 — 2026-12-16

- Tolerant parsing of the local summarizer answer: markdown fences and prose around JSON, balanced objects (braces/escaped quotes inside strings), trailing commas, nested objects and several candidate objects.
- Truncated/non-JSON answers are logged locally with finish kind, raw length and the first ~800 characters of the raw model answer in `plugin.log` (never uploaded).
- Analyzer retries once on a parse failure with a corrective prompt, at most four sessions and `maxTokens: 4096` (was 1500); cursors advance only for sessions included in the successful attempt.
- Settings panel labels local-model analysis errors separately from server/poll errors; «Проверить сейчас» reports its own server-queue result.
- Added parser and service tests for markdown/prose, braces in strings, trailing commas, non-JSON and truncated `max-tokens` answers.

## 0.1.0 — 2026-12-16

- First release of the Asqie Proactive device plugin for DeepSeek Harness 0.3.0-rc.3.
- Pairing with a one-time code; token in Windows DPAPI / macOS Keychain / Electron safeStorage with an owner-only fallback for plain Node.
- Durable outbox for entries, ideas, change requests, revisions and cancellations; idempotent retries.
- Inbox polling every ~5 seconds, durable command queue, strict `received → started → completed|failed` acknowledgements.
- Safe approval validation against the local snapshot, server version/hash, expiry from server time, and `/device/me` access.
- Delivery into existing DSH chats via `sessionController.prompt`; automatic visible `Asqie · <project>` fallback chat when the original chat is gone.
- Automatic proactive analysis of fresh root chats with cursor tracking; direct default-model summarization.
- Six agent tools and a bilingual settings panel (Plugins bundle page, row Configure, Settings → Asqie Proactive).
- Offline test suite: JCS/content-hash vector, payload validators, runtime adapter, in-process mock contract server and end-to-end service scenarios.
