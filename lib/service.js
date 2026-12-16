/**
 * Asqie Proactive host service: pairing, durable outbox, inbox/ack state
 * machine, local delivery through an injected runtime, proactive summarizer.
 *
 * The service is pure Node (no DSH imports). index.js builds it with a
 * DshRuntime; tests build it with a fake runtime and a local mock HTTP server.
 */
import os from 'node:os';
import path from 'node:path';
import { AsqieApiClient, AsqieApiError } from './api.js';
import {
	LIMITS, DEFAULT_SERVER_URL, cleanPairingCode, currentPlatform, normalizeBaseUrl,
	truncateChars, uuid, nowIso, charLength, isPlainObject, byteLength,
} from './contract.js';
import { normalizeEntry, normalizeProposal } from './payloads.js';
import { projectDescriptor } from './projects.js';
import { freshState } from './store.js';
import {
	ANALYSIS_SYSTEM, buildAnalysisPrompt, parseAnalysisAnswer, extractMessages, maxSeqOf,
} from './activity.js';
import {
	proposalAcceptMessage, proposalReplyMessage, changeApproveMessage, changeRejectMessage, changeReviseMessage,
} from './messages.js';

const KNOWN_COMMANDS = new Set(['proposal.accept', 'proposal.reply', 'change.approve', 'change.reject', 'change.revise']);
/** Output allowance for the background JSON answer (includes any model reasoning tokens). */
const ANALYSIS_MAX_TOKENS = 4096;
const ANALYSIS_ATTEMPTS = 2;
const ANALYSIS_RETRY_SESSIONS = 4;

export class AsqieService {
	/**
	 * @param {{
	 *  store: import('./store.js').StateStore,
	 *  tokenStore: import('./token-store.js').TokenStore,
	 *  runtime: any,
	 *  version?: string,
	 *  fetchImpl?: typeof fetch,
	 *  clock?: () => number,
	 *  logger?: (line: string) => void,
	 * }} options
	 */
	constructor({ store, tokenStore, runtime, version = '0.0.0', fetchImpl, clock = () => Date.now(), logger = () => {} }) {
		this.store = store;
		this.tokenStore = tokenStore;
		this.runtime = runtime;
		this.version = version;
		this.fetchImpl = fetchImpl ?? ((...args) => globalThis.fetch(...args));
		this.clock = clock;
		this.log = logger;
		this.token = tokenStore.read();
		this.tokenError = tokenStore.lastError || null;
		this.heartbeatHandle = null;
		this.pollInFlight = null;
		this.flushInFlight = null;
		this.analysisInFlight = null;
		this.drainInFlight = null;
		this.accessProbeAt = 0;
		this.accessProbeInFlight = null;
	}

	now() { return this.clock(); }
	iso(ms = this.now()) { return new Date(ms).toISOString(); }

	api() {
		return new AsqieApiClient({
			baseUrl: normalizeBaseUrl(this.store.read().config.serverUrl || DEFAULT_SERVER_URL),
			token: this.token,
			fetchImpl: this.fetchImpl,
		});
	}

	/** True when a usable device token and device record exist (access may still be inactive). */
	hasDevice() {
		const device = this.store.read().device;
		return Boolean(this.token && device && device.status !== 'revoked');
	}

	humanError(error) {
		if (!(error instanceof AsqieApiError)) return error?.message || String(error);
		if (error.status === 401 && error.code === 'invalid_token') return 'Устройство отключено на сервере — привяжите его заново.';
		if (error.status === 403 && error.code === 'access_inactive') return 'Доступ к Asqie Proactive приостановлен или истёк.';
		if (error.status === 429) return 'Сервер просит не частить с запросами — повторим позже.';
		if (error.status === 0) return error.message || 'Нет связи с сервером';
		return error.message || `HTTP ${error.status}`;
	}

	noteAuthFailure(error) {
		if (!(error instanceof AsqieApiError)) return false;
		if (error.status === 401 && error.code === 'invalid_token') {
			this.token = null;
			try { this.tokenStore.clear(); } catch { /* ignore */ }
			const now = this.now();
			this.store.update((s) => {
				if (s.device) {
					s.device.status = 'revoked';
					s.device.access = { ...(s.device.access || {}), active: false };
				}
				s.poll.lastError = 'Устройство отключено на сервере — привяжите заново.';
				s.poll.nextPollAt = now + 60_000;
				s.analysis.lastError = null;
			});
			return true;
		}
		if (error.status === 403 && error.code === 'access_inactive') {
			const now = this.now();
			this.store.update((s) => {
				if (s.device) s.device.access = { ...(s.device.access || {}), active: false };
				s.poll.lastError = 'Доступ к Asqie Proactive приостановлен или истёк.';
				s.poll.nextPollAt = now + 60_000;
			});
			this.accessProbeAt = now + 60_000;
			return true;
		}
		return false;
	}

	_applyMe(resp) {
		if (!resp || typeof resp !== 'object' || !resp.device) return;
		const now = this.iso();
		this.store.update((s) => {
			const prev = s.device || {};
			s.device = {
				...prev, ...resp.device,
				workspace: resp.workspace ?? prev.workspace,
				user: resp.user ?? prev.user,
				access: resp.access ?? prev.access,
				serverTime: resp.server_time ?? prev.serverTime,
				lastMeAt: now,
			};
		});
	}

	// ─────────────────────────── settings / pairing ───────────────────────────

	summary() {
		const s = this.store.read();
		const device = s.device;
		let status = 'unpaired';
		if (device) {
			if (device.status === 'revoked') status = 'revoked';
			else if (!this.token) status = 'token_missing';
			else if (device.access?.active === false) status = 'inactive';
			else if (s.config.paused) status = 'paused';
			else status = 'active';
		}
		const outbox = s.outbox || [];
		const commands = Object.values(s.commands || {});
		return {
			version: this.version,
			status,
			paired: Boolean(this.token && device && device.status !== 'revoked'),
			paused: Boolean(s.config.paused),
			serverUrl: s.config.serverUrl,
			config: {
				serverUrl: s.config.serverUrl,
				paused: Boolean(s.config.paused),
				autoSummarize: s.config.autoSummarize !== false,
				analyzeEveryMinutes: s.config.analyzeEveryMinutes,
				pollIntervalSeconds: Math.round((s.config.pollIntervalMs || 5000) / 1000),
				initialLookbackHours: s.config.initialLookbackHours,
			},
			device: device ? {
				id: device.id, name: device.name, platform: device.platform, pluginVersion: device.plugin_version ?? device.pluginVersion,
				status: device.status, lastSeenAt: device.last_seen_at ?? device.lastSeenAt ?? null, createdAt: device.created_at ?? null,
				pairedAt: device.pairedAt ?? null,
			} : null,
			workspace: device?.workspace ?? null,
			user: device?.user ?? null,
			access: device?.access ?? null,
			serverTime: device?.serverTime ?? null,
			tokenStorage: this.tokenStore.describe(),
			tokenError: this.tokenError,
			outbox: {
				pending: outbox.filter((op) => !op.failed).length,
				failed: outbox.filter((op) => op.failed).length,
				lastError: outbox.filter((op) => op.lastError).slice(-1)[0]?.lastError ?? null,
			},
			commands: {
				active: commands.filter((c) => !c.done).length,
				done: commands.filter((c) => c.done).length,
				lastError: commands.filter((c) => c.lastError).slice(-1)[0]?.lastError ?? null,
			},
			analysis: {
				lastRunAt: s.analysis.lastRunAt ?? null,
				lastError: s.analysis.lastError ?? null,
				lastSummary: s.analysis.lastSummary ?? null,
				nextRunAt: s.analysis.nextRunAt ? this.iso(s.analysis.nextRunAt) : null,
			},
			poll: {
				lastPollAt: s.poll.lastPollAt ?? null,
				lastError: s.poll.lastError ?? null,
				nextPollAt: s.poll.nextPollAt ? this.iso(s.poll.nextPollAt) : null,
			},
			stats: s.stats ?? {},
		};
	}

