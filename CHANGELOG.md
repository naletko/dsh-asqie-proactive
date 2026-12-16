# Changelog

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
