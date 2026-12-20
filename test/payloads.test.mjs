import test from 'node:test';
import assert from 'node:assert/strict';
import { computeContentHash } from '../lib/canonical.js';
import {
	normalizeEntry, normalizeProposal, normalizeChangeRequest, buildEntry, buildProposal,
	buildChangeRequest, buildChangeRequestRevision,
} from '../lib/payloads.js';

const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';

test('entry: accepts valid payload and rejects bad kind / missing fields', () => {
	const entry = buildEntry({ id: U1, project_key: 'demo', project_title: 'Demo', project_path: 'C:\\Projects\\Demo', local_session_id: 'session-1', kind: 'result', title: 'Done', summary: 'Summary', tags: ['seo'] });
	assert.equal(entry.id, U1);
	assert.equal(entry.kind, 'result');
	assert.equal(entry.project_key, 'demo');
	assert.throws(() => normalizeEntry({ ...entry, kind: 'bogus' }), /Проверьте поля: kind/);
	assert.throws(() => normalizeEntry({ ...entry, summary: '' }), /summary/);
	assert.throws(() => normalizeEntry({ ...entry, id: 'not-uuid' }), /id/);
});

test('entry: unicode character limits, not UTF-16 units', () => {
	const entry = buildEntry({ id: U1, project_key: 'p', title: '😀'.repeat(300), summary: 'ok' });
	assert.equal(normalizeEntry(entry).title, '😀'.repeat(300));
	assert.throws(() => normalizeEntry({ ...entry, title: '😀'.repeat(301) }), /title/);
});

test('entry: details must be an object bounded in serialized bytes', () => {
	const base = buildEntry({ id: U1, project_key: 'p', title: 't', summary: 's', details: { a: 1 } });
	assert.deepEqual(normalizeEntry(base).details, { a: 1 });
	assert.throws(() => normalizeEntry({ ...base, details: [1, 2] }), /details/);
	assert.throws(() => normalizeEntry({ ...base, details: { text: 'x'.repeat(17000) } }), /details/);
});

test('proposal: required fields and optional null handling', () => {
	const p = buildProposal({ id: U2, project_key: 'p', project_title: 'P', local_session_id: 's', title: 'Idea', summary: 'Try this', why_now: 'Now', suggested_action: 'Do it', created_at: '2026-12-16T18:40:00Z' });
	assert.equal(normalizeProposal(p).title, 'Idea');
	assert.throws(() => normalizeProposal({ ...p, local_session_id: '' }), /local_session_id/);
	assert.throws(() => normalizeProposal({ ...p, why_now: 'x'.repeat(2001) }), /why_now/);
	const withoutOptional = { ...p };
	delete withoutOptional.why_now;
	delete withoutOptional.suggested_action;
	const out = normalizeProposal(withoutOptional);
	assert.equal('why_now' in out, false);
	assert.equal('suggested_action' in out, false);
});

const ITEM = { target: '/catalog/noutbuki', label: 'Страница «Ноутбуки»', before: '<title>Ноутбуки</title>', after: '<title>Ноутбуки — купить в Минске</title>', note: 'Понятнее для поиска' };
function baseCr(overrides = {}) {
	return { id: U2, project_key: 'onbmaster', project_title: 'onbmaster.ru', project_path: 'C:\\Projects\\onbmaster', local_session_id: 'session-abc', title: 'Заполнить description', summary: 'Кратко', items: [ITEM], preview_markdown: 'Было → станет', created_at: '2026-12-16T18:41:00Z', ...overrides };
}

test('change request: POST body computes hash and includes id', () => {
	const { body, content_hash } = normalizeChangeRequest(baseCr());
	assert.equal(body.id, U2);
	assert.equal(body.version, undefined);
	assert.equal(content_hash, computeContentHash(baseCr()));
	assert.equal(body.content_hash, content_hash);
	assert.equal(computeContentHash(body), content_hash);
});

test('change request: PUT body never contains id, includes base_version and recomputes hash without proposal_id', () => {
	const original = normalizeChangeRequest(baseCr()).body;
	const revised = normalizeChangeRequest({ ...baseCr({ items: [{ ...ITEM, after: '<title>Новый</title>' }], summary: 'Новая версия' }), base_version: 1 }, { forPut: true });
	assert.equal('id' in revised.body, false);
	assert.equal(revised.body.base_version, 1);
	assert.notEqual(revised.content_hash, original.content_hash);
	// PUT omitted proposal_id → hash input has null, not the old id.
	assert.equal(revised.content_hash, computeContentHash({ ...baseCr({ items: [{ ...ITEM, after: '<title>Новый</title>' }], summary: 'Новая версия' }), proposal_id: null }));
	// id/base_version/expires_at never affect the computed hash; proposal_id does.
	const changed = normalizeChangeRequest({ ...baseCr(), id: U1, proposal_id: U1, expires_at: '2030-01-01T00:00:00Z' });
	assert.equal(changed.content_hash, computeContentHash({ ...baseCr(), proposal_id: U1 }));
	assert.notEqual(changed.content_hash, computeContentHash(baseCr()));
});

test('change request: server hash mismatch and validation are rejected locally', () => {
	assert.throws(() => normalizeChangeRequest(baseCr({ content_hash: 'sha256:' + '0'.repeat(64) })), /content_hash/);
	assert.throws(() => normalizeChangeRequest(baseCr({ items: [] })), /items/);
	assert.throws(() => normalizeChangeRequest(baseCr({ items: [{ ...ITEM, target: '' }] })), /target/);
	assert.throws(() => normalizeChangeRequest(baseCr({ expires_at: '2020-01-01T00:00:00Z' })), /expires_at/);
});

test('change request: builder roundtrip matches contract hash vector', () => {
	// The contract vector was recorded on 2026-12-16 with the expiry below.
	// Pin the clock so the fixed sample does not become "expired" with wall time.
	const realNow = Date.now;
	Date.now = () => Date.parse('2026-12-16T12:00:00Z');
	try {
	const input = {
		...baseCr(), id: U2, proposal_id: U1,
		created_at: '2026-12-16T18:41:00Z', expires_at: '2026-12-17T18:41:00Z',
		summary: 'Предлагаю добавить meta description для страницы каталога ноутбуков.',
		title: 'Заполнить description у категории «Ноутбуки»',
		preview_markdown: 'Было: <title>Ноутбуки</title>\nСтанет: <title>Ноутбуки — купить в Минске</title>',
	};
	const body = buildChangeRequest(input);
	assert.equal(body.content_hash, 'sha256:8d040f04e7770ad810a47a2e9c4cdf1e57ebda54ae96eff8cef2c5e673ca1d08');
	assert.equal(body.project_path, 'C:\\Projects\\onbmaster');
	// PUT is the same content minus id plus base_version, with a new hash point.
	const next = buildChangeRequestRevision({ ...input, title: 'Другое название' }, 2);
	assert.equal(next.base_version, 2);
	assert.equal('id' in next, false);
	assert.equal(next.content_hash, computeContentHash({ ...input, title: 'Другое название' }));
	} finally {
		Date.now = realNow;
	}
});

test('tags: max 20, each max 50 characters', () => {
	const base = { id: U1, project_key: 'p', title: 't', summary: 's' };
	assert.throws(() => normalizeEntry({ ...buildEntry(base), tags: Array.from({ length: 21 }, (_, i) => `t${i}`) }), /tags/);
	assert.throws(() => normalizeEntry({ ...buildEntry(base), tags: ['x'.repeat(51)] }), /tags\[0\]/);
});