	async updateConfig(patch = {}) {
		if (!isPlainObject(patch)) throw new Error('Ожидался объект настроек');
		if (patch.serverUrl !== undefined) {
			const next = normalizeBaseUrl(patch.serverUrl);
			if (this.hasDevice() && next !== this.store.read().config.serverUrl) {
				throw new Error('Сначала отключите устройство, затем меняйте адрес сервера');
			}
		}
		this.store.update((s) => {
			if (patch.serverUrl !== undefined) s.config.serverUrl = normalizeBaseUrl(patch.serverUrl);
			if (typeof patch.paused === 'boolean') s.config.paused = patch.paused;
			if (typeof patch.autoSummarize === 'boolean') s.config.autoSummarize = patch.autoSummarize;
			if (patch.analyzeEveryMinutes !== undefined) {
				const n = Number(patch.analyzeEveryMinutes);
				s.config.analyzeEveryMinutes = Math.min(1440, Math.max(1, Number.isFinite(n) ? Math.round(n) : 15));
			}
			if (patch.pollIntervalMs !== undefined || patch.pollIntervalSeconds !== undefined) {
				const ms = patch.pollIntervalMs !== undefined ? Number(patch.pollIntervalMs) : Number(patch.pollIntervalSeconds) * 1000;
				s.config.pollIntervalMs = Math.min(60000, Math.max(1000, Number.isFinite(ms) ? Math.round(ms) : 5000));
			}
			if (patch.initialLookbackHours !== undefined) {
				const n = Number(patch.initialLookbackHours);
				s.config.initialLookbackHours = Math.min(168, Math.max(1, Number.isFinite(n) ? Math.round(n) : 24));
			}
			if (patch.maxSessionsPerAnalysis !== undefined) {
				const n = Number(patch.maxSessionsPerAnalysis);
				s.config.maxSessionsPerAnalysis = Math.min(20, Math.max(1, Number.isFinite(n) ? Math.round(n) : 8));
			}
			if (patch.maxProposalsPerAnalysis !== undefined) {
				const n = Number(patch.maxProposalsPerAnalysis);
				s.config.maxProposalsPerAnalysis = Math.min(5, Math.max(0, Number.isFinite(n) ? Math.round(n) : 3));
			}
		});
		return this.summary();
	}

	async pair({ code, name, serverUrl } = {}) {
		if (this.hasDevice()) throw new Error('Устройство уже привязано. Сначала отключите его.');
		const clean = cleanPairingCode(code);
		if (!clean) throw new Error('Введите код привязки из PWA');
		const base = normalizeBaseUrl(serverUrl ?? this.store.read().config.serverUrl);
		const deviceName = truncateChars((typeof name === 'string' && name.trim()) || os.hostname() || 'DSH', LIMITS.deviceName);
		const payload = {
			code: clean,
			name: deviceName,
			platform: currentPlatform(),
			plugin_version: truncateChars(this.version, LIMITS.pluginVersion),
		};
		const client = new AsqieApiClient({ baseUrl: base, token: null, fetchImpl: this.fetchImpl });
		let response;
		try {
			response = await client.pair(payload);
		} catch (error) {
			if (error instanceof AsqieApiError && error.code === 'invalid_pairing_code') {
				throw new Error('Код не подошёл: он неверный, уже использован или истёк. Получите новый код в PWA.');
			}
			if (error instanceof AsqieApiError && error.code === 'access_inactive') {
				throw new Error('Доступ к Asqie Proactive приостановлен — продлите его, затем получите новый код.');
			}
			throw error;
		}
		if (typeof response?.device_token !== 'string' || response.device_token === '') throw new Error('Сервер не вернул токен устройства');
		const token = response.device_token;
		this.tokenStore.write(token);
		this.token = token;
		this.tokenError = null;
		const now = this.now();
		const config = { ...this.store.read().config, serverUrl: base, paused: false };
		const next = freshState();
		next.config = config;
		next.device = {
			...response.device,
			workspace: response.workspace ?? null,
			user: response.user ?? null,
			access: response.access ?? { active: true, until: null },
			serverTime: response.server_time ?? this.iso(now),
			pairedAt: this.iso(now),
			lastMeAt: this.iso(now),
		};
		next.poll.nextPollAt = 0;
		next.analysis.nextRunAt = 0;
		this.store.replace(next);
		return this.summary();
	}

	async disconnect() {
		this.tokenStore.clear();
		this.token = null;
		this.tokenError = null;
		const config = { ...this.store.read().config, paused: false };
		const next = freshState();
		next.config = config;
		this.store.replace(next);
		this.accessProbeAt = 0;
		return this.summary();
	}

	async refreshMe() {
		const me = await this.api().me();
		this._applyMe(me);
		return this.summary();
	}

	async checkNow() {
		const me = await this.api().me();
		this._applyMe(me);
		if (me?.access?.active === false) {
			return { ok: false, error: this.humanError(new AsqieApiError({ status: 403, code: 'access_inactive', message: 'Доступ приостановлен' })), summary: this.summary() };
		}
		const poll = await this.pollInbox();
		if (!poll?.ok) {
			return { ok: false, error: poll?.error || 'Не удалось проверить очередь команд', summary: this.summary() };
		}
		void this.flushOutbox().catch(() => {});
		this.kickDrain();
		return { ok: true, summary: this.summary() };
	}

	// ─────────────────────────── scheduler ───────────────────────────

