import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
	buildLiveApprovalPayload, buildPreviewMarkdown, pickReason, redactArguments, redactString,
} from '../lib/live-approvals.js';
import {
	canonicalize, computeLiveApprovalHash, normalizeLiveApprovalHashFields,
} from '../lib/canonical.js';
import { normalizeLiveApproval } from '../lib/payloads.js';
import { charLength } from '../lib/contract.js';

const ID = '11111111-1111-4111-8111-111111111111';
const PROJECT = { project_key: 'dsh-project', project_title: 'Demo', project_path: '/work/demo' };
const BASE_SNAPSHOT = {
	sessionId: 'session-1', callId: 'call-1', toolName: 'pwsh',
	args: { command: 'Get-ChildItem .\\logs', description: 'Посмотреть логи' }, cwd: '/work/demo',
};

function build(overrides = {}) {
	return buildLiveApprovalPayload({
		id: ID,
		snapshot: { ...BASE_SNAPSHOT, ...(overrides.snapshot || {}) },
		reason: overrides.reason ?? 'Auto review просит подтвердить вызов',
		project: { ...PROJECT, ...(overrides.project || {}) },
		sessionTitle: overrides.sessionTitle ?? 'Настройка уведомлений',
		displayReason: overrides.displayReason,
		expiresAt: overrides.expiresAt ?? new Date(Date.now() + 15 * 60_000).toISOString(),
	});
}

test('live content_hash is sha256 over exactly the nine §5.2 fields and ignores path/id/expiry', () => {
	const payload = build();
	const expectedObject = {
		local_session_id: 'session-1',
		preview_markdown: payload.preview_markdown,
		project_key: 'dsh-project',
		project_title: 'Demo',
		reason: payload.reason,
		session_title: 'Настройка уведомлений',
		summary: payload.summary,
		title: payload.title,
		tool_name: 'pwsh',
	};
	const expected = `sha256:${createHash('sha256').update(canonicalize(expectedObject), 'utf8').digest('hex')}`;
	assert.equal(payload.content_hash, expected);
	assert.equal(computeLiveApprovalHash(payload), expected);
	assert.deepEqual(normalizeLiveApprovalHashFields(payload), expectedObject);
	assert.equal(Object.hasOwn(normalizeLiveApprovalHashFields(payload), 'project_path'), false);
	assert.equal(Object.hasOwn(normalizeLiveApprovalHashFields(payload), 'expires_at'), false);

	// Optional titles normalize to null in the hash; project_path and expiry never enter it.
	const other = build({
		sessionTitle: undefined,
		project: { project_title: undefined, project_path: '/somewhere/else' },
		expiresAt: new Date(Date.now() + 60_000).toISOString(),
	});
	assert.notEqual(other.project_path, payload.project_path);
	assert.notEqual(other.expires_at, payload.expires_at);
	assert.equal(other.content_hash, build({ sessionTitle: null, project: { project_title: null }, expiresAt: other.expires_at }).content_hash);
	// The hash still changes when a hashed field (the preview) changes.
	assert.notEqual(build({ snapshot: { args: { command: 'whoami', description: 'x' } } }).content_hash, payload.content_hash);
});

