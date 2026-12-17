/**
 * Local validation + normalization for the payloads the plugin sends.
 * Validation messages are meant for tool results and the settings surface, not
 * for the wire — the server validates everything again.
 */
import { computeContentHash, computeLiveApprovalHash } from './canonical.js';
import {
	LIMITS, ContractError, byteLength, charLength, isIsoUtc, isPlainObject, isUuid, uuid,
} from './contract.js';

function push(fields, key, message) { fields[key] = message; }

function checkText(fields, key, value, max, { required = false, allowEmpty = true } = {}) {
	if (value === undefined || value === null) {
		if (required) push(fields, key, 'Обязательное поле');
		return;
	}
	if (typeof value !== 'string') { push(fields, key, 'Должна быть строка'); return; }
	if (!allowEmpty && value.trim() === '') { push(fields, key, 'Не может быть пустым'); return; }
	if (charLength(value) > max) push(fields, key, `Не длиннее ${max} символов`);
}

function checkOptionalText(target, key, value, max, fields) {
	if (value === undefined || value === null) return;
	checkText(fields, key, value, max);
	if (!fields[key]) target[key] = value;
}

function throwIf(fields) {
	const keys = Object.keys(fields);
	if (keys.length) {
		const first = fields[keys[0]];
		throw new ContractError(`Проверьте поля: ${keys.join(', ')} — ${first}`, fields);
	}
}

export const ENTRY_KINDS = Object.freeze(['result', 'progress', 'note']);

/** @returns {object} a server-ready entry; throws ContractError on invalid fields */
export function normalizeEntry(input) {
	const fields = {};
	const source = isPlainObject(input) ? input : {};
	if (!isUuid(source.id)) push(fields, 'id', 'Нужен UUID');
	checkText(fields, 'project_key', source.project_key, LIMITS.projectKey, { required: true, allowEmpty: false });
	const out = {
		id: source.id,
		project_key: source.project_key,
	};
	checkOptionalText(out, 'project_title', source.project_title, LIMITS.projectTitle, fields);
	checkOptionalText(out, 'project_path', source.project_path, LIMITS.projectPath, fields);
	checkOptionalText(out, 'local_session_id', source.local_session_id, LIMITS.localSessionId, fields);
	if (!isIsoUtc(source.occurred_at)) push(fields, 'occurred_at', 'Нужна ISO 8601 дата в UTC с Z');
	if (!ENTRY_KINDS.includes(source.kind)) push(fields, 'kind', 'Одно из: result, progress, note');
	checkText(fields, 'title', source.title, LIMITS.entryTitle, { required: true, allowEmpty: false });
	checkText(fields, 'summary', source.summary, LIMITS.entrySummary, { required: true, allowEmpty: false });
	checkOptionalText(out, 'occurred_at', source.occurred_at, 64, fields);
	out.occurred_at = source.occurred_at;
	out.kind = source.kind;
	out.title = source.title;
	out.summary = source.summary;
	if (source.tags !== undefined && source.tags !== null) {
		if (!Array.isArray(source.tags)) push(fields, 'tags', 'Должен быть массив строк');
		else if (source.tags.length > LIMITS.tags) push(fields, 'tags', `Не больше ${LIMITS.tags} меток`);
		else {
			source.tags.forEach((tag, index) => {
				if (typeof tag !== 'string' || tag.trim() === '' || charLength(tag) > LIMITS.tag) push(fields, `tags[${index}]`, `Строка до ${LIMITS.tag} символов`);
			});
			out.tags = [...source.tags];
		}
	}
	if (source.details !== undefined && source.details !== null) {
		if (!isPlainObject(source.details)) push(fields, 'details', 'Должен быть JSON-объект');
		else if (byteLength(source.details) > LIMITS.detailsBytes) push(fields, 'details', `Не больше ${LIMITS.detailsBytes} байт`);
		else out.details = source.details;
	}
	throwIf(fields);
	return out;
}

/** @returns {object} a server-ready proposal; throws ContractError on invalid fields */
export function normalizeProposal(input) {
	const fields = {};
	const source = isPlainObject(input) ? input : {};
	if (!isUuid(source.id)) push(fields, 'id', 'Нужен UUID');
	const out = { id: source.id };
	checkText(fields, 'project_key', source.project_key, LIMITS.projectKey, { required: true, allowEmpty: false });
	checkOptionalText(out, 'project_title', source.project_title, LIMITS.projectTitle, fields);
	checkOptionalText(out, 'project_path', source.project_path, LIMITS.projectPath, fields);
	checkText(fields, 'local_session_id', source.local_session_id, LIMITS.localSessionId, { required: true, allowEmpty: false });
	checkText(fields, 'title', source.title, LIMITS.proposalTitle, { required: true, allowEmpty: false });
	checkText(fields, 'summary', source.summary, LIMITS.proposalSummary, { required: true, allowEmpty: false });
	checkOptionalText(out, 'why_now', source.why_now, LIMITS.proposalWhyNow, fields);
	checkOptionalText(out, 'suggested_action', source.suggested_action, LIMITS.proposalSuggestedAction, fields);
	if (source.created_at !== undefined && source.created_at !== null) {
		if (!isIsoUtc(source.created_at)) push(fields, 'created_at', 'Нужна ISO 8601 дата в UTC с Z');
		else out.created_at = source.created_at;
	}
	throwIf(fields);
	out.project_key = source.project_key;
	out.local_session_id = source.local_session_id;
	out.title = source.title;
	out.summary = source.summary;
	return out;
}

