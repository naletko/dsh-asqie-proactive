/**
 * Pure prompts, parsing and validation for the separate idea gate.
 *
 * Background debriefs only record work and update project memory. Ideas are
 * generated later from that compact memory (not from the raw transcript) and
 * must survive a strict second review for duplicates/obviousness.
 */
import { LIMITS, truncateChars } from './contract.js';
import {
	AnalysisParseError, extractBalancedJsonCandidates, stripTrailingCommas,
} from './activity.js';
import { ideaMemoryPrompt } from './project-memory.js';

export const IDEAS_SYSTEM = [
	'Ты — генератор редких полезных идей для проекта пользователя в Asqie Proactive.',
	'Тебе дают компактную память проекта (что сделано, делается, запланировано, отклонено и что просто замечено), последние записи о работе и прежние идеи со статусами.',
	'Верни СТРОГО один JSON-объект без markdown и пояснений:',
	'{"candidate":null} ИЛИ {"candidate":{"title":"...","summary":"...","why_now":"...","suggested_action":"...","evidence":"..."}}',
	'Жёсткие правила:',
	'- Максимум ОДИН кандидат. Если нет действительно сильной идеи — верни {"candidate":null}. Пустой результат — нормальный и предпочтительный ответ.',
	'- Не предлагай то, что уже сделано (done), уже делается (in_progress), запланировано/поставлено в задачу (planned) или отклонено пользователем (declined).',
	'- Не повторяй и не перефразируй НИ ОДНУ прежнюю идею независимо от её статуса: new, dismissed, accepted, in_progress, completed, failed — всё это уже было. Близкий по смыслу вариант тоже считается повтором.',
	'- observed — это только сырые наблюдения, а не автоматический список задач. Предлагай действие по наблюдению лишь если оно конкретное, ценное и не банальное.',
	'- Запрещены общие советы без конкретной цели и пользы: «добавь тесты», «улучши документацию», «оптимизируй производительность», «проверь ошибки», «улучши UX», «сделай резервную копию» и т.п.',
	'- Идея должна опираться на конкретный факт из памяти или последних записей. В evidence кратко укажи это основание. Не придумывай факты.',
	'- why_now должен объяснять, почему идея уместна именно сейчас, а suggested_action — содержать конкретное выполнимое действие.',
	'- title до 120 символов, summary 1–3 предложения. Пиши по-русски.',
	'- Никаких паролей, токенов, ключей, персональных данных, полных диалогов и кода.',
].join('\n');

export const IDEA_REVIEW_SYSTEM = [
	'Ты — строгий независимый проверяющий идей Asqie Proactive. Твоя задача — отбросить слабую, устаревшую или повторную идею.',
	'Верни СТРОГО один JSON-объект без markdown и пояснений: {"keep":true|false,"reason":"коротко"}.',
	'keep=true разрешён только если ОДНОВРЕМЕННО выполнены все условия:',
	'1. Идея конкретна, выполнима и приносит заметную пользу именно этому проекту; это не общий совет и не пересказ очевидного.',
	'2. Она НЕ сделана и НЕ делается: в памяти проекта нет подтверждения, что результат уже получен или работа начата.',
	'3. Она НЕ запланирована, НЕ поставлена в задачу, НЕ обещана и НЕ отклонена пользователем.',
	'4. Она НЕ совпадает и НЕ является перефразировкой/близким вариантом ни одной прежней идеи. Учитывай идеи ЛЮБОГО статуса, включая completed, dismissed и failed.',
	'5. В latest entries / memory / evidence есть конкретное фактическое основание. Если основание выдумано, уже устранено или слишком общее — false.',
	'6. Нет более простого очевидного действия, которое пользователь и так сделает сам; цена ложной идеи выше пользы от ещё одной.',
	'При любом сомнении ставь keep=false. Не переписывай идею и не придумывай новую — только вердикт.',
].join('\n');

function nonEmptyString(value) {
	return typeof value === 'string' && value.trim() !== '' ? value.trim() : '';
}

export function normalizeIdeaCandidate(raw) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const title = truncateChars(nonEmptyString(raw.title), LIMITS.proposalTitle);
	const summary = truncateChars(nonEmptyString(raw.summary), LIMITS.proposalSummary);
	if (!title || !summary) return null;
	const whyNow = truncateChars(nonEmptyString(raw.why_now), LIMITS.proposalWhyNow);
	const suggested = truncateChars(nonEmptyString(raw.suggested_action), LIMITS.proposalSuggestedAction);
	const evidence = truncateChars(nonEmptyString(raw.evidence), 1200);
	return {
		title, summary,
		...(whyNow ? { why_now: whyNow } : {}),
		...(suggested ? { suggested_action: suggested } : {}),
		...(evidence ? { evidence } : {}),
	};
}

function previousProposalsBlock(previousProposals) {
	const rows = (Array.isArray(previousProposals) ? previousProposals : [])
		.filter((item) => item && typeof item === 'object' && nonEmptyString(item.title))
		.slice(0, 80);
	if (rows.length === 0) return '(прежних идей нет)';
	return rows.map((item) => {
		const status = nonEmptyString(item.status) || 'new';
		const summary = truncateChars(nonEmptyString(item.summary), 420);
		return `- [${status}] ${truncateChars(nonEmptyString(item.title), 220)}${summary ? ` — ${summary}` : ''}`;
	}).join('\n');
}

