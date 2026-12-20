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
	MIN_LIVE_APPROVAL_MINUTES, MAX_LIVE_APPROVAL_MINUTES, DEFAULT_LIVE_APPROVAL_MINUTES,
} from './contract.js';
import { normalizeEntry, normalizeProposal } from './payloads.js';
import { projectDescriptor, projectKeyForLabel } from './projects.js';
import { buildLiveApprovalPayload } from './live-approvals.js';
import {
	normalizeUserQuestions, hasQuestionIntent, questionsFingerprint,
	validateUserQuestionAnswers, buildUserQuestionPayload,
} from './user-questions.js';
import { freshState } from './store.js';
import {
	ANALYSIS_SYSTEM, buildAnalysisPrompt, parseAnalysisAnswer, extractMessages, maxSeqOf,
} from './activity.js';
import {
	proposalAcceptMessage, proposalReplyMessage, changeApproveMessage, changeRejectMessage, changeReviseMessage,
} from './messages.js';
import { RemoteChats, CHAT_COMMANDS } from './remote-chats.js';

const KNOWN_COMMANDS = new Set(['proposal.accept', 'proposal.reply', 'change.approve', 'change.reject', 'change.revise', 'live_approval.approve', 'live_approval.reject', 'user_question.answer']);
const LIVE_APPROVAL_COMMANDS = new Set(['live_approval.approve', 'live_approval.reject']);
const USER_QUESTION_COMMANDS = new Set(['user_question.answer']);
const PRIORITY_COMMANDS = new Set([...LIVE_APPROVAL_COMMANDS, ...USER_QUESTION_COMMANDS]);
const LIVE_SNAPSHOT_TTL_MS = 5 * 60_000;
const LIVE_SNAPSHOT_MAX = 128;
const LIVE_UNSUPPORTED_COOLDOWN_MS = 5 * 60_000;
const LIVE_ACK_MESSAGE = {
	extra: 'Вызов уже не ждёт подтверждения в DSH',
	expired: 'Срок подтверждения истёк',
	mismatch: 'Подтверждение не совпадает с ожидающим вызовом',
	missing: 'Подтверждение не найдено',
	server: 'Сервер не подтвердил состояние ожидания',
	access: 'Нет активного доступа к Asqie',
};
const USER_QUESTION_ACK_MESSAGE = {
	extra: 'Вопрос уже не ждёт ответа в DSH',
	expired: 'Срок ожидания ответа истёк',
	mismatch: 'Ответ не совпадает с ожидающим вопросом',
	missing: 'Вопрос не найден',
	server: 'Сервер не подтвердил состояние вопроса',
};
/** Output allowance for the background JSON answer (includes any model reasoning tokens). */
const ANALYSIS_MAX_TOKENS = 4096;
const ANALYSIS_ATTEMPTS = 2;
const ANALYSIS_RETRY_SESSIONS = 4;

