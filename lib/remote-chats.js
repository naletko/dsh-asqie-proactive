/**
 * Remote chats: device-side synchronization and the chat.* command pipeline.
 *
 * The DSH installation on this computer stays the source of truth. This module
 * reads ordinary sessions through public DSH services, normalizes the visible
 * transcript (lib/transcript.js), uploads visible attachment bytes to the
 * temporary Asqie storage and posts snapshots to the Asqie server. Commands
 * arrive through the existing /device/inbox and are executed in parallel by
 * chat with a per-session FIFO lock and a configurable slot limit.
 *
 * Nothing here writes message text or attachment bytes into state.json:
 * durable commands keep their payload only until they finish, and state holds
 * ids, hashes, cursors and revisions.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { AsqieApiError } from './api.js';
import { uuid, nowIso, truncateChars, isPlainObject } from './contract.js';
import { projectDescriptor, projectKeyForLabel } from './projects.js';
import {
	normalizeTranscript, transportMessage, publicAttachment,
	TRANSCRIPT_TEXT_LIMIT, MAX_ATTACHMENTS_PER_MESSAGE,
	MAX_IMAGE_BYTES, MAX_FILE_BYTES, MAX_TOTAL_BYTES,
} from './transcript.js';

export const IMAGE_MEDIA_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
export const CHAT_COMMANDS = new Set(['chat.message', 'chat.start', 'chat.refresh']);
const PART_BYTES = 8 * 1024 * 1024;
const PART_SINGLE_BYTES = 16 * 1024 * 1024;
const PART_MESSAGES = 100;
const SYNC_MAX_CONCURRENCY = 2;
const CAPABILITIES_TTL_MS = 5 * 60_000;

export function isChatCommand(type) {
	return CHAT_COMMANDS.has(String(type ?? ''));
}

function sha256Hex(value) {
	return crypto.createHash('sha256').update(value).digest('hex');
}

function isoFromMs(ms) {
	const n = Number(ms);
	if (!Number.isFinite(n) || n <= 0) return null;
	const date = new Date(n);
	return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function clampInt(value, min, max, fallback) {
	const n = Number(value);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(max, Math.max(min, Math.round(n)));
}

/** Detect a supported raster image by its magic bytes (filename is ignored). */
export function sniffImageType(data) {
	const bytes = data instanceof Uint8Array ? data : new Uint8Array(data ?? []);
	if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
		&& bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png';
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
	if (bytes.length >= 6) {
		const head = Buffer.from(bytes.slice(0, 6)).toString('latin1');
		if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
	}
	if (bytes.length >= 12) {
		const head = Buffer.from(bytes.slice(0, 12)).toString('latin1');
		if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'image/webp';
	}
	return null;
}

/** Read pixel dimensions from the supported image formats. Returns null when unknown. */
export function imageDimensions(data, mime) {
	const bytes = data instanceof Uint8Array ? data : new Uint8Array(data ?? []);
	const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	try {
		if (mime === 'image/png' && view.length >= 24) {
			return { width: view.readUInt32BE(16), height: view.readUInt32BE(20) };
		}
		if (mime === 'image/gif' && view.length >= 10) {
			return { width: view.readUInt16LE(6), height: view.readUInt16LE(8) };
		}
		if (mime === 'image/jpeg') {
			let offset = 2;
			while (offset + 4 < view.length) {
				if (view[offset] !== 0xff) { offset += 1; continue; }
				const marker = view[offset + 1];
				offset += 2;
				if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) continue;
				if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xfe)) continue;
				if (offset + 2 > view.length) break;
				const length = view.readUInt16BE(offset);
				if (length < 2) break;
				if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
					if (offset + 7 <= view.length) {
						return { width: view.readUInt16BE(offset + 5), height: view.readUInt16BE(offset + 3) };
					}
					break;
				}
				offset += length;
			}
		}
		if (mime === 'image/webp' && view.length >= 30) {
			const chunk = view.toString('latin1', 12, 16);
			if (chunk === 'VP8X' && view.length >= 30) {
				const width = 1 + view.readUIntLE(24, 3);
				const height = 1 + view.readUIntLE(27, 3);
				return { width, height };
			}
			if (chunk === 'VP8 ' && view.length >= 30) {
				const width = view.readUInt16LE(26) & 0x3fff;
				const height = view.readUInt16LE(28) & 0x3fff;
				return { width, height };
			}
			if (chunk === 'VP8L' && view.length >= 25) {
				const bits = view.readUInt32LE(21);
				const width = (bits & 0x3fff) + 1;
				const height = ((bits >> 14) & 0x3fff) + 1;
				return { width, height };
			}
		}
	} catch { /* unknown dimensions are fine */ }
	return null;
}

