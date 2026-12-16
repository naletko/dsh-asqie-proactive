import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { DshRuntime } from '../lib/runtime.js';
import { StateStore } from '../lib/store.js';

function makeStore(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asqie-runtime-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return new StateStore(path.join(dir, 'state.json'));
}

function makeCtx({ onPrompt, llmStream } = {}) {
	const emitter = new EventEmitter();
	const calls = [];
	const ctx = {
		calls,
		on(event, listener) { emitter.on(event, listener); return () => emitter.off(event, listener); },
		get(name) { return this[name]; },
		emit(event, ...args) { emitter.emit(event, ...args); },
		sessionController: {
			async list() { return { items: [] }; },
			async prompt(request) {
				calls.push(request);
				if (onPrompt) return await onPrompt(request, (type, data) => emitter.emit('session/event', { id: request.sessionId }, { type, data }));
				return { accepted: true };
			},
		},
	};
	return ctx;
}

test('promptAndAwaitTurn correlates user/message by rpcId and resolves on completed turn/end', async (t) => {
	const ctx = makeCtx({ onPrompt: async (request, emit) => {
		setTimeout(() => {
			emit('user/message', { source: { kind: 'user', rpcId: request.requestId }, content: [{ type: 'text', text: 'hello' }] });
			emit('turn/end', { turn: 1, reason: { kind: 'completed' } });
		}, 5);
		return { accepted: true };
	} });
	const runtime = new DshRuntime(ctx, { store: makeStore(t) });
	const result = await runtime.promptAndAwaitTurn('session-1', 'hello');
	assert.equal(result.ok, true);
	assert.equal(ctx.calls.length, 1);
	assert.equal(ctx.calls[0].sessionId, 'session-1');
	assert.equal(ctx.calls[0].mode, 'queue');
	assert.deepEqual(ctx.calls[0].content, [{ type: 'text', text: 'hello' }]);
});

test('promptAndAwaitTurn ignores unrelated events and reports an error turn as failure', async (t) => {
	const ctx = makeCtx({ onPrompt: async (request, emit) => {
		setTimeout(() => {
			// Another session's message and an earlier turn end must not settle ours.
			ctx.emit('session/event', { id: 'other-session' }, { type: 'user/message', data: { source: { kind: 'user', rpcId: request.requestId } } });
			ctx.emit('session/event', { id: request.sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
			ctx.emit('session/event', { id: request.sessionId }, { type: 'user/message', data: { source: { kind: 'user', rpcId: request.requestId } } });
			ctx.emit('session/event', { id: request.sessionId }, { type: 'turn/end', data: { turn: 3, reason: { kind: 'error', error: { message: 'model failed' } } } });
		}, 5);
		return { accepted: true };
	} });
	const runtime = new DshRuntime(ctx, { store: makeStore(t) });
	const result = await runtime.promptAndAwaitTurn('session-1', 'hello');
	assert.equal(result.ok, false);
	assert.match(result.error, /model failed/);
});

test('deliverCommand falls back to a normal visible chat when the original session no longer exists', async (t) => {
	const store = makeStore(t);
	const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asqie-project-'));
	t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));
	const created = [];
	const ctx = makeCtx({ onPrompt: async (request, emit) => {
		if (request.sessionId === 'gone') throw Object.assign(new Error('session not found'), { code: 'session/not-found' });
		setTimeout(() => {
			emit('user/message', { source: { kind: 'user', rpcId: request.requestId } });
			emit('turn/end', { turn: 1, reason: { kind: 'completed' } });
		}, 5);
		return { accepted: true };
	} });
	ctx.workspaceRegistry = {
		async resolveByPath() { return undefined; },
		async create(p, title) { created.push({ p, title }); return { id: 'ws-1', title }; },
	};
	ctx.sessionController.create = async (request) => { created.push(request); return { sessionId: 'fallback-1' }; };
	ctx.sessionController.rename = async (request) => { created.push(request); return { title: request.title }; };
	const runtime = new DshRuntime(ctx, { store });
	const payload = { local_session_id: 'gone', local_project: { project_key: 'proj-1', project_title: 'Demo', project_path: projectDir } };
	const result = await runtime.deliverCommand({ payload, text: 'hello from phone' });
	assert.equal(result.ok, true);
	assert.equal(result.sessionId, 'fallback-1');
	assert.equal(result.fallback, true);
	assert.equal(store.read().fallbackSessions['proj-1'], 'fallback-1');
	assert.ok(created.some((entry) => entry.workspaceId === 'ws-1'));
	assert.equal(ctx.calls.at(-1).sessionId, 'fallback-1');
});

test('askLlm collects text deltas with the default model route', async (t) => {
	const ctx = makeCtx();
	ctx.agentDefaultModel = { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' }) };
	ctx.llm = {
		async *stream(options) {
			assert.equal(options.provider, 'deepseek');
			assert.equal(options.model, 'deepseek-chat');
			assert.equal(options.reasoningEffort, 'low');
			assert.equal(options.messages[0].role, 'user');
			yield { type: 'text-delta', text: '{"entries":' };
			yield { type: 'text-delta', text: '[]}' };
			yield { type: 'finish', reason: { kind: 'stop' } };
		},
	};
	const runtime = new DshRuntime(ctx, { store: makeStore(t) });
	const text = await runtime.askLlm({ system: 'sys', user: 'hi' });
	assert.equal(text, '{"entries":[]}');
});

test('askLlm turns an error finish into an Error', async (t) => {
	const ctx = makeCtx();
	ctx.agentDefaultModel = { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) };
	ctx.llm = { async *stream() { yield { type: 'finish', reason: { kind: 'error', failure: { message: 'quota' } } }; } };
	const runtime = new DshRuntime(ctx, { store: makeStore(t) });
	await assert.rejects(() => runtime.askLlm({ system: 's', user: 'u' }), /quota/);
});

test('askLlmDetail keeps a max-tokens finish kind for the analyzer', async (t) => {
	const ctx = makeCtx();
	ctx.agentDefaultModel = { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) };
	ctx.llm = {
		async *stream() {
			yield { type: 'text-delta', text: '{"entries":[{"session":"S1"' };
			yield { type: 'finish', reason: { kind: 'max-tokens' } };
		},
	};
	const runtime = new DshRuntime(ctx, { store: makeStore(t) });
	const result = await runtime.askLlmDetail({ system: 's', user: 'u', maxTokens: 4096 });
	assert.equal(result.finishKind, 'max-tokens');
	assert.equal(result.text, '{"entries":[{"session":"S1"');
});
