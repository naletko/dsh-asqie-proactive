import test from 'node:test';
import assert from 'node:assert/strict';
import { AnalysisParseError, extractBalancedJsonCandidates, parseAnalysisAnswer, stripTrailingCommas } from '../lib/activity.js';

const VALID = {
	entries: [{ session: 'S1', kind: 'result', title: 'Готово', summary: 'Сделано.', tags: ['seo'] }],
	proposals: [{ session: 'S1', title: 'Идея', summary: 'Можно сделать.', why_now: 'Сейчас', suggested_action: 'Сделать' }],
};

test('plain valid JSON passes unchanged', () => {
	assert.deepEqual(parseAnalysisAnswer(JSON.stringify(VALID)), VALID);
});

test('markdown code fence and prose before/after the object are tolerated', () => {
	const raw = `Вот результат анализа:\n\n\`\`\`json\n${JSON.stringify(VALID, null, 2)}\n\`\`\`\n\nЕсли нужно, могу расписать подробнее.`;
	assert.deepEqual(parseAnalysisAnswer(raw), VALID);
});

test('balanced extraction respects braces and escaped quotes inside strings', () => {
	const tricky = {
		entries: [{ session: 'S1', kind: 'note', title: 'Скобки { } в тексте', summary: 'Модель написала: "} не закрывает объект" и \\"цитата\\".', tags: [] }],
		proposals: [],
	};
	const raw = `Пояснение перед ответом: {это не json}.\n${JSON.stringify(tricky)}\nКонец.`;
	const parsed = parseAnalysisAnswer(raw);
	assert.deepEqual(parsed.entries[0], tricky.entries[0]);
	assert.deepEqual(parsed.proposals, []);
});

test('trailing commas before closing structures are repaired outside strings only', () => {
	const raw = `{"entries":[{"session":"S1","kind":"note","title":"Запятая, } внутри строки","summary":"Ок",},],"proposals":[],}`;
	const parsed = parseAnalysisAnswer(raw);
	assert.equal(parsed.entries.length, 1);
	assert.equal(parsed.entries[0].title, 'Запятая, } внутри строки');
	const repaired = JSON.parse(stripTrailingCommas('{"entries":[],}'));
	assert.equal(repaired.entries.length, 0);
});

test('the analysis-shaped object wins when commentary contains another JSON example', () => {
	const raw = `Например, пустой ответ выглядит так: {"entries":[],"proposals":[]}. Итог:\n${JSON.stringify(VALID)}`;
	assert.deepEqual(parseAnalysisAnswer(raw), VALID);
});

test('truncated JSON throws a typed error carrying raw text and finish kind', () => {
	const raw = '{"entries":[{"session":"S1","kind":"result","title":"Начало","summary":" resposta que não terminou';
	assert.throws(() => parseAnalysisAnswer(raw, { finishKind: 'max-tokens' }), (error) => {
		assert.ok(error instanceof AnalysisParseError);
		assert.equal(error.reason, 'truncated');
		assert.equal(error.finishKind, 'max-tokens');
		assert.equal(error.raw, raw);
		assert.match(error.message, /обрезанный JSON/);
		return true;
	});
});

test('plain prose is not JSON and keeps the raw answer for local logging', () => {
	const raw = 'Я не могу вернуть JSON, потому что не понял запрос.';
	assert.throws(() => parseAnalysisAnswer(raw), (error) => {
		assert.ok(error instanceof AnalysisParseError);
		assert.equal(error.reason, 'not_json');
		assert.equal(error.raw, raw);
		assert.match(error.message, /не JSON/);
		return true;
	});
});

test('valid JSON of the wrong shape is reported separately; empty answer is reported too', () => {
	assert.throws(() => parseAnalysisAnswer('{"hello":"world"}'), (error) => {
		assert.ok(error instanceof AnalysisParseError);
		assert.equal(error.reason, 'unexpected_shape');
		return true;
	});
	assert.throws(() => parseAnalysisAnswer('   '), (error) => {
		assert.ok(error instanceof AnalysisParseError);
		assert.equal(error.reason, 'empty');
		return true;
	});
});

test('balanced candidate scan does not split valid nested objects', () => {
	const candidates = extractBalancedJsonCandidates('prefix {"a":{"b":1},"c":"}"} suffix');
	assert.ok(candidates.includes('{"a":{"b":1},"c":"}"}'));
});
