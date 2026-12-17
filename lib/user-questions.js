/**
 * Pure helpers for free-text user questions (`ask_user_question`): exact
 * payload normalization, limits, deterministic title, content hash input and
 * answer-batch validation. No network and no DSH imports.
 *
 * The normalized question shape is part of the backend contract and therefore
 * of the content_hash: absent header/detail/option description become null,
 * absent options become [] and multiSelect becomes false.
 */
import { createHash } from 'node:crypto';
import {
	LIMITS, charLength, isPlainObject, truncateChars,
} from './contract.js';
import { canonicalize, computeUserQuestionHash } from './canonical.js';

export class UserQuestionValidationError extends Error {
	constructor(message) {
		super(message);
		this.name = 'UserQuestionValidationError';
	}
}

function isUuidV4(value) {
	return typeof value === 'string'
		&& /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function oneLine(value) {
	return String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function truncateWithMarker(value, max) {
	const text = String(value ?? '');
	if (charLength(text) <= max) return text;
	if (max <= 1) return truncateChars(text, max);
	return `${truncateChars(text, max - 1)}…`;
}

function optionalString(value, max, field) {
	if (value === undefined || value === null) return null;
	if (typeof value !== 'string') throw new UserQuestionValidationError(`${field}: ожидалась строка или null`);
	if (charLength(value) > max) throw new UserQuestionValidationError(`${field}: не длиннее ${max} символов`);
	return value;
}

/**
 * Normalize one question exactly as the server expects (and as the hash
 * covers). Supports both the event spelling `multiSelect` and the tool-args
 * spelling `multi_select`; all other extra fields (intent, …) are dropped.
 */
export function normalizeUserQuestion(raw) {
	if (!isPlainObject(raw)) throw new UserQuestionValidationError('Вопрос должен быть объектом');
	if (typeof raw.id !== 'string' || raw.id.trim() === '' || charLength(raw.id) > LIMITS.userQuestionId) {
		throw new UserQuestionValidationError(`id вопроса: обязательная строка до ${LIMITS.userQuestionId} символов`);
	}
	if (typeof raw.question !== 'string' || raw.question.trim() === '' || charLength(raw.question) > LIMITS.userQuestionText) {
		throw new UserQuestionValidationError(`Текст вопроса: обязательная строка до ${LIMITS.userQuestionText} символов`);
	}
	let multiSelect = false;
	if (raw.multiSelect !== undefined && raw.multiSelect !== null) {
		if (typeof raw.multiSelect !== 'boolean') throw new UserQuestionValidationError('multiSelect должен быть boolean');
		multiSelect = raw.multiSelect;
	} else if (raw.multi_select !== undefined && raw.multi_select !== null) {
		if (typeof raw.multi_select !== 'boolean') throw new UserQuestionValidationError('multi_select должен быть boolean');
		multiSelect = raw.multi_select;
	}
	const rawOptions = raw.options === undefined || raw.options === null ? [] : raw.options;
	if (!Array.isArray(rawOptions)) throw new UserQuestionValidationError('options должен быть массивом');
	if (rawOptions.length > LIMITS.userQuestionOptions) {
		throw new UserQuestionValidationError(`Не больше ${LIMITS.userQuestionOptions} вариантов ответа`);
	}
	const options = rawOptions.map((option, index) => {
		if (!isPlainObject(option)) throw new UserQuestionValidationError(`options[${index}] должен быть объектом`);
		if (typeof option.label !== 'string' || option.label.trim() === '' || charLength(option.label) > LIMITS.userQuestionOptionLabel) {
			throw new UserQuestionValidationError(`options[${index}].label: обязательная строка до ${LIMITS.userQuestionOptionLabel} символов`);
		}
		return {
			label: option.label,
			description: optionalString(option.description, LIMITS.userQuestionOptionDescription, `options[${index}].description`),
		};
	});
	return {
		id: raw.id,
		question: raw.question,
		header: optionalString(raw.header, LIMITS.userQuestionHeader, 'header'),
		detail: optionalString(raw.detail, LIMITS.userQuestionDetail, 'detail'),
		options,
		multiSelect,
	};
}

/**
 * Normalize a question batch (1..20 items) and enforce unique ids. Throws
 * UserQuestionValidationError when the batch cannot be sent within the limits.
 */
export function normalizeUserQuestions(rawQuestions) {
	if (!Array.isArray(rawQuestions)) throw new UserQuestionValidationError('questions должен быть массивом');
	if (rawQuestions.length < 1 || rawQuestions.length > LIMITS.userQuestionsMax) {
		throw new UserQuestionValidationError(`Нужно от 1 до ${LIMITS.userQuestionsMax} вопросов`);
	}
	const questions = rawQuestions.map(normalizeUserQuestion);
	const ids = new Set();
	for (const question of questions) {
		if (ids.has(question.id)) throw new UserQuestionValidationError(`Повторяющийся id вопроса: ${question.id}`);
		ids.add(question.id);
	}
	return questions;
}

/** True when any question carries a presentation intent (plan-review/approval); those are local-only. */
export function hasQuestionIntent(rawQuestions) {
	return Array.isArray(rawQuestions) && rawQuestions.some((question) => isPlainObject(question)
		&& question.intent !== undefined && question.intent !== null);
}

/** Stable fingerprint of normalized questions, used only for local snapshot matching. */
export function questionsFingerprint(questions) {
	return canonicalize(questions);
}

/**
 * Short deterministic title: header of the first question, otherwise the first
 * question, otherwise the neutral phrase. A batch gets an "N вопросов: …" prefix.
 */
export function buildUserQuestionTitle(questions) {
	const list = Array.isArray(questions) ? questions : [];
	const first = list[0] && isPlainObject(list[0]) ? list[0] : {};
	const base = oneLine(first.header) || oneLine(first.question) || 'Вопрос от агента';
	const text = list.length > 1 ? `${list.length} вопросов: ${base}` : base;
	return truncateWithMarker(oneLine(text), LIMITS.userQuestionTitle);
}

/**
 * Validate an answer batch against the questions it answers: exactly one item
 * for every question.id, no duplicates/foreign ids; selected is an array of
 * strings; custom is an optional string. Empty selected without custom is a
 * valid explicit skip. Returns a detached normalized `answers` array in the
 * order received (the order the phone submitted).
 */
export function validateUserQuestionAnswers(questions, answers) {
	if (!Array.isArray(questions) || !Array.isArray(answers)) {
		throw new UserQuestionValidationError('answers должен быть массивом');
	}
	if (answers.length !== questions.length) {
		throw new UserQuestionValidationError('Нужен ровно один ответ на каждый вопрос');
	}
	const questionIds = new Set(questions.map((question) => question.id));
	const seen = new Set();
	const normalized = [];
	for (const answer of answers) {
		if (!isPlainObject(answer)) throw new UserQuestionValidationError('Ответ должен быть объектом');
		if (typeof answer.id !== 'string' || !questionIds.has(answer.id) || seen.has(answer.id)) {
			throw new UserQuestionValidationError('Ответ не соответствует ожидающим вопросам');
		}
		seen.add(answer.id);
		if (!Array.isArray(answer.selected) || answer.selected.some((value) => typeof value !== 'string')) {
			throw new UserQuestionValidationError('selected должен быть массивом строк');
		}
		const item = { id: answer.id, selected: [...answer.selected] };
		if (answer.custom !== undefined && answer.custom !== null) {
			if (typeof answer.custom !== 'string') throw new UserQuestionValidationError('custom должен быть строкой');
			item.custom = answer.custom;
		}
		normalized.push(item);
	}
	if (seen.size !== questionIds.size) throw new UserQuestionValidationError('Нужен ровно один ответ на каждый вопрос');
	return normalized;
}

/**
 * Build the validated POST /device/user-questions body, including the content
 * hash over exactly the five contract keys. `expires_at` is deliberately not
 * sent: the server assigns the deadline and returns the actual value.
 *
 * @param {{
 *   id: string,
 *   sessionId: string,
 *   sessionTitle?: string|null,
 *   project: { project_key: string, project_title?: string|null, project_path?: string|null },
 *   questions: unknown[],
 * }} input
 */
export function buildUserQuestionPayload({ id, sessionId, sessionTitle, project, questions }) {
	if (!isUuidV4(id)) throw new UserQuestionValidationError('Нужен UUID v4');
	const localSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
	if (!localSessionId) throw new UserQuestionValidationError('Не известна сессия вопроса');
	if (charLength(localSessionId) > LIMITS.localSessionId) throw new UserQuestionValidationError('local_session_id слишком длинный');
	const projectKey = typeof project?.project_key === 'string' ? project.project_key.trim() : '';
	if (!projectKey) throw new UserQuestionValidationError('Нет project_key');
	if (charLength(projectKey) > LIMITS.projectKey) throw new UserQuestionValidationError('project_key слишком длинный');
	const normalizedQuestions = normalizeUserQuestions(questions);
	let projectTitle = null;
	if (typeof project?.project_title === 'string' && project.project_title.trim() !== '') {
		projectTitle = truncateChars(project.project_title, LIMITS.projectTitle);
	}
	let projectPath = null;
	if (typeof project?.project_path === 'string' && project.project_path.trim() !== '') {
		projectPath = truncateChars(project.project_path, LIMITS.projectPath);
	}
	let sessionTitleText = null;
	if (typeof sessionTitle === 'string' && sessionTitle.trim() !== '') {
		sessionTitleText = truncateChars(sessionTitle, LIMITS.liveSessionTitle);
	}
	const title = buildUserQuestionTitle(normalizedQuestions);
	const contentHash = computeUserQuestionHash({
		local_session_id: localSessionId,
		project_key: projectKey,
		project_title: projectTitle,
		questions: normalizedQuestions,
		session_title: sessionTitleText,
	});
	const body = {
		id,
		project_key: projectKey,
		local_session_id: localSessionId,
		tool_name: 'ask_user_question',
		title,
		questions: normalizedQuestions,
		content_hash: contentHash,
	};
	if (projectTitle !== null) body.project_title = projectTitle;
	if (projectPath !== null) body.project_path = projectPath;
	if (sessionTitleText !== null) body.session_title = sessionTitleText;
	return body;
}

/** Small helper for deterministic tests/diagnostics: hash of a payload-shape object. */
export function userQuestionHashOf(input) {
	return computeUserQuestionHash(input);
}

export { createHash as _createHashForTests };
