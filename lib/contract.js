/**
 * Constants and small validators shared by the plugin, host routes and tests.
 * The authority is docs/PROACTIVE-AGENT-PLUGIN-CONTRACT.md (v1.0).
 */
import { randomUUID } from 'node:crypto';

export const DEFAULT_SERVER_URL = 'https://api.asqie.pro/api/proactive/v1';
export const DEVICE_TOKEN_REF = 'ASQIE_PROACTIVE_DEVICE_TOKEN';
export const DEFAULT_ANALYZE_EVERY_MINUTES = 15;
export const DEFAULT_POLL_INTERVAL_MS = 5000;
export const MIN_ANALYZE_EVERY_MINUTES = 1;
export const MAX_ANALYZE_EVERY_MINUTES = 1440;
export const MIN_LIVE_APPROVAL_MINUTES = 1;
export const MAX_LIVE_APPROVAL_MINUTES = 60;
export const DEFAULT_LIVE_APPROVAL_MINUTES = 15;

export const LIMITS = Object.freeze({
	entryBatchMax: 50,
	entryBatchBytes: 4 * 1024 * 1024,
	changeRequestBytes: 4 * 1024 * 1024,
	ordinaryBodyBytes: 256 * 1024,
	projectKey: 128,
	projectTitle: 255,
	projectPath: 1024,
	localSessionId: 255,
	entryTitle: 300,
	entrySummary: 8000,
	proposalTitle: 300,
	proposalSummary: 8000,
	proposalWhyNow: 2000,
	proposalSuggestedAction: 2000,
	changeTitle: 300,
	changeSummary: 8000,
	changeTarget: 1024,
	changeLabel: 300,
	changeBeforeAfter: 8000,
	changeNote: 2000,
	previewMarkdown: 20000,
	items: 100,
	tags: 20,
	tag: 50,
	detailsBytes: 16384,
	ackMessage: 2000,
	deviceName: 100,
	platform: 32,
	pluginVersion: 32,
	liveToolName: 120,
	liveTitle: 300,
	liveSummary: 2000,
	liveReason: 4000,
	liveSessionTitle: 300,
	livePreviewMarkdown: 16000,
	userQuestionsMax: 20,
	userQuestionId: 200,
	userQuestionText: 4000,
	userQuestionHeader: 300,
	userQuestionDetail: 20000,
	userQuestionOptions: 50,
	userQuestionOptionLabel: 500,
	userQuestionOptionDescription: 2000,
	userQuestionTitle: 300,
});

/** A validation problem in a locally constructed payload. */
export class ContractError extends Error {
	/** @param {string} message @param {Record<string,string>} [fields] */
	constructor(message, fields = {}) {
		super(message);
		this.name = 'ContractError';
		this.fields = fields;
	}
}

/** Unicode code-point length, as required by the contract (not UTF-16 .length). */
export function charLength(value) {
	return typeof value === 'string' ? [...value].length : 0;
}

/** UTF-8 serialized size in bytes. */
export function byteLength(value) {
	return Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
}

/** Truncate to a maximum number of Unicode code points without splitting a surrogate pair. */
export function truncateChars(value, max) {
	const text = typeof value === 'string' ? value : String(value ?? '');
	const chars = [...text];
	return chars.length <= max ? text : chars.slice(0, max).join('');
}

export function uuid() {
	return randomUUID();
}

export function nowIso(date = new Date()) {
	return date.toISOString();
}

/** True when a string is a syntactically valid UUID (version nibble is not enforced). */
export function isUuid(value) {
	return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

export function isIsoUtc(value) {
	if (typeof value !== 'string') return false;
	if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)) return false;
	return Number.isFinite(Date.parse(value));
}

/**
 * Normalize a settings value to the API base URL. HTTPS is required, except
 * for local development over loopback (used by tests and DDEV-like setups).
 */
export function normalizeBaseUrl(raw) {
	let text = typeof raw === 'string' ? raw.trim() : '';
	if (text === '') text = DEFAULT_SERVER_URL;
	let url;
	try { url = new URL(text); } catch { throw new ContractError('Некорректный адрес сервера'); }
	if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ContractError('Адрес сервера должен начинаться с https://');
	const loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname);
	if (url.protocol === 'http:' && !loopback) throw new ContractError('Только https:// (http допускается лишь для 127.0.0.1/localhost)');
	if (url.username || url.password) throw new ContractError('В адресе сервера не должно быть логина и пароля');
	if (url.search || url.hash) throw new ContractError('В адресе сервера не должно быть параметров и якоря');
	let path = url.pathname.replace(/\/+$/, '');
	url.pathname = path;
	return url.toString().replace(/\/$/, '');
}

/** Map Node's process.platform onto the lowercase values named by the contract. */
export function currentPlatform(nodePlatform = process.platform) {
	if (nodePlatform === 'win32') return 'windows';
	if (nodePlatform === 'darwin') return 'macos';
	if (nodePlatform === 'linux') return 'linux';
	return String(nodePlatform || 'unknown').toLowerCase().slice(0, LIMITS.platform);
}

/** Normalize a pairing code only for display/trimming; the server owns its canonical form. */
export function cleanPairingCode(value) {
	return String(value ?? '').trim().toUpperCase().replace(/\s+/g, '');
}

export function isPlainObject(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Validate a user-visible error from our own API route. */
export function errorMessage(error) {
	if (error && typeof error.message === 'string' && error.message !== '') return error.message;
	return String(error);
}

/** Human-readable access state for the settings page. */
export function accessState(device) {
	if (!device) return 'unpaired';
	if (!device.access) return 'unknown';
	if (device.access.active !== true) return 'inactive';
	if (device.status === 'revoked') return 'revoked';
	return 'active';
}