/** Sanitize the user-configured remote launch profiles (no secrets, small strings). */
function cleanRemoteProfiles(input) {
	if (!Array.isArray(input)) return [];
	const out = [];
	const seen = new Set();
	for (const raw of input.slice(0, 30)) {
		if (!isPlainObject(raw)) continue;
		const id = typeof raw.id === 'string' ? raw.id.trim().slice(0, 64) : '';
		if (!id || seen.has(id)) continue;
		seen.add(id);
		const optionsIn = isPlainObject(raw.options) ? raw.options : {};
		const options = {};
		if (typeof optionsIn.agent_preset === 'string' && optionsIn.agent_preset !== '') options.agent_preset = optionsIn.agent_preset.slice(0, 120);
		if (typeof optionsIn.access_mode === 'string' && optionsIn.access_mode !== '') options.access_mode = optionsIn.access_mode.slice(0, 120);
		const model = optionsIn.model;
		if (isPlainObject(model) && typeof model.provider === 'string' && typeof model.model === 'string' && model.provider !== '' && model.model !== '') {
			options.model = { provider: model.provider.slice(0, 120), model: model.model.slice(0, 200) };
			if (typeof model.reasoning_effort === 'string' && model.reasoning_effort !== '') options.model.reasoning_effort = model.reasoning_effort.slice(0, 60);
		}
		out.push({
			id,
			title: typeof raw.title === 'string' && raw.title.trim() !== '' ? raw.title.trim().slice(0, 120) : id,
			tier: typeof raw.tier === 'string' && raw.tier !== '' ? raw.tier.slice(0, 32) : 'standard',
			options,
		});
	}
	return out;
}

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
		// Live tool approvals are deliberately memory-only for their mutable part
		// (arguments, preview, waiting resolvers). state.livePending keeps only ids.
		this.liveSnapshots = new Map();
		this.liveWaitings = new Map();
		this.liveDrainInFlight = null;
		this.liveCleanupInFlight = null;
		this.liveCleanupAt = 0;
		this.liveCancelling = new Set();
		this.liveUnsupportedUntil = 0;
		this.liveSnapshotSeq = 0;
		this.serverOffsetMs = null;
		// Free-text user questions are also memory-only while waiting. The
		// incoming answer payload is cached by command id so state.commands does
		// not need to persist answer text after the inbox poll.
		this.userQuestionWaitings = new Map();
		this.userQuestionCommandAnswers = new Map();
		this.userQuestionCancelling = new Set();
		this.userQuestionCleanupInFlight = null;
		this.userQuestionCleanupAt = 0;
		this.userQuestionsUnsupportedUntil = 0;
		this.remote = new RemoteChats({ service: this });
	}

	now() { return this.clock(); }
	iso(ms = this.now()) { return new Date(ms).toISOString(); }

	/** Remember the device clock offset from any fresh server_time we saw. */
	_noteServerTime(value) {
		const ms = Date.parse(value);
		if (Number.isFinite(ms)) this.serverOffsetMs = ms - this.now();
	}

	estimatedServerNow() {
		return this.now() + (Number.isFinite(this.serverOffsetMs) ? this.serverOffsetMs : 0);
	}

	api() {
		return new AsqieApiClient({
			baseUrl: normalizeBaseUrl(this.store.read().config.serverUrl || DEFAULT_SERVER_URL),
			token: this.token,
			fetchImpl: this.fetchImpl,
			pluginVersion: this.version,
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
		this._noteServerTime(resp.server_time);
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
				liveApprovals: s.config.liveApprovals !== false,
				liveApprovalTtlMinutes: this._liveTtlMinutes(),
				userQuestions: s.config.userQuestions !== false,
				remoteChatsEnabled: s.config.remoteChatsEnabled === true,
				remoteChatsMaxParallel: s.config.remoteChatsMaxParallel ?? 4,
				remoteChatTimeoutMinutes: s.config.remoteChatTimeoutMinutes ?? 240,
				remoteChatSyncSeconds: s.config.remoteChatSyncSeconds ?? 45,
				remoteChatProjects: Array.isArray(s.config.remoteChatProjects) ? s.config.remoteChatProjects : [],
				remoteChatDeniedProjects: Array.isArray(s.config.remoteChatDeniedProjects) ? s.config.remoteChatDeniedProjects : [],
				remoteChatProfiles: Array.isArray(s.config.remoteChatProfiles) ? s.config.remoteChatProfiles : [],
				remoteChatDefaultProfileId: s.config.remoteChatDefaultProfileId ?? 'default',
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
			liveApprovals: {
				enabled: s.config.liveApprovals !== false,
				ttlMinutes: this._liveTtlMinutes(),
				available: this.liveReady(),
				waiting: this.liveWaitings.size,
				pending: Array.isArray(s.livePending) ? s.livePending.length : 0,
				serverUnsupported: this.now() < this.liveUnsupportedUntil,
			},
			userQuestions: {
				enabled: s.config.userQuestions !== false,
				available: this.userQuestionsReady(),
				waiting: this.userQuestionWaitings.size,
				pending: Array.isArray(s.userQuestionsPending) ? s.userQuestionsPending.length : 0,
				serverUnsupported: this.now() < this.userQuestionsUnsupportedUntil,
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
			remoteChats: this.remote.summary(),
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
			if (typeof patch.liveApprovals === 'boolean') s.config.liveApprovals = patch.liveApprovals;
			if (patch.liveApprovalTtlMinutes !== undefined) {
				const n = Number(patch.liveApprovalTtlMinutes);
				s.config.liveApprovalTtlMinutes = Math.min(MAX_LIVE_APPROVAL_MINUTES, Math.max(MIN_LIVE_APPROVAL_MINUTES, Number.isFinite(n) ? Math.round(n) : DEFAULT_LIVE_APPROVAL_MINUTES));
			}
			if (typeof patch.userQuestions === 'boolean') s.config.userQuestions = patch.userQuestions;
			if (typeof patch.remoteChatsEnabled === 'boolean') s.config.remoteChatsEnabled = patch.remoteChatsEnabled;
			if (patch.remoteChatsMaxParallel !== undefined) {
				const n = Number(patch.remoteChatsMaxParallel);
				s.config.remoteChatsMaxParallel = Math.min(8, Math.max(1, Number.isFinite(n) ? Math.round(n) : 4));
			}
			if (patch.remoteChatTimeoutMinutes !== undefined) {
				const n = Number(patch.remoteChatTimeoutMinutes);
				s.config.remoteChatTimeoutMinutes = Math.min(1440, Math.max(1, Number.isFinite(n) ? Math.round(n) : 240));
			}
			if (patch.remoteChatSyncSeconds !== undefined) {
				const n = Number(patch.remoteChatSyncSeconds);
				s.config.remoteChatSyncSeconds = Math.min(600, Math.max(10, Number.isFinite(n) ? Math.round(n) : 45));
			}
			if (Array.isArray(patch.remoteChatProjects)) {
				s.config.remoteChatProjects = [...new Set(patch.remoteChatProjects.filter((key) => typeof key === 'string' && key !== '').map((key) => key.slice(0, 128)))].slice(0, 200);
			}
			if (Array.isArray(patch.remoteChatDeniedProjects)) {
				s.config.remoteChatDeniedProjects = [...new Set(patch.remoteChatDeniedProjects.filter((key) => typeof key === 'string' && key !== '').map((key) => key.slice(0, 128)))].slice(0, 200);
			}
			if (Array.isArray(patch.remoteChatProfiles)) {
				const cleaned = cleanRemoteProfiles(patch.remoteChatProfiles);
				if (cleaned.length > 0) s.config.remoteChatProfiles = cleaned;
			}
			if (typeof patch.remoteChatDefaultProfileId === 'string' && patch.remoteChatDefaultProfileId !== '') {
				s.config.remoteChatDefaultProfileId = patch.remoteChatDefaultProfileId.slice(0, 64);
			}
		});
		const remoteKeys = ['remoteChatsEnabled', 'remoteChatsMaxParallel', 'remoteChatTimeoutMinutes', 'remoteChatSyncSeconds', 'remoteChatProjects', 'remoteChatDeniedProjects', 'remoteChatProfiles', 'remoteChatDefaultProfileId'];
		const remoteTouched = remoteKeys.some((key) => Object.hasOwn(patch, key));
		if (remoteTouched) {
			if (patch.remoteChatsEnabled === false) this.remote.dirty.clear();
			this.remote.nextCapabilitiesAt = 0;
			this.remote.nextCatalogAt = 0;
			this.remote.capabilityCooldownUntil = 0;
			this.remote.kickCapabilities();
		}
		if (patch.liveApprovals === false || patch.paused === true) this._dropAllLiveRemote('settings');
		if (patch.userQuestions === false || patch.paused === true) this._dropAllUserQuestionRemote('settings');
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
		const client = new AsqieApiClient({ baseUrl: base, token: null, fetchImpl: this.fetchImpl, pluginVersion: this.version });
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
		this._noteServerTime(response.server_time);
		this._resetLiveRuntime('paired');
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
		this.remote.resetForAccountChange();
		return this.summary();
	}

	async disconnect() {
		// Best-effort cancel while the old token is still available, then settle
		// every local waiter without a grant.
		this._settleAllLiveWaitings('disconnect');
		for (const entry of [...(this.store.read().livePending || [])]) {
			if (entry?.id) void this._cancelRemoteRecord(entry.id);
		}
		this._settleAllUserQuestionWaitings('disconnect');
		for (const entry of [...(this.store.read().userQuestionsPending || [])]) {
			if (entry?.id) void this._cancelUserQuestionRecord(entry.id);
		}
		this._resetLiveRuntime('disconnect');
		this.userQuestionCommandAnswers.clear();
		this.serverOffsetMs = null;
		this.tokenStore.clear();
		this.token = null;
		this.tokenError = null;
		const config = { ...this.store.read().config, paused: false };
		const next = freshState();
		next.config = config;
		this.store.replace(next);
		this.accessProbeAt = 0;
		this.remote.resetForAccountChange();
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
		this.kickLiveDrain();
		return { ok: true, summary: this.summary() };
	}

	// ─────────────────────────── scheduler ───────────────────────────

	start() {
		if (this.heartbeatHandle) return;
		// After an unclean shutdown the remote records from the previous process
		// are still pending and have no in-memory waiter. Cancel them.
		if (this.hasDevice()) {
			void this.cleanupStaleLiveApprovals().catch(() => {});
			void this.cleanupStaleUserQuestions().catch(() => {});
		}
		this.remote.start();
		this.kickLiveDrain();
		this.heartbeatHandle = setInterval(() => {
			try { this.heartbeat(); } catch (error) { this.log(`heartbeat: ${error?.message || error}`); }
		}, 1000);
		if (typeof this.heartbeatHandle.unref === 'function') this.heartbeatHandle.unref();
		setTimeout(() => { try { this.heartbeat(); } catch { /* ignore */ } }, 300);
	}

	stop() {
		if (this.heartbeatHandle) clearInterval(this.heartbeatHandle);
		this.heartbeatHandle = null;
		// Best-effort cancel; local waiters fail closed with `cancelled`.
		this._settleAllLiveWaitings('stop');
		this._settleAllUserQuestionWaitings('stop');
		this.liveSnapshots.clear();
		this.userQuestionCommandAnswers.clear();
		this.remote.stop();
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
		if (Object.values(s.commands || {}).some((c) => !c.done && PRIORITY_COMMANDS.has(c.type) && (c.nextAttemptAt ?? 0) <= now) && !this.liveDrainInFlight) this.kickLiveDrain();
		if (now >= this.liveCleanupAt && (s.livePending || []).some((entry) => entry && !this.liveWaitings.has(entry.id)) && !this.liveCleanupInFlight) {
			this.liveCleanupAt = now + 30_000;
			void this.cleanupStaleLiveApprovals().catch(() => {});
		}
		if (now >= this.userQuestionCleanupAt && (s.userQuestionsPending || []).some((entry) => entry && !this.userQuestionWaitings.has(entry.id)) && !this.userQuestionCleanupInFlight) {
			this.userQuestionCleanupAt = now + 30_000;
			void this.cleanupStaleUserQuestions().catch(() => {});
		}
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
				this._noteServerTime(response.server_time);
				const now = this.now();
				const interval = Math.min(60000, Math.max(1000, Number(this.store.read().config.pollIntervalMs) || 5000));
				let added = 0;
				const cachedAnswers = [];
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
						let payload = isPlainObject(raw.payload) ? raw.payload : {};
						if (String(raw.type ?? '') === 'user_question.answer' && isPlainObject(payload)) {
							if (Array.isArray(payload.answers)) {
								// Answer text is held in memory only; the durable command
								// record keeps just the binding metadata and version/hash.
								cachedAnswers.push([raw.id, structuredClone(payload.answers)]);
								payload = { ...payload };
								delete payload.answers;
							}
						}
						s.commands[raw.id] = {
							id: raw.id,
							type: String(raw.type ?? ''),
							payload,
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
				for (const [commandId, answers] of cachedAnswers) this.userQuestionCommandAnswers.set(commandId, answers);
				this.kickDrain();
				this.kickLiveDrain();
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
			let next = { ...current, ...patch };
			if (next.type === 'user_question.answer' && next.done && isPlainObject(next.payload)
				&& Object.hasOwn(next.payload, 'answers')) {
				// Do not keep free-text answers in state.json after the command is
				// finished; the in-memory answer cache is no longer needed then.
				const payload = { ...next.payload };
				delete payload.answers;
				next = { ...next, payload };
			}
			s.commands[id] = next;
		});
		if (patch.done === true) this.userQuestionCommandAnswers.delete(id);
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
		if (LIVE_APPROVAL_COMMANDS.has(cmd.type)) return this.advanceLiveCommand(id);
		if (USER_QUESTION_COMMANDS.has(cmd.type)) return this.advanceUserQuestionCommand(id);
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
			const cmd = Object.values(s.commands || {}).find((item) => !item.done && !PRIORITY_COMMANDS.has(item.type) && !CHAT_COMMANDS.has(item.type) && (item.nextAttemptAt ?? 0) <= now);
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

	// ─────────────────────── live tool approvals ───────────────────────

	_liveTtlMinutes() {
		const n = Number(this.store.read().config.liveApprovalTtlMinutes);
		const value = Number.isFinite(n) ? Math.round(n) : DEFAULT_LIVE_APPROVAL_MINUTES;
		return Math.min(MAX_LIVE_APPROVAL_MINUTES, Math.max(MIN_LIVE_APPROVAL_MINUTES, value));
	}

	/** Paired, active, unpaused and with a usable token (settings aside). */
	_channelReady() {
		const s = this.store.read();
		if (!this.hasDevice() || !this.token) return false;
		if (s.config.paused) return false;
		if (s.device?.access?.active === false) return false;
		return true;
	}

	/** Configured, paired, active, unpaused and with a usable token. */
	liveReady() {
		if (this.store.read().config.liveApprovals === false) return false;
		return this._channelReady();
	}

	userQuestionsReady() {
		if (this.store.read().config.userQuestions === false) return false;
		return this._channelReady();
	}

	_liveServerUnsupported() {
		return this.now() < this.liveUnsupportedUntil;
	}

	_userQuestionsServerUnsupported() {
		return this.now() < this.userQuestionsUnsupportedUntil;
	}

	_agentIdFrom(agent) {
		if (!agent) return '';
		const value = agent.id ?? agent.session?.id ?? agent.session?.header?.id;
		return typeof value === 'string' ? value : String(value ?? '');
	}

	_resetLiveRuntime(reason = 'reset') {
		this._settleAllLiveWaitings(reason);
		this._settleAllUserQuestionWaitings(reason);
		this.liveSnapshots.clear();
		this.liveUnsupportedUntil = 0;
		this.userQuestionsUnsupportedUntil = 0;
	}

	_settleAllLiveWaitings(reason) {
		for (const waiting of [...this.liveWaitings.values()]) {
			this._settleWaiting(waiting, 'cancelled', reason);
		}
	}

	/** Stop waiting for the remote channel but keep a still-pending local card. */
	_dropAllLiveRemote(reason) {
		for (const waiting of [...this.liveWaitings.values()]) {
			if (waiting.settled) continue;
			waiting.remoteState = 'dropped';
			if (waiting.remoteKnown) void this._cancelRemoteRecord(waiting.id);
			if (waiting.localUnavailable) this._settleWaiting(waiting, 'unavailable', reason);
		}
	}

	/**
	 * Snapshot a `tools/pre-execute` call. This listener never decides anything
	 * and never mutates `exec`: the actual call keeps its real arguments.
	 */
	captureToolExecution(exec, cwdOverride) {
		try {
			if (!exec || typeof exec !== 'object') return;
			if (this.store.read().config.liveApprovals === false && this.store.read().config.userQuestions === false) return;
			const sessionId = this._agentIdFrom(exec.agent);
			const callId = typeof exec.callId === 'string' ? exec.callId : '';
			const toolName = typeof exec.name === 'string' ? exec.name : '';
			if (!sessionId || !callId || !toolName) return;
			if (exec.arguments === undefined) return;
			let args;
			try { args = structuredClone(exec.arguments); }
			catch { try { args = JSON.parse(JSON.stringify(exec.arguments)); } catch { return; } }
			let cwd = '';
			if (typeof cwdOverride === 'string' && cwdOverride !== '') cwd = cwdOverride;
			if (!cwd && typeof exec.host?.cwd === 'string') cwd = exec.host.cwd;
			if (!cwd && typeof exec.agent?.session?.header?.cwd === 'string') cwd = exec.agent.session.header.cwd;
			if (!cwd && typeof exec.agent?.session?.cwd === 'string') cwd = exec.agent.session.cwd;
			let presentTitle = '';
			try {
				const view = typeof exec.definition?.presentCall === 'function' ? exec.definition.presentCall(exec.arguments) : null;
				if (view && typeof view.title === 'string') presentTitle = truncateChars(view.title, 600);
			} catch { /* presentation is optional */ }
			const snap = {
				sessionId, callId, toolName, args, cwd: String(cwd || ''), presentTitle,
				capturedAt: this.now(), seq: ++this.liveSnapshotSeq,
			};
			const key = `${sessionId}\u0000${callId}`;
			this.liveSnapshots.delete(key);
			this.liveSnapshots.set(key, snap);
			this._pruneLiveSnapshots();
		} catch { /* snapshots are best-effort and never block the call */ }
	}

	forgetToolExecution(exec) {
		try {
			const sessionId = this._agentIdFrom(exec?.agent);
			const callId = typeof exec?.callId === 'string' ? exec.callId : '';
			if (sessionId && callId) this.liveSnapshots.delete(`${sessionId}\u0000${callId}`);
		} catch { /* ignore */ }
	}

	_pruneLiveSnapshots() {
		const now = this.now();
		for (const [key, snap] of this.liveSnapshots) {
			if (now - snap.capturedAt > LIVE_SNAPSHOT_TTL_MS) this.liveSnapshots.delete(key);
		}
		while (this.liveSnapshots.size > LIVE_SNAPSHOT_MAX) {
			const first = this.liveSnapshots.keys().next().value;
			if (first === undefined) break;
			this.liveSnapshots.delete(first);
		}
	}

	/**
	 * Cordis `approval/request` listener body. Calls the local chain immediately
	 * and only then starts the remote card, so a slow network never delays the
	 * DSH card. Without a matching snapshot (or when disabled) it is a plain
	 * pass-through to `next()`.
	 */
	handleApprovalRequest(req, next) {
		if (typeof next !== 'function') return Promise.resolve('unavailable');
		let snapshot = null;
		try {
			if (req && req.signal?.aborted !== true && req.callId && this.liveReady() && !this._liveServerUnsupported()) {
				const agentId = this._agentIdFrom(req.agent);
				const key = `${agentId}\u0000${req.callId}`;
				const candidate = this.liveSnapshots.get(key);
				if (candidate && candidate.toolName === req.toolName) {
					snapshot = candidate;
					this.liveSnapshots.delete(key);
				}
			}
		} catch { snapshot = null; }
		if (!snapshot) return next();
		// Like user-questions: give the local Web approval card a derived signal
		// that we can abort after a phone decision. The real tool/turn signal is
		// never aborted; Cordis restores the original request.signal after the
		// synchronous next() dispatch, once all local listeners have captured it.
		const originalSignal = req?.signal ?? null;
		let localAbort = null;
		let swappedSignal = false;
		if (!originalSignal?.aborted) {
			try {
				localAbort = new AbortController();
				const local = localAbort;
				if (originalSignal) {
					originalSignal.addEventListener('abort', () => {
						try { local.abort(originalSignal.reason); } catch { /* ignore */ }
					}, { once: true });
				}
				req.signal = localAbort.signal;
				swappedSignal = true;
			}
			catch { localAbort = null; }
		}
		let localPromise;
		try { localPromise = Promise.resolve(next()); }
		catch (error) {
			if (swappedSignal) { try { req.signal = originalSignal; } catch { /* ignore */ } }
			throw error;
		}
		finally {
			if (swappedSignal) { try { req.signal = originalSignal; } catch { /* ignore */ } }
		}
		return this._startLiveWaiting(req, snapshot, localPromise, localAbort);
	}

	_startLiveWaiting(req, snapshot, localPromise, localAbort = null) {
		let resolveOutcome;
		const promise = new Promise((resolve) => { resolveOutcome = resolve; });
		const waiting = {
			id: uuid(),
			sessionId: snapshot.sessionId,
			callId: snapshot.callId,
			toolNameRaw: snapshot.toolName,
			toolNameCard: truncateChars(snapshot.toolName, LIMITS.liveToolName),
			cwd: snapshot.cwd,
			snapshot,
			displayReason: req?.displayReason,
			reason: req?.reason,
			resolver: resolveOutcome,
			settled: false,
			outcome: null,
			settledBy: null,
			localUnavailable: false,
			remoteState: 'none',
			remoteKnown: false,
			version: 1,
			contentHash: null,
			projectKey: null,
			title: null,
			expiresAtIso: null,
			expiresAtMs: null,
			createdAt: this.now(),
			signal: req?.signal ?? null,
			abortHandler: null,
			localAbort: localAbort ?? null,
			timer: null,
		};
		this.liveWaitings.set(waiting.id, waiting);
		const onLocal = (outcome) => this._onLocalOutcome(waiting, outcome);
		Promise.resolve(localPromise).then(onLocal, () => this._onLocalOutcome(waiting, 'unavailable'));
		if (waiting.signal) {
			waiting.abortHandler = () => { this._settleWaiting(waiting, 'cancelled', 'abort'); };
			if (waiting.signal.aborted) {
				this._settleWaiting(waiting, 'cancelled', 'abort');
				return promise;
			}
			try { waiting.signal.addEventListener('abort', waiting.abortHandler, { once: true }); } catch { /* ignore */ }
		}
		// Let the local answerer start before any preview/network work.
		Promise.resolve().then(() => this._createLiveWaiting(waiting)).catch((error) => {
			this.log(`live_approval create failed id=${waiting.id} code=local_error status=${error?.status ?? 0}`);
			this._onLiveCreateFailure(waiting, error);
		});
		return promise;
	}

	_onLocalOutcome(waiting, outcome) {
		if (!waiting || waiting.settled) return;
		if (outcome === 'allowed-once' || outcome === 'rejected' || outcome === 'cancelled') {
			this._settleWaiting(waiting, outcome, 'local');
			return;
		}
		// `unavailable` is not a refusal: while the remote card is pending, keep
		// waiting for the phone decision.
		waiting.localUnavailable = true;
		if (waiting.remoteState === 'failed' || waiting.remoteState === 'unsupported'
			|| waiting.remoteState === 'dropped' || waiting.remoteState === 'terminal') {
			this._settleWaiting(waiting, 'unavailable', 'local_unavailable');
		}
	}

	_onLiveCreateFailure(waiting, error) {
		if (!waiting || waiting.settled) return;
		if (error instanceof AsqieApiError) {
			if (error.status === 404 || error.status === 405) {
				this.liveUnsupportedUntil = this.now() + LIVE_UNSUPPORTED_COOLDOWN_MS;
				waiting.remoteState = 'unsupported';
				this.log(`live_approval create unsupported id=${waiting.id} status=${error.status}`);
			} else {
				this.noteAuthFailure(error);
				waiting.remoteState = 'failed';
				this.log(`live_approval create failed id=${waiting.id} status=${error.status} code=${error.code}`);
				if (error.status === 0 || error.status >= 500 || error.code === 'invalid_response') void this._cancelRemoteRecord(waiting.id);
			}
		} else {
			waiting.remoteState = 'failed';
			this.log(`live_approval create failed id=${waiting.id} code=local_error status=0`);
		}
		waiting.snapshot = null;
		if (waiting.localUnavailable) this._settleWaiting(waiting, 'unavailable', 'remote_failed');
	}

	async _createLiveWaiting(waiting) {
		if (!waiting || waiting.settled || waiting.remoteState === 'dropped') return;
		waiting.remoteState = 'creating';
		if (!this.liveReady()) {
			waiting.remoteState = 'failed';
			if (waiting.localUnavailable) this._settleWaiting(waiting, 'unavailable', 'disabled');
			return;
		}
		const snapshot = waiting.snapshot;
		if (!snapshot) {
			waiting.remoteState = 'failed';
			if (waiting.localUnavailable) this._settleWaiting(waiting, 'unavailable', 'no_snapshot');
			return;
		}
		let sessionTitle = null;
		try {
			const title = await this.runtime.readTitle?.(waiting.sessionId);
			if (typeof title === 'string' && title.trim() !== '') sessionTitle = title;
		} catch { /* optional */ }
		if (waiting.settled || waiting.remoteState === 'dropped') return;
		const project = projectDescriptor(waiting.cwd) ?? {
			project_key: projectKeyForLabel(waiting.sessionId || 'dsh'),
			project_title: 'DSH',
		};
		const ttl = this._liveTtlMinutes();
		const expiresMs = Math.max(this.estimatedServerNow() + 1000, this.estimatedServerNow() + ttl * 60_000 - 1500);
		const expiresAt = new Date(expiresMs).toISOString();
		let body;
		try {
			body = buildLiveApprovalPayload({
				id: waiting.id, snapshot, displayReason: waiting.displayReason, reason: waiting.reason,
				sessionTitle, project, expiresAt,
			});
		} catch (error) {
			waiting.remoteState = 'failed';
			waiting.snapshot = null;
			this.log(`live_approval build failed id=${waiting.id} code=invalid_preview`);
			if (waiting.localUnavailable) this._settleWaiting(waiting, 'unavailable', 'build_failed');
			return;
		}
		waiting.snapshot = null;
		waiting.contentHash = body.content_hash;
		waiting.toolNameCard = body.tool_name;
		waiting.projectKey = body.project_key;
		waiting.title = body.title;
		waiting.version = 1;
		let response;
		try {
			response = await this.api().createLiveApproval(body);
		} catch (error) {
			// The setting may be 60 minutes: a clock-skewed expires_at can hit the
			// server's own cap. Retry the same id once without expires_at; the
			// server then assigns its default 15 minutes and returns the truth.
			if (error instanceof AsqieApiError && error.status === 422 && error.fields?.expires_at) {
				const retry = { ...body };
				delete retry.expires_at;
				try { response = await this.api().createLiveApproval(retry); }
				catch (retryError) { this._onLiveCreateFailure(waiting, retryError); return; }
			} else {
				this._onLiveCreateFailure(waiting, error);
				return;
			}
		}
		const la = response?.live_approval;
		if (waiting.settled || waiting.remoteState === 'dropped') {
			if (isPlainObject(la) && la.status === 'pending') void this._cancelRemoteRecord(waiting.id);
			return;
		}
		if (!isPlainObject(la) || la.id !== waiting.id) {
			this._onLiveCreateFailure(waiting, new AsqieApiError({ status: 200, code: 'invalid_response', message: 'Сервер не вернул live_approval' }));
			return;
		}
		const serverExpiresMs = Date.parse(la.expires_at);
		if (!Number.isFinite(serverExpiresMs) || Number(la.version) !== 1
			|| (typeof la.content_hash === 'string' && la.content_hash !== body.content_hash)) {
			this.log(`live_approval create invalid id=${waiting.id} code=invalid_response`);
			waiting.remoteState = 'failed';
			if (la.status === 'pending') void this._cancelRemoteRecord(waiting.id);
			if (waiting.localUnavailable) this._settleWaiting(waiting, 'unavailable', 'invalid_response');
			return;
		}
		if (la.status !== 'pending') {
			waiting.remoteState = 'failed';
			this.log(`live_approval create not_pending id=${waiting.id} status=${la.status}`);
			if (waiting.localUnavailable) this._settleWaiting(waiting, 'unavailable', 'not_pending');
			return;
		}
		waiting.remoteKnown = true;
		waiting.remoteState = 'pending';
		waiting.version = Number(la.version);
		waiting.expiresAtIso = la.expires_at;
		waiting.expiresAtMs = serverExpiresMs;
		this._addLivePending(waiting);
		this._scheduleLiveExpiry(waiting);
		this.log(`live_approval created id=${waiting.id} status=pending`);
	}

	_addLivePending(waiting) {
		this.store.update((s) => {
			const list = Array.isArray(s.livePending) ? s.livePending : [];
			s.livePending = list.filter((entry) => entry && entry.id !== waiting.id);
			s.livePending.push({
				id: waiting.id,
				local_session_id: waiting.sessionId,
				call_id: waiting.callId,
				expires_at: waiting.expiresAtIso,
			});
		});
	}

	_removeLivePending(id) {
		if (typeof id !== 'string' || id === '') return;
		const entries = this.store.read().livePending || [];
		if (!entries.some((entry) => entry && entry.id === id)) return;
		this.store.update((s) => { s.livePending = (s.livePending || []).filter((entry) => !entry || entry.id !== id); });
	}

	_scheduleLiveExpiry(waiting) {
		if (!waiting || waiting.settled || !Number.isFinite(waiting.expiresAtMs)) return;
		if (waiting.timer) { clearTimeout(waiting.timer); waiting.timer = null; }
		const delay = Math.max(0, waiting.expiresAtMs - this.estimatedServerNow());
		const timer = setTimeout(() => {
			waiting.timer = null;
			if (waiting.settled) return;
			if (this.estimatedServerNow() < waiting.expiresAtMs) { this._scheduleLiveExpiry(waiting); return; }
			this._settleWaiting(waiting, 'cancelled', 'expired');
		}, Math.min(delay, 2_147_483_647));
		if (typeof timer.unref === 'function') timer.unref();
		waiting.timer = timer;
	}

	/** Exposed for deterministic tests and timer callbacks. */
	_expireLiveWaitings() {
		const now = this.estimatedServerNow();
		for (const waiting of [...this.liveWaitings.values()]) {
			if (!waiting.settled && Number.isFinite(waiting.expiresAtMs) && waiting.expiresAtMs <= now) {
				this._settleWaiting(waiting, 'cancelled', 'expired');
			}
		}
	}

	_abortLocalApprovalCard(waiting) {
		if (waiting.localAbort) {
			try {
				const reason = new Error('approval request already settled');
				reason.name = 'AbortError';
				waiting.localAbort.abort(reason);
			}
			catch { /* ignore */ }
			waiting.localAbort = null;
		}
	}

	_settleWaiting(waiting, outcome, source) {
		if (!waiting || waiting.settled) return false;
		waiting.settled = true;
		waiting.outcome = outcome;
		waiting.settledBy = source;
		if (waiting.timer) { clearTimeout(waiting.timer); waiting.timer = null; }
		if (waiting.signal && waiting.abortHandler) {
			try { waiting.signal.removeEventListener('abort', waiting.abortHandler); } catch { /* ignore */ }
			waiting.abortHandler = null;
		}
		this._abortLocalApprovalCard(waiting);
		this.liveWaitings.delete(waiting.id);
		waiting.snapshot = null;
		const resolve = waiting.resolver;
		waiting.resolver = null;
		if (source === 'server-terminal') this._removeLivePending(waiting.id);
		else if (source !== 'remote') this._cancelRemoteIfNeeded(waiting);
		if (resolve) { try { resolve(outcome); } catch { /* ignore */ } }
		return true;
	}

	/** Remote decision wins: settle without cancelling the server record. */
	_claimLiveWaitingForRemote(waiting, outcome) {
		if (!waiting || waiting.settled) return false;
		waiting.settled = true;
		waiting.outcome = outcome;
		waiting.settledBy = 'remote';
		if (waiting.timer) { clearTimeout(waiting.timer); waiting.timer = null; }
		if (waiting.signal && waiting.abortHandler) {
			try { waiting.signal.removeEventListener('abort', waiting.abortHandler); } catch { /* ignore */ }
			waiting.abortHandler = null;
		}
		this._abortLocalApprovalCard(waiting);
		this.liveWaitings.delete(waiting.id);
		waiting.snapshot = null;
		this._removeLivePending(waiting.id);
		const resolve = waiting.resolver;
		waiting.resolver = null;
		if (resolve) { try { resolve(outcome); } catch { /* ignore */ } }
		return true;
	}

	_cancelRemoteIfNeeded(waiting) {
		if (!waiting) return;
		if (waiting.remoteKnown) { void this._cancelRemoteRecord(waiting.id); return; }
		// A create still in flight will see `settled` after its response and cancel.
	}

	async _cancelRemoteRecord(id) {
		if (typeof id !== 'string' || id === '' || this.liveCancelling.has(id)) return;
		this.liveCancelling.add(id);
		const client = this.api();
		try {
			const res = await client.cancelLiveApproval(id);
			this._removeLivePending(id);
			this.log(`live_approval cancel id=${id} status=ok${res?.live_approval?.status ? ` state=${res.live_approval.status}` : ''}`);
		} catch (error) {
			if (error instanceof AsqieApiError && (error.status === 404 || error.status === 409)) {
				this._removeLivePending(id);
				this.log(`live_approval cancel id=${id} status=${error.status} code=${error.code}`);
			} else {
				this.noteAuthFailure(error);
				this.log(`live_approval cancel id=${id} status=${error?.status ?? 0} code=${error?.code ?? 'error'}`);
			}
		} finally {
			this.liveCancelling.delete(id);
		}
	}

	async cleanupStaleLiveApprovals() {
		if (this.liveCleanupInFlight) return this.liveCleanupInFlight;
		const run = (async () => {
			if (!this.hasDevice() || !this.token) return;
			const entries = [...(this.store.read().livePending || [])];
			for (const entry of entries) {
				if (!entry || typeof entry.id !== 'string' || this.liveWaitings.has(entry.id)) continue;
				if (!this.hasDevice() || !this.token) break;
				if (this.store.read().device?.access?.active === false) break;
				await this._cancelRemoteRecord(entry.id);
			}
		})();
		this.liveCleanupInFlight = run;
		try { return await run; }
		finally { if (this.liveCleanupInFlight === run) this.liveCleanupInFlight = null; }
	}

	_dropRemoteChannel(waiting, reason) {
		if (!waiting || waiting.settled) return;
		waiting.remoteState = 'failed';
		waiting.remoteKnown = false;
		this._removeLivePending(waiting.id);
		if (waiting.localUnavailable) this._settleWaiting(waiting, 'unavailable', reason);
	}

	// ───────────── live_approval.approve / .reject (priority path) ─────────────

	kickLiveDrain() {
		if (this.liveDrainInFlight) return;
		const run = this.drainLiveCommands()
			.catch((error) => { this.log(`live commands: ${error?.code || 'error'}`); })
			.finally(() => { if (this.liveDrainInFlight === run) this.liveDrainInFlight = null; });
		this.liveDrainInFlight = run;
	}

	async drainLiveCommands() {
		let guard = 0;
		while (guard++ < 200) {
			const s = this.store.read();
			if (!this.token || s.device?.access?.active === false) break;
			const now = this.now();
			const cmd = Object.values(s.commands || {})
				.filter((item) => !item.done && PRIORITY_COMMANDS.has(item.type) && (item.nextAttemptAt ?? 0) <= now)
				.sort((a, b) => String(a.receivedAtLocal || a.createdAt || '').localeCompare(String(b.receivedAtLocal || b.createdAt || '')))[0];
			if (!cmd) break;
			const isUserQuestion = USER_QUESTION_COMMANDS.has(cmd.type);
			try {
				const progressed = isUserQuestion
					? await this.advanceUserQuestionCommand(cmd.id)
					: await this.advanceLiveCommand(cmd.id);
				if (progressed) continue;
				break;
			} catch (error) {
				const again = isUserQuestion
					? await this._handleUserQuestionCommandError(cmd.id, error)
					: await this._handleLiveCommandError(cmd.id, error);
				if (!again) break;
			}
		}
	}

	async _failLiveCommand(cmd, message) {
		const short = truncateChars(String(message || LIVE_ACK_MESSAGE.server), LIMITS.ackMessage);
		try {
			await this.api().ack(cmd.id, { status: 'failed', message: short });
		} catch (error) {
			if (error instanceof AsqieApiError && error.status === 409) {
				this._patchCommand(cmd.id, {
					done: true, startAckPending: false,
					executionStatus: cmd.executionStatus === 'pending' ? 'failed' : cmd.executionStatus,
					remoteStatus: cmd.remoteStatus === 'started' ? 'started' : 'failed',
					message: short, lastError: `${error.code}: ${error.message}`, nextAttemptAt: 0,
				});
				this._removeLivePending(cmd.payload?.live_approval_id);
				return;
			}
			throw error;
		}
		this._patchCommand(cmd.id, {
			remoteStatus: 'failed', executionStatus: 'failed', message: short,
			done: true, startAckPending: false, nextAttemptAt: 0, lastError: null,
		});
		this._removeLivePending(cmd.payload?.live_approval_id);
	}

	async _validateLiveCommand(cmd) {
		const p = isPlainObject(cmd?.payload) ? cmd.payload : {};
		const id = p.live_approval_id;
		const expected = cmd.type === 'live_approval.approve' ? 'approved' : 'rejected';
		if (typeof id !== 'string' || id === ''
			|| typeof p.local_session_id !== 'string' || p.local_session_id === ''
			|| typeof p.tool_name !== 'string' || p.tool_name === ''
			|| typeof p.content_hash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(p.content_hash)
			|| !Number.isInteger(Number(p.version)) || Number(p.version) < 1) {
			return { problem: LIVE_ACK_MESSAGE.mismatch };
		}
		const payloadExpiresMs = Date.parse(p.expires_at);
		if (!Number.isFinite(payloadExpiresMs)) return { problem: LIVE_ACK_MESSAGE.mismatch };

		// Fresh server access + server clock before any decision.
		const me = await this.api().me();
		this._applyMe(me);
		if (me?.access?.active !== true) {
			throw new AsqieApiError({ status: 403, code: 'access_inactive', message: 'Доступ приостановлен' });
		}
		const serverMs = Date.parse(me?.server_time);
		if (!Number.isFinite(serverMs)) return { problem: LIVE_ACK_MESSAGE.server };

		const waiting = this.liveWaitings.get(id);
		if (waiting && waiting.expiresAtMs !== null && Number.isFinite(waiting.expiresAtMs) && waiting.expiresAtMs <= serverMs) {
			return { problem: LIVE_ACK_MESSAGE.expired, terminal: true, waiting };
		}
		if (!waiting || waiting.settled) return { problem: LIVE_ACK_MESSAGE.extra };
		if (waiting.signal?.aborted) return { problem: LIVE_ACK_MESSAGE.extra, terminal: true, waiting };
		if (waiting.sessionId !== p.local_session_id || waiting.toolNameCard !== p.tool_name) return { problem: LIVE_ACK_MESSAGE.mismatch };
		if (Number(waiting.version ?? 1) !== Number(p.version)) return { problem: LIVE_ACK_MESSAGE.mismatch };
		if (waiting.contentHash !== p.content_hash) return { problem: LIVE_ACK_MESSAGE.mismatch };
		if (waiting.expiresAtMs !== payloadExpiresMs) return { problem: LIVE_ACK_MESSAGE.mismatch };
		if (waiting.projectKey && isPlainObject(p.local_project) && typeof p.local_project.project_key === 'string'
			&& p.local_project.project_key !== waiting.projectKey) return { problem: LIVE_ACK_MESSAGE.mismatch };
		if (typeof p.title === 'string' && waiting.title && p.title !== waiting.title) return { problem: LIVE_ACK_MESSAGE.mismatch };
		if (waiting.remoteState !== 'pending') return { problem: LIVE_ACK_MESSAGE.extra };
		if (payloadExpiresMs <= serverMs) return { problem: LIVE_ACK_MESSAGE.expired, terminal: true, waiting };

		let response;
		try {
			response = await this.api().getLiveApproval(id);
		} catch (error) {
			if (error instanceof AsqieApiError && error.status === 404) {
				return { problem: LIVE_ACK_MESSAGE.missing, remoteGone: true, waiting };
			}
			throw error;
		}
		const la = response?.live_approval;
		if (!isPlainObject(la)) return { problem: LIVE_ACK_MESSAGE.server };
		if (la.id !== id) return { problem: LIVE_ACK_MESSAGE.mismatch };
		if (['expired', 'cancelled', 'failed', 'allowed'].includes(la.status)) {
			return { problem: LIVE_ACK_MESSAGE.extra, terminal: true, waiting };
		}
		if (la.status !== expected) {
			return { problem: expected === 'approved' ? 'Подтверждение уже не ожидает разрешения' : 'Подтверждение уже не ожидает отказа' };
		}
		const serverExpiresMs = Date.parse(la.expires_at);
		if (Number(la.version) !== Number(p.version) || la.content_hash !== p.content_hash
			|| !Number.isFinite(serverExpiresMs) || serverExpiresMs !== payloadExpiresMs) {
			return { problem: LIVE_ACK_MESSAGE.mismatch };
		}
		if (typeof la.local_session_id === 'string' && la.local_session_id !== p.local_session_id) return { problem: LIVE_ACK_MESSAGE.mismatch };
		if (typeof la.tool_name === 'string' && la.tool_name !== p.tool_name) return { problem: LIVE_ACK_MESSAGE.mismatch };
		if (typeof la.title === 'string' && typeof p.title === 'string' && la.title !== p.title) return { problem: LIVE_ACK_MESSAGE.mismatch };
		if (serverExpiresMs <= serverMs) return { problem: LIVE_ACK_MESSAGE.expired, terminal: true, waiting };
		const deviceId = this.store.read().device?.id;
		if (typeof la.device_id === 'string' && deviceId && la.device_id !== deviceId) return { problem: LIVE_ACK_MESSAGE.mismatch };
		return { ok: true, waiting };
	}

	async advanceLiveCommand(id) {
		const cmd = this.store.read().commands?.[id];
		if (!cmd || cmd.done) return false;
		if (!this.token) return false;
		if (!LIVE_APPROVAL_COMMANDS.has(cmd.type)) return false;

		if (!cmd.remoteStatus) {
			await this.api().ack(id, { status: 'received' });
			this._patchCommand(id, { remoteStatus: 'received', nextAttemptAt: 0, lastError: null });
			return true;
		}
		if (cmd.remoteStatus === 'received') {
			// A previous attempt confirmed `started` but its response was lost.
			// `started` is idempotent on the server; confirm it again without
			// re-validating against state that has legitimately moved on.
			if (cmd.startAckPending) {
				await this.api().ack(id, { status: 'started' });
				this._patchCommand(id, { remoteStatus: 'started', startAckPending: false, nextAttemptAt: 0, lastError: null });
				return true;
			}
			const check = await this._validateLiveCommand(cmd);
			if (check.problem) {
				if (check.terminal && check.waiting && !check.waiting.settled) this._settleWaiting(check.waiting, 'cancelled', 'server-terminal');
				if (check.remoteGone && check.waiting) this._dropRemoteChannel(check.waiting, 'server_gone');
				await this._failLiveCommand(cmd, check.problem);
				return true;
			}
			// Persist the intent BEFORE the call: a lost response must resend the
			// same idempotent `started`, never grant from an unconfirmed ack.
			this._patchCommand(id, { startAckPending: true });
			await this.api().ack(id, { status: 'started' });
			this._patchCommand(id, { remoteStatus: 'started', startAckPending: false, nextAttemptAt: 0, lastError: null });
			return true;
		}
		if (cmd.remoteStatus === 'started' && cmd.executionStatus === 'pending') {
			const p = isPlainObject(cmd.payload) ? cmd.payload : {};
			const waiting = this.liveWaitings.get(p.live_approval_id);
			const outcome = cmd.type === 'live_approval.approve' ? 'allowed-once' : 'rejected';
			const valid = Boolean(waiting) && !waiting.settled && !waiting.signal?.aborted
				&& waiting.sessionId === p.local_session_id && waiting.toolNameCard === p.tool_name
				&& Number(waiting.version ?? 1) === Number(p.version) && waiting.contentHash === p.content_hash
				&& waiting.expiresAtMs === Date.parse(p.expires_at)
				&& (typeof p.title !== 'string' || !waiting.title || p.title === waiting.title);
			if (!valid || !this._claimLiveWaitingForRemote(waiting, outcome)) {
				await this._failLiveCommand(cmd, LIVE_ACK_MESSAGE.extra);
				return true;
			}
			this._patchCommand(id, { executionStatus: 'succeeded', message: null, nextAttemptAt: 0, lastError: null });
			// Let the approval waiter receive its outcome before `completed`.
			await Promise.resolve();
			return true;
		}
		if (cmd.remoteStatus === 'started' && (cmd.executionStatus === 'succeeded' || cmd.executionStatus === 'failed')) {
			const status = cmd.executionStatus === 'succeeded' ? 'completed' : 'failed';
			const body = { status };
			if (status === 'failed' && cmd.message) body.message = truncateChars(String(cmd.message), LIMITS.ackMessage);
			await this.api().ack(id, body);
			this._patchCommand(id, { remoteStatus: status, done: true, nextAttemptAt: 0, lastError: null });
			this.store.update((s) => { s.stats.commandsCompleted = (s.stats.commandsCompleted ?? 0) + 1; });
			this._removeLivePending(cmd.payload?.live_approval_id);
			return true;
		}
		this._patchCommand(id, { done: true, lastError: cmd.lastError || 'Неизвестное состояние команды' });
		return false;
	}

	async _handleLiveCommandError(id, error) {
		if (this.noteAuthFailure(error)) return false;
		const cmd = this.store.read().commands?.[id];
		if (!cmd) return true;
		if (error instanceof AsqieApiError && error.status === 409) {
			// Server refused the transition/state: never apply and stop retrying.
			const applied = cmd.executionStatus === 'succeeded';
			this._patchCommand(id, {
				done: true, startAckPending: false,
				remoteStatus: cmd.remoteStatus === 'started' ? 'started' : 'failed',
				executionStatus: applied ? 'succeeded' : (cmd.executionStatus === 'pending' ? 'failed' : cmd.executionStatus),
				message: applied ? cmd.message : (cmd.message || LIVE_ACK_MESSAGE.server),
				lastError: `${error.code}: ${error.message}`, nextAttemptAt: 0,
			});
			this._removeLivePending(cmd.payload?.live_approval_id);
			return true;
		}
		if (!(error instanceof AsqieApiError) || !error.retryable) {
			this._patchCommand(id, {
				done: true, startAckPending: false,
				executionStatus: cmd.executionStatus === 'succeeded' ? 'succeeded' : 'failed',
				message: cmd.message || LIVE_ACK_MESSAGE.server,
				lastError: error instanceof AsqieApiError ? `${error.code}: ${error.message}` : (error?.message || String(error)),
			});
			this._removeLivePending(cmd.payload?.live_approval_id);
			return true;
		}
		const attempts = (cmd.attempts ?? 0) + 1;
		const delay = error.status === 429 ? (error.retryAfterMs || 5000) : Math.min(60_000, 1000 * 2 ** Math.min(attempts, 6));
		this._patchCommand(id, { attempts, nextAttemptAt: this.now() + delay, lastError: this.humanError(error) });
		return false;
	}

	// ─────────────────────── free-text user questions ───────────────────────

	_userQuestionError(message, code = 'PROVIDER_ERROR') {
		const error = new Error(message);
		error.name = 'UserQuestionError';
		error.code = code;
		return error;
	}

	_settleAllUserQuestionWaitings(reason) {
		const error = this._userQuestionError(
			reason === 'stop' ? 'Плагин остановлен — вопрос не получил ответа' : 'Вопрос отменён — соединение с DSH закрыто',
			'ASK_ABORTED',
		);
		for (const waiting of [...this.userQuestionWaitings.values()]) {
			this._settleUserQuestionRejected(waiting, error, reason);
		}
	}

	/** Stop waiting for the remote channel but keep a still-pending local card. */
	_dropAllUserQuestionRemote(reason) {
		for (const waiting of [...this.userQuestionWaitings.values()]) {
			if (waiting.settled) continue;
			waiting.remoteState = 'dropped';
			if (waiting.remoteKnown) void this._cancelUserQuestionRecord(waiting.id);
			if (waiting.localUnavailable) {
				this._settleUserQuestionRejected(waiting, waiting.localError
					|| this._userQuestionError('Нет локального ответчика вопроса', 'NO_PROVIDER'), reason);
			}
		}
	}

	_findUserQuestionSnapshot(sessionId, request, questions) {
		const callId = typeof request?.wait?.callId === 'string' ? request.wait.callId : '';
		// ask_user_question's tool schema never forwards `detail` to the request
		// even if extra tool arguments carried it, so match with detail ignored.
		const fingerprint = questionsFingerprint(questions.map((question) => ({ ...question, detail: null })));
		let best = null;
		for (const snap of this.liveSnapshots.values()) {
			if (snap.sessionId !== sessionId || snap.toolName !== 'ask_user_question') continue;
			if (this.now() - snap.capturedAt > LIVE_SNAPSHOT_TTL_MS) continue;
			if (callId && snap.callId === callId) return snap;
			try {
				const snapshotQuestions = normalizeUserQuestions(snap.args?.questions)
					.map((question) => ({ ...question, detail: null }));
				if (questionsFingerprint(snapshotQuestions) !== fingerprint) continue;
				if (!best || snap.seq > best.seq) best = snap;
			} catch { /* not a usable match */ }
		}
		return best;
	}

	/**
	 * Cordis `user-questions/request` listener body. Uses only the event payload
	 * (plus a fresh matching tool snapshot for cwd/project) and delegates to the
	 * local answerer immediately. Unsupported/unusual requests fall through to
	 * `next()` unchanged.
	 */
	handleUserQuestionRequest(request, next) {
		if (typeof next !== 'function') return Promise.reject(this._userQuestionError('Нет ответчика вопроса', 'NO_PROVIDER'));
		let prepared = null;
		try {
			if (request && this.userQuestionsReady() && !this._userQuestionsServerUnsupported()
				&& Array.isArray(request.questions) && request.questions.length > 0
				&& !hasQuestionIntent(request.questions)) {
				const sessionId = this._agentIdFrom(request.agent);
				if (sessionId) {
					const questions = normalizeUserQuestions(request.questions);
					const snapshot = this._findUserQuestionSnapshot(sessionId, request, questions);
					if (snapshot) this.liveSnapshots.delete(`${sessionId}\u0000${snapshot.callId}`);
					prepared = { sessionId, questions, snapshot };
				}
			}
		} catch { prepared = null; }
		if (!prepared) return next();
		// The built-in DSH Web card listens to `request.signal`. Give the local
		// answerer only a derived signal, so a phone answer can abort the local
		// card without aborting the real tool call's signal. A blocking request
		// has no tool-call key in the projection; closing its waterfall is the
		// only way to take its stale card off the DSH composer.
		const originalSignal = request.signal ?? null;
		let localAbort = null;
		let swappedSignal = false;
		if (!originalSignal?.aborted) {
			try {
				localAbort = new AbortController();
				const local = localAbort;
				if (originalSignal) {
					originalSignal.addEventListener('abort', () => {
						try { local.abort(originalSignal.reason); } catch { /* ignore */ }
					}, { once: true });
				}
				request.signal = localAbort.signal;
				swappedSignal = true;
			}
			catch {
				localAbort = null;
			}
		}
		let localPromise;
		try { localPromise = Promise.resolve(next()); }
		catch (error) {
			if (swappedSignal) { try { request.signal = originalSignal; } catch { /* ignore */ } }
			return Promise.reject(error);
		}
		finally {
			if (swappedSignal) { try { request.signal = originalSignal; } catch { /* ignore */ } }
		}
		if (originalSignal?.aborted) {
			if (localAbort) { try { localAbort.abort(originalSignal.reason); } catch { /* ignore */ } }
			Promise.resolve(localPromise).catch(() => {});
			return Promise.reject(originalSignal.reason);
		}
		return this._startUserQuestionWaiting(request, prepared, localPromise, localAbort);
	}

	_startUserQuestionWaiting(request, prepared, localPromise, localAbort = null) {
		let resolveAnswer;
		let rejectAnswer;
		const promise = new Promise((resolve, reject) => { resolveAnswer = resolve; rejectAnswer = reject; });
		const waiting = {
			id: uuid(),
			sessionId: prepared.sessionId,
			questions: prepared.questions,
			snapshot: prepared.snapshot,
			resolver: resolveAnswer,
			rejecter: rejectAnswer,
			settled: false,
			settledBy: null,
			localUnavailable: false,
			localError: null,
			remoteState: 'none',
			remoteKnown: false,
			version: 1,
			contentHash: null,
			projectKey: null,
			title: null,
			expiresAtIso: null,
			expiresAtMs: null,
			createdAt: this.now(),
			signal: request.signal ?? null,
			abortHandler: null,
			localAbort: localAbort ?? null,
			timer: null,
		};
		this.userQuestionWaitings.set(waiting.id, waiting);
		Promise.resolve(localPromise).then(
			(answer) => this._onUserQuestionLocalAnswer(waiting, answer),
			(error) => this._onUserQuestionLocalError(waiting, error),
		);
		if (waiting.signal) {
			waiting.abortHandler = () => {
				const reason = waiting.signal.reason ?? this._userQuestionError('Вопрос отменён', 'ASK_ABORTED');
				this._settleUserQuestionRejected(waiting, reason, 'abort');
			};
			if (waiting.signal.aborted) {
				waiting.abortHandler();
				return promise;
			}
			try { waiting.signal.addEventListener('abort', waiting.abortHandler, { once: true }); } catch { /* ignore */ }
		}
		Promise.resolve().then(() => this._createUserQuestion(waiting)).catch((error) => {
			this.log(`user_question create failed id=${waiting.id} code=local_error status=${error?.status ?? 0}`);
			this._onUserQuestionCreateFailure(waiting, error);
		});
		return promise;
	}

	_onUserQuestionLocalAnswer(waiting, answer) {
		if (!waiting || waiting.settled) return;
		// The local DSH answerer is authoritative for the local card; return its
		// answer unchanged. Only a structurally unusable value is an error.
		if (!isPlainObject(answer) || !Array.isArray(answer.answers)) {
			this._settleUserQuestionRejected(waiting,
				this._userQuestionError('Локальный ответчик вернул некорректный ответ', 'PROVIDER_ERROR'), 'local');
			return;
		}
		this._settleUserQuestionWithAnswer(waiting, answer, 'local');
	}

	_onUserQuestionLocalError(waiting, error) {
		if (!waiting || waiting.settled) return;
		if (error && error.code === 'NO_PROVIDER') {
			// No local answerer is not a refusal: keep waiting for the phone.
			waiting.localUnavailable = true;
			waiting.localError = error;
			if (waiting.remoteState === 'failed' || waiting.remoteState === 'unsupported' || waiting.remoteState === 'dropped') {
				this._settleUserQuestionRejected(waiting, error, 'no_provider');
			}
			return;
		}
		const reason = error instanceof Error ? error : this._userQuestionError(String(error ?? 'Ответчик вопроса завершился с ошибкой'), 'PROVIDER_ERROR');
		this._settleUserQuestionRejected(waiting, reason, 'local_error');
	}

	_onUserQuestionCreateFailure(waiting, error) {
		if (!waiting || waiting.settled) return;
		if (error instanceof AsqieApiError) {
			if (error.status === 404 || error.status === 405) {
				this.userQuestionsUnsupportedUntil = this.now() + LIVE_UNSUPPORTED_COOLDOWN_MS;
				waiting.remoteState = 'unsupported';
				this.log(`user_question create unsupported id=${waiting.id} status=${error.status}`);
			} else {
				this.noteAuthFailure(error);
				waiting.remoteState = 'failed';
				this.log(`user_question create failed id=${waiting.id} status=${error.status} code=${error.code}`);
				if (error.status === 0 || error.status >= 500 || error.code === 'invalid_response') {
					void this._cancelUserQuestionRecord(waiting.id);
				}
			}
		} else {
			waiting.remoteState = 'failed';
			this.log(`user_question create failed id=${waiting.id} code=local_error status=0`);
		}
		waiting.snapshot = null;
		if (waiting.localUnavailable) {
			this._settleUserQuestionRejected(waiting,
				waiting.localError || this._userQuestionError('Нет локального ответчика вопроса', 'NO_PROVIDER'), 'remote_failed');
		}
	}

	async _createUserQuestion(waiting) {
		if (!waiting || waiting.settled || waiting.remoteState === 'dropped') return;
		waiting.remoteState = 'creating';
		if (!this.userQuestionsReady()) {
			waiting.remoteState = 'failed';
			if (waiting.localUnavailable) {
				this._settleUserQuestionRejected(waiting,
					waiting.localError || this._userQuestionError('Нет локального ответчика вопроса', 'NO_PROVIDER'), 'disabled');
			}
			return;
		}
		let sessionTitle = null;
		try {
			const title = await this.runtime.readTitle?.(waiting.sessionId);
			if (typeof title === 'string' && title.trim() !== '') sessionTitle = title;
		} catch { /* optional */ }
		if (waiting.settled || waiting.remoteState === 'dropped') return;
		let project = null;
		if (waiting.snapshot && typeof waiting.snapshot.cwd === 'string' && waiting.snapshot.cwd.trim() !== '') {
			project = projectDescriptor(waiting.snapshot.cwd);
		}
		if (!project) {
			project = { project_key: projectKeyForLabel(waiting.sessionId || 'dsh'), project_title: 'DSH' };
		}
		let body;
		try {
			body = buildUserQuestionPayload({
				id: waiting.id, sessionId: waiting.sessionId, sessionTitle, project, questions: waiting.questions,
			});
		} catch (error) {
			waiting.remoteState = 'failed';
			waiting.snapshot = null;
			this.log(`user_question build failed id=${waiting.id} code=invalid_questions`);
			if (waiting.localUnavailable) {
				this._settleUserQuestionRejected(waiting,
					waiting.localError || this._userQuestionError('Нет локального ответчика вопроса', 'NO_PROVIDER'), 'build_failed');
			}
			return;
		}
		waiting.snapshot = null;
		waiting.contentHash = body.content_hash;
		waiting.title = body.title;
		waiting.projectKey = body.project_key;
		waiting.version = 1;
		let response;
		try { response = await this.api().createUserQuestion(body); }
		catch (error) { this._onUserQuestionCreateFailure(waiting, error); return; }
		const uq = response?.user_question;
		if (waiting.settled || waiting.remoteState === 'dropped') {
			if (isPlainObject(uq) && uq.status === 'pending') void this._cancelUserQuestionRecord(waiting.id);
			return;
		}
		if (!isPlainObject(uq) || uq.id !== waiting.id) {
			this._onUserQuestionCreateFailure(waiting,
				new AsqieApiError({ status: 200, code: 'invalid_response', message: 'Сервер не вернул user_question' }));
			return;
		}
		const serverExpiresMs = Date.parse(uq.expires_at);
		if (!Number.isFinite(serverExpiresMs) || Number(uq.version) !== 1
			|| (typeof uq.content_hash === 'string' && uq.content_hash !== body.content_hash)) {
			this.log(`user_question create invalid id=${waiting.id} code=invalid_response`);
			waiting.remoteState = 'failed';
			if (uq.status === 'pending') void this._cancelUserQuestionRecord(waiting.id);
			if (waiting.localUnavailable) {
				this._settleUserQuestionRejected(waiting,
					waiting.localError || this._userQuestionError('Нет локального ответчика вопроса', 'NO_PROVIDER'), 'invalid_response');
			}
			return;
		}
		if (uq.status !== 'pending') {
			waiting.remoteState = 'failed';
			this.log(`user_question create not_pending id=${waiting.id} status=${uq.status}`);
			if (waiting.localUnavailable) {
				this._settleUserQuestionRejected(waiting,
					waiting.localError || this._userQuestionError('Нет локального ответчика вопроса', 'NO_PROVIDER'), 'not_pending');
			}
			return;
		}
		waiting.remoteKnown = true;
		waiting.remoteState = 'pending';
		waiting.version = Number(uq.version);
		waiting.expiresAtIso = uq.expires_at;
		waiting.expiresAtMs = serverExpiresMs;
		this._addUserQuestionPending(waiting);
		this._scheduleUserQuestionExpiry(waiting);
		this.log(`user_question created id=${waiting.id} status=pending`);
	}

	_addUserQuestionPending(waiting) {
		this.store.update((s) => {
			const list = Array.isArray(s.userQuestionsPending) ? s.userQuestionsPending : [];
			s.userQuestionsPending = list.filter((entry) => entry && entry.id !== waiting.id);
			s.userQuestionsPending.push({
				id: waiting.id,
				local_session_id: waiting.sessionId,
				expires_at: waiting.expiresAtIso,
			});
		});
	}

	_removeUserQuestionPending(id) {
		if (typeof id !== 'string' || id === '') return;
		const entries = this.store.read().userQuestionsPending || [];
		if (!entries.some((entry) => entry && entry.id === id)) return;
		this.store.update((s) => {
			s.userQuestionsPending = (s.userQuestionsPending || []).filter((entry) => !entry || entry.id !== id);
		});
	}

	_scheduleUserQuestionExpiry(waiting) {
		if (!waiting || waiting.settled || !Number.isFinite(waiting.expiresAtMs)) return;
		if (waiting.timer) { clearTimeout(waiting.timer); waiting.timer = null; }
		const delay = Math.max(0, waiting.expiresAtMs - this.estimatedServerNow());
		const timer = setTimeout(() => {
			waiting.timer = null;
			if (waiting.settled) return;
			if (this.estimatedServerNow() < waiting.expiresAtMs) { this._scheduleUserQuestionExpiry(waiting); return; }
			this._settleUserQuestionExpired(waiting);
		}, Math.min(delay, 2_147_483_647));
		if (typeof timer.unref === 'function') timer.unref();
		waiting.timer = timer;
	}

	/** Exposed for deterministic tests and timer callbacks. */
	_expireUserQuestionWaitings() {
		const now = this.estimatedServerNow();
		for (const waiting of [...this.userQuestionWaitings.values()]) {
			if (!waiting.settled && Number.isFinite(waiting.expiresAtMs) && waiting.expiresAtMs <= now) {
				this._settleUserQuestionExpired(waiting);
			}
		}
	}

	_settleUserQuestionExpired(waiting) {
		this._settleUserQuestionRejected(waiting,
			this._userQuestionError('Срок ожидания вопроса истёк — ответ не получен', 'USER_QUESTION_EXPIRED'), 'expired');
	}

	_clearUserQuestionWaiting(waiting) {
		if (waiting.timer) { clearTimeout(waiting.timer); waiting.timer = null; }
		if (waiting.signal && waiting.abortHandler) {
			try { waiting.signal.removeEventListener('abort', waiting.abortHandler); } catch { /* ignore */ }
			waiting.abortHandler = null;
		}
		// End the local Web card's waterfall (ASK_ABORTED): after a phone answer
		// the Host has already settled the real request, so the client's late
		// abort outcome is ignored, but its stale composer card is removed.
		if (waiting.localAbort) {
			try { waiting.localAbort.abort(this._userQuestionError('Вопрос уже закрыт', 'ASK_ABORTED')); } catch { /* ignore */ }
			waiting.localAbort = null;
		}
		this.userQuestionWaitings.delete(waiting.id);
		waiting.snapshot = null;
	}

	_settleUserQuestionWithAnswer(waiting, answer, source) {
		if (!waiting || waiting.settled) return false;
		waiting.settled = true;
		waiting.settledBy = source;
		this._clearUserQuestionWaiting(waiting);
		const resolve = waiting.resolver;
		waiting.resolver = null;
		waiting.rejecter = null;
		const reject = waiting.rejecter;
		if (source !== 'remote') this._cancelUserQuestionIfNeeded(waiting);
		if (resolve) { try { resolve(answer); } catch { /* ignore */ } }
		return true;
	}

	/** Remote answer wins: settle without cancelling, no error. */
	_claimUserQuestionForRemote(waiting, answers) {
		if (!waiting || waiting.settled) return false;
		waiting.settled = true;
		waiting.settledBy = 'remote';
		this._clearUserQuestionWaiting(waiting);
		this._removeUserQuestionPending(waiting.id);
		const resolve = waiting.resolver;
		waiting.resolver = null;
		waiting.rejecter = null;
		if (resolve) { try { resolve({ answers }); } catch { /* ignore */ } }
		return true;
	}

	_settleUserQuestionRejected(waiting, error, source) {
		if (!waiting || waiting.settled) return false;
		waiting.settled = true;
		waiting.settledBy = source;
		this._clearUserQuestionWaiting(waiting);
		const reject = waiting.rejecter;
		waiting.resolver = null;
		waiting.rejecter = null;
		if (source === 'server-terminal') this._removeUserQuestionPending(waiting.id);
		else this._cancelUserQuestionIfNeeded(waiting);
		if (reject) {
			const reason = error instanceof Error ? error : this._userQuestionError(String(error ?? 'Вопрос не получил ответа'), 'ASK_ABORTED');
			try { reject(reason); } catch { /* ignore */ }
		}
		return true;
	}

	_settleUserQuestionForServerTerminal(waiting, message) {
		if (!waiting || waiting.settled) return;
		if (waiting.signal?.aborted) {
			this._settleUserQuestionRejected(waiting, waiting.signal.reason
				?? this._userQuestionError('Вопрос отменён', 'ASK_ABORTED'), 'abort');
			return;
		}
		this._settleUserQuestionRejected(waiting,
			this._userQuestionError(message || 'Вопрос закрыт без ответа', 'USER_QUESTION_CLOSED'), 'server-terminal');
	}

	_cancelUserQuestionIfNeeded(waiting) {
		if (!waiting) return;
		if (waiting.remoteKnown) void this._cancelUserQuestionRecord(waiting.id);
		// A create still in flight sees `settled` after its response and cancels.
	}

	async _cancelUserQuestionRecord(id) {
		if (typeof id !== 'string' || id === '' || this.userQuestionCancelling.has(id)) return;
		this.userQuestionCancelling.add(id);
		const client = this.api();
		try {
			const res = await client.cancelUserQuestion(id);
			this._removeUserQuestionPending(id);
			this.log(`user_question cancel id=${id} status=ok${res?.user_question?.status ? ` state=${res.user_question.status}` : ''}`);
		} catch (error) {
			if (error instanceof AsqieApiError && (error.status === 404 || error.status === 409)) {
				this._removeUserQuestionPending(id);
				this.log(`user_question cancel id=${id} status=${error.status} code=${error.code}`);
			} else {
				this.noteAuthFailure(error);
				this.log(`user_question cancel id=${id} status=${error?.status ?? 0} code=${error?.code ?? 'error'}`);
			}
		} finally {
			this.userQuestionCancelling.delete(id);
		}
	}

	async cleanupStaleUserQuestions() {
		if (this.userQuestionCleanupInFlight) return this.userQuestionCleanupInFlight;
		const run = (async () => {
			if (!this.hasDevice() || !this.token) return;
			const entries = [...(this.store.read().userQuestionsPending || [])];
			for (const entry of entries) {
				if (!entry || typeof entry.id !== 'string' || this.userQuestionWaitings.has(entry.id)) continue;
				if (!this.hasDevice() || !this.token) break;
				if (this.store.read().device?.access?.active === false) break;
				await this._cancelUserQuestionRecord(entry.id);
			}
		})();
		this.userQuestionCleanupInFlight = run;
		try { return await run; }
		finally { if (this.userQuestionCleanupInFlight === run) this.userQuestionCleanupInFlight = null; }
	}

	_dropUserQuestionRemoteChannel(waiting, reason) {
		if (!waiting || waiting.settled) return;
		waiting.remoteState = 'failed';
		waiting.remoteKnown = false;
		this._removeUserQuestionPending(waiting.id);
		if (waiting.localUnavailable) {
			this._settleUserQuestionRejected(waiting,
				waiting.localError || this._userQuestionError('Нет локального ответчика вопроса', 'NO_PROVIDER'), reason);
		}
	}

	_userQuestionAnswersForCommand(cmd) {
		if (this.userQuestionCommandAnswers.has(cmd.id)) return this.userQuestionCommandAnswers.get(cmd.id);
		return isPlainObject(cmd.payload) && Array.isArray(cmd.payload.answers) ? cmd.payload.answers : undefined;
	}

	async _failUserQuestionCommand(cmd, message) {
		const short = truncateChars(String(message || USER_QUESTION_ACK_MESSAGE.server), LIMITS.ackMessage);
		try {
			await this.api().ack(cmd.id, { status: 'failed', message: short });
		} catch (error) {
			if (error instanceof AsqieApiError && error.status === 409) {
				this._patchCommand(cmd.id, {
					done: true, startAckPending: false,
					executionStatus: cmd.executionStatus === 'pending' ? 'failed' : cmd.executionStatus,
					remoteStatus: cmd.remoteStatus === 'started' ? 'started' : 'failed',
					message: short, lastError: `${error.code}: ${error.message}`, nextAttemptAt: 0,
				});
				this._removeUserQuestionPending(cmd.payload?.user_question_id);
				return;
			}
			throw error;
		}
		this._patchCommand(cmd.id, {
			remoteStatus: 'failed', executionStatus: 'failed', message: short,
			done: true, startAckPending: false, nextAttemptAt: 0, lastError: null,
		});
		this._removeUserQuestionPending(cmd.payload?.user_question_id);
	}

	async _validateUserQuestionCommand(cmd) {
		const p = isPlainObject(cmd?.payload) ? cmd.payload : {};
		const id = p.user_question_id;
		if (typeof id !== 'string' || id === ''
			|| typeof p.local_session_id !== 'string' || p.local_session_id === ''
			|| typeof p.content_hash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(p.content_hash)
			|| !Number.isInteger(Number(p.version)) || Number(p.version) < 1) {
			return { problem: USER_QUESTION_ACK_MESSAGE.mismatch };
		}
		const payloadExpiresMs = Date.parse(p.expires_at);
		if (!Number.isFinite(payloadExpiresMs)) return { problem: USER_QUESTION_ACK_MESSAGE.mismatch };
		const rawAnswers = this._userQuestionAnswersForCommand(cmd);
		if (!Array.isArray(rawAnswers)) return { problem: USER_QUESTION_ACK_MESSAGE.mismatch };

		const me = await this.api().me();
		this._applyMe(me);
		if (me?.access?.active !== true) {
			throw new AsqieApiError({ status: 403, code: 'access_inactive', message: 'Доступ приостановлен' });
		}
		const serverMs = Date.parse(me?.server_time);
		if (!Number.isFinite(serverMs)) return { problem: USER_QUESTION_ACK_MESSAGE.server };

		const waiting = this.userQuestionWaitings.get(id);
		if (waiting && Number.isFinite(waiting.expiresAtMs) && waiting.expiresAtMs <= serverMs) {
			return { problem: USER_QUESTION_ACK_MESSAGE.expired, terminal: true, waiting };
		}
		if (!waiting || waiting.settled) return { problem: USER_QUESTION_ACK_MESSAGE.extra };
		if (waiting.signal?.aborted) return { problem: USER_QUESTION_ACK_MESSAGE.extra, terminal: true, waiting };
		if (waiting.sessionId !== p.local_session_id) return { problem: USER_QUESTION_ACK_MESSAGE.mismatch };
		if (waiting.contentHash !== p.content_hash) return { problem: USER_QUESTION_ACK_MESSAGE.mismatch };
		if (Number(waiting.version ?? 1) !== Number(p.version)) return { problem: USER_QUESTION_ACK_MESSAGE.mismatch };
		if (waiting.expiresAtMs !== payloadExpiresMs) return { problem: USER_QUESTION_ACK_MESSAGE.mismatch };
		if (waiting.projectKey && isPlainObject(p.local_project) && typeof p.local_project.project_key === 'string'
			&& p.local_project.project_key !== waiting.projectKey) return { problem: USER_QUESTION_ACK_MESSAGE.mismatch };
		try { validateUserQuestionAnswers(waiting.questions, rawAnswers); }
		catch { return { problem: USER_QUESTION_ACK_MESSAGE.mismatch }; }
		if (waiting.remoteState !== 'pending') return { problem: USER_QUESTION_ACK_MESSAGE.extra };
		if (payloadExpiresMs <= serverMs) return { problem: USER_QUESTION_ACK_MESSAGE.expired, terminal: true, waiting };

		let response;
		try { response = await this.api().getUserQuestion(id); }
		catch (error) {
			if (error instanceof AsqieApiError && error.status === 404) {
				return { problem: USER_QUESTION_ACK_MESSAGE.missing, remoteGone: true, waiting };
			}
			throw error;
		}
		const uq = response?.user_question;
		if (!isPlainObject(uq)) return { problem: USER_QUESTION_ACK_MESSAGE.server };
		if (uq.id !== id) return { problem: USER_QUESTION_ACK_MESSAGE.mismatch };
		if (['expired', 'cancelled', 'closed', 'failed'].includes(uq.status)) {
			return { problem: USER_QUESTION_ACK_MESSAGE.extra, terminal: true, waiting };
		}
		if (uq.status !== 'answered') return { problem: 'Вопрос ещё не получил ответа' };
		const serverExpiresMs = Date.parse(uq.expires_at);
		if (Number(uq.version) !== Number(p.version) || uq.content_hash !== p.content_hash
			|| !Number.isFinite(serverExpiresMs) || serverExpiresMs !== payloadExpiresMs) {
			return { problem: USER_QUESTION_ACK_MESSAGE.mismatch };
		}
		if (typeof uq.local_session_id === 'string' && uq.local_session_id !== p.local_session_id) {
			return { problem: USER_QUESTION_ACK_MESSAGE.mismatch };
		}
		if (serverExpiresMs <= serverMs) return { problem: USER_QUESTION_ACK_MESSAGE.expired, terminal: true, waiting };
		const deviceId = this.store.read().device?.id;
		if (typeof uq.device_id === 'string' && deviceId && uq.device_id !== deviceId) {
			return { problem: USER_QUESTION_ACK_MESSAGE.mismatch };
		}
		return { ok: true, waiting };
	}

	async advanceUserQuestionCommand(id) {
		const cmd = this.store.read().commands?.[id];
		if (!cmd || cmd.done) return false;
		if (!this.token) return false;
		if (!USER_QUESTION_COMMANDS.has(cmd.type)) return false;

		if (!cmd.remoteStatus) {
			await this.api().ack(id, { status: 'received' });
			this._patchCommand(id, { remoteStatus: 'received', nextAttemptAt: 0, lastError: null });
			return true;
		}
		if (cmd.remoteStatus === 'received') {
			if (cmd.startAckPending) {
				await this.api().ack(id, { status: 'started' });
				this._patchCommand(id, { remoteStatus: 'started', startAckPending: false, nextAttemptAt: 0, lastError: null });
				return true;
			}
			const check = await this._validateUserQuestionCommand(cmd);
			if (check.problem) {
				if (check.terminal && check.waiting && !check.waiting.settled) this._settleUserQuestionForServerTerminal(check.waiting, check.problem);
				if (check.remoteGone && check.waiting) this._dropUserQuestionRemoteChannel(check.waiting, 'server_gone');
				await this._failUserQuestionCommand(cmd, check.problem);
				return true;
			}
			this._patchCommand(id, { startAckPending: true });
			await this.api().ack(id, { status: 'started' });
			this._patchCommand(id, { remoteStatus: 'started', startAckPending: false, nextAttemptAt: 0, lastError: null });
			return true;
		}
		if (cmd.remoteStatus === 'started' && cmd.executionStatus === 'pending') {
			const p = isPlainObject(cmd.payload) ? cmd.payload : {};
			const waiting = this.userQuestionWaitings.get(p.user_question_id);
			const rawAnswers = this._userQuestionAnswersForCommand(cmd);
			let answers = null;
			let valid = Boolean(waiting) && !waiting.settled && !waiting.signal?.aborted
				&& waiting.sessionId === p.local_session_id && waiting.contentHash === p.content_hash
				&& Number(waiting.version ?? 1) === Number(p.version) && waiting.expiresAtMs === Date.parse(p.expires_at)
				&& (!waiting.projectKey || !isPlainObject(p.local_project) || typeof p.local_project.project_key !== 'string'
					|| p.local_project.project_key === waiting.projectKey);
			if (valid) {
				try { answers = validateUserQuestionAnswers(waiting.questions, rawAnswers); }
				catch { valid = false; }
			}
			if (!valid || !this._claimUserQuestionForRemote(waiting, answers)) {
				await this._failUserQuestionCommand(cmd, USER_QUESTION_ACK_MESSAGE.extra);
				return true;
			}
			this._patchCommand(id, { executionStatus: 'succeeded', message: null, nextAttemptAt: 0, lastError: null });
			await Promise.resolve();
			return true;
		}
		if (cmd.remoteStatus === 'started' && (cmd.executionStatus === 'succeeded' || cmd.executionStatus === 'failed')) {
			const status = cmd.executionStatus === 'succeeded' ? 'completed' : 'failed';
			const body = { status };
			if (status === 'failed' && cmd.message) body.message = truncateChars(String(cmd.message), LIMITS.ackMessage);
			await this.api().ack(id, body);
			this._patchCommand(id, { remoteStatus: status, done: true, nextAttemptAt: 0, lastError: null });
			this.store.update((s) => { s.stats.commandsCompleted = (s.stats.commandsCompleted ?? 0) + 1; });
			this._removeUserQuestionPending(cmd.payload?.user_question_id);
			return true;
		}
		this._patchCommand(id, { done: true, lastError: cmd.lastError || 'Неизвестное состояние команды' });
		return false;
	}

	async _handleUserQuestionCommandError(id, error) {
		if (this.noteAuthFailure(error)) return false;
		const cmd = this.store.read().commands?.[id];
		if (!cmd) return true;
		if (error instanceof AsqieApiError && error.status === 409) {
			const applied = cmd.executionStatus === 'succeeded';
			this._patchCommand(id, {
				done: true, startAckPending: false,
				remoteStatus: cmd.remoteStatus === 'started' ? 'started' : 'failed',
				executionStatus: applied ? 'succeeded' : (cmd.executionStatus === 'pending' ? 'failed' : cmd.executionStatus),
				message: applied ? cmd.message : (cmd.message || USER_QUESTION_ACK_MESSAGE.server),
				lastError: `${error.code}: ${error.message}`, nextAttemptAt: 0,
			});
			this._removeUserQuestionPending(cmd.payload?.user_question_id);
			return true;
		}
		if (!(error instanceof AsqieApiError) || !error.retryable) {
			this._patchCommand(id, {
				done: true, startAckPending: false,
				executionStatus: cmd.executionStatus === 'succeeded' ? 'succeeded' : 'failed',
				message: cmd.message || USER_QUESTION_ACK_MESSAGE.server,
				lastError: error instanceof AsqieApiError ? `${error.code}: ${error.message}` : (error?.message || String(error)),
			});
			this._removeUserQuestionPending(cmd.payload?.user_question_id);
			return true;
		}
		const attempts = (cmd.attempts ?? 0) + 1;
		const delay = error.status === 429 ? (error.retryAfterMs || 5000) : Math.min(60_000, 1000 * 2 ** Math.min(attempts, 6));
		this._patchCommand(id, { attempts, nextAttemptAt: this.now() + delay, lastError: this.humanError(error) });
		return false;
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

export { KNOWN_COMMANDS, LIVE_APPROVAL_COMMANDS, USER_QUESTION_COMMANDS, isLiveApprovalCommandType, isUserQuestionCommandType };

function isLiveApprovalCommandType(type) { return LIVE_APPROVAL_COMMANDS.has(type); }
function isUserQuestionCommandType(type) { return USER_QUESTION_COMMANDS.has(type); }