const EXT_MIME = new Map([
	['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['webp', 'image/webp'], ['gif', 'image/gif'],
	['md', 'text/markdown'], ['markdown', 'text/markdown'], ['txt', 'text/plain'], ['log', 'text/plain'],
	['json', 'application/json'], ['csv', 'text/csv'], ['pdf', 'application/pdf'], ['zip', 'application/zip'],
	['html', 'text/html'], ['htm', 'text/html'], ['svg', 'image/svg+xml'], ['js', 'text/javascript'],
	['ts', 'text/plain'], ['py', 'text/plain'], ['yaml', 'text/plain'], ['yml', 'text/plain'],
]);

export function guessMimeType(buffer, name) {
	const detected = buffer ? sniffImageType(buffer) : null;
	if (detected) return detected;
	const ext = path.extname(String(name || '')).slice(1).toLowerCase();
	return EXT_MIME.get(ext) ?? 'application/octet-stream';
}

/** Split a transcript into message-bounded parts (<=100 messages, <=8 MiB each). */
export function buildTranscriptParts(messages, base = {}) {
	const parts = [];
	let current = [];
	let size = 0;
	const flush = () => {
		if (current.length === 0) return;
		parts.push(current);
		current = [];
		size = 0;
	};
	for (const message of messages) {
		const messageBytes = Buffer.byteLength(JSON.stringify(message), 'utf8');
		if (messageBytes > PART_SINGLE_BYTES) {
			const error = new Error('Сообщение слишком большое для синхронизации');
			error.code = 'transcript_message_too_large';
			throw error;
		}
		const large = messageBytes > PART_BYTES - 2048;
		if (current.length >= PART_MESSAGES || (!large && size + messageBytes > PART_BYTES - 2048)) flush();
		current.push(message);
		size += messageBytes;
		if (large) flush();
	}
	flush();
	if (parts.length === 0) parts.push([]);
	return parts.map((list, index) => ({
		...base,
		part: index + 1,
		parts: parts.length,
		messages: list,
	}));
}

function deepClone(value) { return structuredClone(value); }

export class RemoteChats {
	constructor({ service }) {
		this.service = service;
		this.store = service.store;
		this.runtime = service.runtime;
		this.log = (line) => { try { service.log(`[remote] ${line}`); } catch { /* ignore */ } };
		this.timer = null;
		this.eventOff = null;
		this.dirty = new Set();
		this.dirtyGen = new Map();
		this.syncing = new Map();
		this.retryAt = new Map();
		this.catalogInFlight = null;
		this.capabilitiesInFlight = null;
		this.nextCapabilitiesAt = 0;
		this.nextCatalogAt = 0;
		this.lastSessions = [];
		this.lastSessionsAt = 0;
		this.lastCapabilities = null;
		this.lastOptions = null;
		this.lastPublishedEnabled = null;
		this.projectMap = new Map();
		this.uploadCache = new Map();
		this.inflight = new Map();
		this.runSlots = new Set();
		this.tickRunning = false;
		this.commandTickTimer = null;
		this.started = false;
		this.capabilityCooldownUntil = 0;
		this.catalogDirty = false;
	}

	now() { return this.service.now(); }
	api() { return this.service.api(); }

	cfg() {
		const c = this.store.read().config || {};
		return {
			enabled: c.remoteChatsEnabled === true,
			maxParallel: clampInt(c.remoteChatsMaxParallel, 1, 8, 4),
			timeoutMinutes: clampInt(c.remoteChatTimeoutMinutes, 1, 1440, 240),
			syncSeconds: clampInt(c.remoteChatSyncSeconds, 10, 600, 45),
			deniedProjects: Array.isArray(c.remoteChatDeniedProjects) ? c.remoteChatDeniedProjects : [],
			profiles: Array.isArray(c.remoteChatProfiles) && c.remoteChatProfiles.length > 0
				? c.remoteChatProfiles
				: [{ id: 'default', title: 'Обычный', tier: 'standard', options: {} }],
			defaultProfileId: typeof c.remoteChatDefaultProfileId === 'string' ? c.remoteChatDefaultProfileId : 'default',
		};
	}

	remoteState() {
		const state = this.store.read();
		if (!state.remote || typeof state.remote !== 'object') return { serverIds: {}, revisions: {}, createdChats: {}, originRequests: {}, syncErrors: {} };
		for (const key of ['serverIds', 'revisions', 'createdChats', 'originRequests', 'syncErrors']) {
			if (!state.remote[key] || typeof state.remote[key] !== 'object') state.remote[key] = {};
		}
		return state.remote;
	}

	// ───────────────────────── lifecycle ─────────────────────────

	start() {
		if (this.started) return;
		this.started = true;
		try {
			this.eventOff = this.runtime.subscribeSessionEvents((sessionId, event) => this.onSessionEvent(sessionId, event));
		} catch { this.eventOff = null; }
		this.timer = setInterval(() => {
			try { this.heartbeat(); } catch (error) { this.log(`heartbeat: ${error?.message || error}`); }
		}, 1000);
		if (typeof this.timer.unref === 'function') this.timer.unref();
	}

	stop() {
		this.started = false;
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
		if (this.eventOff) { try { this.eventOff(); } catch { /* ignore */ } }
		this.eventOff = null;
	}

	/** Called after every settings change so capabilities are republished immediately. */
	kickCapabilities() {
		this.nextCapabilitiesAt = 0;
		this.capabilityCooldownUntil = 0;
		this.heartbeat();
	}

	/** After pairing/disconnect the in-memory upload cache is no longer valid. */
	resetForAccountChange() {
		this.uploadCache.clear();
		this.dirty.clear();
		this.dirtyGen.clear();
		this.retryAt.clear();
		this.syncing.clear();
		this.projectMap.clear();
		this.lastCapabilities = null;
		this.lastOptions = null;
		this.lastSessions = [];
		this.lastSessionsAt = 0;
		this.nextCapabilitiesAt = 0;
		this.nextCatalogAt = 0;
		this.lastPublishedEnabled = null;
	}

	heartbeat() {
		if (!this.started) return;
		if (!this.service.hasDevice()) return;
		const state = this.store.read();
		if (state.config.paused) return;
		const c = this.cfg();
		const now = this.now();
		if (now >= this.capabilityCooldownUntil && now >= this.nextCapabilitiesAt && !this.capabilitiesInFlight) {
			void this.refreshCapabilities();
		}
		if (c.enabled && now >= this.nextCatalogAt && !this.catalogInFlight) {
			void this.syncCatalog().catch(() => {});
		}
		this.pumpTranscripts();
		this.tickCommands().catch((error) => this.log(`tick: ${error?.message || error}`));
	}

	onSessionEvent(sessionId, event) {
		if (!sessionId || !event) return;
		const c = this.cfg();
		if (!c.enabled) return;
		const type = String(event.type ?? '');
		if (type === 'turn/start') {
			this.markDirty(sessionId);
			this.catalogSoon();
		} else if (type === 'turn/end') {
			this.markDirty(sessionId);
			this.catalogSoon();
		} else if (type === 'user/message' && event.data?.source?.kind === 'user') {
			this.markDirty(sessionId);
		} else if (type === 'session/title') {
			this.catalogSoon();
		}
	}

	catalogSoon(delayMs = 300) {
		this.nextCatalogAt = Math.min(this.nextCatalogAt || Infinity, this.now() + delayMs);
		this.catalogDirty = true;
	}

	markDirty(sessionId) {
		if (typeof sessionId !== 'string' || sessionId === '') return;
		this.dirty.add(sessionId);
		this.dirtyGen.set(sessionId, (this.dirtyGen.get(sessionId) ?? 0) + 1);
	}

	// ───────────────────────── capabilities ─────────────────────────

	async getSessions(maxAgeMs = 5000) {
		const now = this.now();
		if (this.lastSessions.length > 0 && now - this.lastSessionsAt < maxAgeMs) return this.lastSessions;
		try {
			const items = await this.runtime.listSessions();
			this.lastSessions = Array.isArray(items) ? items : [];
			this.lastSessionsAt = now;
			return this.lastSessions;
		} catch { return this.lastSessions; }
	}

	/** An ordinary visible root chat, not a service session or an empty draft. */
	isReadableSession(item) {
		if (!item || typeof item.sessionId !== 'string' || item.sessionId === '') return false;
		if (item.origin === 'subagent' || item.origin === 'side') return false;
		if (item.blank === true && item.running !== true) return false;
		return true;
	}

	async buildProjectList(sessions = null) {
		const list = Array.isArray(sessions) ? sessions : await this.getSessions(1000);
		// Every folder/project the user already has in DSH (workspaceRegistry or a
		// session cwd) is startable by default. The settings list is an opt-out
		// deny list, not an allowlist: an added DSH project needs no extra tick.
		const denied = new Set(this.cfg().deniedProjects.map((key) => String(key)));
		const map = new Map();
		const add = (projectPath, title) => {
			if (typeof projectPath !== 'string' || projectPath.trim() === '') return;
			const desc = projectDescriptor(projectPath);
			if (!desc) return;
			const existing = map.get(desc.project_key);
			const canStart = !denied.has(desc.project_key);
			if (existing) {
				if (title && (!existing.project_title || existing.project_title === desc.project_title)) existing.project_title = title;
				existing.can_start = existing.can_start || canStart;
				return;
			}
			map.set(desc.project_key, {
				project_key: desc.project_key,
				project_title: title || desc.project_title,
				project_path: desc.project_path,
				can_read: true,
				can_start: canStart,
			});
		};
		let workspaces = [];
		try { workspaces = await this.runtime.listWorkspaces(); } catch { workspaces = []; }
		for (const ws of workspaces) add(ws?.path, ws?.title);
		for (const item of list) {
			if (!this.isReadableSession(item)) continue;
			add(item.cwd, undefined);
		}
		// A project ceases to be startable only when explicitly denied; never
		// invent a path and never accept one from the network.
		for (const entry of map.values()) entry.can_start = !denied.has(entry.project_key);
		this.projectMap = map;
		return [...map.values()].sort((a, b) => String(a.project_title).localeCompare(String(b.project_title), 'ru'));
	}

	_profilesForCapabilities(options) {
		const c = this.cfg();
		const presetIds = new Set(options.agent_presets.map((item) => item.id));
		const accessIds = new Set(options.access_modes.map((item) => item.id));
		const profiles = [];
		for (const raw of c.profiles) {
			if (!raw || typeof raw !== 'object') continue;
			const id = typeof raw.id === 'string' && raw.id !== '' ? raw.id : uuid();
			const title = typeof raw.title === 'string' && raw.title !== '' ? raw.title : id;
			const optionsIn = isPlainObject(raw.options) ? raw.options : {};
			const optionOut = {};
			let available = true;
			if (typeof optionsIn.agent_preset === 'string' && optionsIn.agent_preset !== '') {
				optionOut.agent_preset = optionsIn.agent_preset;
				if (!presetIds.has(optionsIn.agent_preset)) available = false;
			}
			if (typeof optionsIn.access_mode === 'string' && optionsIn.access_mode !== '') {
				optionOut.access_mode = optionsIn.access_mode;
				if (!accessIds.has(optionsIn.access_mode)) available = false;
			}
			if (isPlainObject(optionsIn.model) && typeof optionsIn.model.provider === 'string' && typeof optionsIn.model.model === 'string') {
				const modelIn = optionsIn.model;
				optionOut.model = { provider: modelIn.provider, model: modelIn.model };
				if (typeof modelIn.reasoning_effort === 'string' && modelIn.reasoning_effort !== '') optionOut.model.reasoning_effort = modelIn.reasoning_effort;
				const known = options.models.find((item) => item.provider === modelIn.provider && item.model === modelIn.model);
				if (!known) available = false;
				else if (optionOut.model.reasoning_effort && !known.reasoning_efforts.includes(optionOut.model.reasoning_effort)) available = false;
			}
			profiles.push({
				id, title,
				tier: typeof raw.tier === 'string' && raw.tier !== '' ? raw.tier : 'standard',
				available,
				options: optionOut,
			});
		}
		const defaultProfileId = profiles.some((p) => p.id === c.defaultProfileId) ? c.defaultProfileId : (profiles[0]?.id ?? null);
		return { profiles, default_profile_id: defaultProfileId };
	}

	_optionsForCapabilities(raw) {
		const presets = (raw?.agentPresets ?? []).map((item) => ({ id: item.id, title: item.title }));
		const permissions = raw?.permissions;
		const accessModes = (permissions?.options ?? []).map((item) => ({
			id: item.id, title: item.title,
			...(item.id === 'auto' ? { experimental: true } : {}),
			...(item.description ? { description: item.description } : {}),
		}));
		const models = (raw?.models?.models ?? []).map((item) => ({
			provider: item.provider, model: item.model, title: item.title, reasoning_efforts: item.reasoning_efforts,
		}));
		return { agent_presets: presets, access_modes: accessModes, models };
	}

	buildCapabilitiesPayload(projects, options) {
		const c = this.cfg();
		const { profiles, default_profile_id } = this._profilesForCapabilities(options);
		return {
			enabled: c.enabled,
			max_parallel_runs: c.maxParallel,
			attachments: {
				enabled: c.enabled,
				max_per_message: MAX_ATTACHMENTS_PER_MESSAGE,
				max_image_bytes: MAX_IMAGE_BYTES,
				max_file_bytes: MAX_FILE_BYTES,
				max_total_bytes: MAX_TOTAL_BYTES,
				image_media_types: [...IMAGE_MEDIA_TYPES],
			},
			projects,
			profiles,
			default_profile_id,
			options,
		};
	}

	async refreshCapabilities() {
		if (this.capabilitiesInFlight) return this.capabilitiesInFlight;
		const run = (async () => {
			if (!this.service.hasDevice()) return;
			let sessions = await this.getSessions(1000);
			if (sessions.length === 0) { try { sessions = await this.runtime.listSessions(); this.lastSessions = sessions; this.lastSessionsAt = this.now(); } catch { /* keep */ } }
			const [projects, rawOptions] = await Promise.all([
				this.buildProjectList(sessions),
				this.runtime.availableLaunchOptions(),
			]);
			const options = this._optionsForCapabilities(rawOptions);
			const payload = this.buildCapabilitiesPayload(projects, options);
			this.lastCapabilities = payload;
			this.lastOptions = options;
			try {
				await this.api().putChatCapabilities(payload);
				this.store.update((s) => { s.remote.capabilitiesAt = this.service.iso(); });
				this.lastPublishedEnabled = payload.enabled;
				this.nextCapabilitiesAt = this.now() + CAPABILITIES_TTL_MS;
			} catch (error) {
				const status = error instanceof AsqieApiError ? error.status : 0;
				if (status === 404 || status === 405) {
					this.capabilityCooldownUntil = this.now() + 5 * 60_000;
				} else if (error instanceof AsqieApiError && error.retryable) {
					this.nextCapabilitiesAt = this.now() + 30_000;
				} else {
					this.nextCapabilitiesAt = this.now() + 60_000;
				}
				this.log(`capabilities: ${error?.message || error}`);
			}
		})();
		this.capabilitiesInFlight = run;
		try { await run; } finally { if (this.capabilitiesInFlight === run) this.capabilitiesInFlight = null; }
	}

	// ───────────────────────── catalog sync ─────────────────────────

	async syncCatalog() {
		if (this.catalogInFlight) return this.catalogInFlight;
		const run = (async () => {
			if (!this.service.hasDevice()) return;
			const c = this.cfg();
			if (!c.enabled) return;
			const state = this.store.read();
			let sessions;
			try { sessions = await this.runtime.listSessions(); this.lastSessions = Array.isArray(sessions) ? sessions : []; this.lastSessionsAt = this.now(); }
			catch (error) { this.log(`catalog sessions: ${error?.message || error}`); this.nextCatalogAt = this.now() + 15_000; return; }
			const readable = this.lastSessions.filter((item) => this.isReadableSession(item));
			const ids = readable.map((item) => item.sessionId);
			const titles = await this.runtime.readTitles(ids);
			const remote = this.remoteState();
			const previousIds = Array.isArray(state.remote.lastCatalogIds) ? state.remote.lastCatalogIds : [];
			const idSet = new Set(ids);
			const removed = previousIds.filter((id) => !idSet.has(id));
			const chunks = [];
			for (let i = 0; i < readable.length; i += 200) chunks.push(readable.slice(i, i + 200));
			if (chunks.length === 0) chunks.push([]);
			const freshById = new Map();
			for (const chunk of chunks) {
				const chats = chunk.map((item) => {
					const rev = remote.revisions[item.sessionId] ?? null;
					const cwd = typeof item.cwd === 'string' ? item.cwd : '';
					const desc = cwd ? projectDescriptor(cwd) : null;
					const title = titles.get(item.sessionId)
						?? (typeof rev?.title === 'string' && rev.title !== '' ? rev.title : null)
						?? (item.blank === true ? 'Новый чат' : 'Чат DSH');
					const entry = {
						local_session_id: item.sessionId,
						title: truncateChars(title, 200),
						project_key: desc?.project_key ?? projectKeyForLabel('dsh'),
						project_title: desc?.project_title ?? 'DSH',
						project_path: desc?.project_path ?? null,
						created_at: rev?.createdAt ?? null,
						updated_at: isoFromMs(item.updatedAt),
						last_message_at: rev?.lastMessageAt ?? null,
						running: item.running === true,
						message_count: rev?.messageCount ?? 0,
						transcript_revision: rev?.revision ?? null,
						created_by_command_id: remote.createdChats[item.sessionId] ?? null,
					};
					const syncError = remote.syncErrors?.[item.sessionId];
					if (typeof syncError === 'string' && syncError !== '') entry.sync_error = truncateChars(syncError, 500);
					return entry;
				});
				let response;
				try {
					response = await this.api().syncChats({
						chats,
						removed_local_session_ids: chunk === chunks[0] ? removed : [],
					});
				} catch (error) {
					if (!this.service.noteAuthFailure(error)) {
						const delay = error instanceof AsqieApiError && error.status === 429 ? (error.retryAfterMs || 5000) : 15_000;
						this.nextCatalogAt = this.now() + delay;
					}
					this.log(`catalog: ${error?.message || error}`);
					return;
				}
				for (const row of Array.isArray(response?.chats) ? response.chats : []) {
					if (!row || typeof row.local_session_id !== 'string' || typeof row.id !== 'string') continue;
					freshById.set(row.local_session_id, row);
				}
			}
			const now = this.now();
			this.store.update((s) => {
				if (!s.remote.serverIds || typeof s.remote.serverIds !== 'object') s.remote.serverIds = {};
				for (const [localId, row] of freshById) s.remote.serverIds[localId] = row.id;
				for (const gone of removed) {
					delete s.remote.serverIds[gone];
					if (s.remote.revisions) delete s.remote.revisions[gone];
					if (s.remote.createdChats) delete s.remote.createdChats[gone];
					if (s.remote.syncErrors) delete s.remote.syncErrors[gone];
				}
				s.remote.lastCatalogIds = ids;
				s.remote.catalogAt = this.service.iso(now);
			});
			// Decide which chats need a fresh transcript read.
			for (const item of readable) {
				const row = freshById.get(item.sessionId);
				const rev = remote.revisions[item.sessionId] ?? null;
				if (!row) continue;
				const stored = row.stored_revision ?? null;
				const running = item.running === true;
				const updatedMs = Number(item.updatedAt) || 0;
				if (!rev) this.markDirty(item.sessionId);
				else if (stored !== rev.revision) this.markDirty(item.sessionId);
				else if (running !== (rev.running === true)) this.markDirty(item.sessionId);
				else if (!running && (Number(rev.updatedAtMs) || 0) !== updatedMs) this.markDirty(item.sessionId);
			}
			this.nextCatalogAt = now + c.syncSeconds * 1000;
			this.catalogDirty = false;
		})();
		this.catalogInFlight = run;
		try { return await run; } finally { if (this.catalogInFlight === run) this.catalogInFlight = null; }
	}

	// ───────────────────────── transcript sync ─────────────────────────

	pumpTranscripts() {
		if (this.dirty.size === 0) return;
		const now = this.now();
		for (const sessionId of [...this.dirty]) {
			if (this.syncing.size >= SYNC_MAX_CONCURRENCY) break;
			if (this.syncing.has(sessionId)) continue;
			if ((this.retryAt.get(sessionId) ?? 0) > now) continue;
			const remote = this.remoteState();
			if (!remote.serverIds?.[sessionId]) { this.catalogSoon(1000); continue; }
			const generation = this.dirtyGen.get(sessionId) ?? 0;
			const promise = this.syncTranscript(sessionId)
				.then((ok) => {
					if (ok && (this.dirtyGen.get(sessionId) ?? 0) === generation) this.dirty.delete(sessionId);
				})
				.catch((error) => {
					const retryable = error instanceof AsqieApiError && error.retryable;
					if (retryable) {
						this.retryAt.set(sessionId, this.now() + 15_000);
					} else {
						this.log(`transcript ${sessionId}: ${error?.message || error}`);
						this.retryAt.set(sessionId, this.now() + 60_000);
						if (error instanceof AsqieApiError && [422, 413, 415].includes(error.status)) {
							// A rejected snapshot is shown as a visible sync error
							// instead of being re-uploaded in a tight loop. The next
							// session event (or a manual refresh) retries it.
							void this.recordSyncError(sessionId, error.message || 'Ошибка синхронизации');
							if ((this.dirtyGen.get(sessionId) ?? 0) === generation) this.dirty.delete(sessionId);
						}
					}
				})
				.finally(() => { this.syncing.delete(sessionId); });
			this.syncing.set(sessionId, promise);
		}
	}

	async _resolveDescriptor(descriptor, cwd) {
		const source = descriptor._source;
		let data;
		let kind = descriptor.kind === 'image' ? 'image' : 'file';
		let name = descriptor.name || 'file';
		let mime = descriptor.mime_type || null;
		let width = descriptor.width;
		let height = descriptor.height;
		if (source?.type === 'attachment') {
			try {
				if (source.blockType === 'image') {
					const stored = await this.runtime.readImageAttachment(source.ref);
					data = Buffer.from(stored.data);
					kind = 'image';
					mime = source.ref.mediaType || sniffImageType(data);
					width = source.ref.width ?? width;
					height = source.ref.height ?? height;
					if (!name && source.ref.name) name = source.ref.name;
				} else {
					data = Buffer.from(await this.runtime.readFileAttachment(source.ref));
					kind = 'file';
					mime = guessMimeType(data, name);
				}
			} catch (error) {
				throw Object.assign(new Error('Вложение DSH недоступно'), { attachmentCode: 'attachment_unavailable' });
			}
		} else if (source?.type === 'path') {
			const absolute = source.path;
			let real;
			try { real = fs.realpathSync(absolute); } catch { throw Object.assign(new Error('Файл не найден'), { attachmentCode: 'attachment_unavailable' }); }
			let stat;
			try { stat = fs.statSync(real); } catch { throw Object.assign(new Error('Файл недоступен'), { attachmentCode: 'attachment_unavailable' }); }
			if (!stat.isFile()) throw Object.assign(new Error('Не файл'), { attachmentCode: 'attachment_unavailable' });
			if (source.via === 'markdown' && cwd) {
				let realCwd;
				try { realCwd = fs.realpathSync(cwd); } catch { realCwd = path.resolve(cwd); }
				const rel = path.relative(realCwd, real);
				if (rel === '' || rel.startsWith(`..${path.sep}`) || rel === '..' || path.isAbsolute(rel)) {
					throw Object.assign(new Error('Ссылка выходит за пределы рабочей папки'), { attachmentCode: 'attachment_unavailable' });
				}
			}
			const limit = kind === 'image' ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
			if (stat.size > limit) throw Object.assign(new Error('Файл слишком большой'), { attachmentCode: 'attachment_too_large' });
			try { data = fs.readFileSync(real); } catch { throw Object.assign(new Error('Файл не читается'), { attachmentCode: 'attachment_unavailable' }); }
		} else {
			throw Object.assign(new Error('Неизвестный источник вложения'), { attachmentCode: 'attachment_unavailable' });
		}
		const detected = sniffImageType(data);
		if (detected) {
			kind = 'image';
			mime = detected;
			const dims = imageDimensions(data, detected);
			if (dims) { width = dims.width; height = dims.height; }
		} else {
			kind = 'file';
			if (!mime || mime.startsWith('image/')) mime = guessMimeType(data, name);
		}
		const limit = kind === 'image' ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
		if (data.length > limit) throw Object.assign(new Error('Вложение слишком большое'), { attachmentCode: 'attachment_too_large' });
		const sha256 = sha256Hex(data);
		return { data, kind, name: path.basename(String(name || 'file')), mime_type: mime || 'application/octet-stream', bytes: data.length, width: kind === 'image' ? width ?? null : undefined, height: kind === 'image' ? height ?? null : undefined, sha256 };
	}

	async _uploadResolved(resolved) {
		const cached = this.uploadCache.get(resolved.sha256);
		if (cached) return cached;
		const response = await this.api().uploadChatAttachment({ data: resolved.data, name: resolved.name, mimeType: resolved.mime_type });
		const attachment = response?.attachment ?? response;
		if (!attachment || typeof attachment.id !== 'string' || attachment.id === '') {
			throw new AsqieApiError({ status: 200, code: 'invalid_response', message: 'Сервер не вернул вложение' });
		}
		this.uploadCache.set(resolved.sha256, attachment);
		return attachment;
	}

	async enrichMessages(messages, cwd) {
		for (const message of messages) {
			const errors = Array.isArray(message.attachment_errors) ? [...message.attachment_errors] : [];
			const outgoing = [];
			const seen = new Set();
			let totalBytes = 0;
			for (const descriptor of Array.isArray(message.attachments) ? message.attachments : []) {
				if (outgoing.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
					errors.push({ code: 'attachment_too_many' });
					break;
				}
				let resolved;
				try {
					resolved = await this._resolveDescriptor(descriptor, cwd);
				} catch (error) {
					const code = error?.attachmentCode || 'attachment_unavailable';
					this.log(`attachment resolve failed: ${code}`);
					errors.push({ code });
					continue;
				}
				if (seen.has(resolved.sha256)) continue;
				if (totalBytes + resolved.bytes > MAX_TOTAL_BYTES) {
					errors.push({ code: 'attachment_too_large' });
					continue;
				}
				try {
					const uploaded = await this._uploadResolved(resolved);
					seen.add(resolved.sha256);
					totalBytes += resolved.bytes;
					outgoing.push(publicAttachment({
						...descriptor,
						kind: uploaded.kind ?? resolved.kind,
						name: uploaded.name ?? resolved.name,
						mime_type: uploaded.mime_type ?? resolved.mime_type,
						bytes: uploaded.bytes ?? resolved.bytes,
						sha256: uploaded.sha256 ?? resolved.sha256,
						width: uploaded.width ?? resolved.width,
						height: uploaded.height ?? resolved.height,
					}, uploaded.id));
				} catch (error) {
					if (error instanceof AsqieApiError && error.retryable) throw error;
					const code = error instanceof AsqieApiError && typeof error.code === 'string' && error.code.startsWith('attachment_')
						? error.code : 'attachment_unavailable';
					this.log(`attachment upload failed: ${code}`);
					errors.push({ code });
				}
			}
			message.attachments = outgoing;
			message.attachment_errors = errors;
		}
		return messages;
	}

	async recordSyncError(sessionId, message) {
		const text = truncateChars(String(message || 'Ошибка синхронизации'), 400);
		this.store.update((s) => {
			if (!s.remote.syncErrors || typeof s.remote.syncErrors !== 'object') s.remote.syncErrors = {};
			s.remote.syncErrors[sessionId] = text;
		});
		this.catalogSoon(1500);
	}

	async syncTranscript(sessionId) {
		const c = this.cfg();
		if (!c.enabled) return false;
		const chatId = this.remoteState().serverIds?.[sessionId];
		if (!chatId) return false;
		const logPromise = this.runtime.readSessionLog(sessionId);
		const [log, liveState] = await Promise.all([
			logPromise, this.runtime.sessionState?.(sessionId).catch(() => null) ?? Promise.resolve(null),
		]);
		const header = log?.session ?? {};
		const summaryItem = this.lastSessions.find((item) => item.sessionId === sessionId);
		const cwd = typeof header.cwd === 'string' && header.cwd !== ''
			? header.cwd
			: (typeof summaryItem?.cwd === 'string' ? summaryItem.cwd : '');
		const remote = this.remoteState();
		const normalized = normalizeTranscript(log?.events ?? [], {
			cwd,
			resolveOriginRunId: (requestId) => remote.originRequests?.[requestId] ?? null,
		});
		for (const message of normalized.messages) {
			if ([...message.text].length > TRANSCRIPT_TEXT_LIMIT) {
				await this.recordSyncError(sessionId, 'Ответ превышает допустимый размер сообщения — чат не синхронизирован');
				return false;
			}
		}
		let messages = normalized.messages;
		try {
			messages = await this.enrichMessages(messages, cwd);
		} catch (error) {
			throw error; // retryable upload/transport failures bubble up
		}
		const dto = messages.map(transportMessage);
		const revision = `sha256:${sha256Hex(JSON.stringify(dto))}`;
		const running = liveState ? liveState.running === true : (this.lastSessions.find((item) => item.sessionId === sessionId)?.running === true);
		const prev = remote.revisions[sessionId] ?? null;
		const lastMessage = dto.length > 0 ? dto[dto.length - 1] : null;
		const earlier = dto.length > 1 ? dto[dto.length - 2] : null;
		const previewSource = lastMessage ?? null;
		const previewText = previewSource ? (previewSource.text || (previewSource.attachments?.length ? 'Вложение' : '')) : '';
		const info = {
			revision, running,
			messageCount: dto.length,
			updatedAtMs: this.now(),
			lastMessageAt: previewSource?.created_at ?? earlier?.created_at ?? null,
			createdAt: isoFromMs(header.createdAt),
			title: typeof header.title === 'string' ? header.title : undefined,
		};
		if (prev && prev.revision === revision && (prev.running === true) === running) {
			// Nothing visible changed; refresh only the bookkeeping fields.
			this.store.update((s) => {
				s.remote.revisions[sessionId] = { ...prev, ...info, updatedAtMs: prev.updatedAtMs };
				if (s.remote.syncErrors) delete s.remote.syncErrors[sessionId];
			});
			return true;
		}
		const snapshotId = uuid();
		const base = { snapshot_id: snapshotId, revision, running };
		let parts;
		try {
			parts = buildTranscriptParts(dto, base);
		} catch (error) {
			await this.recordSyncError(sessionId, error?.message || 'Слишком большой снимок чата');
			return false;
		}
		// Retry once on a stale snapshot or a forgotten attachment id.
		for (let attempt = 0; attempt < 2; attempt += 1) {
			try {
				let lastResponse = null;
				for (const part of parts) {
					lastResponse = await this.api().postTranscript(chatId, part);
				}
				if (!lastResponse?.complete) {
					throw new AsqieApiError({ status: 200, code: 'invalid_response', message: 'Сервер не подтвердил снимок' });
				}
				this.store.update((s) => {
					s.remote.revisions[sessionId] = info;
					if (s.remote.syncErrors) delete s.remote.syncErrors[sessionId];
				});
				return true;
			} catch (error) {
				if (!(error instanceof AsqieApiError)) throw error;
				if (error.status === 409 || error.code === 'stale_snapshot') {
					if (attempt === 0) { this.uploadCache.clear(); continue; }
				}
				if (attempt === 0 && ['attachment_not_found', 'attachment_expired', 'attachment_unavailable'].includes(error.code)) {
					this.uploadCache.clear();
					// Re-upload descriptors through a fresh pass: keep it simple and reopen the chat later.
					this.markDirty(sessionId);
					this.retryAt.set(sessionId, this.now() + 10_000);
					throw error;
				}
				throw error;
			}
		}
		return false;
	}

	// ───────────────────────── commands ─────────────────────────

	commands() {
		const state = this.store.read();
		return Object.values(state.commands ?? {}).filter((cmd) => cmd && !cmd.done && isChatCommand(cmd.type));
	}

	async tickCommands() {
		if (this.tickRunning) return;
		if (!this.started) return;
		const c = this.cfg();
		if (!this.service.hasDevice()) return;
		this.tickRunning = true;
		try {
			const now = this.now();
			const commands = this.commands();
			const sorted = commands
				.filter((cmd) => (cmd.nextAttemptAt ?? 0) <= now)
				// Stable sort: server creation time first, then the order the
				// commands entered the durable inbox (insertion order of state.commands).
				.sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')));

			// 1. Finish commands whose outcome is already known (ack retry) or fail them when disabled.
			for (const cmd of sorted) {
				if (this.inflight.has(cmd.id)) continue;
				if (cmd.executionStatus === 'succeeded' || cmd.executionStatus === 'failed') {
					this.launch(cmd.id, () => this.finalizeKnown(cmd.id));
					continue;
				}
				if (!c.enabled) {
					this.launch(cmd.id, () => this.failCommand(cmd.id, 'Удалённые чаты выключены на этом устройстве', 'chat_disabled'));
				}
			}
			if (!c.enabled) return;

			// 2. chat.refresh is fast and never waits for a run slot.
			for (const cmd of sorted) {
				if (this.inflight.has(cmd.id) || cmd.type !== 'chat.refresh') continue;
				this.launch(cmd.id, () => this.runRefresh(cmd.id));
			}

			// 3. chat.message / chat.start: FIFO into free slots with a per-session lock.
			for (const cmd of sorted) {
				if (this.inflight.has(cmd.id) || cmd.type === 'chat.refresh') continue;
				if (this.runSlots.size >= c.maxParallel) break;
				const sessionId = this.sessionForCommand(cmd);
				if (cmd.type === 'chat.message') {
					if (!sessionId) { this.launch(cmd.id, () => this.failCommand(cmd.id, 'В команде нет чата для доставки')); continue; }
					if (this.lockedSession(sessionId)) continue;
				}
				this.launch(cmd.id, () => this.runChatCommand(cmd.id), sessionId);
			}
		} finally {
			this.tickRunning = false;
		}
	}

	/** Run one command task with slot/lock bookkeeping. */
	launch(commandId, task, sessionId = null) {
		if (this.inflight.has(commandId)) return;
		const promise = (async () => {
			if (sessionId) this.runSlots.add(commandId);
			try {
				await task();
			} catch (error) {
				await this.handleRunError(commandId, error);
			} finally {
				if (sessionId) this.runSlots.delete(commandId);
				this.inflight.delete(commandId);
			}
		})();
		this.inflight.set(commandId, promise);
	}

	lockedSession(sessionId) {
		for (const commandId of this.runSlots) {
			const cmd = this.store.read().commands?.[commandId];
			if (!cmd) continue;
			if (this.sessionForCommand(cmd) === sessionId) return true;
		}
		return false;
	}

	sessionForCommand(cmd) {
		const fromRemote = cmd?.remote?.sessionId;
		if (typeof fromRemote === 'string' && fromRemote !== '') return fromRemote;
		const payload = cmd?.payload ?? {};
		if (typeof payload.local_session_id === 'string' && payload.local_session_id !== '') return payload.local_session_id;
		return null;
	}

	async handleRunError(commandId, error) {
		if (error instanceof AsqieApiError && this.service.noteAuthFailure(error)) return;
		const cmd = this.store.read().commands?.[commandId];
		if (!cmd || cmd.done) return;
		const attempts = (cmd.attempts ?? 0) + 1;
		const retryable = error instanceof AsqieApiError && error.retryable;
		if (retryable) {
			const delay = error.status === 429 ? (error.retryAfterMs || 5000) : Math.min(60000, 1000 * 2 ** Math.min(attempts, 6));
			this.service._patchCommand(commandId, { attempts, nextAttemptAt: this.now() + delay, lastError: this.service.humanError(error) });
			return;
		}
		this.log(`command ${commandId.slice(0, 8)}: ${error?.message || error}`);
		try {
			await this.failCommand(commandId, error?.message || String(error), typeof error?.code === 'string' ? error.code : 'failed');
		} catch (inner) {
			this.service._patchCommand(commandId, { attempts, nextAttemptAt: this.now() + 10_000, lastError: inner?.message || String(inner) });
		}
	}

	async _ensureReceived(commandId) {
		let cmd = this.store.read().commands?.[commandId];
		if (!cmd) throw new Error('Команда не найдена');
		if (cmd.remoteStatus) return cmd;
		await this.api().ack(commandId, { status: 'received' });
		this.service._patchCommand(commandId, { remoteStatus: 'received', lastError: null, nextAttemptAt: 0 });
		return this.store.read().commands[commandId];
	}

	async _ensureStarted(commandId) {
		let cmd = this.store.read().commands?.[commandId];
		if (cmd.remoteStatus === 'started' || cmd.remoteStatus === 'completed' || cmd.done) return cmd;
		await this._ensureReceived(commandId);
		this.service._patchCommand(commandId, { startAckPending: true });
		await this.api().ack(commandId, { status: 'started' });
		this.service._patchCommand(commandId, { remoteStatus: 'started', startAckPending: false, lastError: null, nextAttemptAt: 0 });
		return this.store.read().commands[commandId];
	}

	async _ackOutcome(commandId, ok, message) {
		const cmd = this.store.read().commands?.[commandId];
		if (!cmd || cmd.done) return;
		const short = message ? truncateChars(String(message), 300) : null;
		const status = ok ? 'completed' : 'failed';
		if (status === 'failed' && (!cmd.remoteStatus || cmd.remoteStatus === 'received')) {
			if (!cmd.remoteStatus) await this._ensureReceived(commandId);
			const body = { status: 'failed' };
			if (short) body.message = short;
			await this.api().ack(commandId, body);
		} else {
			await this._ensureStarted(commandId);
			const body = { status };
			if (status === 'failed' && short) body.message = short;
			await this.api().ack(commandId, body);
		}
		this.service._patchCommand(commandId, {
			remoteStatus: status, done: true, executionStatus: ok ? 'succeeded' : 'failed',
			message: ok ? null : short, startAckPending: false, nextAttemptAt: 0, lastError: null,
		});
		this.store.update((s) => { s.stats.commandsCompleted = (s.stats.commandsCompleted ?? 0) + 1; });
		this._scrubCommand(commandId);
		this._afterCommand(commandId);
	}

	/** Remove user text from a finished durable command record. */
	_scrubCommand(commandId) {
		const cmd = this.store.read().commands?.[commandId];
		if (!cmd) return;
		const payload = isPlainObject(cmd.payload) ? { ...cmd.payload } : {};
		delete payload.text;
		delete payload.attachments;
		const remote = isPlainObject(cmd.remote) ? { ...cmd.remote, requestId: cmd.remote.requestId ?? null, sessionId: cmd.remote.sessionId ?? null } : undefined;
		this.service._patchCommand(commandId, { payload, ...(remote ? { remote } : {}) });
	}

	_afterCommand(commandId) {
		const cmd = this.store.read().commands?.[commandId];
		if (!cmd) return;
		const sessionId = cmd.remote?.sessionId ?? (cmd.type === 'chat.refresh' ? cmd.payload?.local_session_id : null)
			?? (cmd.type === 'chat.message' ? cmd.payload?.local_session_id : null);
		if (typeof sessionId === 'string' && sessionId !== '') this.markDirty(sessionId);
		this.catalogSoon(500);
	}

	async finalizeKnown(commandId) {
		const cmd = this.store.read().commands?.[commandId];
		if (!cmd || cmd.done) return;
		const ok = cmd.executionStatus === 'succeeded';
		await this._ackOutcome(commandId, ok, cmd.message || 'Не удалось выполнить команду');
	}

	async failCommand(commandId, message, code = null) {
		const cmd = this.store.read().commands?.[commandId];
		if (!cmd || cmd.done) return;
		const text = truncateChars(String(message || 'Команда не выполнена'), 300);
		this.service._patchCommand(commandId, { executionStatus: 'failed', message: code ? `${code}: ${text}` : text, lastError: null, nextAttemptAt: 0 });
		await this._ackOutcome(commandId, false, code ? `${code}: ${text}` : text);
	}

	async finalizeOutcome(commandId, outcome) {
		if (outcome?.ok) {
			this.service._patchCommand(commandId, { executionStatus: 'succeeded', message: null, nextAttemptAt: 0 });
			await this._ackOutcome(commandId, true, null);
		} else {
			const msg = outcome?.code === 'turn_timeout' ? 'timeout' : (outcome?.error || 'Ход завершился с ошибкой');
			this.service._patchCommand(commandId, { executionStatus: 'failed', message: msg, nextAttemptAt: 0 });
			await this._ackOutcome(commandId, false, msg);
		}
	}

	buildContent(text, attachmentRefs) {
		const content = [];
		if (typeof text === 'string' && text !== '' && text.trim() !== '') content.push({ type: 'text', text });
		for (const ref of attachmentRefs) content.push(ref);
		return content;
	}

	/** Download + import phone attachments into DSH. Returns content blocks after the text. */
	async importAttachments(ids) {
		const blocks = [];
		for (const id of Array.isArray(ids) ? ids : []) {
			if (typeof id !== 'string' || id === '') throw Object.assign(new Error('Некорректный id вложения'), { code: 'attachment_unavailable' });
			let meta;
			try {
				const response = await this.api().getChatAttachment(id);
				meta = response?.attachment ?? response;
			} catch (error) {
				if (error instanceof AsqieApiError && error.status === 404) {
					throw Object.assign(new Error('Вложение недоступно'), { code: 'attachment_unavailable', retryable: false });
				}
				throw error;
			}
			if (!meta || typeof meta !== 'object') throw Object.assign(new Error('Сервер не вернул вложение'), { code: 'attachment_unavailable' });
			if (meta.expires_at && Date.parse(meta.expires_at) <= this.now()) {
				throw Object.assign(new Error('Срок вложения истёк'), { code: 'attachment_expired', retryable: false });
			}
			const expectedSha = typeof meta.sha256 === 'string' ? meta.sha256 : null;
			const maxBytes = meta.kind === 'image' ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
			if (Number(meta.bytes) > maxBytes) throw Object.assign(new Error('Вложение слишком большое'), { code: 'attachment_too_large', retryable: false });
			let downloaded;
			try { downloaded = await this.api().downloadChatAttachment(id); }
			catch (error) {
				if (error instanceof AsqieApiError && (error.status === 404 || error.status === 410)) {
					throw Object.assign(new Error('Вложение больше недоступно'), { code: 'attachment_expired', retryable: false });
				}
				throw error;
			}
			const bytes = downloaded.bytes;
			if (expectedSha && sha256Hex(bytes) !== expectedSha) {
				throw Object.assign(new Error('Контрольная сумма вложения не совпала'), { code: 'attachment_checksum_mismatch', retryable: false });
			}
			const kind = meta.kind === 'image' ? 'image' : 'file';
			const name = typeof meta.name === 'string' && meta.name !== '' ? meta.name : (kind === 'image' ? 'image' : 'file');
			const mediaType = typeof meta.mime_type === 'string' ? meta.mime_type : '';
			try {
				if (kind === 'image' && IMAGE_MEDIA_TYPES.includes(mediaType)) {
					const ref = await this.runtime.saveImageAttachment({ data: new Uint8Array(bytes), mediaType, name });
					blocks.push({ type: 'image', attachment: ref });
				} else {
					const ref = await this.runtime.saveFileAttachment({ data: new Uint8Array(bytes), name });
					blocks.push({ type: 'file', attachment: ref });
				}
			} catch (error) {
				throw Object.assign(new Error('DSH не импортировал вложение'), { code: 'attachment_unavailable', retryable: false });
			}
		}
		return blocks;
	}

	validateTextAndAttachments(payload) {
		const text = typeof payload?.text === 'string' ? payload.text : '';
		const ids = Array.isArray(payload?.attachments) ? payload.attachments.filter((id) => typeof id === 'string' && id !== '') : [];
		if (text.trim() === '' && ids.length === 0) return { ok: false, error: 'Пустое сообщение' };
		if ([...text].length > 100_000) return { ok: false, error: 'Текст сообщения слишком длинный' };
		if (ids.length > MAX_ATTACHMENTS_PER_MESSAGE) return { ok: false, error: 'Слишком много вложений' };
		return { ok: true, text, ids };
	}

	async runRefresh(commandId) {
		const cmd = this.store.read().commands?.[commandId];
		if (!cmd) return;
		const payload = cmd.payload ?? {};
		const sessionId = typeof payload.local_session_id === 'string' ? payload.local_session_id : null;
		await this._ensureReceived(commandId);
		await this._ensureStarted(commandId);
		if (sessionId) {
			this.markDirty(sessionId);
			this.catalogSoon(100);
			await this.syncCatalog().catch(() => {});
			const remote = this.remoteState();
			if (remote.serverIds?.[sessionId]) {
				try { await this.syncTranscript(sessionId); } catch (error) { this.log(`refresh: ${error?.message || error}`); }
			}
		}
		await this.finalizeOutcome(commandId, { ok: true });
	}

	async runChatCommand(commandId) {
		const cmd = this.store.read().commands?.[commandId];
		if (!cmd) return;
		if (cmd.executionStatus === 'succeeded' || cmd.executionStatus === 'failed') {
			await this.finalizeKnown(commandId);
			return;
		}
		if (cmd.type === 'chat.message') await this.runChatMessage(commandId);
		else if (cmd.type === 'chat.start') await this.runChatStart(commandId);
	}

	async runChatMessage(commandId) {
		const cmd = this.store.read().commands?.[commandId];
		if (!cmd) return;
		const payload = cmd.payload ?? {};
		const check = this.validateTextAndAttachments(payload);
		if (!check.ok) { await this.failCommand(commandId, check.error, 'validation_error'); return; }
		const sessionId = typeof payload.local_session_id === 'string' && payload.local_session_id !== '' ? payload.local_session_id : null;
		if (!sessionId) { await this.failCommand(commandId, 'Чат не найден на этом устройстве', 'chat_not_found'); return; }
		await this._ensureReceived(commandId);

		// Durable requestId: command id is also the run id on the server, so the
		// normalized user message can carry origin_run_id without extra mapping.
		const requestId = typeof cmd.remote?.requestId === 'string' && cmd.remote.requestId !== '' ? cmd.remote.requestId : commandId;
		this.service._patchCommand(commandId, { remote: { ...(cmd.remote ?? {}), requestId, sessionId, phase: cmd.remote?.phase ?? 'preparing' } });
		this.store.update((s) => {
			if (!s.remote.originRequests || typeof s.remote.originRequests !== 'object') s.remote.originRequests = {};
			s.remote.originRequests[requestId] = typeof payload.run_id === 'string' && payload.run_id ? payload.run_id : commandId;
			const keys = Object.keys(s.remote.originRequests);
			if (keys.length > 400) for (const key of keys.slice(0, keys.length - 400)) delete s.remote.originRequests[key];
		});

		// A restarted process (started ack sent or prompt already persisted) first
		// checks whether the prompt was admitted. It never sends it twice.
		const alreadySent = cmd.remote?.sent === true || cmd.remoteStatus === 'started'
			|| ['sending', 'accepted', 'waiting'].includes(cmd.remote?.phase);
		if (alreadySent) {
			let outcome;
			try { outcome = await this.runtime.findPromptOutcome(sessionId, requestId); }
			catch { outcome = { found: false }; }
			if (outcome?.found) {
				if (outcome.ended) { await this.finalizeOutcome(commandId, outcome); return; }
				await this._ensureStarted(commandId).catch(() => {});
				const awaited = await this.runtime.waitPromptOutcomeAfterRestart(sessionId, requestId, this.cfg().timeoutMinutes * 60_000);
				await this.finalizeOutcome(commandId, awaited);
				return;
			}
		}

		let blocks;
		try {
			blocks = await this.importAttachments(check.ids);
		} catch (error) {
			if (error instanceof AsqieApiError && error.retryable) throw error;
			await this.failCommand(commandId, error?.message || 'Не удалось получить вложение', error?.code || 'attachment_unavailable');
			return;
		}
		const content = this.buildContent(check.text, blocks);
		this.service._patchCommand(commandId, { remote: { ...(this.store.read().commands[commandId]?.remote ?? {}), requestId, sessionId, phase: 'sending', sent: true } });
		let outcome;
		try {
			outcome = await this.runtime.promptAndAwaitTurn(sessionId, content, this.cfg().timeoutMinutes * 60_000, {
				requestId,
				onAdmitted: async () => {
					this.service._patchCommand(commandId, { remote: { ...(this.store.read().commands[commandId]?.remote ?? {}), requestId, sessionId, phase: 'accepted', sent: true }, nextAttemptAt: 0 });
					try { await this._ensureStarted(commandId); } catch (error) { this.log(`started ack: ${error?.message || error}`); }
				},
			});
		} catch (error) {
			if (error?.code === 'turn_timeout') { await this.finalizeOutcome(commandId, { ok: false, code: 'turn_timeout', error: 'timeout' }); return; }
			// Admission errors: DSH may not have accepted the prompt. Rechecking the
			// log on the next attempt prevents a duplicate.
			throw error;
		}
		await this.finalizeOutcome(commandId, outcome);
	}

	resolveLaunchOptions(launch) {
		const c = this.cfg();
		const defaultProfile = c.profiles.find((profile) => profile?.id === c.defaultProfileId) ?? c.profiles[0] ?? null;
		const base = isPlainObject(defaultProfile?.options) ? defaultProfile.options : {};
		const explicit = isPlainObject(launch) ? launch : {};
		let chosen = {};
		if (typeof explicit.profile_id === 'string' && explicit.profile_id !== '') {
			const profile = c.profiles.find((item) => item?.id === explicit.profile_id);
			if (!profile) throw Object.assign(new Error('Профиль запуска не найден'), { code: 'launch_profile_not_found' });
			// The server's launch snapshot may override individual fields of the
			// profile (e.g. agent_preset) while keeping the rest of the profile.
			const overrides = { ...explicit };
			delete overrides.profile_id;
			chosen = { ...(isPlainObject(profile.options) ? profile.options : {}), ...overrides };
		} else if (typeof explicit.agent_preset === 'string' || typeof explicit.access_mode === 'string' || isPlainObject(explicit.model)) {
			chosen = { ...base, ...explicit };
		} else {
			chosen = base;
		}
		const out = {};
		if (typeof chosen.agent_preset === 'string' && chosen.agent_preset !== '') out.agent_preset = chosen.agent_preset;
		if (typeof chosen.access_mode === 'string' && chosen.access_mode !== '') out.access_mode = chosen.access_mode;
		if (isPlainObject(chosen.model) && typeof chosen.model.provider === 'string' && typeof chosen.model.model === 'string') {
			out.model = { provider: chosen.model.provider, model: chosen.model.model };
			if (typeof chosen.model.reasoning_effort === 'string' && chosen.model.reasoning_effort !== '') out.model.reasoning_effort = chosen.model.reasoning_effort;
		}
		return out;
	}

	async validateLaunch(options) {
		const raw = await this.runtime.availableLaunchOptions();
		if (options.agent_preset && !(raw.agentPresets ?? []).some((preset) => preset.id === options.agent_preset)) {
			return { ok: false, error: `Пресет агента «${options.agent_preset}» недоступен`, code: 'launch_option_unavailable' };
		}
		if (options.access_mode && !(raw.permissions?.options ?? []).some((mode) => mode.id === options.access_mode)) {
			return { ok: false, error: `Режим доступа «${options.access_mode}» недоступен`, code: 'launch_option_unavailable' };
		}
		if (options.model) {
			const model = (raw.models?.models ?? []).find((m) => m.provider === options.model.provider && m.model === options.model.model);
			if (!model) return { ok: false, error: 'Выбранная модель недоступна', code: 'launch_option_unavailable' };
			if (options.model.reasoning_effort && !model.reasoning_efforts.includes(options.model.reasoning_effort)) {
				return { ok: false, error: 'Выбранное усилие рассуждений недоступно для модели', code: 'launch_option_unavailable' };
			}
		}
		return { ok: true };
	}

	async applyLaunch(sessionId, options) {
		if (options.access_mode) await this.runtime.applyPermissionPreset(sessionId, options.access_mode);
		if (options.model) await this.runtime.selectSessionModel(sessionId, options.model);
	}

	async runChatStart(commandId) {
		let cmd = this.store.read().commands?.[commandId];
		const payload = cmd.payload ?? {};
		const check = this.validateTextAndAttachments(payload);
		if (!check.ok) { await this.failCommand(commandId, check.error, 'validation_error'); return; }
		const requestId = typeof cmd.remote?.requestId === 'string' && cmd.remote.requestId !== '' ? cmd.remote.requestId : (typeof payload.request_id === 'string' && payload.request_id !== '' ? payload.request_id : commandId);
		await this._ensureReceived(commandId);

		let remote = cmd.remote ?? {};
		let sessionId = typeof remote.sessionId === 'string' && remote.sessionId !== '' ? remote.sessionId : null;

		if (!sessionId) {
			// Only a known local DSH project is accepted, never a path from the wire.
			// All known workspaces are startable unless the user denied that folder.
			const c = this.cfg();
			const projectKey = typeof payload.project_key === 'string' ? payload.project_key : '';
			let project = this.projectMap.get(projectKey) ?? null;
			if (!project) {
				try { await this.refreshCapabilities(); } catch { /* ignore */ }
				project = this.projectMap.get(projectKey) ?? null;
			}
			if (!project || c.deniedProjects.includes(projectKey)) {
				await this.failCommand(commandId, 'Проект не разрешён для новых чатов', 'project_not_allowed');
				return;
			}
			const cwd = project.project_path;
			let stat;
			try { stat = fs.statSync(cwd); } catch { await this.failCommand(commandId, 'Папка проекта недоступна', 'project_not_allowed'); return; }
			if (!stat.isDirectory()) { await this.failCommand(commandId, 'Путь проекта не является папкой', 'project_not_allowed'); return; }

			let options;
			try { options = this.resolveLaunchOptions(payload.launch); }
			catch (error) { await this.failCommand(commandId, error.message, error.code || 'launch_option_unavailable'); return; }
			const validation = await this.validateLaunch(options);
			if (!validation.ok) { await this.failCommand(commandId, validation.error, validation.code); return; }

			this.service._patchCommand(commandId, {
				remote: { ...remote, requestId, phase: 'creating', projectKey, cwd, options, sent: false },
			});
			let created;
			try {
				created = await this.runtime.createSession({ cwd, agentPreset: options.agent_preset });
			} catch (error) {
				if (error instanceof AsqieApiError && error.retryable) throw error;
				await this.failCommand(commandId, error?.message || 'DSH не смог создать чат', error?.code || 'chat_create_failed');
				return;
			}
			sessionId = created;
			// Persist the command_id -> local_session_id mapping immediately, before
			// any option is applied or the first prompt is sent.
			this.service._patchCommand(commandId, {
				remote: { ...(this.store.read().commands[commandId]?.remote ?? {}), requestId, sessionId, phase: 'created', sent: false },
			});
			this.store.update((s) => {
				if (!s.remote.createdChats || typeof s.remote.createdChats !== 'object') s.remote.createdChats = {};
				s.remote.createdChats[sessionId] = commandId;
				if (!s.remote.originRequests || typeof s.remote.originRequests !== 'object') s.remote.originRequests = {};
				s.remote.originRequests[requestId] = commandId;
			});
			this.catalogSoon(100);
		}

		// Make sure options are resolved even on a recovered command.
		const options = isPlainObject(remote.options) ? remote.options
			: (() => { try { return this.resolveLaunchOptions(payload.launch); } catch { return {}; } })();
		try {
			await this.applyLaunch(sessionId, options);
		} catch (error) {
			await this.failCommand(commandId, error?.message || 'Не удалось применить режим или модель', 'launch_option_unavailable');
			return;
		}

		// Avoid a duplicate prompt after a restart: if the prompt was already
		// admitted (has our rpcId), only wait for its turn to finish.
		let found = null;
		try { found = await this.runtime.findPromptOutcome(sessionId, requestId); } catch { found = null; }
		if (found?.found) {
			if (found.ended) { await this.finalizeOutcome(commandId, found); return; }
			await this._ensureStarted(commandId).catch(() => {});
			const awaited = await this.runtime.waitPromptOutcomeAfterRestart(sessionId, requestId, this.cfg().timeoutMinutes * 60_000);
			await this.finalizeOutcome(commandId, awaited);
			return;
		}

		let blocks;
		try { blocks = await this.importAttachments(check.ids); }
		catch (error) {
			if (error instanceof AsqieApiError && error.retryable) throw error;
			await this.failCommand(commandId, error?.message || 'Не удалось получить вложение', error?.code || 'attachment_unavailable');
			return;
		}
		const content = this.buildContent(check.text, blocks);
		this.service._patchCommand(commandId, {
			remote: { ...(this.store.read().commands[commandId]?.remote ?? {}), requestId, sessionId, phase: 'sending', sent: true, options },
		});
		let outcome;
		try {
			outcome = await this.runtime.promptAndAwaitTurn(sessionId, content, this.cfg().timeoutMinutes * 60_000, {
				requestId,
				onAdmitted: async () => {
					this.service._patchCommand(commandId, { remote: { ...(this.store.read().commands[commandId]?.remote ?? {}), requestId, sessionId, phase: 'accepted', sent: true, options } });
					try { await this._ensureStarted(commandId); } catch (error) { this.log(`started ack: ${error?.message || error}`); }
				},
			});
		} catch (error) {
			if (error?.code === 'turn_timeout') { await this.finalizeOutcome(commandId, { ok: false, code: 'turn_timeout', error: 'timeout' }); return; }
			throw error;
		}
		await this.finalizeOutcome(commandId, outcome);
	}

	// ───────────────────────── settings summary ─────────────────────────

	summary() {
		const c = this.cfg();
		const state = this.store.read();
		const remote = state.remote ?? {};
		const knownProjects = [...this.projectMap.values()].map((project) => ({
			project_key: project.project_key,
			project_title: project.project_title,
			project_path: project.project_path,
			can_read: project.can_read,
			can_start: project.can_start,
		}));
		return {
			enabled: c.enabled,
			maxParallelRuns: c.maxParallel,
			runTimeoutMinutes: c.timeoutMinutes,
			syncIntervalSeconds: c.syncSeconds,
			deniedProjects: [...c.deniedProjects],
			allowedProjects: knownProjects.filter((project) => project.can_start).map((project) => project.project_key),
			profiles: deepClone(c.profiles),
			defaultProfileId: c.defaultProfileId,
			lastCapabilitiesAt: remote.capabilitiesAt ?? null,
			lastCatalogAt: remote.catalogAt ?? null,
			knownProjects,
			options: this.lastOptions ? deepClone(this.lastOptions) : null,
			lastCapabilities: this.lastCapabilities ? deepClone(this.lastCapabilities) : null,
			activeTurns: this.runSlots.size,
			syncingChats: this.syncing.size,
			queuedCommands: this.commands().length,
			serverUnsupported: this.now() < this.capabilityCooldownUntil,
			lastError: null,
		};
	}
}