	start() {
		if (this.heartbeatHandle) return;
		this.heartbeatHandle = setInterval(() => {
			try { this.heartbeat(); } catch (error) { this.log(`heartbeat: ${error?.message || error}`); }
		}, 1000);
		if (typeof this.heartbeatHandle.unref === 'function') this.heartbeatHandle.unref();
		setTimeout(() => { try { this.heartbeat(); } catch { /* ignore */ } }, 300);
	}

	stop() {
		if (this.heartbeatHandle) clearInterval(this.heartbeatHandle);
		this.heartbeatHandle = null;
	}

	heartbeat() {
		const s = this.store.read();
		if (!this.hasDevice() || s.config.paused) return;
		const now = this.now();
		if (s.device?.access?.active === false) {
			if (now >= this.accessProbeAt && !this.accessProbeInFlight) {
				this.accessProbeAt = now + 60000;
				this.accessProbeInFlight = this.refreshMe().catch((error) => {
					if (!this.noteAuthFailure(error)) {
						this.store.update((draft) => { draft.poll.lastError = this.humanError(error); });
					}
				}).finally(() => { this.accessProbeInFlight = null; });
			}
			return;
		}
		if (now >= (s.poll.nextPollAt ?? 0) && !this.pollInFlight) void this.pollInbox();
		if ((s.outbox || []).some((op) => !op.failed && (op.nextAttemptAt ?? 0) <= now) && !this.flushInFlight) void this.flushOutbox();
		if (Object.values(s.commands || {}).some((c) => !c.done && (c.nextAttemptAt ?? 0) <= now) && !this.drainInFlight) this.kickDrain();
		if (s.config.autoSummarize !== false && !this.analysisInFlight && (s.analysis.nextRunAt == null || now >= s.analysis.nextRunAt)) {
			void this.analyze({ manual: false });
		}
	}

	// ─────────────────────────── outbox ───────────────────────────

	_enqueueState(s, kind, payload) {
		const op = {
			id: uuid(), kind, payload, createdAt: this.iso(), attempts: 0, nextAttemptAt: 0, lastError: null, failed: false,
		};
		s.outbox.push(op);
		return op;
	}

	_rememberProposalState(s, proposal) {
		const list = Array.isArray(s.recentProposals) ? s.recentProposals : [];
		if (!list.some((item) => item.id === proposal.id)) list.push({ id: proposal.id, title: proposal.title, createdAt: this.iso() });
		s.recentProposals = list.slice(-30);
	}

	enqueueEntry(entry) { this.store.update((s) => { this._enqueueState(s, 'entry', entry); }); }
	enqueueProposal(proposal) { this.store.update((s) => { this._enqueueState(s, 'proposal', proposal); this._rememberProposalState(s, proposal); }); }
	enqueueChangeRequest(body) {
		this.store.update((s) => {
			s.changeRequests[body.id] = { ...body, version: 1, status: 'queued', received_at: null, updated_at: null, decided_at: null };
			this._enqueueState(s, 'change_request', body);
		});
	}
	enqueueChangeRevision(id, body) { this.store.update((s) => { this._enqueueState(s, 'change_revision', { id, body }); }); }
	enqueueChangeCancel(id) { this.store.update((s) => { this._enqueueState(s, 'change_cancel', { id }); }); }

	_markOpsRetry(ids, error) {
		const now = this.now();
		this.store.update((s) => {
			for (const id of ids) {
				const op = s.outbox.find((item) => item.id === id);
				if (!op) continue;
				op.attempts = (op.attempts ?? 0) + 1;
				const base = error?.status === 429 ? (error.retryAfterMs || 5000) : Math.min(60000, 1000 * 2 ** Math.min(op.attempts, 6));
				const jitter = error?.status === 429 ? 0 : Math.round(base * Math.random() * 0.15);
				op.nextAttemptAt = now + base + jitter;
				op.lastError = this.humanError(error);
			}
		});
	}

	_markOpsFailed(ids, error) {
		this.store.update((s) => {
			for (const id of ids) {
				const op = s.outbox.find((item) => item.id === id);
				if (!op) continue;
				op.failed = true;
				op.lastError = error instanceof AsqieApiError ? `${error.code}: ${error.message}` : (error?.message || String(error));
			}
		});
	}

	_removeOps(ids) {
		const set = new Set(ids);
		this.store.update((s) => { s.outbox = s.outbox.filter((op) => !set.has(op.id)); });
	}

	async _sendOne(op) {
		if (op.kind === 'proposal') {
			const res = await this.api().createProposal(op.payload);
			this._removeOps([op.id]);
			this.store.update((s) => { s.stats.proposalsSent = (s.stats.proposalsSent ?? 0) + 1; s.stats.lastSuccessAt = this.iso(); });
			return { ok: true };
		}
		if (op.kind === 'change_request') {
			const res = await this.api().createChangeRequest(op.payload);
			const cr = res?.change_request;
			if (!cr || typeof cr !== 'object') throw new AsqieApiError({ status: 200, code: 'invalid_response', message: 'Сервер не вернул change_request' });
			this.store.update((s) => { s.changeRequests[op.payload.id] = cr; s.outbox = s.outbox.filter((item) => item.id !== op.id); s.stats.lastSuccessAt = this.iso(); });
			return { ok: true };
		}
		if (op.kind === 'change_revision') {
			const { id, body } = op.payload;
			const res = await this.api().updateChangeRequest(id, body);
			const cr = res?.change_request;
			if (!cr || typeof cr !== 'object') throw new AsqieApiError({ status: 200, code: 'invalid_response', message: 'Сервер не вернул change_request' });
			this.store.update((s) => { s.changeRequests[id] = cr; s.outbox = s.outbox.filter((item) => item.id !== op.id); s.stats.lastSuccessAt = this.iso(); });
			return { ok: true };
		}
		if (op.kind === 'change_cancel') {
			const res = await this.api().cancelChangeRequest(op.payload.id);
			const cr = res?.change_request;
			this.store.update((s) => { if (cr && typeof cr === 'object') s.changeRequests[op.payload.id] = cr; s.outbox = s.outbox.filter((item) => item.id !== op.id); s.stats.lastSuccessAt = this.iso(); });
			return { ok: true };
		}
		throw new Error(`Неизвестная операция outbox: ${op.kind}`);
	}

	async _reconcileRevision(op) {
		const { id, body } = op.payload;
		try {
			const res = await this.api().getChangeRequest(id);
			const cr = res?.change_request;
			if (!cr || typeof cr !== 'object') return 'unknown';
			this.store.update((s) => { s.changeRequests[id] = cr; });
			if (Number(cr.version) === Number(body.base_version) + 1 && cr.content_hash === body.content_hash) {
				this._removeOps([op.id]);
				return 'ok';
			}
			if (Number(cr.version) === Number(body.base_version)) return 'old';
			return 'conflict';
		} catch (error) {
			if (error instanceof AsqieApiError && (error.status === 401 || error.status === 403)) this.noteAuthFailure(error);
			return 'unknown';
		}
	}

