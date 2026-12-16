# Integration notes for the backend / PWA team

These are the places where the device implementation had to make a choice beyond the literal contract. They are recorded so the backend team can confirm them without reading the JS first.

## Confirmed against the contract

- Base URL defaults to `https://api.asqie.pro/api/proactive/v1`, editable from the settings page; production is used until changed.
- Pair request: `POST /devices/pair` with `{ code, name, platform, plugin_version }`, no auth header. Token is returned once and stored outside ordinary config (Windows DPAPI / macOS Keychain / Electron safeStorage; owner-only 0600 file on plain Node with a visible warning in the panel).
- Device requests send `Authorization: Bearer <device_token>` and never body `user_id`, `device_id`, `workspace_id`.
- `GET /device/inbox` is called without `wait`, about every 5 s (with jitter), one request in flight at a time. When the plugin is paused or DSH is stopped, polling stops.
- Ack sequence for a normal command: `received` → `started` → `completed`/`failed`. `received` is sent only after the command is durably written to state.json. Repeated ack of the same status is considered idempotent.
- `content_hash` is RFC 8785 JCS over the eight fields of §7.1; the supplied test vector matches byte-for-byte. POST and PUT compute it locally. PUT body never includes `id`, includes `base_version` and a new hash; a lost PUT response is reconciled with `GET /device/change-requests/{id}` before any retry.
- Entry batches up to 50 are sent per request; per-item `accepted`/`duplicate`/`rejected` is respected. Whole-request errors leave all entries in the outbox.
- Before `started` for `change.approve`, the plugin checks: local snapshot exists; command `version` + `content_hash` equal the snapshot; `expires_at` is in the future according to **the server's `server_time` from `/device/me`**; `/device/me` says access active; the fetched request is `approved` with the same version/hash and unexpired. Only then does it send `started` and deliver the approval message to the local agent. The actual application is done by the agent and the command is marked `completed` only after its turn ends.
- `access_inactive` pauses outbox/poll/analysis and keeps local data; the plugin probes `/device/me` again about once a minute. `401 invalid_token` clears the token and marks the device revoked; old local commands are not applied.

## One point to confirm: `failed` ack before `started`

The contract requires an approval with an expired/mismatched/unbound command to be acknowledged `failed` and never applied (§8, §14.9). The same contract lists the strict ack chain as `received → started → completed|failed` and treats skipped transitions as `invalid_transition` (§5.4/§9.8; §7 of the earlier review).

The plugin's current behaviour:

1. It persists the command and acknowledges `received`.
2. For an invalid approval it tries `POST …/ack {status:"failed", message:"<reason>"}` directly from `received`.
3. If the server accepts that (the mock does), the command is terminal `failed` and nothing is delivered to the agent.
4. If the server answers `409 invalid_transition` (or `expired`/`invalid_state`), the plugin records the reason locally, marks the command done in its own state and stops retrying — it does **not** send `started`, never calls the agent, and never touches the change. In that case the server-side command could remain `received` until the backend cancels/updates it.

**Please confirm which server behaviour is intended.** If direct `received → failed` is allowed for pre-start refusals (recommended), no plugin change is needed. If the strict chain is enforced without exception, the backend should provide a way to close such a command (for example cancel it, or accept `failed` from `received` only when no local side effect happened); otherwise the PWA may keep showing a stuck approval command even though the device correctly refused it.

## Minor notes

- `proposal_id` on `PUT /change-requests/{id}` is included only when it was present in the input state used for the new version. The hash always includes `null` when it is omitted, and omitting it on PUT is interpreted by the contract as `null` for that version.
- The plugin never sends a proposal `status`; it only acks commands, as required. Local state stores the server copies for reconciliation only.
- The plugin generates UUIDs with `crypto.randomUUID()` (v4) for entries, proposals and change requests. Server IDs (devices, commands, decisions) are treated as opaque strings.
- A human-readable `plugin.log` lives next to state.json. Normally it contains only service lines (apply/tool registration/outbox errors). When parsing the local summarizer's answer fails, it also contains a single-line bounded preview (first ~800 chars, newlines escaped) plus the finish kind and raw length, so the local failure can be diagnosed. It never contains the token, pairing codes or Authorization headers, and the preview is not uploaded anywhere.
- Defaults that can be edited in the settings page or state config: auto-summarization on, every 15 minutes, poll interval 5 s (clamped 1–60 s), initial lookback 24 h, at most 8 sessions per run, at most 3 ideas per run. They are implementation defaults, not additional API requirements.
