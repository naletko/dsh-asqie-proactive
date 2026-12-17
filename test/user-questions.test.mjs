import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
	buildUserQuestionPayload, buildUserQuestionTitle, hasQuestionIntent, normalizeUserQuestion,
	normalizeUserQuestions, userQuestionHashOf,
	validateUserQuestionAnswers, questionsFingerprint,
} from '../lib/user-questions.js';
import {
	canonicalize, computeUserQuestionHash, normalizeUserQuestionHashFields,
} from '../lib/canonical.js';
import { charLength } from '../lib/contract.js';

const ID = '22222222-2222-4222-8222-222222222222';
const QUESTIONS = [
	{
		id: 'q1', question: 'Какой режим выбрать?', header: 'Режим',
		options: [{ label: 'Быстрый', description: 'Меньше проверок' }, { label: 'Точный' }],
		multiSelect: false, intent: { kind: 'plan-review', approve: 'Точный' }, extraField: 'ignored',
	},
	{ id: 'q2', question: 'Что ещё важно?', detail: 'Можно выбрать несколько', multiSelect: true, options: [] },
];

test('normalizeUserQuestion produces the exact normalized shape and drops intent/extra fields', () => {
	const first = normalizeUserQuestion(QUESTIONS[0]);
	assert.deepEqual(first, {
		id: 'q1', question: 'Какой режим выбрать?', header: 'Режим', detail: null,
		options: [{ label: 'Быстрый', description: 'Меньше проверок' }, { label: 'Точный', description: null }],
		multiSelect: false,
	});
	assert.deepEqual(Object.keys(first).sort(), ['detail', 'header', 'id', 'multiSelect', 'options', 'question']);
	assert.deepEqual(Object.keys(first.options[0]).sort(), ['description', 'label']);
	const second = normalizeUserQuestion({ id: 'q2', question: 'Да или нет?', multi_select: true });
	assert.deepEqual(second, { id: 'q2', question: 'Да или нет?', header: null, detail: null, options: [], multiSelect: true });
	const absent = normalizeUserQuestion({ id: 'q3', question: 'Без вариантов' });
	assert.deepEqual(absent, { id: 'q3', question: 'Без вариантов', header: null, detail: null, options: [], multiSelect: false });
	// Intent only affects presentation in DSH; it never enters the outgoing payload.
	assert.equal('intent' in first || 'extraField' in first, false);
});

test('normalizeUserQuestions enforces every server limit and unique non-empty ids', () => {
	assert.equal(normalizeUserQuestions(Array.from({ length: 20 }, (_, i) => ({ id: `q${i}`, question: 'q' }))).length, 20);
	const throws = (raw) => assert.throws(() => normalizeUserQuestions(raw), /UserQuestion|вопрос|вопросы|длин|Не больше|обязательн|Нужно/i);
	throws([]);
	throws(Array.from({ length: 21 }, (_, i) => ({ id: `q${i}`, question: 'q' })));
	throws([{ id: 'a'.repeat(201), question: 'q' }]);
	throws([{ id: '', question: 'q' }]);
	throws([{ id: 'q', question: 'x'.repeat(4001) }]);
	throws([{ id: 'q', question: 'q', header: 'h'.repeat(301) }]);
	throws([{ id: 'q', question: 'q', detail: 'd'.repeat(20001) }]);
	throws([{ id: 'q', question: 'q', options: Array.from({ length: 51 }, (_, i) => ({ label: `l${i}` })) }]);
	throws([{ id: 'q', question: 'q', options: [{ label: 'l'.repeat(501) }] }]);
	throws([{ id: 'q', question: 'q', options: [{ label: 'l', description: 'd'.repeat(2001) }] }]);
	throws([{ id: 'q', question: 'q' }, { id: 'q', question: 'other' }]);
	throws([{ id: 'q', question: '' }]);
	throws([{ id: 'q', question: 'q', options: [{ label: '' }] }]);
	throws([{ id: 'q', question: 'q', multiSelect: 'yes' }]);
	assert.equal(hasQuestionIntent(QUESTIONS), true);
	assert.equal(hasQuestionIntent([{ id: 'q', question: 'q' }]), false);
});

test('content_hash covers exactly the five contract fields (normalized questions, null titles)', () => {
	const questions = normalizeUserQuestions(QUESTIONS);
	const projectTitle = 'Demo';
	const sessionTitle = 'Настройка';
	const expectedObject = {
		local_session_id: 'session-1',
		project_key: 'dsh-project',
		project_title: projectTitle,
		questions,
		session_title: sessionTitle,
	};
	const expected = `sha256:${createHash('sha256').update(canonicalize(expectedObject), 'utf8').digest('hex')}`;
	const hash = computeUserQuestionHash(expectedObject);
	assert.equal(hash, expected);
	assert.deepEqual(normalizeUserQuestionHashFields(expectedObject), expectedObject);
	assert.equal(Object.hasOwn(expectedObject, 'id'), false);
	assert.equal(Object.hasOwn(expectedObject, 'title'), false);
	assert.equal(Object.hasOwn(expectedObject, 'expires_at'), false);
	assert.equal(Object.hasOwn(expectedObject, 'project_path'), false);
	assert.equal(userQuestionHashOf(expectedObject), expected);
	// Absent titles are null; the hash changes when a question changes.
	const nullTitles = computeUserQuestionHash({ ...expectedObject, project_title: undefined, session_title: null });
	assert.equal(nullTitles, computeUserQuestionHash({ ...expectedObject, project_title: null, session_title: undefined }));
	const changed = computeUserQuestionHash({
		...expectedObject,
		questions: normalizeUserQuestions([{ ...QUESTIONS[0], question: 'Другой вопрос?' }, QUESTIONS[1]]),
	});
	assert.notEqual(changed, hash);
});