	async flushOutbox() {
		if (this.flushInFlight) return this.flushInFlight;
		const run = (async () => {
			let guard = 0;
			while (guard++ < 80) {
				const state = this.store.read();
				if (!this.hasDevice()) break;
				if (state.device?.access?.active === false) break;
				const now = this.now();
				const pending = state.outbox.filter((op) => !op.failed && (op.nextAttemptAt ?? 0) <= now);
				if (pending.length === 0) break;
				const first = pending[0];
				if (first.kind === 'entry') {
					const batch = [];
					for (const op of pending) {
						if (op.kind !== 'entry') continue;
						if (batch.length >= LIMITS.entryBatchMax) break;
						const trial = [...batch, op];
						// The count limit is not enough: 50 maximal entries can exceed the
						// 4 MiB contract body limit. Always keep at least one entry so a
						// single oversized payload is reported by the server, not looped.
						if (batch.length > 0 && byteLength({ entries: trial.map((item) => item.payload) }) > LIMITS.entryBatchBytes) break;
						batch.push(op);
					}
					try {
						const res = await this.api().postEntries(batch.map((op) => op.payload));
						if (!Array.isArray(res?.results) || res.results.length !== batch.length) {
							throw new AsqieApiError({ status: 200, code: 'invalid_response', message: 'Ответ на entries неполный' });
						}
						const acceptedIds = [];
						let remove = [];
						this.store.update((s) => {
							for (const result of res.results) {
								const source = batch[Number(result?.index)];
								if (!source) continue;
								const item = s.outbox.find((op) => op.id === source.id);
								if (!item) continue;
								if (result.status === 'accepted' || result.status === 'duplicate') {
									remove.push(item.id);
									if (result.status === 'accepted') acceptedIds.push(item.id);
								} else {
									item.failed = true;
									item.lastError = result.error?.message ? `${result.error.code ?? 'rejected'}: ${result.error.message}` : 'Сервер отклонил запись';
								}
							}
							if (remove.length) s.outbox = s.outbox.filter((op) => !remove.includes(op.id));
							s.stats.entriesAccepted = (s.stats.entriesAccepted ?? 0) + acceptedIds.length;
							s.stats.lastSuccessAt = this.iso();
						});
						continue;
					} catch (error) {
						if (this.noteAuthFailure(error)) break;
						if (error instanceof AsqieApiError && error.retryable) {
							this._markOpsRetry(batch.map((op) => op.id), error);
							break;
						}
						this._markOpsFailed(batch.map((op) => op.id), error);
						continue;
					}
				}
				try {
					await this._sendOne(first);
					continue;
				} catch (error) {
					if (this.noteAuthFailure(error)) break;
					if (first.kind === 'change_revision') {
						const reconciled = await this._reconcileRevision(first);
						if (reconciled === 'ok') continue;
						if (reconciled === 'conflict') {
							this._markOpsFailed([first.id], new Error('Версия на сервере не совпала с ожидаемой — новая редакция не применена'));
							continue;
						}
						if (error instanceof AsqieApiError && error.retryable) {
							this._markOpsRetry([first.id], error);
							break;
						}
						if (reconciled === 'old' && error instanceof AsqieApiError && error.code === 'version_conflict') {
							this._markOpsRetry([first.id], error);
							break;
						}
						this._markOpsFailed([first.id], error);
						continue;
					}
					if (error instanceof AsqieApiError && error.retryable) {
						this._markOpsRetry([first.id], error);
						break;
					}
					this._markOpsFailed([first.id], error);
					continue;
				}
			}
		})();
		this.flushInFlight = run;
		try { return await run; }
		catch (error) { this.log(`outbox: ${error?.message || error}`); }
		finally { if (this.flushInFlight === run) this.flushInFlight = null; }
	}

	// ─────────────────────────── inbox / commands ───────────────────────────

	async pollInbox() {
		if (this.pollInFlight) return this.pollInFlight;
		const run = (async () => {
			if (!this.hasDevice()) return { ok: false, skipped: 'not_paired' };
			try {
				const response = await this.api().inbox();
				if (!Array.isArray(response?.commands)) throw new AsqieApiError({ status: 200, code: 'invalid_response', message: 'Ответ inbox без списка команд' });
				const now = this.now();
				const interval = Math.min(60000, Math.max(1000, Number(this.store.read().config.pollIntervalMs) || 5000));
				let added = 0;
				this.store.update((s) => {
					s.poll.lastPollAt = this.iso(now);
					s.poll.lastError = null;
					s.poll.failures = 0;
					s.poll.backoffMs = 0;
					s.poll.nextPollAt = now + Math.round(interval * (0.9 + Math.random() * 0.2));
					if (s.device) s.device.serverTime = response.server_time ?? s.device.serverTime;
					for (const raw of response.commands) {
						if (!raw || typeof raw.id !== 'string' || raw.id === '') continue;
						if (s.commands[raw.id]) continue;
						s.commands[raw.id] = {
							id: raw.id,
							type: String(raw.type ?? ''),
							payload: isPlainObject(raw.payload) ? raw.payload : {},
							createdAt: raw.created_at ?? null,
							receivedAtLocal: this.iso(now),
							serverTimeAtReceipt: response.server_time ?? null,
							remoteStatus: null,
							startAckPending: false,
							executionStatus: 'pending',
							message: null,
							attempts: 0,
							nextAttemptAt: 0,
							lastError: null,
							done: false,
						};
						added += 1;
					}
				});
				this.kickDrain();
				return { ok: true, commands: response.commands.length, added };
			} catch (error) {
				const now = this.now();
				if (this.noteAuthFailure(error)) return { ok: false, error: this.humanError(error) };
				const failures = (this.store.read().poll.failures ?? 0) + 1;
				const delay = error instanceof AsqieApiError && error.status === 429
					? (error.retryAfterMs || 5000)
					: Math.min(60000, Math.max(1000, 1000 * 2 ** Math.min(failures, 6)));
				this.store.update((s) => {
					s.poll.failures = failures;
					s.poll.lastError = this.humanError(error);
					s.poll.nextPollAt = now + delay;
				});
				return { ok: false, error: this.humanError(error) };
			}
		})();
		this.pollInFlight = run;
		try { return await run; } finally { if (this.pollInFlight === run) this.pollInFlight = null; }
	}

	_patchCommand(id, patch) {
		this.store.update((s) => {
			const current = s.commands[id];
			if (!current) return;
			s.commands[id] = { ...current, ...patch };
		});
	}

