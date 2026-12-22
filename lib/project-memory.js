/**
 * Compact, local project memory produced by the debrief model and consumed by
 * the idea gate. It contains short summaries/facts, never raw transcripts.
 */
import { truncateChars } from './contract.js';

export const IDEA_MEMORY_KEYS = Object.freeze(['done', 'in_progress', 'planned', 'declined', 'observed']);
export const IDEA_MEMORY_LABELS = Object.freeze({
	done: 'Уже сделано',
	in_progress: 'Уже делается',
	planned: 'Уже запланировано или поставлено в задачу',
	declined: 'Пользователь отказался или отменил',
	observed: 'Замеченные факты, проблемы и незакрытые хвосты (ещё не задача)',
});
const MEMORY_ITEM_CHARS = 240;
const MEMORY_ITEMS_PER_KEY = 10;

export function emptyIdeaMemory() {
	const out = {};
	for (const key of IDEA_MEMORY_KEYS) out[key] = [];
	return out;
}

/**
 * Sanitize a model-produced memory object. Unknown keys are ignored; every
 * category is bounded by item length and count and deduplicated.
 */
export function normalizeIdeaMemory(input) {
	const out = emptyIdeaMemory();
	if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
	for (const key of IDEA_MEMORY_KEYS) {
		const raw = Array.isArray(input[key]) ? input[key] : [];
		const seen = new Set();
		for (const value of raw) {
			if (typeof value !== 'string') continue;
			const text = truncateChars(value.replace(/\s+/g, ' ').trim(), MEMORY_ITEM_CHARS);
			if (!text) continue;
			const identity = text.toLocaleLowerCase('ru');
			if (seen.has(identity)) continue;
			seen.add(identity);
			out[key].push(text);
			if (out[key].length >= MEMORY_ITEMS_PER_KEY) break;
		}
	}
	return out;
}

export function isEmptyIdeaMemory(memory) {
	const normalized = normalizeIdeaMemory(memory);
	return IDEA_MEMORY_KEYS.every((key) => normalized[key].length === 0);
}

/** Human/model-readable memory block included in debrief and idea prompts. */
export function ideaMemoryPrompt(memory) {
	const normalized = normalizeIdeaMemory(memory);
	const lines = [];
	for (const key of IDEA_MEMORY_KEYS) {
		for (const item of normalized[key]) lines.push(`- [${key}] ${item}`);
	}
	return lines.length ? lines.join('\n') : '(памяти пока нет)';
}
