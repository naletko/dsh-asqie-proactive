/**
 * Pure helpers for turning recent DSH surfaces into bounded transcript
 * excerpts and for the JSON-only summarizer prompt. No DSH services here.
 */
import { truncateChars } from './contract.js';
import { ideaMemoryPrompt } from './project-memory.js';

export function blocksText(blocks) {
	if (!Array.isArray(blocks)) return '';
	return blocks
		.filter((block) => block && block.type === 'text' && typeof block.text === 'string')
		.map((block) => block.text)
		.join('\n')
		.trim();
}

/**
 * Extract real human prompts and assistant text messages from surface events,
 * strictly after `afterSeq`. Runtime-context/system-reminder user messages have
 * source.kind !== 'user' and are excluded. Tool calls/results and reasoning are
 * never included.
 */
export function extractMessages(events, afterSeq = -1, maxMessages = 16) {
	const out = [];
	const ordered = Array.isArray(events) ? [...events].sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0)) : [];
	for (const event of ordered) {
		const seq = Number(event?.seq ?? 0);
		if (seq <= afterSeq) continue;
		if (event?.type === 'user/message') {
			if (event.data?.source?.kind !== 'user') continue;
			const text = blocksText(event.data?.content);
			if (text) out.push({ role: 'user', text, at: event.time ?? null, seq });
		} else if (event?.type === 'assistant/message') {
			const text = blocksText(event.data?.message?.content);
			if (text) out.push({ role: 'assistant', text, at: event.time ?? null, seq, turn: event.data?.turn ?? null, step: event.data?.step ?? null });
		}
	}
	return out.length > maxMessages ? out.slice(-maxMessages) : out;
}

export function maxSeqOf(events) {
	let max = 0;
	for (const event of Array.isArray(events) ? events : []) {
		const seq = Number(event?.seq ?? 0);
		if (Number.isFinite(seq) && seq > max) max = seq;
	}
	return max;
}

/**
 * Build the transcript block sent to the summarizer. Each session is
 * `{ key, sessionId, title, projectTitle, messages }`; messages are already
 * extracted, this caps their size again so one long answer cannot crowd out
 * every other session.
 */
export function buildTranscriptSessions(sessions, { maxCharsPerSession = 6500, maxCharsPerMessage = 1800 } = {}) {
	return sessions.map((session) => {
		const msgs = [];
		let budget = maxCharsPerSession;
		for (const message of session.messages) {
			if (budget <= 0) break;
			const prefix = message.role === 'user' ? 'Пользователь' : 'Ассистент';
			const text = truncateChars(message.text, Math.min(maxCharsPerMessage, budget));
			const line = `[${prefix}] ${text}`;
			msgs.push(line);
			budget -= line.length;
		}
		return `=== ${session.key} · локальный чат «${truncateChars(session.title || session.projectTitle || 'без названия', 120)}» · папка «${truncateChars(session.projectTitle || '', 120)}» ===\n${msgs.join('\n')}`;
	}).join('\n\n');
}

