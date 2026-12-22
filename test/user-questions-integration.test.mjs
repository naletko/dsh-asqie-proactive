import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { MockAsqieServer } from './mock-server.mjs';
import { StateStore } from '../lib/store.js';
import { TokenStore, plainFileCodec } from '../lib/token-store.js';
import { AsqieService } from '../lib/service.js';
import { AsqieApiError } from '../lib/api.js';
import { buildProposal } from '../lib/payloads.js';
import { computeUserQuestionHash } from '../lib/canonical.js';

class QuestionRuntime {
	constructor() {
		this.titles = {};
		this.deliveries = [];
		this.deliverCommandImpl = null;
	}
	async readTitle(sessionId) { return this.titles[sessionId] ?? null; }
	async listSessions() { return []; }
	async readSurface() { return { events: [] }; }
	async askLlmDetail() { return { text: '{"entries":[],"proposals":[]}', finishKind: 'stop' }; }
	async deliverCommand(input) {
		this.deliveries.push(input);
		if (this.deliverCommandImpl) return await this.deliverCommandImpl(input);
		return { ok: true };
	}
}

async function setup(t, { clock } = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asqie-uq-'));
	const time = clock ?? { now: Date.now() };
	const server = new MockAsqieServer({ clock: () => time.now });
	await server.start();
	const runtime = new QuestionRuntime();
	const store = new StateStore(path.join(dir, 'state.json'));
	const tokenStore = new TokenStore({ dir, codec: plainFileCodec() });
	const logs = [];
	const service = new AsqieService({ store, tokenStore, runtime, version: '0.3.0', clock: () => time.now, logger: (line) => logs.push(line) });
	t.after(async () => {
		service.stop();
		await server.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	await service.pair({ code: server.createPairingCode('UQ-CODE'), serverUrl: server.baseUrl, name: 'Test PC' });
	return { dir, time, server, runtime, store, tokenStore, logs, service };
}

function deferred() {
	let resolve;
	const reject = (error) => { throw error; };
	const promise = new Promise((fulfill, fail) => { resolve = fulfill; void reject; void fail; });
	return { promise, resolve };
}

function noProviderError() {
	const error = new Error('no user-questions answerer accepted the request');
	error.name = 'UserQuestionError';
	error.code = 'NO_PROVIDER';
	return error;
}

const QUESTIONS = [
	{
		id: 'q1', question: 'Какой режим выбрать?', header: 'Режим',
		options: [{ label: 'Быстрый', description: 'Меньше проверок' }, { label: 'Точный' }],
	},
	{ id: 'q2', question: 'Что ещё важно?', detail: 'Можно выбрать несколько', multiSelect: true, options: [{ label: 'Тесты' }, { label: 'Документация' }] },
];

function captureQuestion(service, {
	session = 'session-1', callId = 'call-q1', questions = QUESTIONS, cwd = '/work/demo',
} = {}) {
	service.captureToolExecution({
		name: 'ask_user_question', callId, arguments: { questions },
		agent: { id: session, session: { header: { cwd } } }, host: { cwd },
		definition: { presentCall: () => ({ title: 'DSH question' }) },
	});
}

function startQuestion(service, local, { session = 'session-1', questions = QUESTIONS, signal, wait } = {}) {
	return service.handleUserQuestionRequest({
		questions, agent: { id: session }, ...(signal ? { signal } : {}), ...(wait ? { wait } : {}),
	}, () => local.promise);
}

async function waitFor(predicate, timeoutMs = 3000) {
	const started = Date.now();
	for (;;) {
		const value = await predicate();
		if (value) return value;
		if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

async function waitQuestionReady(env, count = 1) {
	await waitFor(() => {
		if (env.server.userQuestions.size !== count) return false;
		return [...env.service.userQuestionWaitings.values()]
			.filter((w) => w.remoteState === 'pending' && w.remoteKnown && w.expiresAtIso).length >= count;
	});
}

async function settlePriority(service) {
	for (let i = 0; i < 500; i += 1) {
		const run = service.liveDrainInFlight;
		if (run) {
			await run;
			await new Promise((resolve) => setImmediate(resolve));
			continue;
		}
		await new Promise((resolve) => setImmediate(resolve));
		if (!service.liveDrainInFlight) return;
	}
	throw new Error('priority drain did not settle');
}

async function settleAll(service) {
	for (let i = 0; i < 500; i += 1) {
		const tasks = [service.liveDrainInFlight, service.drainInFlight].filter(Boolean);
		if (tasks.length) await Promise.allSettled(tasks);
		await new Promise((resolve) => setImmediate(resolve));
		if (!service.liveDrainInFlight && !service.drainInFlight) return;
	}
	throw new Error('drains did not settle');
}

function answerPayload(uq, answers, extra = {}) {
	return {
		user_question_id: uq.id, version: uq.version, content_hash: uq.content_hash,
		answer_id: randomUUID(), expires_at: uq.expires_at, answers,
		local_session_id: uq.local_session_id, project: null,
		local_project: { project_key: uq.project_key, project_title: uq.project_title ?? null, project_path: uq.project_path ?? null },
		...extra,
	};
}

function adoptCommand(env, command) {
	env.store.update((s) => {
		s.commands[command.id] = {
			id: command.id, type: command.type, payload: structuredClone(command.payload), createdAt: command.createdAt,
			receivedAtLocal: env.service.iso(), serverTimeAtReceipt: null, remoteStatus: null, startAckPending: false,
			executionStatus: 'pending', message: null, attempts: 0, nextAttemptAt: 0, lastError: null, done: false,
		};
	});
	env.service.kickLiveDrain();
	return command;
}

function injectCommand(env, payload) {
	const deviceId = [...env.server.devices.keys()][0];
	const command = env.server.createCommand(deviceId, 'user_question.answer', payload);
	return adoptCommand(env, command);
}

test('user question: create → phone answer → exact answers returned → completed; late local answer ignored', async (t) => {
	const env = await setup(t);
	env.runtime.titles['session-1'] = 'Настройка уведомлений';
	const local = deferred();
	captureQuestion(env.service);
	let nextCalled = false;
	const promise = env.service.handleUserQuestionRequest({
		questions: QUESTIONS, agent: { id: 'session-1' },
	}, () => { nextCalled = true; return local.promise; });
	assert.equal(nextCalled, true, 'the local DSH card chain must be called immediately');
	await waitQuestionReady(env, 1);
	const id = [...env.server.userQuestions.values()][0].id;
	const uq = env.server.getUserQuestion(id);
	assert.equal(uq.status, 'pending');
	assert.equal(uq.version, 1);
	assert.equal(uq.delivery_status, null);
	assert.equal(uq.tool_name, 'ask_user_question');
	assert.equal(uq.title, '2 вопросов: Режим');
	assert.equal(uq.project_title, 'demo');
	assert.equal(uq.project_path, path.resolve('/work/demo'));
	assert.equal(uq.session_title, 'Настройка уведомлений');
	assert.deepEqual(uq.questions, [
		{ id: 'q1', question: 'Какой режим выбрать?', header: 'Режим', detail: null,
			options: [{ label: 'Быстрый', description: 'Меньше проверок' }, { label: 'Точный', description: null }], multiSelect: false },
		{ id: 'q2', question: 'Что ещё важно?', header: null, detail: 'Можно выбрать несколько',
			options: [{ label: 'Тесты', description: null }, { label: 'Документация', description: null }], multiSelect: true },
	]);
	assert.equal(uq.content_hash, computeUserQuestionHash(uq));
	const createRequest = env.server.requests.find((r) => r.method === 'POST' && r.path === '/device/user-questions');
	for (const serverOwned of ['user_id', 'device_id', 'workspace_id', 'status', 'version', 'received_at', 'answered_at', 'resolved_at', 'delivery_status', 'expires_at']) {
		assert.equal(Object.hasOwn(createRequest.body, serverOwned), false, `${serverOwned} must not be sent`);
	}
	const stateText = fs.readFileSync(path.join(env.dir, 'state.json'), 'utf8');
	assert.equal(stateText.includes('Какой режим выбрать?'), false);
	assert.equal(stateText.includes('Точный'), false);
	const pending = env.store.read().userQuestionsPending;
	assert.equal(pending.length, 1);
	assert.deepEqual(Object.keys(pending[0]).sort(), ['expires_at', 'id', 'local_session_id']);
	assert.equal(stateText.includes(env.tokenStore.read()), false);

	const answered = env.server.answerUserQuestion(id, {
		version: uq.version, content_hash: uq.content_hash,
		answers: [{ id: 'q1', selected: ['Точный'] }, { id: 'q2', selected: ['Тесты', 'Документация'] }],
	});
	assert.equal(answered.status, 200);
	await env.service.pollInbox();
	await settlePriority(env.service);
	assert.deepEqual(await promise, { answers: [{ id: 'q1', selected: ['Точный'] }, { id: 'q2', selected: ['Тесты', 'Документация'] }] });
	const command = env.server.commands.get(answered.body.command_id);
	assert.equal(command.status, 'completed');
	assert.deepEqual(command.history.map((h) => h.status), ['received', 'started', 'completed']);
	const final = env.server.getUserQuestion(id);
	assert.equal(final.status, 'answered');
	assert.equal(final.delivery_status, 'delivered');
	assert.equal(env.service.userQuestionWaitings.size, 0);
	assert.equal(env.store.read().userQuestionsPending.length, 0);

	local.resolve({ answers: [{ id: 'q1', selected: ['Быстрый'] }] });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(env.server.getUserQuestion(id).status, 'answered');
	assert.equal(env.service.userQuestionWaitings.size, 0);
});

test('user question: multi-question batch preserves single custom, multi selected+custom and skip', async (t) => {
	const env = await setup(t);
	const questions = [
		{ id: 'a', question: 'Один выбор?', options: [{ label: 'Да' }, { label: 'Нет' }] },
		{ id: 'b', question: 'Несколько?', multiSelect: true, options: [{ label: 'X' }, { label: 'Y' }] },
		{ id: 'c', question: 'Свободный вопрос?' },
	];
	const local = deferred();
	captureQuestion(env.service, { questions });
	const promise = startQuestion(env.service, local, { questions });
	await waitQuestionReady(env, 1);
	const id = [...env.server.userQuestions.values()][0].id;
	const uq = env.server.getUserQuestion(id);
	assert.match(uq.title, /^3 вопросов: /);
	assert.equal(uq.questions[1].multiSelect, true);
	const answers = [
		{ id: 'a', selected: [], custom: 'Свой вариант' },
		{ id: 'b', selected: ['X', 'Y'], custom: 'И ещё' },
		{ id: 'c', selected: [] },
	];
	assert.equal(env.server.answerUserQuestion(id, { version: uq.version, content_hash: uq.content_hash, answers }).status, 200);
	await env.service.pollInbox();
	await settlePriority(env.service);
	assert.deepEqual(await promise, { answers });
	assert.equal(env.server.getUserQuestion(id).delivery_status, 'delivered');
});

test('user question: local answer first cancels the remote question; server no longer accepts an answer', async (t) => {
	const env = await setup(t);
	const local = deferred();
	captureQuestion(env.service);
	const promise = startQuestion(env.service, local);
	await waitQuestionReady(env, 1);
	const id = [...env.server.userQuestions.values()][0].id;
	const rec = env.server.getUserQuestion(id);
	const localAnswer = { answers: [{ id: 'q1', selected: ['Быстрый'] }, { id: 'q2', selected: [] }] };
	local.resolve(localAnswer);
	assert.deepEqual(await promise, localAnswer);
	await waitFor(() => env.server.getUserQuestion(id).status === 'cancelled');
	assert.equal(env.server.getUserQuestion(id).status, 'cancelled');
	const late = env.server.answerUserQuestion(id, { version: rec.version, content_hash: rec.content_hash, answers: localAnswer.answers });
	assert.equal(late.status, 409);
	assert.equal(env.server.commands.size, 0);
});

test('user question: local NO_PROVIDER is not a refusal — the remote answer still arrives', async (t) => {
	const env = await setup(t);
	captureQuestion(env.service);
	let nextCalled = false;
	const promise = env.service.handleUserQuestionRequest({ questions: QUESTIONS, agent: { id: 'session-1' } }, () => {
		nextCalled = true;
		return Promise.reject(noProviderError());
	});
	await waitQuestionReady(env, 1);
	assert.equal(nextCalled, true);
	let settled = false;
	void promise.then(() => { settled = true; }, () => { settled = true; });
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(settled, false);
	const id = [...env.server.userQuestions.values()][0].id;
	const uq = env.server.getUserQuestion(id);
	assert.equal(env.server.answerUserQuestion(id, {
		version: uq.version, content_hash: uq.content_hash,
		answers: [{ id: 'q1', selected: ['Точный'] }, { id: 'q2', selected: ['Тесты'] }],
	}).status, 200);
	await env.service.pollInbox();
	await settlePriority(env.service);
	assert.deepEqual(await promise, { answers: [{ id: 'q1', selected: ['Точный'] }, { id: 'q2', selected: ['Тесты'] }] });
});

test('user question: abort rejects with signal.reason, cancels remote and ignores late answers', async (t) => {
	const env = await setup(t);
	const controller = new AbortController();
	const local = deferred();
	captureQuestion(env.service);
	const promise = startQuestion(env.service, local, { signal: controller.signal });
	await waitQuestionReady(env, 1);
	const id = [...env.server.userQuestions.values()][0].id;
	const rec = env.server.getUserQuestion(id);
	const reason = Object.assign(new Error('user cancelled'), { name: 'UserQuestionError', code: 'ASK_ABORTED' });
	controller.abort(reason);
	await assert.rejects(promise, (error) => error === reason);
	await waitFor(() => env.server.getUserQuestion(id).status === 'cancelled');
	assert.equal(env.server.getUserQuestion(id).status, 'cancelled');
	assert.equal(env.server.answerUserQuestion(id, { version: rec.version, content_hash: rec.content_hash, answers: [{ id: 'q1', selected: ['Быстрый'] }] }).status, 409);
	local.resolve({ answers: [{ id: 'q1', selected: ['Точный'] }] });
	await new Promise((resolve) => setImmediate(resolve));
	assert.notEqual(env.server.getUserQuestion(id).delivery_status, 'delivered');
	// Already-aborted request: no remote record, promise rejects with the reason.
	captureQuestion(env.service, { callId: 'call-q2', questions: [{ id: 'z', question: 'Поздно?' }] });
	const aborted = new AbortController();
	const abortReason = new Error('already aborted');
	aborted.abort(abortReason);
	const result = env.service.handleUserQuestionRequest({
		questions: [{ id: 'z', question: 'Поздно?' }], agent: { id: 'session-1' }, signal: aborted.signal,
	}, () => Promise.resolve({ answers: [{ id: 'z', selected: [] }] }));
	await assert.rejects(result, (error) => error === abortReason);
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(env.server.userQuestions.size, 1);
});

test('user question: expiry rejects fail-closed, expires the record and fails a late answer command', async (t) => {
	const env = await setup(t);
	const local = deferred();
	captureQuestion(env.service);
	const promise = startQuestion(env.service, local);
	await waitQuestionReady(env, 1);
	const id = [...env.server.userQuestions.values()][0].id;
	const rec = env.server.getUserQuestion(id);
	env.time.now = Date.parse(rec.expires_at) + 1000;
	env.service._expireUserQuestionWaitings();
	await assert.rejects(promise, (error) => error?.code === 'USER_QUESTION_EXPIRED');
	await waitFor(() => env.server.getUserQuestion(id).status === 'expired');
	assert.equal(env.server.getUserQuestion(id).status, 'expired');
	const command = injectCommand(env, answerPayload(rec, [{ id: 'q1', selected: ['Точный'] }, { id: 'q2', selected: [] }]));
	await settlePriority(env.service);
	assert.equal(env.server.commands.get(command.id).status, 'failed');
	assert.match(env.server.commands.get(command.id).history.at(-1).message, /истёк|не ждёт/i);
	assert.notEqual(env.server.getUserQuestion(id).delivery_status, 'delivered');
	local.resolve({ answers: [{ id: 'q1', selected: ['Быстрый'] }] });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(env.server.getUserQuestion(id).status, 'expired');
	assert.equal(env.service.userQuestionWaitings.size, 0);
});

test('user question: mismatched hash/version/expiry/session/answers/project/id never answers; a valid answer still works afterwards', async (t) => {
	const env = await setup(t);
	const local = deferred();
	captureQuestion(env.service);
	const promise = startQuestion(env.service, local);
	await waitQuestionReady(env, 1);
	const id = [...env.server.userQuestions.values()][0].id;
	const rec = env.server.getUserQuestion(id);
	const validAnswers = [{ id: 'q1', selected: ['Точный'] }, { id: 'q2', selected: [] }];
	const badPayloads = [
		answerPayload(rec, validAnswers, { content_hash: 'sha256:' + 'f'.repeat(64) }),
		answerPayload(rec, validAnswers, { version: 2 }),
		answerPayload(rec, validAnswers, { expires_at: new Date(Date.parse(rec.expires_at) + 5000).toISOString() }),
		answerPayload(rec, validAnswers, { local_session_id: 'other-session' }),
		answerPayload(rec, validAnswers, { answers: [{ id: 'q1', selected: ['Точный'] }] }),
		answerPayload(rec, validAnswers, { answers: [{ id: 'q1', selected: ['Точный'] }, { id: 'zzz', selected: [] }] }),
		answerPayload(rec, validAnswers, { answers: [{ id: 'q1', selected: [1] }, { id: 'q2', selected: [] }] }),
		answerPayload(rec, validAnswers, { local_project: { project_key: 'other-project', project_title: null, project_path: null } }),
		answerPayload(rec, validAnswers, { user_question_id: randomUUID() }),
		answerPayload(rec, validAnswers, { expires_at: 'not-a-date' }),
	];
	for (const [index, payload] of badPayloads.entries()) {
		const command = injectCommand(env, payload);
		await settlePriority(env.service);
		const stored = env.server.commands.get(command.id);
		assert.equal(stored.status, 'failed', `bad payload #${index} must fail (was ${stored.status})`);
		assert.match(stored.history.at(-1).message, /не совпадает|не ждёт|не найдено|некоррект|истёк/i);
	}
	let settled = false;
	void promise.then(() => { settled = true; }, () => { settled = true; });
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(settled, false, 'invalid answer commands must not resolve the question');
	assert.equal(env.server.getUserQuestion(id).status, 'pending');
	const answered = env.server.answerUserQuestion(id, { version: rec.version, content_hash: rec.content_hash, answers: validAnswers });
	assert.equal(answered.status, 200);
	await env.service.pollInbox();
	await settlePriority(env.service);
	assert.deepEqual(await promise, { answers: validAnswers });
	assert.equal(env.server.getUserQuestion(id).delivery_status, 'delivered');
});

test('user question: a remote answer arriving before a local answer wins the race; the late command fails', async (t) => {
	const env = await setup(t);
	const local = deferred();
	captureQuestion(env.service);
	const promise = startQuestion(env.service, local);
	await waitQuestionReady(env, 1);
	const id = [...env.server.userQuestions.values()][0].id;
	const rec = env.server.getUserQuestion(id);
	const remoteAnswers = [{ id: 'q1', selected: ['Точный'] }, { id: 'q2', selected: ['Тесты'] }];
	const answered = env.server.answerUserQuestion(id, { version: rec.version, content_hash: rec.content_hash, answers: remoteAnswers });
	assert.equal(answered.status, 200);
	const localAnswer = { answers: [{ id: 'q1', selected: ['Быстрый'] }, { id: 'q2', selected: [] }] };
	local.resolve(localAnswer);
	assert.deepEqual(await promise, localAnswer);
	// The PWA already answered, so cancel conflicts; the pending command must fail.
	adoptCommand(env, env.server.commands.get(answered.body.command_id));
	await settlePriority(env.service);
	const command = env.server.commands.get(answered.body.command_id);
	assert.equal(command.status, 'failed');
	assert.match(command.history.at(-1).message, /не ждёт|уже не/i);
	assert.equal(env.server.getUserQuestion(id).status, 'answered');
	assert.equal(env.server.getUserQuestion(id).delivery_status, 'failed');
	assert.equal(env.service.userQuestionWaitings.size, 0);
});

test('user question: duplicate/late answer commands never deliver a second answer after success', async (t) => {
	const env = await setup(t);
	const local = deferred();
	captureQuestion(env.service);
	const promise = startQuestion(env.service, local);
	await waitQuestionReady(env, 1);
	const id = [...env.server.userQuestions.values()][0].id;
	const rec = env.server.getUserQuestion(id);
	const answers = [{ id: 'q1', selected: ['Точный'] }, { id: 'q2', selected: ['Тесты'] }];
	const answered = env.server.answerUserQuestion(id, { version: rec.version, content_hash: rec.content_hash, answers });
	await env.service.pollInbox();
	await settlePriority(env.service);
	assert.deepEqual(await promise, { answers });
	let resolutions = 0;
	void promise.then(() => { resolutions += 1; });
	const command = env.server.commands.get(answered.body.command_id);
	assert.equal(command.status, 'completed');
	// Calling the state machine again on a finished command is a no-op.
	assert.equal(await env.service.advanceUserQuestionCommand(command.id), false);
	// A late duplicate command for the same answered question is acknowledged failed.
	const late = injectCommand(env, answerPayload(rec, answers));
	await settlePriority(env.service);
	assert.equal(env.server.commands.get(late.id).status, 'failed');
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(resolutions, 1);
	assert.equal(env.service.userQuestionWaitings.size, 0);
	assert.equal(env.server.getUserQuestion(id).delivery_status, 'delivered');
});

test('user question: a phone answer is processed while a long proposal delivery occupies the normal drain', async (t) => {
	const env = await setup(t);
	const gate = deferred();
	const deliveryStarted = deferred();
	env.runtime.deliverCommandImpl = async () => {
		deliveryStarted.resolve();
		await gate.promise;
		return { ok: true };
	};
	const proposal = buildProposal({
		project_key: 'proj-1', project_title: 'Demo project', project_path: '/work/demo',
		local_session_id: 'session-1', title: 'Долгая доставка', summary: 'Ждёт конца хода.',
	});
	env.service.enqueueProposal(proposal);
	await env.service.flushOutbox();
	const proposalCommand = env.server.acceptProposal(proposal.id);
	assert.ok(proposalCommand);

	const local = deferred();
	captureQuestion(env.service);
	const promise = startQuestion(env.service, local);
	await waitQuestionReady(env, 1);
	const id = [...env.server.userQuestions.values()][0].id;
	const rec = env.server.getUserQuestion(id);
	const answers = [{ id: 'q1', selected: ['Точный'] }, { id: 'q2', selected: ['Тесты'] }];
	const answered = env.server.answerUserQuestion(id, { version: rec.version, content_hash: rec.content_hash, answers });
	assert.equal(answered.status, 200);

	await env.service.pollInbox();
	await deliveryStarted.promise;
	assert.ok(env.service.drainInFlight, 'the sequential chat drain must still be busy');
	assert.equal(env.runtime.deliveries.length, 1);
	const outcome = await Promise.race([
		promise,
		new Promise((resolve) => setTimeout(() => resolve('timeout'), 1500)),
	]);
	assert.deepEqual(outcome, { answers });
	await settlePriority(env.service);
	assert.equal(env.server.getUserQuestion(id).delivery_status, 'delivered');
	assert.equal(env.server.commands.get(answered.body.command_id).status, 'completed');
	assert.notEqual(env.server.commands.get(proposalCommand.id).status, 'completed');
	gate.resolve();
	await env.service.drainInFlight;
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(env.server.commands.get(proposalCommand.id).status, 'completed');
});

test('user question: disabled, paused, inactive or unpaired degrades to the local next() without creating remote questions', async (t) => {
	const env = await setup(t);
	const before = () => env.server.requests.filter((r) => r.method === 'POST' && r.path === '/device/user-questions').length;
	const localAnswer = { answers: [{ id: 'q1', selected: ['Быстрый'] }, { id: 'q2', selected: [] }] };
	assert.equal(before(), 0);
	await env.service.updateConfig({ userQuestions: false });
	assert.equal(env.service.summary().config.userQuestions, false);
	assert.equal(env.service.summary().userQuestions.enabled, false);
	captureQuestion(env.service, { callId: 'off-q1' });
	let result = await env.service.handleUserQuestionRequest({ questions: QUESTIONS, agent: { id: 'session-1' } }, async () => localAnswer);
	assert.deepEqual(result, localAnswer);
	assert.equal(before(), 0);
	await env.service.updateConfig({ userQuestions: true });
	await env.service.updateConfig({ paused: true });
	captureQuestion(env.service, { callId: 'paused-q1' });
	result = await env.service.handleUserQuestionRequest({ questions: QUESTIONS, agent: { id: 'session-1' } }, async () => localAnswer);
	assert.deepEqual(result, localAnswer);
	assert.equal(before(), 0);
	await env.service.updateConfig({ paused: false });
	captureQuestion(env.service, { callId: 'inactive-q1' });
	env.server.setAccess(false);
	await env.service.refreshMe();
	result = await env.service.handleUserQuestionRequest({ questions: QUESTIONS, agent: { id: 'session-1' } }, async () => localAnswer);
	assert.deepEqual(result, localAnswer);
	assert.equal(before(), 0);
	env.server.setAccess(true);
	await env.service.refreshMe();
	await env.service.disconnect();
	captureQuestion(env.service, { callId: 'unpaired-q1' });
	result = await env.service.handleUserQuestionRequest({ questions: QUESTIONS, agent: { id: 'session-1' } }, async () => localAnswer);
	assert.deepEqual(result, localAnswer);
	assert.equal(before(), 0);
});

test('user question: 404/405 server degrades to the local card and remembers the unsupported endpoint', async (t) => {
	const env = await setup(t);
	const originalApi = env.service.api.bind(env.service);
	let createAttempts = 0;
	env.service.api = () => {
		const client = originalApi();
		return new Proxy(client, {
			get(target, prop) {
				if (prop === 'createUserQuestion') {
					return async () => {
						createAttempts += 1;
						throw new AsqieApiError({ status: 404, code: 'not_found', message: 'Route not found' });
					};
				}
				const value = target[prop];
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});
	};
	captureQuestion(env.service, { callId: 'unsupported-q1' });
	const rejected = env.service.handleUserQuestionRequest({ questions: QUESTIONS, agent: { id: 'session-1' } }, () => Promise.reject(noProviderError()));
	await assert.rejects(rejected, (error) => error?.code === 'NO_PROVIDER');
	assert.equal(createAttempts, 1);
	assert.equal(env.service.summary().userQuestions.serverUnsupported, true);
	assert.equal(env.server.userQuestions.size, 0);
	const localAnswer = { answers: [{ id: 'q1', selected: ['Быстрый'] }, { id: 'q2', selected: [] }] };
	captureQuestion(env.service, { callId: 'unsupported-q2' });
	const result = await env.service.handleUserQuestionRequest({ questions: QUESTIONS, agent: { id: 'session-1' } }, async () => localAnswer);
	assert.deepEqual(result, localAnswer);
	assert.equal(createAttempts, 1);
});

test('user question: a failed create does not delay or break the local answer and is not queued in the outbox', async (t) => {
	const env = await setup(t);
	const originalApi = env.service.api.bind(env.service);
	let createAttempts = 0;
	env.service.api = () => {
		const client = originalApi();
		return new Proxy(client, {
			get(target, prop) {
				if (prop === 'createUserQuestion') {
					return async () => {
						createAttempts += 1;
						throw new AsqieApiError({ status: 0, code: 'network_error', message: 'Нет связи' });
					};
				}
				const value = target[prop];
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});
	};
	const local = deferred();
	captureQuestion(env.service);
	const promise = startQuestion(env.service, local);
	await waitFor(() => createAttempts === 1);
	assert.equal(env.store.read().outbox.length, 0);
	assert.equal(env.store.read().userQuestionsPending.length, 0);
	const localAnswer = { answers: [{ id: 'q1', selected: ['Быстрый'] }, { id: 'q2', selected: [] }] };
	local.resolve(localAnswer);
	assert.deepEqual(await promise, localAnswer);
	assert.equal(env.service.userQuestionWaitings.size, 0);
});

test('user question: snapshot matching picks the right call/session, supports wait.callId and question-intent requests pass through', async (t) => {
	const env = await setup(t);
	// Two snapshots for different sessions: only the matching agent+questions one supplies cwd.
	captureQuestion(env.service, { session: 'session-a', callId: 'call-a', cwd: '/work/a' });
	captureQuestion(env.service, { session: 'session-b', callId: 'call-b', cwd: '/work/b' });
	const local = deferred();
	const promise = env.service.handleUserQuestionRequest({
		questions: QUESTIONS, agent: { id: 'session-b' }, wait: { callId: 'call-b' },
	}, () => local.promise);
	await waitQuestionReady(env, 1);
	const id = [...env.server.userQuestions.values()][0].id;
	const uq = env.server.getUserQuestion(id);
	assert.equal(uq.project_path, path.resolve('/work/b'));
	assert.equal(uq.project_title, 'b');
	const answers = [{ id: 'q1', selected: ['Точный'] }, { id: 'q2', selected: [] }];
	env.server.answerUserQuestion(id, { version: uq.version, content_hash: uq.content_hash, answers });
	await env.service.pollInbox();
	await settlePriority(env.service);
	assert.deepEqual(await promise, { answers });
	// Intent-bearing questions (plan-review/approval) are left completely local.
	let intentNext = 0;
	const intentLocal = { answers: [{ id: 'x', selected: ['Да'] }] };
	const intentResult = await env.service.handleUserQuestionRequest({
		questions: [{ id: 'x', question: 'Утвердить план?', intent: { kind: 'plan-review', approve: 'Да' }, options: [{ label: 'Да' }] }],
		agent: { id: 'session-1' },
	}, async () => { intentNext += 1; return intentLocal; });
	assert.deepEqual(intentResult, intentLocal);
	assert.equal(intentNext, 1);
	assert.equal(env.server.userQuestions.size, 1);
});

test('user question: oversized/invalid questions stay local without a remote create', async (t) => {
	const env = await setup(t);
	const cases = [
		[{ id: 'q', question: 'x'.repeat(4001) }],
		Array.from({ length: 21 }, (_, i) => ({ id: `q${i}`, question: 'q' })),
		[{ id: 'q', question: 'q', options: [{ label: 'x'.repeat(501) }] }],
		[{ id: 'q', question: 'q' }, { id: 'q', question: 'duplicate' }],
	];
	for (const [index, questions] of cases.entries()) {
		captureQuestion(env.service, { callId: `invalid-${index}`, questions });
		const localAnswer = { answers: [] };
		const result = await env.service.handleUserQuestionRequest({ questions, agent: { id: 'session-1' } }, async () => localAnswer);
		assert.deepEqual(result, localAnswer);
	}
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(env.server.userQuestions.size, 0);
	assert.equal(env.server.requests.filter((r) => r.method === 'POST' && r.path === '/device/user-questions').length, 0);
});

test('user question: graceful stop rejects the waiter closed and cancels a pending remote record', async (t) => {
	const env = await setup(t);
	const local = deferred();
	captureQuestion(env.service);
	const promise = startQuestion(env.service, local);
	await waitQuestionReady(env, 1);
	const id = [...env.server.userQuestions.values()][0].id;
	const rec = env.server.getUserQuestion(id);
	env.service.stop();
	await assert.rejects(promise, (error) => error?.code === 'ASK_ABORTED');
	await waitFor(() => env.server.getUserQuestion(id).status === 'cancelled');
	assert.equal(env.server.getUserQuestion(id).status, 'cancelled');
	const late = env.server.answerUserQuestion(id, {
		version: rec.version, content_hash: rec.content_hash,
		answers: [{ id: 'q1', selected: ['Точный'] }, { id: 'q2', selected: [] }],
	});
	assert.equal(late.status, 409);
	local.resolve({ answers: [] });
	await new Promise((resolve) => setImmediate(resolve));
	assert.notEqual(env.server.getUserQuestion(id).delivery_status, 'delivered');
});

test('user question: a new process cancels stale pending questions on start and late commands fail without an answer', async (t) => {
	const env = await setup(t);
	const local = deferred();
	captureQuestion(env.service);
	const promise = startQuestion(env.service, local);
	await waitQuestionReady(env, 1);
	const id = [...env.server.userQuestions.values()][0].id;
	const rec = env.server.getUserQuestion(id);
	// Unclean crash simulation: a second service reads the same state. The first
	// process never got to stop() or cancel.
	const store2 = new StateStore(path.join(env.dir, 'state.json'));
	const tokenStore2 = new TokenStore({ dir: env.dir, codec: plainFileCodec() });
	const runtime2 = new QuestionRuntime();
	const logs2 = [];
	const service2 = new AsqieService({ store: store2, tokenStore: tokenStore2, runtime: runtime2, version: '0.3.0', clock: () => env.time.now, logger: (line) => logs2.push(line) });
	t.after(() => service2.stop());
	service2.start();
	await waitFor(() => env.server.getUserQuestion(id).status === 'cancelled');
	await waitFor(() => !service2.userQuestionCleanupInFlight);
	service2.stop();
	assert.equal(store2.read().userQuestionsPending.length, 0);
	const answers = [{ id: 'q1', selected: ['Точный'] }, { id: 'q2', selected: [] }];
	const deviceId = [...env.server.devices.keys()][0];
	const late = env.server.createCommand(deviceId, 'user_question.answer', answerPayload(rec, answers));
	store2.update((s) => {
		s.commands[late.id] = {
			id: late.id, type: 'user_question.answer', payload: structuredClone(late.payload), createdAt: late.createdAt,
			receivedAtLocal: service2.iso(), serverTimeAtReceipt: null, remoteStatus: null, startAckPending: false,
			executionStatus: 'pending', message: null, attempts: 0, nextAttemptAt: 0, lastError: null, done: false,
		};
	});
	service2.kickLiveDrain();
	await settlePriority(service2);
	const stored = env.server.commands.get(late.id);
	assert.equal(stored.status, 'failed');
	assert.match(stored.history.at(-1).message, /не ждёт|не найдено|не совпадает/i);
	assert.equal(env.server.getUserQuestion(id).status, 'cancelled');
	assert.equal(env.server.getUserQuestion(id).delivery_status, null);
	assert.equal(runtime2.deliveries.length, 0);
	// The old waiter can still finish from its local card; the remote record stays cancelled.
	local.resolve({ answers });
	assert.deepEqual(await promise, { answers });
	assert.notEqual(env.server.getUserQuestion(id).delivery_status, 'delivered');
});

test('user question: two simultaneous questions are independent', async (t) => {
	const env = await setup(t);
	const qa = [{ id: 'a1', question: 'Первый вопрос?', options: [{ label: 'A' }, { label: 'B' }] }];
	const qb = [{ id: 'b1', question: 'Второй вопрос?', options: [{ label: 'X' }, { label: 'Y' }] }];
	const localA = deferred();
	const localB = deferred();
	captureQuestion(env.service, { session: 'session-a', callId: 'qa', questions: qa, cwd: '/work/a' });
	const promiseA = startQuestion(env.service, localA, { session: 'session-a', questions: qa });
	captureQuestion(env.service, { session: 'session-b', callId: 'qb', questions: qb, cwd: '/work/b' });
	const promiseB = startQuestion(env.service, localB, { session: 'session-b', questions: qb });
	await waitQuestionReady(env, 2);
	const records = [...env.server.userQuestions.values()].map((r) => r.current);
	const recA = records.find((r) => r.local_session_id === 'session-a');
	const recB = records.find((r) => r.local_session_id === 'session-b');
	assert.ok(recA && recB);
	assert.notEqual(recA.id, recB.id);
	const answersA = [{ id: 'a1', selected: ['A'] }];
	const answersB = [{ id: 'b1', selected: [], custom: 'свой ответ' }];
	assert.equal(env.server.answerUserQuestion(recA.id, { version: recA.version, content_hash: recA.content_hash, answers: answersA }).status, 200);
	await env.service.pollInbox();
	await settlePriority(env.service);
	assert.deepEqual(await promiseA, { answers: answersA });
	let bSettled = false;
	void promiseB.then(() => { bSettled = true; }, () => { bSettled = true; });
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(bSettled, false, 'answering one question must not settle the other');
	assert.equal(env.server.getUserQuestion(recB.id).status, 'pending');
	assert.equal(env.server.answerUserQuestion(recB.id, { version: recB.version, content_hash: recB.content_hash, answers: answersB }).status, 200);
	await env.service.pollInbox();
	await settlePriority(env.service);
	assert.deepEqual(await promiseB, { answers: answersB });
	assert.equal(env.server.getUserQuestion(recA.id).delivery_status, 'delivered');
	assert.equal(env.server.getUserQuestion(recB.id).delivery_status, 'delivered');
});

test('user question privacy: question text and answer text never reach state.json or plugin.log', async (t) => {
	const env = await setup(t);
	const questionText = 'Очень личный вопрос про здоровье?';
	const customAnswer = 'уникальный-секретный-ответ-777';
	const questions = [{ id: 'priv', question: questionText, header: 'Личное', options: [{ label: 'Да', description: 'Подтвердить' }] }];
	const local = deferred();
	captureQuestion(env.service, { callId: 'priv-1', questions });
	const promise = startQuestion(env.service, local, { questions });
	await waitQuestionReady(env, 1);
	const id = [...env.server.userQuestions.values()][0].id;
	const rec = env.server.getUserQuestion(id);
	const before = fs.readFileSync(path.join(env.dir, 'state.json'), 'utf8');
	assert.equal(before.includes(questionText), false);
	assert.equal(before.includes('Подтвердить'), false);
	const pendingEntry = env.store.read().userQuestionsPending[0];
	assert.deepEqual(Object.keys(pendingEntry).sort(), ['expires_at', 'id', 'local_session_id']);
	const answers = [{ id: 'priv', selected: [], custom: customAnswer }];
	const answered = env.server.answerUserQuestion(id, { version: rec.version, content_hash: rec.content_hash, answers });
	assert.equal(answered.status, 200);
	await env.service.pollInbox();
	await settlePriority(env.service);
	assert.deepEqual(await promise, { answers });
	const after = fs.readFileSync(path.join(env.dir, 'state.json'), 'utf8');
	assert.equal(after.includes(questionText), false);
	assert.equal(after.includes(customAnswer), false);
	assert.equal(after.includes('Подтвердить'), false);
	assert.equal(env.store.read().userQuestionsPending.length, 0);
	const storedCommand = env.store.read().commands[answered.body.command_id];
	assert.equal(Object.hasOwn(storedCommand.payload, 'answers'), false);
	const allLogs = env.logs.join('\n');
	assert.equal(allLogs.includes(questionText), false);
	assert.equal(allLogs.includes(customAnswer), false);
	assert.equal(allLogs.includes('Личное'), false);
});

test('user question: wait.timed is supported inside the active signal and matches its call snapshot', async (t) => {
	const env = await setup(t);
	const questions = [{ id: 't1', question: 'Ответить до таймаута?', options: [{ label: 'Да' }, { label: 'Нет' }] }];
	const local = deferred();
	const controller = new AbortController();
	captureQuestion(env.service, { callId: 'call-timed', questions, cwd: '/work/timed' });
	const promise = env.service.handleUserQuestionRequest({
		questions, agent: { id: 'session-1' }, wait: { callId: 'call-timed', timed: true }, signal: controller.signal,
	}, () => local.promise);
	await waitQuestionReady(env, 1);
	const id = [...env.server.userQuestions.values()][0].id;
	const rec = env.server.getUserQuestion(id);
	assert.equal(rec.project_path, path.resolve('/work/timed'));
	assert.equal(rec.title, 'Ответить до таймаута?');
	const answers = [{ id: 't1', selected: ['Да'] }];
	assert.equal(env.server.answerUserQuestion(id, { version: rec.version, content_hash: rec.content_hash, answers }).status, 200);
	await env.service.pollInbox();
	await settlePriority(env.service);
	assert.deepEqual(await promise, { answers });
	controller.abort(new Error('after success'));
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(env.server.getUserQuestion(id).delivery_status, 'delivered');
});

test('user question: snapshot matching accepts the legacy tool spelling (multi_select, extra detail)', async (t) => {
	const env = await setup(t);
	const local = deferred();
	// tools/pre-execute sees the raw tool arguments, before ask_user_question maps
	// multi_select → multiSelect and drops detail.
	env.service.captureToolExecution({
		name: 'ask_user_question', callId: 'call-raw',
		arguments: { questions: [{ id: 'r1', question: 'Сырой вопрос?', multi_select: true, detail: 'не передаётся инструментом' }] },
		agent: { id: 'session-raw', session: { header: { cwd: '/work/raw' } } }, host: { cwd: '/work/raw' },
	});
	const questionRequest = [{ id: 'r1', question: 'Сырой вопрос?', multiSelect: true }];
	const promise = env.service.handleUserQuestionRequest({ questions: questionRequest, agent: { id: 'session-raw' } }, () => local.promise);
	await waitQuestionReady(env, 1);
	const id = [...env.server.userQuestions.values()][0].id;
	const rec = env.server.getUserQuestion(id);
	assert.equal(rec.project_path, path.resolve('/work/raw'));
	assert.equal(rec.questions[0].multiSelect, true);
	assert.equal(rec.questions[0].detail, null);
	const answers = [{ id: 'r1', selected: [] }];
	assert.equal(env.server.answerUserQuestion(id, { version: rec.version, content_hash: rec.content_hash, answers }).status, 200);
	await env.service.pollInbox();
	await settlePriority(env.service);
	assert.deepEqual(await promise, { answers });
});

test('user question: a phone answer aborts the local DSH card signal without aborting the tool signal', async (t) => {
	const env = await setup(t);
	const local = deferred();
	captureQuestion(env.service);
	const outer = new AbortController();
	let localSignal = null;
	const request = { questions: QUESTIONS, agent: { id: 'session-1' }, signal: outer.signal };
	const promise = env.service.handleUserQuestionRequest(request, () => {
		// Cordis dispatches downstream listeners with the same request object;
		// the temporary derived signal is installed while next() runs.
		localSignal = request.signal;
		return local.promise;
	});
	await waitQuestionReady(env, 1);
	assert.ok(localSignal, 'the local DSH card must receive a signal');
	assert.notEqual(localSignal, outer.signal, 'the local card gets a derived signal, not the tool signal');
	assert.equal(localSignal.aborted, false);
	const id = [...env.server.userQuestions.values()][0].id;
	const uq = env.server.getUserQuestion(id);
	const answers = [{ id: 'q1', selected: ['Точный'] }, { id: 'q2', selected: ['Тесты'] }];
	assert.equal(env.server.answerUserQuestion(id, {
		version: uq.version, content_hash: uq.content_hash, answers,
	}).status, 200);
	await env.service.pollInbox();
	await settlePriority(env.service);
	assert.deepEqual(await promise, { answers });
	assert.equal(localSignal.aborted, true, 'the stale local card waterfall is cancelled');
	assert.equal(outer.signal.aborted, false, 'the real tool call signal remains alive');
});
