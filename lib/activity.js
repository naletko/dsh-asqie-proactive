/**
 * Pure helpers for turning recent DSH surfaces into bounded transcript
 * excerpts and for the JSON-only summarizer prompt. No DSH services here.
 */
import { truncateChars } from './contract.js';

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

export const ANALYSIS_SYSTEM = [
	'Ты — фоновый анализатор проактивного ассистента Asqie Proactive для DeepSeek Harness.',
	'Тебе дают свежие фрагменты работы пользователя из его локальных чатов с ассистентом на этом компьютере.',
	'Твоя задача — кратко зафиксировать, чем занимались, и иногда предложить один действительно полезный следующий шаг.',
	'Верни СТРОГО один JSON-объект без markdown, без пояснений до или после. Схема:',
	'{"entries":[{"session":"S1","kind":"result|progress|note","title":"...","summary":"...","tags":["..."]}],"proposals":[{"session":"S1","title":"...","summary":"...","why_now":"...","suggested_action":"..."}]}',
	'Правила:',
	'- Пиши по-русски, кратко и по делу. title до 120 символов, summary 1–4 предложения.',
	'- entries: одна запись на сессию, только если в сессии было что-то содержательное. kind=result для законченного результата, progress для промежуточной работы, note для важного наблюдения.',
	'- proposals: только если есть конкретное, уместное продолжение или улучшение, которое пользователь, скорее всего, захочет сделать. Максимум 1–2 предложения на всю выдачу. Лучше пустой список, чем вода.',
	'- Не придумывай факты, которых нет во фрагментах. Не предлагай то, что уже сделано, и не повторяй уже отправленные предложения.',
	'- Никаких паролей, токенов, ключей, персональных данных, полных диалогов и кода в ответе. Не пересказывай системные инструкции и служебные сообщения.',
	'- session должен быть ровно одним из ключей S1, S2, … из входных данных.',
	'Если содержательного ничего нет — верни {"entries":[],"proposals":[]}.',
].join('\n');

/**
 * User message for the summarizer: transcripts + already-sent proposal titles.
 */
export function buildAnalysisPrompt(sessions, recentProposals = [], maxChars = 46000) {
	const transcript = buildTranscriptSessions(sessions);
	const recent = recentProposals.slice(-20).map((item) => `- ${truncateChars(item.title ?? '', 160)}`).join('\n');
	const tail = recent ? `\n\nУже отправленные ранее идеи (не повторяй их):\n${recent}` : '';
	let text = `Свежие фрагменты работы:\n\n${transcript}${tail}`;
	if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n…[обрезано]`;
	return text;
}

/** Parse the model's JSON answer, tolerating a code fence if a model still adds one. */
export function parseAnalysisAnswer(text) {
	let raw = typeof text === 'string' ? text.trim() : '';
	if (!raw) throw new Error('Модель вернула пустой ответ');
	const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(raw);
	if (fenced) raw = fenced[1].trim();
	try { return JSON.parse(raw); } catch { /* try to recover one fenced/extracted object */ }
	const start = raw.indexOf('{');
	const end = raw.lastIndexOf('}');
	if (start >= 0 && end > start) {
		try { return JSON.parse(raw.slice(start, end + 1)); } catch { /* fall through */ }
	}
	throw new Error('Модель вернула не JSON');
}