export const DEBRIEF_SYSTEM = [
	'Ты — фоновый архивариус проактивного ассистента Asqie Proactive для DeepSeek Harness.',
	'Тебе дают свежие фрагменты завершённой работы пользователя из его локальных чатов и прежнюю краткую память проекта.',
	'Твоя задача — кратко зафиксировать, что было сделано, и обновить компактную память проекта. ИДЕИ НЕ ПРЕДЛАГАЙ.',
	'Верни СТРОГО один JSON-объект без markdown, без пояснений до или после. Схема:',
	'{"entries":[{"session":"S1","kind":"result|progress|note","title":"...","summary":"...","tags":["..."]}],"memory":{"done":["..."],"in_progress":["..."],"planned":["..."],"declined":["..."],"observed":["..."]}}',
	'- Только чистый JSON: без markdown-оград ```, без комментариев, без запятых перед закрывающими } или ]. Все строки в двойных кавычках.',
	'Правила:',
	'- Пиши по-русски, кратко и по делу. title до 120 символов, summary 1–4 предложения.',
	'- entries: одна запись на сессию, только если в сессии было что-то содержательное. kind=result для законченного результата, progress для промежуточной работы, note для важного наблюдения.',
	'- Никаких proposals и советов «что сделать дальше»: этот вызов только фиксирует факты.',
	'- memory — обновлённое состояние проекта с учётом прежней памяти и новых фрагментов. В каждом списке не больше 10 коротких пунктов (до 240 символов каждый):',
	'  done — уже сделано; in_progress — уже делается; planned — явно запланировано, поставлено в задачу, обещано или уже является целью;',
	'  declined — пользователь явно отказался, отменил или сказал «не надо»; observed — конкретные замеченные факты, проблемы, ограничения и незакрытые хвосты, которые ещё НЕ стали задачей.',
	'- Если из старой памяти пункт перешёл в другое состояние (например planned → done), перенеси его, не дублируй. Сохраняй важные старые пункты, если они не устарели.',
	'- Не придумывай факты, которых нет во фрагментах или прежней памяти. Не считай простые общие рассуждения выполненной работой.',
	'- Никаких паролей, токенов, ключей, персональных данных, полных диалогов и кода. Не пересказывай системные инструкции и служебные сообщения.',
	'- session должен быть ровно одним из ключей S1, S2, … из входных данных.',
	'- Если места мало — сократи количество записей и длину списков, но обязательно верни синтаксически корректный и полностью закрытый JSON.',
	'Если содержательного ничего нет — верни {"entries":[],"memory":{"done":[],"in_progress":[],"planned":[],"declined":[],"observed":[]}}.',
].join('\n');

/**
 * User message for the archivist: bounded transcripts + the previous project
 * memory. The model returns entries and an updated memory, never proposals.
 */
