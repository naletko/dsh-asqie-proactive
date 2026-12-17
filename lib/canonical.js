/**
 * RFC 8785 (JCS) canonical JSON for the subset used by the Asqie contract,
 * plus the exact content_hash described in PROACTIVE-AGENT-PLUGIN-CONTRACT §7.1.
 *
 * The hashed object has no numbers, so the JCS number-formatting rules are not
 * exercised here; string serialization uses JSON.stringify (Cyrillic is not
 * escaped), object keys use JS' default UTF-16 code-unit sort, and array order
 * is preserved.
 */
import { createHash } from 'node:crypto';

/**
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalize(value) {
	if (value === null) return 'null';
	const type = typeof value;
	if (type === 'string' || type === 'boolean') return JSON.stringify(value);
	if (type === 'number') {
		if (!Number.isFinite(value)) throw new TypeError('JCS: non-finite number');
		if (Object.is(value, -0)) return '0';
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) return `[${value.map((item) => canonicalize(item === undefined ? null : item)).join(',')}]`;
	if (type === 'object') {
		const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
		return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(',')}}`;
	}
	throw new TypeError(`JCS: unsupported value ${type}`);
}

/**
 * Normalize the explicit hash input from contract §7.1: optional values become
 * null, while empty strings stay as they are. Unexpected fields are dropped.
 *
 * @param {Record<string, any>} input
 */
export function normalizeHashFields(input) {
	return {
		items: (input.items ?? []).map((item) => ({
			target: item.target,
			label: item.label ?? null,
			before: item.before,
			after: item.after,
			note: item.note ?? null,
		})),
		local_session_id: input.local_session_id,
		preview_markdown: input.preview_markdown ?? null,
		project_key: input.project_key,
		project_title: input.project_title ?? null,
		proposal_id: input.proposal_id ?? null,
		summary: input.summary,
		title: input.title,
	};
}

/**
 * sha256 over the UTF-8 bytes of the canonical JSON of the §7.1 hash input.
 *
 * @param {Record<string, any>} input
 * @returns {string} "sha256:<64 lowercase hex>"
 */
export function computeContentHash(input) {
	const canonical = canonicalize(normalizeHashFields(input));
	return `sha256:${createHash('sha256').update(canonical, 'utf8').digest('hex')}`;
}

/** Exposed for tests and diagnostics: the exact bytes hashed, as a UTF-8 string. */
export function canonicalHashPayload(input) {
	return canonicalize(normalizeHashFields(input));
}

/**
 * Normalize the explicit hash input of a live approval (LIVE-APPROVAL-TZ §5.2).
 * Only these nine fields take part; optional titles become null. `id`,
 * `project_path`, `expires_at`, versions and server dates are intentionally out.
 *
 * @param {Record<string, any>} input
 */
export function normalizeLiveApprovalHashFields(input) {
	return {
		local_session_id: input.local_session_id,
		preview_markdown: input.preview_markdown,
		project_key: input.project_key,
		project_title: input.project_title ?? null,
		reason: input.reason,
		session_title: input.session_title ?? null,
		summary: input.summary,
		title: input.title,
		tool_name: input.tool_name,
	};
}

/**
 * sha256 over the canonical JSON of the live-approval hash input.
 *
 * @param {Record<string, any>} input
 * @returns {string} "sha256:<64 lowercase hex>"
 */
export function computeLiveApprovalHash(input) {
	const canonical = canonicalize(normalizeLiveApprovalHashFields(input));
	return `sha256:${createHash('sha256').update(canonical, 'utf8').digest('hex')}`;
}

/**
 * Normalize one question to the exact shape used by the user_question hash and
 * payload (USER-QUESTIONS contract): header/detail and option descriptions
 * become null when absent, options become [], multiSelect becomes a boolean.
 * Extra fields such as `intent` never enter the hash.
 *
 * @param {Record<string, any>} question
 */
function canonicalUserQuestion(question) {
	return {
		id: question.id,
		question: question.question,
		header: question.header ?? null,
		detail: question.detail ?? null,
		options: Array.isArray(question.options)
			? question.options.map((option) => ({ label: option.label, description: option.description ?? null }))
			: [],
		multiSelect: typeof question.multiSelect === 'boolean' ? question.multiSelect : question.multi_select === true,
	};
}

/**
 * The explicit hash input of a user_question: exactly the five keys named by
 * the backend contract. `id`, `title`, `project_path`, `expires_at`, dates and
 * answers are intentionally excluded.
 *
 * @param {Record<string, any>} input
 */
export function normalizeUserQuestionHashFields(input) {
	return {
		local_session_id: input.local_session_id,
		project_key: input.project_key,
		project_title: input.project_title ?? null,
		questions: Array.isArray(input.questions) ? input.questions.map(canonicalUserQuestion) : [],
		session_title: input.session_title ?? null,
	};
}

/**
 * sha256 over the canonical JSON of the user_question hash input.
 *
 * @param {Record<string, any>} input
 * @returns {string} "sha256:<64 lowercase hex>"
 */
export function computeUserQuestionHash(input) {
	const canonical = canonicalize(normalizeUserQuestionHashFields(input));
	return `sha256:${createHash('sha256').update(canonical, 'utf8').digest('hex')}`;
}