	async _failCommandBeforeStart(id, message) {
		const body = { status: 'failed' };
		const short = truncateChars(String(message || 'Команда не может быть выполнена'), LIMITS.ackMessage);
		if (short) body.message = short;
		try {
			await this.api().ack(id, body);
			this._patchCommand(id, { remoteStatus: 'failed', executionStatus: 'failed', message: short, done: true, lastError: null });
		} catch (error) {
			if (error instanceof AsqieApiError && error.status === 409) {
				this._patchCommand(id, { executionStatus: 'failed', message: short, done: true, remoteStatus: 'failed', lastError: `${error.code}: ${error.message}` });
				return;
			}
			throw error;
		}
	}

	async _validateApprove(cmd, serverTime) {
		const p = cmd.payload || {};
		const id = p.change_request_id;
		const snapshot = this.store.read().changeRequests?.[id];
		const serverMs = Date.parse(serverTime);
		if (!snapshot) return 'Локальный снимок заявки не найден — применять нечего';
		if (Number(snapshot.version) !== Number(p.version)) return `Версия заявки не совпадает: локально ${snapshot.version}, в команде ${p.version}`;
		if (snapshot.content_hash !== p.content_hash) return 'Хеш заявки не совпадает с локальным снимком';
		const expires = p.expires_at ?? snapshot.expires_at;
		const expiresMs = Date.parse(expires);
		if (!Number.isFinite(serverMs) || !expires || !Number.isFinite(expiresMs) || expiresMs <= serverMs) return 'Срок действия одобрения истёк';
		let response;
		try { response = await this.api().getChangeRequest(id); } catch (error) {
			if (error instanceof AsqieApiError && error.status === 404) return 'Заявка не найдена на сервере';
			throw error;
		}
		const cr = response?.change_request;
		if (!cr) return 'Сервер не вернул состояние заявки';
		this.store.update((s) => { s.changeRequests[id] = cr; });
		if (cr.status !== 'approved') return `Заявка уже не ожидает применения (статус ${cr.status})`;
		if (Number(cr.version) !== Number(p.version) || cr.content_hash !== p.content_hash) return 'Версия или хеш на сервере не совпадают с командой';
		const crExpiresMs = Date.parse(cr.expires_at);
		if (!cr.expires_at || !Number.isFinite(crExpiresMs) || crExpiresMs <= serverMs) return 'Срок действия заявки истёк';
		return null;
	}

	/**
	 * Re-check an approval that was already acknowledged `started` (possibly by
	 * a previous plugin process before a restart). At this point the server may
	 * legitimately show `approved` or `applying`; expiry alone must not cancel
	 * work that was started before its deadline.
	 */
	async _checkStartedApprove(cmd) {
		const p = cmd.payload || {};
		const id = p.change_request_id;
		const snapshot = this.store.read().changeRequests?.[id];
		if (!snapshot) return { problem: 'Локальный снимок заявки не найден — применять нечего' };
		let response;
		try { response = await this.api().getChangeRequest(id); } catch (error) {
			if (error instanceof AsqieApiError && error.status === 404) return { problem: 'Заявка не найдена на сервере' };
			throw error;
		}
		const cr = response?.change_request;
		if (!cr) return { problem: 'Сервер не вернул состояние заявки' };
		this.store.update((s) => { s.changeRequests[id] = cr; });
		if (Number(cr.version) !== Number(p.version) || cr.content_hash !== p.content_hash) return { problem: 'Версия или хеш заявки на сервере не совпадают с командой' };
		if (cr.status === 'applied') return { alreadyApplied: true };
		if (!['approved', 'applying'].includes(cr.status)) return { problem: `Заявка уже не может быть применена (статус ${cr.status})` };
		if (Number(snapshot.version) !== Number(p.version) || snapshot.content_hash !== p.content_hash) return { problem: 'Версия или хеш заявки не совпадают с локальным снимком' };
		return {};
	}