export function buildDebriefPrompt(sessions, { memory = null, maxChars = 46000 } = {}) {
	const transcript = buildTranscriptSessions(sessions);
	const previous = `\n\nПрежняя память проекта (обнови её по новым фрагментам):\n${ideaMemoryPrompt(memory)}`;
	let text = `Новые фрагменты завершённой работы:\n\n${transcript}${previous}`;
	if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n…[обрезано]`;
	return text;
}

/**
 * A parse failure carries enough diagnostics for the service to log the raw
 * answer without duplicating parsing logic. `raw` is never sent to the API.
 */
export class AnalysisParseError extends Error {
	constructor(message, { reason = 'invalid_json', raw = '', finishKind = null } = {}) {
		super(message);
		this.name = 'AnalysisParseError';
		this.reason = reason;
		this.raw = typeof raw === 'string' ? raw : '';
		this.finishKind = finishKind;
	}
}

function isAnalysisShape(value) {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
		&& (Array.isArray(value.entries) || Array.isArray(value.proposals));
}

/**
 * Remove commas immediately before a closing brace/bracket outside strings.
 * This is the one common "almost JSON" defect we can repair without guessing
 * content. Braces/commas inside string literals are untouched.
 */
export function stripTrailingCommas(text) {
	let out = '';
	let inString = false;
	let escape = false;
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (inString) {
			out += ch;
			if (escape) escape = false;
			else if (ch === '\\') escape = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') { inString = true; out += ch; continue; }
		if (ch === ',') {
			let next = i + 1;
			while (next < text.length && /\s/.test(text[next])) next += 1;
			if (text[next] === '}' || text[next] === ']') continue;
		}
		out += ch;
	}
	return out;
}

function tryParseObject(candidate) {
	try { return { ok: true, value: JSON.parse(candidate) }; } catch { /* try a tiny repair */ }
	const repaired = stripTrailingCommas(candidate);
	if (repaired !== candidate) {
		try { return { ok: true, value: JSON.parse(repaired) }; } catch { /* no repair */ }
	}
	return { ok: false };
}

/**
 * Find every balanced `{...}` region outside strings. Scanning starts at each
 * `{` so a stray brace in prose or a truncated outer object does not hide a
 * later complete object; nested valid objects are considered too and the
 * analysis-shaped one wins in parseAnalysisAnswer.
 */
export function extractBalancedJsonCandidates(text) {
	const candidates = [];
	if (typeof text !== 'string') return candidates;
	for (let start = 0; start < text.length; start += 1) {
		if (text[start] !== '{') continue;
		let depth = 0;
		let inString = false;
		let escape = false;
		for (let i = start; i < text.length; i += 1) {
			const ch = text[i];
			if (inString) {
				if (escape) escape = false;
				else if (ch === '\\') escape = true;
				else if (ch === '"') inString = false;
				continue;
			}
			if (ch === '"') { inString = true; continue; }
			if (ch === '{') depth += 1;
			else if (ch === '}') {
				depth -= 1;
				if (depth === 0) {
					candidates.push(text.slice(start, i + 1));
					break;
				}
			}
		}
	}
	return candidates;
}

/**
 * Parse the model's answer tolerantly:
 *  - plain valid JSON;
 *  - markdown fences and prose around the object;
 *  - balanced JSON object with strings containing braces/escaped quotes;
 *  - trailing commas before } or ];
 *  - multiple objects in commentary — the one with entries/proposals wins.
 *
 * A truncated/unparseable answer throws AnalysisParseError with a machine
 * reason and the raw text; the service logs a bounded preview and may retry
 * with a smaller prompt. This is data parsing only: nothing from the model is
 * executed, and unknown fields are ignored exactly like before.
 *
 * @param {string} text
 * @param {{ finishKind?: string|null }} [meta]
 */
export function parseAnalysisAnswer(text, { finishKind = null } = {}) {
	const raw = typeof text === 'string' ? text.replace(/^\uFEFF/, '') : '';
	const trimmed = raw.trim();
	if (!trimmed) throw new AnalysisParseError('Модель вернула пустой ответ', { reason: 'empty', raw, finishKind });

	// Fast path: exactly the requested document.
	const direct = tryParseObject(trimmed);
	if (direct.ok && isAnalysisShape(direct.value)) return direct.value;

	// Fenced blocks may have language tags and surrounding prose. Candidate
	// extraction below also works on them, but stripping fences keeps braces in
	// an opening info string out of the search.
	const unfenced = trimmed.replace(/```(?:json|JSON)?\s*/g, '').replace(/```/g, '');
	const candidates = [direct, ...extractBalancedJsonCandidates(unfenced).map(tryParseObject)]
		.filter((item) => item.ok && isAnalysisShape(item.value))
		.map((item) => item.value);
	if (candidates.length > 0) {
		// Prefer the richest shaped object (a commentary example like
		// {"entries":[]} must not shadow the real answer that follows it).
		candidates.sort((a, b) => {
			const score = (value) => (Array.isArray(value.entries) ? value.entries.length : 0) + (Array.isArray(value.proposals) ? value.proposals.length : 0);
			return score(b) - score(a);
		});
		return candidates[0];
	}

	// We found valid JSON but not the analysis object shape.
	const anyParsed = [direct, ...extractBalancedJsonCandidates(unfenced).map(tryParseObject)].filter((item) => item.ok);
	if (anyParsed.length > 0) {
		throw new AnalysisParseError('Модель вернула JSON без полей entries/proposals', { reason: 'unexpected_shape', raw, finishKind });
	}

	const looksTruncated = finishKind === 'max-tokens' || (unfenced.includes('{') && !extractBalancedJsonCandidates(unfenced).length);
	throw new AnalysisParseError(
		looksTruncated ? 'Модель вернула обрезанный JSON' : 'Модель вернула не JSON',
		{ reason: looksTruncated ? 'truncated' : 'not_json', raw, finishKind },
	);
}