test('title is deterministic and meaningful: header → question → fallback; batch gets a prefix', () => {
	assert.equal(buildUserQuestionTitle([{ header: ' Режим  ', question: 'Какой режим?' }]), 'Режим');
	assert.equal(buildUserQuestionTitle([{ question: 'Какой режим?' }]), 'Какой режим?');
	assert.equal(buildUserQuestionTitle([{ question: 'x'.repeat(500) }]).length <= 300, true);
	assert.equal(charLength(buildUserQuestionTitle([{ question: 'x'.repeat(500) }])), 300);
	assert.match(buildUserQuestionTitle([{ header: 'A' }, { header: 'B' }, { header: 'C' }]), /^3 вопросов: A/);
	assert.equal(buildUserQuestionTitle([]), 'Вопрос от агента');
	assert.equal(buildUserQuestionTitle([{ question: ' a\n b ' }]), 'a b');
});

test('answers validation: one item per question id, selected/custom/skip preserved', () => {
	const questions = normalizeUserQuestions(QUESTIONS);
	const answers = [
		{ id: 'q1', selected: ['Точный'], custom: 'и проверь тесты' },
		{ id: 'q2', selected: [], custom: undefined },
	];
	const normalized = validateUserQuestionAnswers(questions, answers);
	assert.deepEqual(normalized, [
		{ id: 'q1', selected: ['Точный'], custom: 'и проверь тесты' },
		{ id: 'q2', selected: [] },
	]);
	// Skip (empty selected, no custom) is valid and stays so; custom can be an empty string.
	assert.deepEqual(validateUserQuestionAnswers(questions, [
		{ id: 'q1', selected: [] }, { id: 'q2', selected: ['x'], custom: '' },
	]), [{ id: 'q1', selected: [] }, { id: 'q2', selected: ['x'], custom: '' }]);
	const bad = [
		[{ id: 'q1', selected: [] }],
		[{ id: 'q1', selected: [] }, { id: 'q1', selected: [] }],
		[{ id: 'q1', selected: [] }, { id: 'zzz', selected: [] }],
		[{ id: 'q1', selected: 'not-array' }, { id: 'q2', selected: [] }],
		[{ id: 'q1', selected: [1] }, { id: 'q2', selected: [] }],
		[{ id: 'q1', selected: [], custom: 5 }, { id: 'q2', selected: [] }],
		null,
	];
	for (const item of bad) assert.throws(() => validateUserQuestionAnswers(questions, item));
});

test('payload builder includes only contract fields, normalizes questions and computes the hash', () => {
	const payload = buildUserQuestionPayload({
		id: ID,
		sessionId: 'session-1',
		sessionTitle: 'Настройка уведомлений',
		project: { project_key: 'dsh-project', project_title: 'Demo', project_path: '/work/demo' },
		questions: QUESTIONS,
	});
	assert.deepEqual(Object.keys(payload).sort(), [
		'content_hash', 'id', 'local_session_id', 'project_key', 'project_path',
		'project_title', 'questions', 'session_title', 'title', 'tool_name',
	]);
	assert.equal(payload.id, ID);
	assert.equal(payload.tool_name, 'ask_user_question');
	assert.equal(payload.project_key, 'dsh-project');
	assert.equal(payload.project_path, '/work/demo');
	assert.equal(payload.session_title, 'Настройка уведомлений');
	assert.equal(payload.questions[0].header, 'Режим');
	assert.equal(payload.questions[0].options[0].description, 'Меньше проверок');
	assert.equal(payload.questions[1].detail, 'Можно выбрать несколько');
	assert.equal('intent' in payload.questions[0], false);
	assert.equal(payload.content_hash, computeUserQuestionHash(payload));
	assert.equal(Object.hasOwn(payload, 'expires_at'), false);
	assert.equal(Object.hasOwn(payload, 'version'), false);
	assert.equal(Object.hasOwn(payload, 'status'), false);
	assert.equal(Object.hasOwn(payload, 'device_id'), false);
	assert.equal(payload.title, '2 вопросов: Режим');
	// Missing optional project/session titles are simply not sent, hash uses null.
	const minimal = buildUserQuestionPayload({
		id: ID, sessionId: 'session-1', project: { project_key: 'dsh-project' }, questions: [{ id: 'q', question: 'Вопрос?' }],
	});
	assert.equal('project_title' in minimal, false);
	assert.equal('session_title' in minimal, false);
	assert.equal(minimal.project_key, 'dsh-project');
	assert.equal(minimal.title, 'Вопрос?');
	assert.throws(() => buildUserQuestionPayload({
		id: 'not-a-v4-uuid', sessionId: 's', project: { project_key: 'p' }, questions: [{ id: 'q', question: 'Q' }],
	}), /UUID v4/);
	// Fingerprint is stable across equivalent wording and differs for another batch.
	assert.equal(questionsFingerprint(normalizeUserQuestions(QUESTIONS)), questionsFingerprint(normalizeUserQuestions([
		{ ...QUESTIONS[0], intent: undefined }, QUESTIONS[1],
	])));
	assert.notEqual(questionsFingerprint(normalizeUserQuestions([{ id: 'a', question: 'A' }])), questionsFingerprint(normalizeUserQuestions([{ id: 'b', question: 'A' }])));
});