	async advanceCommand(id) {
		const cmd = this.store.read().commands?.[id];
		if (!cmd || cmd.done) return false;
		if (!this.token) return false;
		if (!cmd.remoteStatus) {
			await this.api().ack(id, { status: 'received' });
			this._patchCommand(id, { remoteStatus: 'received', nextAttemptAt: 0, lastError: null });
			return true;
		}
		if (cmd.remoteStatus === 'received') {
			// The previous process may have sent `started` and lost the response (or
			// crashed before persisting it). `started` is idempotent, and the server
			// may already be `applying`; just confirm it again instead of re-running
			// validation that would now reject an already-started approval.
			if (cmd.startAckPending) {
				await this.api().ack(id, { status: 'started' });
				this._patchCommand(id, { remoteStatus: 'started', startAckPending: false, nextAttemptAt: 0, lastError: null });
				return true;
			}
			if (!KNOWN_COMMANDS.has(cmd.type)) {
				await this._failCommandBeforeStart(id, `Неизвестный тип команды: ${cmd.type}`);
				return true;
			}
			if (!cmd.payload?.local_session_id) {
				await this._failCommandBeforeStart(id, 'В команде нет чата для доставки');
				return true;
			}
			if (cmd.type === 'proposal.reply' && !(typeof cmd.payload?.text === 'string' && cmd.payload.text.trim() !== '')) {
				await this._failCommandBeforeStart(id, 'Пустой текст ответа');
				return true;
			}
			if (cmd.type === 'change.revise' && !(typeof cmd.payload?.text === 'string' && cmd.payload.text.trim() !== '')) {
				await this._failCommandBeforeStart(id, 'Пустой текст правки');
				return true;
			}
			const me = await this.api().me();
			this._applyMe(me);
			if (me?.access?.active !== true) {
				throw new AsqieApiError({ status: 403, code: 'access_inactive', message: 'Доступ приостановлен' });
			}
			if (cmd.type === 'change.approve') {
				const serverTime = me?.server_time;
				if (typeof serverTime !== 'string' || !Number.isFinite(Date.parse(serverTime))) {
					await this._failCommandBeforeStart(id, 'Сервер не вернул server_time — безопасно подтвердить срок нельзя');
					return true;
				}
				const problem = await this._validateApprove(cmd, serverTime);
				if (problem) {
					await this._failCommandBeforeStart(id, problem);
					return true;
				}
			} else if (cmd.type === 'change.reject' || cmd.type === 'change.revise') {
				// Even a rejection/revision is delivered only for the exact local
				// version this plugin prepared; a stale command must not wake the agent.
				const p = cmd.payload || {};
				const snapshot = this.store.read().changeRequests?.[p.change_request_id];
				let problem = null;
				if (!snapshot) problem = 'Локальный снимок заявки не найден';
				else if (Number(snapshot.version) !== Number(p.version)) problem = `Версия заявки не совпадает: локально ${snapshot.version}, в команде ${p.version}`;
				else if (snapshot.content_hash !== p.content_hash) problem = 'Хеш заявки не совпадает с локальным снимком';
				else if (p.expires_at) {
					const expMs = Date.parse(p.expires_at);
					const nowMs = Date.parse(me.server_time);
					if (!Number.isFinite(expMs) || !Number.isFinite(nowMs) || expMs <= nowMs) problem = 'Срок действия заявки истёк';
				}
				if (problem) {
					await this._failCommandBeforeStart(id, problem);
					return true;
				}
			}
			this._patchCommand(id, { startAckPending: true });
			await this.api().ack(id, { status: 'started' });
			this._patchCommand(id, { remoteStatus: 'started', startAckPending: false, nextAttemptAt: 0, lastError: null });
			return true;
		}
		if (cmd.remoteStatus === 'started' && cmd.executionStatus === 'waiting_revision') {
			const crId = cmd.payload?.change_request_id;
			const state = this.store.read();
			const current = state.changeRequests?.[crId];
			if (Number(current?.version) > Number(cmd.payload?.version)) {
				this._patchCommand(id, { executionStatus: 'succeeded', message: null, lastError: null, nextAttemptAt: 0 });
				return true;
			}
			const stillQueued = state.outbox.some((op) => op.kind === 'change_revision' && op.payload?.id === crId && !op.failed);
			if (!stillQueued) {
				this._patchCommand(id, { executionStatus: 'failed', message: 'Агент не опубликовал новую версию заявки', lastError: null, nextAttemptAt: 0 });
				return true;
			}
			this._patchCommand(id, { nextAttemptAt: this.now() + 3000 });
			return true;
		}
		if (cmd.remoteStatus === 'started' && (cmd.executionStatus === 'pending' || cmd.executionStatus === 'delivering')) {
			// Even a resumed `started` command must not run if the device was revoked
			// or access became inactive while DSH was closed. For an approval the live
			// CR is also re-read: only approved/applying with the same version and hash
			// may proceed. An already-applied CR is a prior completion, not a new run.
			const me = await this.api().me();
			this._applyMe(me);
			if (me?.access?.active !== true) {
				throw new AsqieApiError({ status: 403, code: 'access_inactive', message: 'Доступ приостановлен' });
			}
			if (cmd.type === 'change.approve') {
				const check = await this._checkStartedApprove(cmd);
				if (check.problem) {
					await this._failCommandBeforeStart(id, check.problem);
					return true;
				}
				if (check.alreadyApplied) {
					this._patchCommand(id, { executionStatus: 'succeeded', message: null, lastError: null, nextAttemptAt: 0 });
					return true;
				}
			}
			await this._executeCommand(cmd);
			return true;
		}
		if (cmd.remoteStatus === 'started' && (cmd.executionStatus === 'succeeded' || cmd.executionStatus === 'failed')) {
			const status = cmd.executionStatus === 'succeeded' ? 'completed' : 'failed';
			const body = { status };
			if (status === 'failed' && cmd.message) body.message = truncateChars(String(cmd.message), LIMITS.ackMessage);
			await this.api().ack(id, body);
			this._patchCommand(id, { remoteStatus: status, done: true, nextAttemptAt: 0, lastError: null });
			this.store.update((s) => { s.stats.commandsCompleted = (s.stats.commandsCompleted ?? 0) + 1; });
			return true;
		}
		this._patchCommand(id, { done: true, lastError: cmd.lastError || 'Неизвестное состояние команды' });
		return false;
	}

	async _executeCommand(cmd) {
		const snapshot = this.store.read().changeRequests?.[cmd.payload?.change_request_id];
		let text;
		if (cmd.type === 'proposal.accept') text = proposalAcceptMessage(cmd);
		else if (cmd.type === 'proposal.reply') text = proposalReplyMessage(cmd);
		else if (cmd.type === 'change.approve') text = changeApproveMessage(cmd, snapshot);
		else if (cmd.type === 'change.reject') text = changeRejectMessage(cmd, snapshot);
		else if (cmd.type === 'change.revise') text = changeReviseMessage(cmd, snapshot);
		else {
			this._patchCommand(cmd.id, { executionStatus: 'failed', message: `Неизвестный тип команды: ${cmd.type}` });
			return;
		}
		const marker = `[asqie-cmd:${cmd.id}]`;
		if (cmd.executionStatus === 'delivering') {
			// Restarted while a delivery was in flight. If the marker is already in
			// the chat's surface, the message was admitted: never send it twice.
			let alreadyDelivered = false;
			try { alreadyDelivered = await this.runtime.hasDeliveredCommand?.(cmd.payload?.local_session_id, cmd.id); } catch { /* treat as not found */ }
			if (alreadyDelivered) {
				this._patchCommand(cmd.id, { executionStatus: 'succeeded', message: null, lastError: null });
				return;
			}
		}
		let result;
		try {
			this._patchCommand(cmd.id, { executionStatus: 'delivering', lastError: null });
			result = await this.runtime.deliverCommand({ payload: cmd.payload, text: `${text}\n\n${marker}` });
		} catch (error) {
			result = { ok: false, error: error?.message || String(error) };
		}
		if (cmd.type === 'change.revise' && result?.ok) {
			const oldVersion = Number(cmd.payload?.version ?? 0);
			const crId = cmd.payload?.change_request_id;
			let updated = this.store.read().changeRequests?.[crId];
			if (!(Number(updated?.version) > oldVersion)) {
				try {
					const response = await this.api().getChangeRequest(crId);
					if (response?.change_request) {
						updated = response.change_request;
						this.store.update((s) => { s.changeRequests[crId] = updated; });
					}
				} catch { /* decide below */ }
			}
			if (!(Number(updated?.version) > oldVersion)) {
				const queued = () => this.store.read().outbox.some((op) => op.kind === 'change_revision' && op.payload?.id === crId && !op.failed);
				if (queued()) {
					// The agent called asqie_revise_change while the server was briefly
					// unreachable: the PUT is durable in the outbox. Wait for it to
					// publish rather than reporting a failure for a revision that will
					// still land moments later.
					await this.flushOutbox().catch(() => {});
					updated = this.store.read().changeRequests?.[crId];
				}
				if (!(Number(updated?.version) > oldVersion)) {
					if (queued()) {
						this._patchCommand(cmd.id, { executionStatus: 'waiting_revision', nextAttemptAt: this.now() + 3000, message: null, lastError: null });
						return;
					}
					result = { ok: false, error: 'Агент не опубликовал новую версию заявки' };
				}
			}
		}
		this._patchCommand(cmd.id, {
			executionStatus: result?.ok ? 'succeeded' : 'failed',
			message: result?.ok ? null : (result?.error || 'Не удалось доставить сообщение'),
			deliveredSessionId: result?.ok ? result.sessionId : undefined,
			lastError: null,
		});
	}

