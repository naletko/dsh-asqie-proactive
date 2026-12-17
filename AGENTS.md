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
- Live DSH API notes were verified against 0.3.0-rc.3: `sessionQuery.readSurface(id)` returns `{ events }`; only `user/message` with `data.source.kind === 'user'` and text blocks of `assistant/message` enter the summarizer prompt. Never log message content, tokens or auth headers.
- The analysis model is asked for strict JSON, but parse tolerantly: markdown fences/prose, balanced objects (including braces inside strings), trailing commas, several candidate objects. On parse failure the service logs one bounded raw preview (first ~800 chars + finish kind + length) to the local `plugin.log` and retries once with at most 4 sessions and `maxTokens: 4096`. Cursors only advance for sessions included in the successful attempt. Do not send the raw preview anywhere.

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
- `lib/service.js` — pairing/config summary, heartbeat, outbox flush, inbox poll, ack state machine (`advanceCommand`), `_executeCommand`, `_validateApprove`, live-approval snapshots/waitings and the priority `advanceLiveCommand` path, analysis (`analyze`).
- `lib/live-approvals.js` — deterministic preview/redaction/hash builder for `live_approval`; never touches the real arguments or the network.
- `lib/user-questions.js` — normalization/limits/title and five-field hash for `user_question` plus answer-batch validation.
- `lib/approval-events.js` — public Cordis wiring: `tools/pre-execute` snapshot (always `next()`), `tools/result` cleanup, prepended `approval/request` and `user-questions/request` pass-throughs.
- `lib/runtime.js` — DSH adapter.
- `lib/activity.js` — message extraction and prompt builder/parser.
- `lib/payloads.js` + `lib/canonical.js` + `lib/contract.js` + `lib/projects.js` — validation/hash/limits/project keys.
- `lib/store.js`, `lib/token-store.js` — durable state and secret storage.
- `lib/tools.js` — the six agent tools.
- `client.js` — bilingual settings panel registered in plugins.bundle.config, plugins.row.config and settings.section.
- `test/` — see `npm test`; `test/mock-server.mjs` is a helper, not a test file. Live-approval suites: `test/live-preview.test.mjs`, `test/live-events.test.mjs`, `test/live-approval.test.mjs`. User-question suites: `test/user-questions.test.mjs`, `test/user-questions-integration.test.mjs`.
- Live approvals are an extra channel: keep the local DSH card by calling `next()`, use only public events, keep arguments/preview in memory, and persist only the minimal `state.livePending` id list. A live command gets `failed` unless fresh server state, local waiting and snapshot all match.
- User questions follow the same pattern on `user-questions/request`: never upload questions with `intent`, never persist question/answer text (`state.userQuestionsPending` holds only id/session/expiry; incoming command answers are cached in memory and stripped from state), and treat local rejection `NO_PROVIDER` as “keep waiting for the phone”, not as a refusal. Timed/continued late answers are out of scope.
