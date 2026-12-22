import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
	normalizeTranscript, transportMessage, publicAttachment, textOfBlocks, extractLocalLinks,
	TRANSCRIPT_TEXT_LIMIT,
} from '../lib/transcript.js';

const tools = JSON.parse(fs.readFileSync(new URL('./fixtures/transcript-tools.json', import.meta.url), 'utf8'));
const attachments = JSON.parse(fs.readFileSync(new URL('./fixtures/transcript-attachments.json', import.meta.url), 'utf8'));
const cwd = '/Users/alex/Projects/demo';

function visible(events, options = { cwd }) {
	return normalizeTranscript(events, options).messages;
}

test('only user messages and final visible answers survive a tool-calling turn', () => {
	const messages = visible(tools);
	const roles = messages.map((m) => `${m.seq}:${m.role}`);
	assert.deepEqual(roles.slice(0, 5), ['2:user', '7:assistant', '10:user', '11:assistant', '14:user']);
	// Turn 1: only the last assistant message, its full text and none of the
	// intermediate "сейчас посмотрю" / "промежуточная реплика".
	const answer = messages.find((m) => m.seq === 7);
	assert.equal(answer.role, 'assistant');
	assert.match(answer.text, /^## Готово\n\nВсё \*\*зелёное\*\*/);
	assert.match(answer.text, /\tТаб и эмодзи 🚀\n\n$/);
	assert.equal(answer.turn, 1);
	assert.equal(answer.origin_run_id, null);
	const serialized = JSON.stringify(messages);
	assert.equal(serialized.includes('private reasoning'), false);
	assert.equal(serialized.includes('SECRET TOOL RESULT'), false);
	assert.equal(serialized.includes('SYSTEM PROMPT'), false);
	assert.equal(serialized.includes('runtime context reminder'), false);
	assert.equal(serialized.includes('Сейчас посмотрю'), false);
	assert.equal(serialized.includes('НЕПОКАЗЫВАТЬ'), false);
});

test('a turn that ended without a visible final answer produces no assistant bubble', () => {
	const messages = visible(tools);
	assert.equal(messages.some((m) => m.turn === 4 && m.role === 'assistant'), false);
	assert.equal(messages.some((m) => m.turn === 5 && m.role === 'assistant'), false);
	// The user message of the running turn is still shown.
	assert.equal(messages.some((m) => m.seq === 23 && m.role === 'user'), true);
});

test('errored turns still show their final visible text', () => {
	const answer = visible(tools).find((m) => m.turn === 6 && m.role === 'assistant');
	assert.ok(answer);
	assert.equal(answer.text, 'Успел написать ответ до ошибки.');
});

test('identical texts sent twice stay as two distinct messages and order is stable', () => {
	const messages = visible(tools);
	const user = messages.filter((m) => m.role === 'user' && m.text === 'Проверь проект и скажи, что готово.');
	assert.equal(user.length, 2);
	assert.deepEqual(user.map((m) => m.seq), [2, 10]);
	const seqs = messages.map((m) => m.seq);
	assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
});

test('text blocks are concatenated in order without normalisation', () => {
	const messages = visible(tools);
	const answer = messages.find((m) => m.seq === 15);
	assert.equal(answer.text, 'Часть A.\nЧасть B.  ');
});

test('raw-log history before a compaction stays visible (surface replace is ignored)', () => {
	const events = [
		{ type: 'turn/start', seq: 1, time: 1790000001000, data: { turn: 1 } },
		{ type: 'user/message', seq: 2, time: 1790000002000, data: { content: [{ type: 'text', text: 'Старый вопрос до компакции' }], source: { kind: 'user' }, role: 'user' }, surfaceOp: 'append' },
		{ type: 'assistant/message', seq: 3, time: 1790000003000, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Старый ответ' }] } }, surfaceOp: 'append' },
		{ type: 'turn/end', seq: 4, time: 1790000004000, data: { turn: 1, reason: { kind: 'completed' } } },
		// Compaction replaces the model-visible surface...
		{ type: 'user/message', seq: 5, time: 1790000005000, data: { content: [{ type: 'text', text: 'Сводка компакции (служебная)' }], source: { kind: 'compaction' }, role: 'user' }, surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 } },
		// ...but the raw log still has both original events and a later turn.
		{ type: 'turn/start', seq: 6, time: 1790000006000, data: { turn: 2 } },
		{ type: 'user/message', seq: 7, time: 1790000007000, data: { content: [{ type: 'text', text: 'Новый вопрос' }], source: { kind: 'user' }, role: 'user' }, surfaceOp: 'append' },
		{ type: 'assistant/message', seq: 8, time: 1790000008000, data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Новый ответ' }] } }, surfaceOp: 'append' },
		{ type: 'turn/end', seq: 9, time: 1790000009000, data: { turn: 2, reason: { kind: 'completed' } } },
	];
	const messages = visible(events);
	assert.deepEqual(messages.map((m) => m.text), ['Старый вопрос до компакции', 'Старый ответ', 'Новый вопрос', 'Новый ответ']);
	assert.equal(JSON.stringify(messages).includes('Сводка компакции'), false);
});

test('duplicate seq is de-duplicated but equal text with different seq is not', () => {
	const events = [...tools, tools.find((e) => e.seq === 7)];
	const messages = visible(events);
	assert.equal(messages.filter((m) => m.seq === 7).length, 1);
});

test('non-user sources, developer messages, attempts and side events never become messages', () => {
	const events = [
		{ type: 'system/message', seq: 1, time: 1, data: { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } } },
		{ type: 'developer/message', seq: 2, time: 2, data: { message: { role: 'developer', content: [{ type: 'text', text: 'dev' }] } } },
		{ type: 'user/message', seq: 3, time: 3, data: { content: [{ type: 'text', text: 'reminder' }], source: { kind: 'reminder' } } },
		{ type: 'assistant/attempt', seq: 4, time: 4, data: { turn: 1, step: 1, stream: [] } },
	];
	assert.deepEqual(visible(events), []);
});

test('user attachments, final assistant blocks, local Markdown links and present files are collected in order without duplicates', () => {
	const messages = visible(attachments);
	const first = messages.find((m) => m.seq === 2);
	assert.equal(first.attachments.length, 2);
	assert.equal(first.attachments[0].kind, 'image');
	assert.equal(first.attachments[0].source_path, null);
	assert.equal(first.attachments[1].kind, 'file');
	assert.equal(first.attachments[1].name, 'report.md');

	const answer = messages.find((m) => m.seq === 5);
	const keys = answer.attachments.map((a) => a._source.type === 'attachment' ? `att:${a._source.blockType}:${a._source.ref.attachmentId}` : `path:${a._source.path}`);
	assert.deepEqual(keys, [
		'att:image:dsh-img-5',
		'att:file:dsh-file-5',
		`path:${path.resolve(cwd, 'docs', 'out.md')}`,
		`path:${path.resolve(cwd, 'assets', 'pic.png')}`,
	]);
	const md = answer.attachments.find((a) => a.name === 'out.md');
	assert.equal(md.source_path, 'docs/out.md');
	assert.equal(md.kind, 'file');
	const image = answer.attachments.find((a) => a.name === 'pic.png');
	assert.equal(image.kind, 'image');
	assert.equal(image.source_path, 'assets/pic.png');
	// External URLs are not attachments; a path outside the workspace becomes a visible notice.
	assert.equal(JSON.stringify(answer.attachments).includes('example.com'), false);
	assert.equal(answer.attachment_errors.length, 2);
	assert.equal(answer.attachment_errors.some((e) => e.code === 'attachment_unavailable'), true);
});

test('a turn with no text but an explicit presentable yields an attachment-only bubble using the last assistant seq', () => {
	const messages = visible(attachments);
	const bubble = messages.find((m) => m.turn === 2 && m.role === 'assistant');
	assert.ok(bubble);
	assert.equal(bubble.text, '');
	assert.equal(bubble.seq, 10);
	assert.equal(bubble.attachments.length, 1);
	assert.equal(bubble.attachments[0].name, 'present-only.md');
	assert.equal(bubble.attachments[0]._source.via, 'present');
});

test('block attachment wins over the same file referenced by Markdown; present dedupes by path', () => {
	const messages = visible(attachments);
	const third = messages.find((m) => m.turn === 3 && m.role === 'assistant');
	// At this layer the block and the link are separate descriptors: dedupe by
	// sha256 happens after bytes are read (see remote-chats tests).
	assert.equal(third.attachments.length, 3);
	assert.equal(third.attachments[0]._source.type, 'attachment');
	assert.equal(third.attachments[1].name, 'pic.png');
	assert.equal(third.attachments[2].name, 'out.md');
});

test('origin_run_id is set only for mapped user prompts', () => {
	const runId = 'run-11111111-1111-4111-8111-111111111111';
	const messages = visible(attachments, {
		cwd,
		resolveOriginRunId: (rpcId) => (rpcId === runId ? runId : null),
	});
	const user = messages.find((m) => m.seq === 8);
	assert.equal(user.origin_run_id, runId);
	assert.equal(messages.find((m) => m.role === 'assistant').origin_run_id, null);
});

test('transport DTO has only transport fields and keeps attachment metadata', () => {
	const messages = visible(attachments);
	const answer = messages.find((m) => m.seq === 5);
	const dto = transportMessage({
		...answer,
		attachments: answer.attachments.map((a) => publicAttachment(a, '00000000-0000-4000-8000-000000000001', { sha256: 'abc', bytes: 10 })),
	});
	assert.deepEqual(Object.keys(dto).sort(), ['attachment_errors', 'attachments', 'created_at', 'origin_run_id', 'role', 'seq', 'text', 'turn']);
	assert.deepEqual(Object.keys(dto.attachments[0]).sort(), ['bytes', 'height', 'id', 'kind', 'mime_type', 'name', 'sha256', 'width']);
	assert.equal('_source' in dto.attachments[0], false);
	assert.equal('_priority' in dto.attachments[0], false);
	assert.equal('source_path' in dto.attachments[0], false);
	assert.deepEqual(Object.keys(dto.attachments[2]), ['id', 'kind', 'name', 'mime_type', 'bytes', 'sha256', 'source_path']);
});

test('external Markdown links and anchors are not extracted; local paths are decoded', () => {
	const links = extractLocalLinks('[a](https://x.test/y.png) [b](#anchor) <img> [c](files/my%20file.txt) [d](../up.md)');
	assert.deepEqual(links.map((l) => l.target), ['files/my file.txt', '../up.md']);
	assert.equal(textOfBlocks([{ type: 'text', text: 'a' }, { type: 'reasoning', text: 'b' }, { type: 'text', text: 'c' }]), 'ac');
	assert.equal(TRANSCRIPT_TEXT_LIMIT, 1_000_000);
});

test('attachment-only assistant text-less turn without any visible attachment is dropped', () => {
	const events = [
		{ type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } },
		{ type: 'user/message', seq: 2, time: 2, data: { content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } } },
		{ type: 'assistant/message', seq: 3, time: 3, data: { turn: 1, step: 1, message: { content: [{ type: 'tool-call', id: 'x', name: 'bash', arguments: '{}' }, { type: 'text', text: '   ' }] } } },
		{ type: 'turn/end', seq: 4, time: 4, data: { turn: 1, reason: { kind: 'completed' } } },
	];
	const messages = visible(events);
	assert.deepEqual(messages.map((m) => m.role), ['user']);
});