	async _handleCommandError(id, error) {
		if (this.noteAuthFailure(error)) return false;
		const cmd = this.store.read().commands?.[id];
		if (!cmd) return true;
		if (error instanceof AsqieApiError && error.status === 409) {
			this._patchCommand(id, {
				done: true,
				executionStatus: cmd.executionStatus === 'pending' ? 'failed' : cmd.executionStatus,
				message: cmd.message || error.message,
				remoteStatus: cmd.remoteStatus === 'started' ? cmd.remoteStatus : 'failed',
				lastError: `${error.code}: ${error.message}`,
			});
			return true;
		}
		if (error instanceof AsqieApiError && !error.retryable) {
			this._patchCommand(id, {
				done: true,
				executionStatus: cmd.executionStatus === 'pending' ? 'failed' : cmd.executionStatus,
				message: cmd.message || error.message,
				lastError: `${error.code}: ${error.message}`,
			});
			return true;
		}
		const attempts = (cmd.attempts ?? 0) + 1;
		const delay = error instanceof AsqieApiError && error.status === 429
			? (error.retryAfterMs || 5000)
			: Math.min(60000, 1000 * 2 ** Math.min(attempts, 6));
		this._patchCommand(id, { attempts, nextAttemptAt: this.now() + delay, lastError: this.humanError(error) });
		return false;
	}

	async drainCommands() {
		let guard = 0;
		while (guard++ < 200) {
			const s = this.store.read();
			// Manual "Check now" still works while paused; the heartbeat simply stops
			// polling for new commands and stops kicking this drain automatically.
			if (!this.token || s.device?.access?.active === false) break;
			const now = this.now();
			const cmd = Object.values(s.commands || {}).find((item) => !item.done && (item.nextAttemptAt ?? 0) <= now);
			if (!cmd) break;
			try {
				const progressed = await this.advanceCommand(cmd.id);
				if (progressed) continue;
				break;
			} catch (error) {
				const again = await this._handleCommandError(cmd.id, error);
				if (!again) break;
			}
		}
	}

	kickDrain() {
		if (this.drainInFlight) return;
		const run = this.drainCommands()
			.catch((error) => { this.log(`commands: ${error?.message || error}`); })
			.finally(() => { if (this.drainInFlight === run) this.drainInFlight = null; });
		this.drainInFlight = run;
	}

	// ─────────────────────────── proactive analysis ───────────────────────────