function normalizeItems(items, fields) {
	if (!Array.isArray(items) || items.length < 1 || items.length > LIMITS.items) {
		push(fields, 'items', `Нужен массив от 1 до ${LIMITS.items} изменений`);
		return [];
	}
	return items.map((item, index) => {
		const prefix = `items[${index}]`;
		if (!isPlainObject(item)) { push(fields, prefix, 'Должен быть объект'); return {}; }
		checkText(fields, `${prefix}.target`, item.target, LIMITS.changeTarget, { required: true, allowEmpty: false });
		const out = { target: item.target };
		if (item.label !== undefined && item.label !== null) {
			checkText(fields, `${prefix}.label`, item.label, LIMITS.changeLabel);
			if (!fields[`${prefix}.label`]) out.label = item.label;
		}
		checkText(fields, `${prefix}.before`, item.before, LIMITS.changeBeforeAfter, { required: true });
		checkText(fields, `${prefix}.after`, item.after, LIMITS.changeBeforeAfter, { required: true });
		out.before = item.before;
		out.after = item.after;
		if (item.note !== undefined && item.note !== null) {
			checkText(fields, `${prefix}.note`, item.note, LIMITS.changeNote);
			if (!fields[`${prefix}.note`]) out.note = item.note;
		}
		return out;
	});
}

/**
 * Validate a new CR (POST) or a full replacement snapshot (PUT).
 * Returns a normalized content object (without server fields) and its hash.
 * For PUT, pass `{ forPut: true }` — the returned `body` then contains
 * `base_version` plus the full snapshot and never `id`.
 *
 * @param {Record<string, any>} input
 * @param {{ forPut?: boolean }} [options]
 */
export function normalizeChangeRequest(input, options = {}) {
	const fields = {};
	const source = isPlainObject(input) ? input : {};
	const forPut = options.forPut === true;
	const normalized = {};
	if (!forPut) {
		if (!isUuid(source.id)) push(fields, 'id', 'Нужен UUID');
		normalized.id = source.id;
	}
	if (forPut) {
		if (!Number.isInteger(source.base_version) || source.base_version < 1) push(fields, 'base_version', 'Нужна целая версия ≥ 1');
		normalized.base_version = source.base_version;
	}
	if (source.proposal_id !== undefined && source.proposal_id !== null) {
		if (!isUuid(source.proposal_id)) push(fields, 'proposal_id', 'Нужен UUID');
		normalized.proposal_id = source.proposal_id;
	}
	checkText(fields, 'project_key', source.project_key, LIMITS.projectKey, { required: true, allowEmpty: false });
	normalized.project_key = source.project_key;
	checkOptionalText(normalized, 'project_title', source.project_title, LIMITS.projectTitle, fields);
	checkOptionalText(normalized, 'project_path', source.project_path, LIMITS.projectPath, fields);
	checkText(fields, 'local_session_id', source.local_session_id, LIMITS.localSessionId, { required: true, allowEmpty: false });
	normalized.local_session_id = source.local_session_id;
	checkText(fields, 'title', source.title, LIMITS.changeTitle, { required: true, allowEmpty: false });
	normalized.title = source.title;
	checkText(fields, 'summary', source.summary, LIMITS.changeSummary, { required: true, allowEmpty: false });
	normalized.summary = source.summary;
	normalized.items = normalizeItems(source.items, fields);
	if (source.preview_markdown !== undefined && source.preview_markdown !== null) {
		checkText(fields, 'preview_markdown', source.preview_markdown, LIMITS.previewMarkdown);
		if (!fields.preview_markdown) normalized.preview_markdown = source.preview_markdown;
	}
	if (source.created_at !== undefined && source.created_at !== null) {
		if (!isIsoUtc(source.created_at)) push(fields, 'created_at', 'Нужна ISO 8601 дата в UTC с Z');
		else normalized.created_at = source.created_at;
	}
	if (source.expires_at !== undefined && source.expires_at !== null) {
		if (!isIsoUtc(source.expires_at)) push(fields, 'expires_at', 'Нужна ISO 8601 дата в UTC с Z');
		else if (Date.parse(source.expires_at) <= Date.now()) push(fields, 'expires_at', 'Срок должен быть в будущем');
		else normalized.expires_at = source.expires_at;
	}
	throwIf(fields);
	const contentHash = computeContentHash(normalized);
	if (source.content_hash !== undefined && source.content_hash !== null && source.content_hash !== contentHash) {
		push(fields, 'content_hash', 'Не совпадает с каноническим content_hash');
		throwIf(fields);
	}
	normalized.content_hash = contentHash;
	const body = { ...normalized };
	if (byteLength(body) > LIMITS.changeRequestBytes) throw new ContractError('Тело запроса больше 4 МиБ', { body: 'too large' });
	return { fields: normalized, content_hash: contentHash, body };
}

