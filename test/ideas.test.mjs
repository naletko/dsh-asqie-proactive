import test from 'node:test';
import assert from 'node:assert/strict';
import {
	parseIdeaCandidateAnswer, parseIdeaReviewAnswer, buildIdeaPrompt, buildIdeaReviewPrompt,
	ideaTitleIdentity, normalizeIdeaCandidate,
} from '../lib/ideas.js';
import { normalizeIdeaMemory, emptyIdeaMemory, ideaMemoryPrompt } from '../lib/project-memory.js';
import { AnalysisParseError } from '../lib/activity.js';

test('project memory is bounded, deduplicated and ignores unknown or non-string values', () => {
	const raw = {
		done: Array.from({ length: 15 }, (_, i) => `Сделано ${i}`),
		planned: ['Поставить задачу', 'поставить   задачу', 42, null, 'x'.repeat(500)],
		declined: 'not-an-array',
		unknown: ['ignored'],
	};
	const memory = normalizeIdeaMemory(raw);
	assert.equal(memory.done.length, 10);
	assert.equal(memory.planned.length, 2);
	const long = memory.planned.find((item) => item.startsWith('xxxx'));
	assert.ok(long && long.length <= 240);
	assert.deepEqual(memory.declined, []);
	assert.equal(Object.hasOwn(memory, 'unknown'), false);
	assert.match(ideaMemoryPrompt(memory), /\[done\] Сделано 0/);
	assert.deepEqual(normalizeIdeaMemory(null), emptyIdeaMemory());
});

test('idea candidate parser accepts null, prose/fences, trailing comma and returns normalized fields', () => {
	assert.equal(parseIdeaCandidateAnswer('{"candidate":null}'), null);
	const raw = 'Вот итог:\n```json\n{"candidate":{"title":"  Сделать X  ","summary":"Потому что Y.","why_now":"Сейчас.","suggested_action":"Шаг.","evidence":"Факт Z",},}\n```';
	const parsed = parseIdeaCandidateAnswer(raw);
	assert.equal(parsed.title, 'Сделать X');
	assert.equal(parsed.summary, 'Потому что Y.');
	assert.equal(parsed.evidence, 'Факт Z');
	assert.equal(parsed.why_now, 'Сейчас.');
});

test('idea candidate without a title or summary and prose are typed parse failures', () => {
	assert.throws(() => parseIdeaCandidateAnswer('{"candidate":{"title":"","summary":"Есть"}}'), AnalysisParseError);
	assert.throws(() => parseIdeaCandidateAnswer('Конечно, вот идея!'), (error) => error instanceof AnalysisParseError && error.reason === 'not_json');
	assert.throws(() => parseIdeaCandidateAnswer('{"candidate":{"title":"X"'), (error) => error instanceof AnalysisParseError && error.reason === 'truncated');
	assert.throws(() => parseIdeaCandidateAnswer('{"ideas":[]}'), (error) => error instanceof AnalysisParseError && error.reason === 'unexpected_shape');
});

test('idea reviewer only accepts an explicit boolean verdict', () => {
	assert.deepEqual(parseIdeaReviewAnswer('{"keep":false,"reason":"Уже запланировано"}'), { keep: false, reason: 'Уже запланировано' });
	assert.equal(parseIdeaReviewAnswer('```json\n{"keep":true,"reason":"Новая и конкретная"}\n```').keep, true);
});

test('non-boolean keep is rejected instead of being treated as consent', () => {
	assert.throws(() => parseIdeaReviewAnswer('{"keep":"true","reason":"x"}'), AnalysisParseError);
	assert.throws(() => parseIdeaReviewAnswer('{"keep":1,"reason":"x"}'), AnalysisParseError);
});

test('idea prompt carries memory, recent work and prior ideas with their statuses', () => {
	const memory = normalizeIdeaMemory({ done: ['Сделан аудит'], in_progress: ['Правлю каталог'], planned: ['Задача: описания'], declined: ['Не менять тему'] });
	const prompt = buildIdeaPrompt({
		projectTitle: 'Демо',
		memory,
		recentEntries: [{ title: 'Аудит', summary: 'Нашёл 12 проблем.' }],
		previousProposals: [
			{ title: 'Заполнить описания', summary: 'Старый заголовок', status: 'completed' },
			{ title: 'Переписать каталог', summary: 'Старый заголовок 2', status: 'dismissed' },
		],
	});
	assert.match(prompt, /\[done\] Сделан аудит/);
	assert.match(prompt, /\[planned\] Задача: описания/);
	assert.match(prompt, /\[completed\] Заполнить описания — Старый заголовок/);
	assert.match(prompt, /\[dismissed\] Переписать каталог/);
	const review = buildIdeaReviewPrompt({
		projectTitle: 'Демо', memory, recentEntries: [], previousProposals: [],
		candidate: { title: 'Идея', summary: 'Суть', evidence: 'Аудит показал 12 проблем.' },
	});
	assert.match(review, /Основание кандидата: Аудит показал 12 проблем/);
});

test('title identity ignores case, punctuation and repeated whitespace; candidate normalization caps lengths', () => {
	assert.equal(ideaTitleIdentity('  Сделать: DESCRIPTION у 12 категорий! '), ideaTitleIdentity('сделать description у 12 категорий'));
	const candidate = normalizeIdeaCandidate({ title: 'a'.repeat(500), summary: 'b'.repeat(9000), why_now: 'c'.repeat(3000), suggested_action: 'd'.repeat(3000), evidence: 'e'.repeat(3000) });
	assert.equal(candidate.title.length, 300);
	assert.equal(candidate.summary.length, 8000);
	assert.equal(candidate.why_now.length, 2000);
	assert.equal(candidate.suggested_action.length, 2000);
	assert.equal(candidate.evidence.length, 1200);
});
