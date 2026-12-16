# Changelog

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
