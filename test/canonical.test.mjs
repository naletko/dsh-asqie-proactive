import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, canonicalHashPayload, computeContentHash, normalizeHashFields } from '../lib/canonical.js';

// The exact vector from PROACTIVE-AGENT-PLUGIN-CONTRACT.md §7.1.
const VECTOR = {
	id: '22222222-2222-4222-8222-222222222222',
	proposal_id: '11111111-1111-4111-8111-111111111111',
	project_key: 'onbmaster',
	project_title: 'onbmaster.ru',
	project_path: 'C:\\Projects\\onbmaster',
	local_session_id: 'session-abc',
	title: 'Заполнить description у категории «Ноутбуки»',
	summary: 'Предлагаю добавить meta description для страницы каталога ноутбуков.',
	items: [{
		target: '/catalog/noutbuki',
		label: 'Страница «Ноутбуки»',
		before: '<title>Ноутбуки</title>',
		after: '<title>Ноутбуки — купить в Минске</title>',
		note: 'Понятнее для поиска',
	}],
	preview_markdown: 'Было: <title>Ноутбуки</title>\nСтанет: <title>Ноутбуки — купить в Минске</title>',
	content_hash: 'ignored',
	created_at: '2026-12-16T18:41:00Z',
	expires_at: '2026-12-17T18:41:00Z',
};
const EXPECTED_CANONICAL = '{"items":[{"after":"<title>Ноутбуки — купить в Минске</title>","before":"<title>Ноутбуки</title>","label":"Страница «Ноутбуки»","note":"Понятнее для поиска","target":"/catalog/noutbuki"}],"local_session_id":"session-abc","preview_markdown":"Было: <title>Ноутбуки</title>\\nСтанет: <title>Ноутбуки — купить в Минске</title>","project_key":"onbmaster","project_title":"onbmaster.ru","proposal_id":"11111111-1111-4111-8111-111111111111","summary":"Предлагаю добавить meta description для страницы каталога ноутбуков.","title":"Заполнить description у категории «Ноутбуки»"}';
const EXPECTED_HASH = 'sha256:8d040f04e7770ad810a47a2e9c4cdf1e57ebda54ae96eff8cef2c5e673ca1d08';

test('contract §7.1 hash vector matches byte-for-byte', () => {
	assert.equal(canonicalHashPayload(VECTOR), EXPECTED_CANONICAL);
	assert.equal(computeContentHash(VECTOR), EXPECTED_HASH);
});

test('absent optional fields normalize to null, empty strings stay', () => {
	const minimal = {
		project_key: 'p', local_session_id: 's', title: 't', summary: 'sum',
		items: [{ target: '/x', before: '', after: '' }],
	};
	const fields = normalizeHashFields(minimal);
	assert.equal(fields.project_title, null);
	assert.equal(fields.proposal_id, null);
	assert.equal(fields.preview_markdown, null);
	assert.deepEqual(fields.items[0], { target: '/x', label: null, before: '', after: '', note: null });
	assert.equal(canonicalize(fields), '{"items":[{"after":"","before":"","label":null,"note":null,"target":"/x"}],"local_session_id":"s","preview_markdown":null,"project_key":"p","project_title":null,"proposal_id":null,"summary":"sum","title":"t"}');
});

test('hash excludes non-canonical fields and preserves item order', () => {
	const base = { ...VECTOR };
	const changedOuter = { ...base, id: 'other', project_path: '/elsewhere', base_version: 4, created_at: null, expires_at: '2030-01-01T00:00:00Z', extra: 'ignored' };
	assert.equal(computeContentHash(changedOuter), EXPECTED_HASH);
	const swapped = { ...base, items: [...base.items, { target: '/second', before: 'a', after: 'b' }] };
	assert.notEqual(computeContentHash(swapped), EXPECTED_HASH);
	const smaller = { ...base, items: [{ ...base.items[0], label: base.items[0].label }, ...base.items.slice(1)] };
	assert.equal(computeContentHash(smaller), EXPECTED_HASH);
});

test('cyrillic is emitted unescaped and key order does not matter', () => {
	const a = { b: 'Привет', a: [3, 2, 1], c: null };
	const b = { c: null, a: [3, 2, 1], b: 'Привет' };
	assert.equal(canonicalize(a), '{"a":[3,2,1],"b":"Привет","c":null}');
	assert.equal(canonicalize(a), canonicalize(b));
});

test('does not use the JSON.stringify replacer-array trap', () => {
	// A replacer array would silently drop nested `after`; our canonicalizer does not.
	const json = canonicalize({ items: [{ target: 't', after: 'A', before: 'B' }], title: 'x' });
	assert.ok(json.includes('"after":"A"'));
	assert.ok(json.includes('"before":"B"'));
});