	async analyze({ manual = false } = {}) {
		if (this.analysisInFlight) return this.analysisInFlight;
		const run = (async () => {
			const state0 = this.store.read();
			if (!this.hasDevice()) return { ok: false, error: 'not_paired' };
			if (!manual && state0.config.paused) return { ok: false, error: 'paused' };
			const startedAt = this.now();
			const startedIso = this.iso(startedAt);
			const intervalMs = Math.min(1440, Math.max(1, Number(state0.config.analyzeEveryMinutes) || 15)) * 60000;
			const finish = (patch) => {
				this.store.update((s) => {
					s.analysis = { ...s.analysis, lastRunAt: startedIso, nextRunAt: this.now() + intervalMs, ...patch };
				});
			};
			try {
				const rows = await this.runtime.listSessions();
				const state = this.store.read();
				const lookbackMs = Math.min(168, Math.max(1, Number(state.config.initialLookbackHours) || 24)) * 3600000;
				const candidates = [];
				for (const row of Array.isArray(rows) ? rows : []) {
					if (!row || !row.sessionId || row.blank) continue;
					if (row.parentSessionId || row.origin === 'subagent' || row.origin === 'side') continue;
					if (!row.cwd) continue;
					if (charLength(String(row.sessionId)) > LIMITS.localSessionId) continue;
					const cursor = state.cursors[row.sessionId];
					const updatedAt = Number(row.updatedAt) || 0;
					const eligible = cursor
						? Boolean(cursor.pendingRunning || updatedAt > (cursor.lastCheckedAt ?? 0))
						: updatedAt >= startedAt - lookbackMs;
					if (eligible) candidates.push({ row, cursor });
				}
				candidates.sort((a, b) => (Number(b.row.updatedAt) || 0) - (Number(a.row.updatedAt) || 0));
				const limit = Math.min(20, Math.max(1, Number(state.config.maxSessionsPerAnalysis) || 8));
				const cursorUpdates = {};
				const work = [];
				for (const { row, cursor } of candidates.slice(0, limit)) {
					const sid = row.sessionId;
					const running = row.running === true;
					if (running) {
						cursorUpdates[sid] = {
							...(cursor || { lastSeq: -1, lastCheckedAt: 0 }),
							pendingRunning: true,
						};
						continue;
					}
					let surface;
					try { surface = await this.runtime.readSurface(sid); } catch (error) {
						this.log(`surface ${sid}: ${error?.message || error}`);
						continue;
					}
					const events = Array.isArray(surface?.events) ? surface.events : [];
					const maxSeq = maxSeqOf(events);
					const previousSeq = cursor ? Number(cursor.lastSeq ?? -1) : -1;
					const messages = extractMessages(events, previousSeq, 16);
					const title = typeof row.projections?.values?.title === 'string'
						? row.projections.values.title
						: (await this.runtime.readTitle?.(sid)) ?? null;
					if (messages.length === 0) {
						cursorUpdates[sid] = { lastSeq: Math.max(maxSeq, previousSeq), lastCheckedAt: startedAt, pendingRunning: false };
						continue;
					}
					const project = projectDescriptor(row.cwd);
					if (!project) continue;
					work.push({
						key: `S${work.length + 1}`,
						sessionId: sid,
						project,
						title: typeof title === 'string' && title.trim() !== '' ? title : project.project_title,
						messages,
						toSeq: Math.max(maxSeq, previousSeq),
					});
				}
				if (Object.keys(cursorUpdates).length) {
					this.store.update((s) => { s.cursors = { ...s.cursors, ...cursorUpdates }; });
				}
				if (work.length === 0) {
					finish({ lastError: null, lastSummary: { at: startedIso, entries: 0, proposals: 0, sessions: 0, empty: true } });
					return { ok: true, entries: 0, proposals: 0, sessions: 0 };
				}
				let parsed = null;
				let acceptedWork = work;
				let lastParseError = null;
				for (let attempt = 0; attempt < ANALYSIS_ATTEMPTS; attempt += 1) {
					const isRetry = attempt > 0;
					// A truncated answer often means the JSON could not fit. Retry once with
					// the four most recently active sessions and a smaller transcript, and
					// advance cursors only for the sessions that actually made it in.
					const attemptWork = isRetry ? work.slice(0, Math.min(work.length, ANALYSIS_RETRY_SESSIONS)) : work;
					const systemPrompt = isRetry
						? `${ANALYSIS_SYSTEM}\n\nПОВТОР: предыдущий ответ не принят (${lastParseError?.message || 'ошибка формата'}). Верни только один валидный JSON-объект по схеме: без markdown-ограды, без пояснений до и после, с закрывающими кавычками и скобками. Если места мало — сократи число записей и идей, но обязательно закрой JSON.`
						: ANALYSIS_SYSTEM;
					const userPrompt = buildAnalysisPrompt(attemptWork, this.store.read().recentProposals || [], isRetry ? 28000 : 46000);
					let response;
					if (typeof this.runtime.askLlmDetail === 'function') {
						response = await this.runtime.askLlmDetail({ system: systemPrompt, user: userPrompt, maxTokens: ANALYSIS_MAX_TOKENS });
					} else {
						response = { text: await this.runtime.askLlm({ system: systemPrompt, user: userPrompt, maxTokens: ANALYSIS_MAX_TOKENS }), finishKind: null };
					}
					const rawAnswer = typeof response === 'string' ? response : String(response?.text ?? '');
					const finishKind = typeof response === 'object' && response !== null ? response.finishKind ?? null : null;
					try {
						parsed = parseAnalysisAnswer(rawAnswer, { finishKind });
						acceptedWork = attemptWork;
						lastParseError = null;
						break;
					} catch (error) {
						lastParseError = error;
						// Local diagnostic only: the first ~800 characters (one line, JSON-escaped)
						// plus finish kind and length are written to plugin.log, never to the API.
						const preview = rawAnswer.replace(/\r?\n/g, '\\n').slice(0, 800);
						this.log(`analysis parse failed attempt ${attempt + 1}/${ANALYSIS_ATTEMPTS} (finish=${finishKind ?? '?'}, chars=${rawAnswer.length}): ${error?.message || error}; raw=${JSON.stringify(preview)}`);
					}
				}
				if (!parsed) throw lastParseError || new Error('Модель вернула не JSON');
				const byKey = new Map(acceptedWork.map((item) => [item.key, item]));
				const entries = [];
				const proposals = [];
				const entryKinds = new Set(['result', 'progress', 'note']);
				for (const raw of Array.isArray(parsed?.entries) ? parsed.entries : []) {
					if (!raw || typeof raw !== 'object') continue;
					const w = byKey.get(raw.session);
					if (!w) continue;
					const kind = entryKinds.has(raw.kind) ? raw.kind : 'progress';
					const title = truncateChars(String(raw.title ?? '').trim(), LIMITS.entryTitle);
					const summary = truncateChars(String(raw.summary ?? '').trim(), LIMITS.entrySummary);
					if (!title || !summary) continue;
					const tags = [...new Set((Array.isArray(raw.tags) ? raw.tags : [])
						.filter((tag) => typeof tag === 'string' && tag.trim() !== '')
						.map((tag) => truncateChars(tag.trim(), LIMITS.tag)))].slice(0, LIMITS.tags);
					try {
						entries.push(normalizeEntry({
							id: uuid(),
							project_key: w.project.project_key,
							project_title: w.project.project_title,
							project_path: w.project.project_path,
							local_session_id: w.sessionId,
							occurred_at: startedIso,
							kind, title, summary,
							...(tags.length ? { tags } : {}),
						}));
					} catch (error) { this.log(`analysis entry skipped: ${error.message}`); }
				}
				const configuredMaxProposals = Number(state.config.maxProposalsPerAnalysis);
				const maxProposals = Number.isFinite(configuredMaxProposals) ? Math.min(5, Math.max(0, configuredMaxProposals)) : 3;
				const existingTitles = new Set((this.store.read().recentProposals || []).map((item) => String(item.title ?? '').trim().toLowerCase()));
				for (const raw of Array.isArray(parsed?.proposals) ? parsed.proposals : []) {
					if (proposals.length >= maxProposals) break;
					if (!raw || typeof raw !== 'object') continue;
					const w = byKey.get(raw.session);
					if (!w) continue;
					const title = truncateChars(String(raw.title ?? '').trim(), LIMITS.proposalTitle);
					const summary = truncateChars(String(raw.summary ?? '').trim(), LIMITS.proposalSummary);
					if (!title || !summary) continue;
					if (existingTitles.has(title.toLowerCase())) continue;
					const whyNow = typeof raw.why_now === 'string' && raw.why_now.trim() !== '' ? truncateChars(raw.why_now.trim(), LIMITS.proposalWhyNow) : undefined;
					const suggested = typeof raw.suggested_action === 'string' && raw.suggested_action.trim() !== '' ? truncateChars(raw.suggested_action.trim(), LIMITS.proposalSuggestedAction) : undefined;
					try {
						const proposal = normalizeProposal({
							id: uuid(),
							project_key: w.project.project_key,
							project_title: w.project.project_title,
							project_path: w.project.project_path,
							local_session_id: w.sessionId,
							title, summary, ...(whyNow ? { why_now: whyNow } : {}), ...(suggested ? { suggested_action: suggested } : {}),
							created_at: startedIso,
						});
						proposals.push(proposal);
						existingTitles.add(title.toLowerCase());
					} catch (error) { this.log(`analysis proposal skipped: ${error.message}`); }
				}
				this.store.update((s) => {
					for (const w of acceptedWork) s.cursors[w.sessionId] = { lastSeq: w.toSeq, lastCheckedAt: startedAt, pendingRunning: false };
					for (const w of acceptedWork) {
						s.projects[w.project.project_key] = { ...w.project, updatedAt: startedIso };
						if (!s.sessions || typeof s.sessions !== 'object') s.sessions = {};
						s.sessions[w.sessionId] = { project_key: w.project.project_key, project_title: w.project.project_title, project_path: w.project.project_path, title: w.title, updatedAt: startedIso };
					}
					for (const entry of entries) this._enqueueState(s, 'entry', entry);
					for (const proposal of proposals) { this._enqueueState(s, 'proposal', proposal); this._rememberProposalState(s, proposal); }
				});
				finish({ lastError: null, lastSummary: { at: startedIso, entries: entries.length, proposals: proposals.length, sessions: acceptedWork.length } });
				if (entries.length || proposals.length) await this.flushOutbox().catch(() => {});
				return { ok: true, entries: entries.length, proposals: proposals.length, sessions: acceptedWork.length };
			} catch (error) {
				const message = this.humanError(error);
				finish({ lastError: message, lastSummary: null });
				return { ok: false, error: message };
			}
		})();
		this.analysisInFlight = run;
		try { return await run; } finally { if (this.analysisInFlight === run) this.analysisInFlight = null; }
	}

	async analyzeNow() {
		const result = await this.analyze({ manual: true });
		return { ...result, summary: this.summary() };
	}
}

export { KNOWN_COMMANDS };