function recentEntriesBlock(recentEntries) {
	const rows = (Array.isArray(recentEntries) ? recentEntries : [])
		.filter((item) => item && typeof item === 'object' && nonEmptyString(item.title))
		.slice(-16);
	if (rows.length === 0) return '(записей нет)';
	return rows.map((item) => {
		const summary = truncateChars(nonEmptyString(item.summary), 550);
		return `- ${truncateChars(nonEmptyString(item.title), 220)}${summary ? ` — ${summary}` : ''}`;
	}).join('\n');
}

function projectContext({ projectTitle, memory, recentEntries, previousProposals }) {
	return [
		`Проект: ${truncateChars(nonEmptyString(projectTitle) || 'без названия', 220)}`,
		'',
		'Память проекта:',
		ideaMemoryPrompt(memory),
		'',
		'Последние записи о фактически проделанной работе:',
		recentEntriesBlock(recentEntries),
		'',
		'Прежние идеи по этому проекту и их статусы (любая из них — уже использованная тема):',
		previousProposalsBlock(previousProposals),
	].join('\n');
}

export function buildIdeaPrompt({ projectTitle, memory, recentEntries, previousProposals, maxChars = 20000 }) {
	let text = `Кандидаты в идеи для проекта:\n\n${projectContext({ projectTitle, memory, recentEntries, previousProposals })}\n\nВерни один сильный кандидат или {"candidate":null}.`;
	if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n…[обрезано]`;
	return text;
}

export function buildIdeaReviewPrompt({ projectTitle, memory, recentEntries, previousProposals, candidate, maxChars = 18000 }) {
	const c = normalizeIdeaCandidate(candidate);
	const candidateBlock = c ? [
		`Название: ${c.title}`,
		`Суть: ${c.summary}`,
		c.why_now ? `Почему сейчас: ${c.why_now}` : '',
		c.suggested_action ? `Предлагаемое действие: ${c.suggested_action}` : '',
		c.evidence ? `Основание кандидата: ${c.evidence}` : '',
	].filter(Boolean).join('\n') : '(некорректный кандидат)';
	let text = `Кандидат на проверку:\n${candidateBlock}\n\n${projectContext({ projectTitle, memory, recentEntries, previousProposals })}\n\nВерни вердикт keep=true|false по правилам.`;
	if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n…[обрезано]`;
	return text;
}

function tryParseObject(candidate) {
	try { return { ok: true, value: JSON.parse(candidate) }; } catch { /* try a tiny repair */ }
	const repaired = stripTrailingCommas(candidate);
	if (repaired !== candidate) {
		try { return { ok: true, value: JSON.parse(repaired) }; } catch { /* no repair */ }
	}
	return { ok: false };
}

function parseShape(text, { finishKind = null, isShape, shapeError }) {
	const raw = typeof text === 'string' ? text.replace(/^\uFEFF/, '') : '';
	const trimmed = raw.trim();
	if (!trimmed) throw new AnalysisParseError('Модель вернула пустой ответ', { reason: 'empty', raw, finishKind });
	const direct = tryParseObject(trimmed);
	if (direct.ok && isShape(direct.value)) return direct.value;
	const unfenced = trimmed.replace(/```(?:json|JSON)?\s*/g, '').replace(/```/g, '');
	const parsed = [direct, ...extractBalancedJsonCandidates(unfenced).map(tryParseObject)];
	const shaped = parsed.filter((item) => item.ok && isShape(item.value)).map((item) => item.value);
	if (shaped.length > 0) return shaped[0];
	if (parsed.some((item) => item.ok)) {
		throw new AnalysisParseError(shapeError, { reason: 'unexpected_shape', raw, finishKind });
	}
	const looksTruncated = finishKind === 'max-tokens' || (unfenced.includes('{') && !extractBalancedJsonCandidates(unfenced).length);
	throw new AnalysisParseError(
		looksTruncated ? 'Модель вернула обрезанный JSON' : 'Модель вернула не JSON',
		{ reason: looksTruncated ? 'truncated' : 'not_json', raw, finishKind },
	);
}

/** @returns {object|null} normalized candidate or null for {"candidate":null} */
export function parseIdeaCandidateAnswer(text, { finishKind = null } = {}) {
	const obj = parseShape(text, {
		finishKind,
		isShape: (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, 'candidate'),
		shapeError: 'Модель вернула JSON без поля candidate',
	});
	if (obj.candidate === null) return null;
	const candidate = normalizeIdeaCandidate(obj.candidate);
	if (!candidate) throw new AnalysisParseError('Модель вернула кандидата без названия или сути', { reason: 'unexpected_shape', finishKind });
	return candidate;
}

/** @returns {{keep:boolean, reason:string}} */
export function parseIdeaReviewAnswer(text, { finishKind = null } = {}) {
	const obj = parseShape(text, {
		finishKind,
		isShape: (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value) && typeof value.keep === 'boolean',
		shapeError: 'Модель вернула JSON без логического поля keep',
	});
	return { keep: obj.keep === true, reason: truncateChars(nonEmptyString(obj.reason), 500) };
}

/** Cheap exact duplicate pre-check; semantic duplicates are handled by the reviewer. */
export function ideaTitleIdentity(title) {
	return String(title ?? '').toLocaleLowerCase('ru').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}