/** Build a valid entry from loose inputs, filling id/occurred_at defaults. */
export function buildEntry(input = {}) {
	return normalizeEntry({
		id: input.id ?? uuid(),
		project_key: input.project_key,
		project_title: input.project_title,
		project_path: input.project_path,
		local_session_id: input.local_session_id,
		occurred_at: input.occurred_at ?? new Date().toISOString(),
		kind: input.kind ?? 'result',
		title: input.title,
		summary: input.summary,
		tags: input.tags,
		details: input.details,
	});
}

/** Build a valid proposal from loose inputs, filling a fresh v4 UUID/time. */
export function buildProposal(input = {}) {
	return normalizeProposal({
		id: input.id ?? uuid(),
		project_key: input.project_key,
		project_title: input.project_title,
		project_path: input.project_path,
		local_session_id: input.local_session_id,
		title: input.title,
		summary: input.summary,
		why_now: input.why_now ?? undefined,
		suggested_action: input.suggested_action ?? undefined,
		created_at: input.created_at ?? new Date().toISOString(),
	});
}

/** Build the POST body for a new change request. */
export function buildChangeRequest(input = {}) {
	return normalizeChangeRequest({ ...input, id: input.id ?? uuid() }).body;
}

/** Build the full PUT body for a new revision. */
export function buildChangeRequestRevision(input, baseVersion) {
	return normalizeChangeRequest({ ...input, base_version: baseVersion }, { forPut: true }).body;
}


/**
 * Validate a new live_approval body (LIVE-APPROVAL-TZ §5.1/§5.2) and compute
 * its canonical content_hash over exactly the nine hashed fields.
 *
 * @param {Record<string, any>} input
 */
export function normalizeLiveApproval(input) {
	const fields = {};
	const source = isPlainObject(input) ? input : {};
	const out = {};
	if (!isUuid(source.id) || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(source.id)) push(fields, 'id', 'Нужен UUID v4');
	else out.id = source.id;
	checkText(fields, 'project_key', source.project_key, LIMITS.projectKey, { required: true, allowEmpty: false });
	out.project_key = source.project_key;
	checkOptionalText(out, 'project_title', source.project_title, LIMITS.projectTitle, fields);
	checkOptionalText(out, 'project_path', source.project_path, LIMITS.projectPath, fields);
	checkText(fields, 'local_session_id', source.local_session_id, LIMITS.localSessionId, { required: true, allowEmpty: false });
	out.local_session_id = source.local_session_id;
	checkOptionalText(out, 'session_title', source.session_title, LIMITS.liveSessionTitle, fields);
	checkText(fields, 'tool_name', source.tool_name, LIMITS.liveToolName, { required: true, allowEmpty: false });
	out.tool_name = source.tool_name;
	checkText(fields, 'title', source.title, LIMITS.liveTitle, { required: true, allowEmpty: false });
	out.title = source.title;
	checkText(fields, 'summary', source.summary, LIMITS.liveSummary, { required: true, allowEmpty: false });
	out.summary = source.summary;
	checkText(fields, 'reason', source.reason, LIMITS.liveReason, { required: true, allowEmpty: false });
	out.reason = source.reason;
	checkText(fields, 'preview_markdown', source.preview_markdown, LIMITS.livePreviewMarkdown, { required: true, allowEmpty: false });
	out.preview_markdown = source.preview_markdown;
	if (source.expires_at !== undefined && source.expires_at !== null) {
		if (!isIsoUtc(source.expires_at)) push(fields, 'expires_at', 'Нужна ISO 8601 дата в UTC с Z');
		else out.expires_at = source.expires_at;
	}
	throwIf(fields);
	const hashFields = {
		local_session_id: out.local_session_id,
		preview_markdown: out.preview_markdown,
		project_key: out.project_key,
		project_title: out.project_title ?? null,
		reason: out.reason,
		session_title: out.session_title ?? null,
		summary: out.summary,
		title: out.title,
		tool_name: out.tool_name,
	};
	const contentHash = computeLiveApprovalHash(hashFields);
	if (source.content_hash !== undefined && source.content_hash !== null && source.content_hash !== contentHash) {
		push(fields, 'content_hash', 'Не совпадает с каноническим content_hash');
		throwIf(fields);
	}
	out.content_hash = contentHash;
	return out;
}