test('live payload validation: UUID v4, required text, limits and unknown server fields', () => {
	const payload = build();
	assert.match(payload.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
	for (const field of ['user_id', 'device_id', 'workspace_id', 'status', 'version', 'received_at', 'decided_at', 'resolved_at', 'delivery_status']) {
		assert.equal(Object.hasOwn(payload, field), false, `${field} is server-owned`);
	}
	assert.equal(payload.project_key, 'dsh-project');
	assert.equal(payload.project_path, '/work/demo');
	assert.equal(payload.session_title, 'Настройка уведомлений');
	assert.throws(() => normalizeLiveApproval({ ...payload, id: '11111111-1111-1111-8111-111111111111' }), /UUID v4/);
	assert.throws(() => normalizeLiveApproval({ ...payload, title: '' }), /title/);
	assert.throws(() => normalizeLiveApproval({ ...payload, title: 'x'.repeat(301) }), /300/);
	assert.throws(() => normalizeLiveApproval({ ...payload, reason: 'x'.repeat(4001) }), /4000/);
	assert.throws(() => normalizeLiveApproval({ ...payload, preview_markdown: 'x'.repeat(16001) }), /16000/);
	assert.throws(() => normalizeLiveApproval({ ...payload, content_hash: 'sha256:' + 'f'.repeat(64) }), /content_hash/);
	assert.throws(() => normalizeLiveApproval({ ...payload, tool_name: 'x'.repeat(121) }), /120/);
});

test('redaction hides secret object keys, header arrays and camelCase variants without mutating arguments', () => {
	const original = {
		authorization: 'Bearer top-secret',
		Cookie: 'sid=abc',
		token: 'tok',
		accessToken: 'VAL_ACCESS',
		refresh_token: 'VAL_REFRESH',
		password: 'p',
		clientSecret: 'VAL_CLIENT_SECRET',
		apiKey: 'VAL_API_KEY',
		private_key: 'VAL_PRIVATE_KEY',
		credentials: { user: 'u', password: 'p' },
		deep: { db_password: 'VAL_DB_PASSWORD', nestedToken: 'VAL_NESTED', ok: 'visible' },
		headers: [{ name: 'Authorization', value: 'Bearer header-secret' }, { name: 'X-Trace', value: 'trace-1' }],
	};
	const snapshot = JSON.stringify(original);
	const result = redactArguments(original);
	assert.equal(result.redacted, true);
	assert.equal(JSON.stringify(original), snapshot, 'the real call arguments must not change');
	assert.equal(result.value.authorization, '[скрыто]');
	assert.equal(result.value.Cookie, '[скрыто]');
	assert.equal(result.value.token, '[скрыто]');
	assert.equal(result.value.accessToken, '[скрыто]');
	assert.equal(result.value.refresh_token, '[скрыто]');
	assert.equal(result.value.password, '[скрыто]');
	assert.equal(result.value.clientSecret, '[скрыто]');
	assert.equal(result.value.apiKey, '[скрыто]');
	assert.equal(result.value.private_key, '[скрыто]');
	assert.equal(result.value.credentials, '[скрыто]');
	assert.equal(result.value.deep.db_password, '[скрыто]');
	assert.equal(result.value.deep.nestedToken, '[скрыто]');
	assert.equal(result.value.deep.ok, 'visible');
	assert.equal(result.value.headers[0].value, '[скрыто]');
	assert.equal(result.value.headers[1].value, 'trace-1');
	const text = JSON.stringify(result.value);
	for (const secret of ['top-secret', 'sid=abc', '"tok"', 'VAL_ACCESS', 'VAL_REFRESH', 'VAL_CLIENT_SECRET', 'VAL_API_KEY', 'VAL_PRIVATE_KEY', 'VAL_DB_PASSWORD', 'VAL_NESTED', 'header-secret']) {
		assert.equal(text.includes(secret), false, `${secret} must not survive redaction`);
	}
});

test('redaction hides Bearer/Basic, private keys, URL credentials, key=value, CLI flags and connection strings', () => {
	const cases = [
		['curl -H "Authorization: Bearer abc123" https://example.com', ['abc123']],
		['Authorization: Basic dXNlcjpwYXNz\nHost: example.com', ['dXNlcjpwYXNz']],
		['-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAt\n-----END RSA PRIVATE KEY-----', ['MIIEowIBAAKCAQEAt']],
		['postgres://user:hunter2@db.local:5432/app?sslmode=require', ['hunter2']],
		['https://example.com/?token=querytok&x=1', ['querytok']],
		['API_KEY=abc123; PWD=xyz; User Id=sa', ['abc123', 'xyz']],
		['tool --password=hunter2 --api-key keyvalue', ['hunter2', 'keyvalue']],
		['Server=db;User Id=sa;Password=hunter2;', ['hunter2']],
		['{"client_secret":"jsonsecret","token":"jsontoken"}', ['jsonsecret', 'jsontoken']],
		['Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturevalue', ['eyJhbGciOiJIUzI1NiJ9']],
		['key is ghp_abcdefghijklmnopqrstuvwxyz0123456789', ['ghp_abcdefghijklmnopqrstuvwxyz0123456789']],
	];
	for (const [input, secrets] of cases) {
		const result = redactString(input);
		assert.equal(result.redacted, true, `must mark redacted: ${input}`);
		for (const secret of secrets) assert.equal(result.text.includes(secret), false, `${secret} leaked from ${input}: ${result.text}`);
	}
	assert.equal(redactString('Get-ChildItem .\\logs').redacted, false);
	assert.equal(redactString('Get-ChildItem .\\logs').text, 'Get-ChildItem .\\logs');
});

test('preview is deterministic, shows actual command and cwd, and visibly notes redaction', () => {
	const first = build({ snapshot: { args: { command: 'curl -H "X-Api-Key: super-secret" https://example.com', description: 'Запрос' } } });
	const second = build({ snapshot: { args: { command: 'curl -H "X-Api-Key: super-secret" https://example.com', description: 'Запрос' } } });
	assert.equal(first.preview_markdown, second.preview_markdown);
	assert.match(first.preview_markdown, /curl -H "X-Api-Key: \[скрыто\]" https:\/\/example\.com/);
	assert.match(first.preview_markdown, /\/work\/demo/);
	assert.match(first.preview_markdown, /Часть значений скрыта/);
	assert.equal(first.preview_markdown.includes('super-secret'), false);
	assert.match(first.summary, /Часть аргументов скрыта/);
	assert.equal(first.title, 'Выполнить команду PowerShell');
	assert.equal(first.tool_name, 'pwsh');
});

test('preview covers write/edit/patch/read/web/unknown tools with useful facts', () => {
	const write = build({ snapshot: { toolName: 'write', args: { file_path: 'notes/todo.md', content: '# План\n- сделать' } } });
	assert.match(write.preview_markdown, /notes\/todo\.md/);
	assert.match(write.preview_markdown, /# План/);
	assert.equal(write.title, 'Записать файл');

	const edit = build({ snapshot: { toolName: 'edit', args: { file_path: 'src/app.js', old_string: 'const a = 1;', new_string: 'const a = 2;', replace_all: true } } });
	assert.match(edit.preview_markdown, /Было/);
	assert.match(edit.preview_markdown, /const a = 1;/);
	assert.match(edit.preview_markdown, /const a = 2;/);
	assert.match(edit.preview_markdown, /Заменяются все вхождения/);

	const patch = build({ snapshot: { toolName: 'apply_patch', args: { input: '*** Begin Patch\n*** Update File: src/a.js\n@@\n-old\n+new\n*** End Patch' } } });
	assert.match(patch.preview_markdown, /src\/a\.js/);
	assert.match(patch.preview_markdown, /-old/);

	const read = build({ snapshot: { toolName: 'read', args: { file_path: 'README.md', offset: 10, limit: 20 } } });
	assert.match(read.preview_markdown, /README\.md/);
	assert.match(read.preview_markdown, /строки с 10, не больше 20/);

	const fetch = build({ snapshot: { toolName: 'web_fetch', args: { url: 'https://example.com/page?access_token=abc' } } });
	assert.match(fetch.preview_markdown, /https:\/\/example\.com\/page/);
	assert.equal(fetch.preview_markdown.includes('access_token=abc'), false);

	const unknown = build({ snapshot: { toolName: 'mcp__custom__thing', args: { target: 'x', secretValue: 'hidden', count: 2 } } });
	assert.equal(unknown.title, 'Подтвердить вызов инструмента: mcp__custom__thing');
	assert.match(unknown.preview_markdown, /"target": "x"/);
	assert.match(unknown.preview_markdown, /"secretValue": "\[скрыто\]"/);
	assert.match(unknown.preview_markdown, /"count": 2/);
});

test('dynamic code fences contain backticks and HTML-looking argument text', () => {
	const preview = buildPreviewMarkdown({
		toolName: 'unknown_tool', args: { text: 'before ```js\n<script>alert(1)</script>\n``` after' }, cwd: '', redacted: false,
	});
	assert.match(preview, /````json/);
	assert.match(preview, /````\n/);
	// The script-looking value only appears inside a fenced code block, never as raw block HTML.
	const index = preview.indexOf('<script>');
	assert.ok(index > 0);
	const before = preview.slice(0, index);
	assert.ok((before.match(/```/g) ?? []).length > 0, 'value must be preceded by an opening fence');
});

test('oversized arguments are cut with an explicit note and the final preview stays within 16000 chars', () => {
	const huge = 'A'.repeat(30000);
	const payload = build({ snapshot: { args: { command: huge, description: 'd' } }, reason: 'R'.repeat(9000) });
	assert.ok(charLength(payload.preview_markdown) <= 16000);
	assert.match(payload.preview_markdown, /показаны первые \d+ символов/);
	assert.match(payload.preview_markdown, /не отправлялся/);
	assert.equal(payload.preview_markdown.includes(huge), false);
	assert.ok(charLength(payload.reason) <= 4000);
	assert.match(payload.reason, /…$/);
	assert.ok(charLength(payload.summary) <= 2000);
	// The note is outside the fenced command, and both fence markers remain balanced.
	assert.ok((payload.preview_markdown.match(/```/g) ?? []).length >= 6);
});

test('reason prefers displayReason.ru, then en, then req.reason, then the neutral fallback', () => {
	assert.equal(pickReason({ displayReason: { ru: 'Русская', en: 'English' }, reason: 'raw' }), 'Русская');
	assert.equal(pickReason({ displayReason: { ru: '', en: 'English' }, reason: 'raw' }), 'English');
	assert.equal(pickReason({ displayReason: {}, reason: 'raw reason' }), 'raw reason');
	assert.match(pickReason({}), /подтверждение/);
	const payload = build({ displayReason: { ru: 'Причина с token=secret-value' } });
	assert.match(payload.reason, /Причина с token=\[скрыто\]/);
	assert.equal(payload.reason.includes('secret-value'), false);
});
