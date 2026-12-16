import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { MockAsqieServer } from './mock-server.mjs';
import { StateStore } from '../lib/store.js';
import { TokenStore } from '../lib/token-store.js';
import { AsqieService } from '../lib/service.js';
import { buildEntry, buildProposal, buildChangeRequest, buildChangeRequestRevision } from '../lib/payloads.js';
import { computeContentHash } from '../lib/canonical.js';
import { AsqieApiError } from '../lib/api.js';

class FakeRuntime {
	constructor() {
		this.deliveries = [];
		this.sessions = [];
		this.surfaces = {};
		this.titles = {};
		this.llmCalls = [];
		this.llmText = '{"entries":[],"proposals":[]}';
		this.llmFinishKind = 'stop';
		this.onDeliver = null;
	}
	async listSessions() { return this.sessions; }
	async readSurface(sessionId) { return this.surfaces[sessionId] ?? { events: [] }; }
	async readTitle(sessionId) { return this.titles[sessionId] ?? null; }
	async askLlmDetail({ system, user, maxTokens }) {
		this.llmCalls.push({ system, user, maxTokens });
		const value = typeof this.llmText === 'function' ? await this.llmText(system, user) : this.llmText;
		if (value && typeof value === 'object' && typeof value.text === 'string') return { text: value.text, finishKind: value.finishKind ?? this.llmFinishKind };
		return { text: String(value), finishKind: this.llmFinishKind };
	}
	async askLlm(args) { return (await this.askLlmDetail(args)).text; }
	async deliverCommand(input) {
		this.deliveries.push(input);
		if (this.onDeliver) return await this.onDeliver(input);
		return { ok: true };
	}
}

async function setup(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asqie-test-'));
	const server = new MockAsqieServer();
	await server.start();
	const runtime = new FakeRuntime();
	const store = new StateStore(path.join(dir, 'state.json'));
	const tokenStore = new TokenStore({ dir });
	const service = new AsqieService({ store, tokenStore, runtime, version: '0.1.0', logger: () => {} });
	const code = server.createPairingCode('ABCD-EFGH');
	t.after(async () => {
		service.stop();
		await server.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	return { dir, server, runtime, store, tokenStore, service, code };
}

async function pair(env) {
	await env.service.pair({ code: env.code, serverUrl: env.server.baseUrl, name: 'Test PC' });
	return env.service.summary();
}

async function settle(service) {
	for (let i = 0; i < 200; i += 1) {
		if (!service.drainInFlight) return;
		await service.drainInFlight;
		await new Promise((resolve) => setImmediate(resolve));
	}
	throw new Error('drain did not settle');
}

function activeProposal(overrides = {}) {
	return buildProposal({
		project_key: 'proj-1', project_title: 'Demo project', project_path: 'C:\\Projects\\demo',
		local_session_id: 'session-1', title: 'Довести до ума метатеги', summary: 'Вижу 12 категорий без description.', why_now: 'Вчера это обсуждали.', suggested_action: 'Подготовить description', ...overrides,
	});
}

function activeChange(overrides = {}) {
	return buildChangeRequest({
		project_key: 'proj-1', project_title: 'Demo project', project_path: 'C:\\Projects\\demo', local_session_id: 'session-1',
		title: 'Заполнить description у категории «Ноутбуки»',
		summary: 'Предлагаю добавить meta description.',
		items: [{ target: '/catalog/noutbuki', label: 'Страница «Ноутбуки»', before: '<title>Ноутбуки</title>', after: '<title>Ноутбуки — купить в Минске</title>', note: 'Понятнее для поиска' }],
		preview_markdown: 'Было → станет', ...overrides,
	});
}

async function receiveAndProcess(service) {
	await service.pollInbox();
	await settle(service);
}

test('pairing: one-time code → token in TokenStore (never in state.json), active device summary', async (t) => {
	const env = await setup(t);
	const summary = await pair(env);
	assert.equal(summary.paired, true);
	assert.equal(summary.status, 'active');
	assert.equal(summary.workspace.title, 'Asqie');
	assert.equal(summary.serverUrl, env.server.baseUrl);
	const token = env.tokenStore.read();
	assert.match(token, /^asq_test_/);
	assert.equal(fs.readFileSync(path.join(env.dir, 'state.json'), 'utf8').includes(token), false);
	assert.equal(JSON.stringify(summary).includes(token), false);
	// A second pairing while already paired is refused locally without touching the token.
	await assert.rejects(() => env.service.pair({ code: 'ABCD-EFGH', serverUrl: env.server.baseUrl }), /уже привязано/);
	assert.equal(env.tokenStore.read(), token);
	// After an explicit disconnect the already-used code is refused by the server.
	await env.service.disconnect();
	assert.equal(env.tokenStore.read(), null);
	await assert.rejects(() => env.service.pair({ code: 'ABCD-EFGH', serverUrl: env.server.baseUrl }), /Код не подошёл/);
	await assert.rejects(() => env.service.pair({ code: 'WRONG', serverUrl: env.server.baseUrl }), /Код не подошёл/);
});

test('entries + proposal: outbox batches entries, dedupes replays, sends no server-owned ids', async (t) => {
	const env = await setup(t);
	await pair(env);
	const entry = buildEntry({ project_key: 'proj-1', project_title: 'Demo project', project_path: 'C:\\Projects\\demo', local_session_id: 'session-1', occurred_at: new Date().toISOString(), kind: 'result', title: 'Сделано', summary: 'Коротко о результате.' });
	env.service.enqueueEntry(entry);
	await env.service.flushOutbox();
	assert.equal(env.service.store.read().outbox.length, 0);
	assert.equal(env.server.entries.size, 1);
	const request = env.server.requests.find((r) => r.method === 'POST' && r.path === '/device/entries');
	assert.deepEqual(Object.keys(request.body.entries[0]).sort(), ['id', 'kind', 'local_session_id', 'occurred_at', 'project_key', 'project_path', 'project_title', 'summary', 'title']);
	assert.equal('device_id' in request.body.entries[0] || 'workspace_id' in request.body.entries[0] || 'user_id' in request.body.entries[0], false);
	// Retry the same id after a lost response: duplicate, no second stored entry.
	env.service.enqueueEntry(entry);
	await env.service.flushOutbox();
	assert.equal(env.server.entries.size, 1);
	assert.equal(env.service.store.read().outbox.length, 0);

	const proposal = activeProposal();
	env.service.enqueueProposal(proposal);
	await env.service.flushOutbox();
	assert.equal(env.server.proposals.size, 1);
	assert.equal(env.server.proposals.values().next().value.status, 'new');
	assert.equal(env.server.pushEvents.filter((e) => e.type === 'proposal.created').length, 1);
	// Same proposal id is idempotent: POST returns 200, no second push.
	env.service.enqueueProposal(proposal);
	await env.service.flushOutbox();
	assert.equal(env.server.proposals.size, 1);
	assert.equal(env.server.pushEvents.filter((e) => e.type === 'proposal.created').length, 1);
	assert.equal(env.server.requests.filter((r) => r.path === '/device/proposals').length, 2);
});

test('partial entries response: accepted, duplicate and rejected are handled per item', async (t) => {
	const env = await setup(t);
	await pair(env);
	const good = buildEntry({ project_key: 'p', title: 'Good', summary: 'Fine' });
	const bad = { ...good, id: randomUUID(), summary: '' }; // invalid: server rejects this item only
	const duplicate = { ...good };
	env.service.enqueueEntry(good);
	env.service.enqueueEntry(bad);
	env.service.enqueueEntry(duplicate);
	await env.service.flushOutbox();
	const state = env.service.store.read();
	const failed = state.outbox.filter((op) => op.failed);
	assert.equal(failed.length, 1);
	assert.equal(failed[0].payload.id, bad.id);
	assert.equal(state.outbox.filter((op) => !op.failed).length, 0);
	assert.equal(env.server.entries.size, 1);
});

test('inbox proposal.reply: ack chain received → started → completed, text and context reach the local chat', async (t) => {
	const env = await setup(t);
	await pair(env);
	const proposal = activeProposal();
	env.service.enqueueProposal(proposal);
	await env.service.flushOutbox();
	const command = env.server.replyProposal(proposal.id, 'Да, давай, поправим вот такую-то штуку');
	await receiveAndProcess(env.service);
	assert.equal(env.runtime.deliveries.length, 1);
	const delivered = env.runtime.deliveries[0];
	assert.equal(delivered.payload.local_session_id, 'session-1');
	assert.match(delivered.text, /Да, давай, поправим вот такую-то штуку/);
	assert.match(delivered.text, /Довести до ума метатеги/);
	assert.match(delivered.text, /asqie_request_change/);
	const serverCommand = env.server.commands.get(command.id);
	assert.equal(serverCommand.status, 'completed');
	assert.deepEqual(serverCommand.history.map((h) => h.status), ['received', 'started', 'completed']);
	const storedProposal = [...env.server.proposals.values()][0];
	assert.equal(storedProposal.status, 'completed');
	// A new service instance over the same state must not execute the completed command again.
	const runtime2 = new FakeRuntime();
	const service2 = new AsqieService({ store: new StateStore(path.join(env.dir, 'state.json')), tokenStore: new TokenStore({ dir: env.dir }), runtime: runtime2, version: '0.1.0', logger: () => {} });
	await receiveAndProcess(service2);
	assert.equal(runtime2.deliveries.length, 0);
	assert.equal(env.runtime.deliveries.length, 1);
});

test('change request approval: only with a matching local snapshot, server-approved version and unexpired server time', async (t) => {
	const env = await setup(t);
	await pair(env);
	const body = activeChange();
	env.service.enqueueChangeRequest(body);
	await env.service.flushOutbox();
	let cr = env.server.changeRequests.values().next().value.current;
	assert.equal(cr.status, 'pending');
	assert.equal(cr.version, 1);
	assert.equal(cr.content_hash, body.content_hash);
	const decision = env.server.decide(body.id, { version: 1, content_hash: body.content_hash, decision: 'approve' });
	assert.equal(decision.status, 200);
	await receiveAndProcess(env.service);
	assert.equal(env.runtime.deliveries.length, 1);
	assert.match(env.runtime.deliveries[0].text, /одобрил заявку на изменение/);
	assert.match(env.runtime.deliveries[0].text, /Заполнить description/);
	assert.equal(env.runtime.deliveries[0].payload.change_request_id, body.id);
	cr = env.server.changeRequests.values().next().value.current;
	assert.equal(cr.status, 'applied');
	const command = env.server.commands.get(decision.body.command_id);
	assert.equal(command.status, 'completed');
});

test('approval is refused when the command has an expired server deadline or mismatched hash — no local change happens', async (t) => {
	const env = await setup(t);
	await pair(env);
	const body = activeChange();
	env.service.enqueueChangeRequest(body);
	await env.service.flushOutbox();
	const cr = env.server.changeRequests.values().next().value.current;
	// Server's own decide() would mark an expired request expired; inject a stale command directly.
	const expired = env.server.createCommand(env.server.devices.keys().next().value, 'change.approve', {
		change_request_id: body.id, version: 1, content_hash: body.content_hash, decision_id: randomUUID(),
		expires_at: new Date(Date.now() - 1000).toISOString(), title: cr.title, local_session_id: 'session-1',
		project: null, local_project: { project_key: 'proj-1', project_title: 'Demo project', project_path: 'C:\\Projects\\demo' },
	});
	await receiveAndProcess(env.service);
	assert.equal(env.runtime.deliveries.length, 0);
	assert.equal(env.server.commands.get(expired.id).status, 'failed');
	assert.match(env.server.commands.get(expired.id).history.at(-1).message, /истёк/i);
	// Wrong hash likewise never reaches the agent.
	const wrong = env.server.createCommand(env.server.devices.keys().next().value, 'change.approve', {
		change_request_id: body.id, version: 1, content_hash: 'sha256:' + 'f'.repeat(64), decision_id: randomUUID(),
		expires_at: new Date(Date.now() + 60000).toISOString(), title: cr.title, local_session_id: 'session-1',
		project: null, local_project: { project_key: 'proj-1', project_title: 'Demo project', project_path: 'C:\\Projects\\demo' },
	});
	await receiveAndProcess(env.service);
	assert.equal(env.runtime.deliveries.length, 0);
	assert.equal(env.server.commands.get(wrong.id).status, 'failed');
});

test('change.revise: the agent revises and publishes v2; v1 approval then becomes unusable', async (t) => {
	const env = await setup(t);
	await pair(env);
	const body = activeChange();
	env.service.enqueueChangeRequest(body);
	await env.service.flushOutbox();
	const cr1 = env.server.changeRequests.values().next().value.current;
	const decide = env.server.decide(body.id, { version: 1, content_hash: body.content_hash, decision: 'revise', comment: 'Не трогай вторую страницу' });
	assert.equal(decide.status, 200);
	let revisedBody;
	env.runtime.onDeliver = async ({ text }) => {
		assert.match(text, /попросил изменить/);
		assert.match(text, /Не трогай вторую страницу/);
		assert.match(text, /asqie_revise_change/);
		const merged = {
			proposal_id: cr1.proposal_id ?? null, project_key: cr1.project_key, project_title: cr1.project_title ?? null,
			project_path: cr1.project_path ?? null, local_session_id: cr1.local_session_id, title: cr1.title,
			summary: 'Меняю только title, как ты попросил.', items: [{ ...cr1.items[0], after: '<title>Ноутбуки — купить в Минске</title>' }],
			preview_markdown: null,
		};
		revisedBody = buildChangeRequestRevision(merged, 1);
		env.service.enqueueChangeRevision(body.id, revisedBody);
		await env.service.flushOutbox();
		return { ok: true };
	};
	await receiveAndProcess(env.service);
	const crAfter = env.server.changeRequests.values().next().value;
	assert.equal(crAfter.current.version, 2);
	assert.equal(crAfter.current.status, 'pending');
	assert.equal(crAfter.current.content_hash, revisedBody.content_hash);
	assert.equal(env.server.commands.get(decide.body.command_id).status, 'completed');
	env.runtime.onDeliver = null;
	// An old v1 approval arriving now must not run the agent. It fails validation.
	const old = env.server.createCommand(env.server.devices.keys().next().value, 'change.approve', {
		change_request_id: body.id, version: 1, content_hash: body.content_hash, decision_id: randomUUID(),
		expires_at: new Date(Date.now() + 60000).toISOString(), title: 'Old', local_session_id: 'session-1', project: null,
		local_project: { project_key: 'proj-1', project_title: 'Demo project', project_path: 'C:\\Projects\\demo' },
	});
	const before = env.runtime.deliveries.length;
	await receiveAndProcess(env.service);
	assert.equal(env.runtime.deliveries.length, before);
	assert.equal(env.server.commands.get(old.id).status, 'failed');
});

test('lost response to a started ack is retried idempotently and does not turn a valid approval into a failure', async (t) => {
	const env = await setup(t);
	await pair(env);
	const body = activeChange();
	env.service.enqueueChangeRequest(body);
	await env.service.flushOutbox();
	const decided = env.server.decide(body.id, { version: 1, content_hash: body.content_hash, decision: 'approve' });
	assert.equal(decided.status, 200);
	const originalApi = env.service.api.bind(env.service);
	let dropped = false;
	env.service.api = () => {
		const client = originalApi();
		const originalAck = client.ack.bind(client);
		return new Proxy(client, {
			get(target, prop) {
				if (prop === 'ack') {
					return async (id, payload) => {
						const result = await originalAck(id, payload);
						if (!dropped && payload?.status === 'started') {
							dropped = true;
							throw new AsqieApiError({ status: 0, code: 'network_error', message: 'simulated lost HTTP response' });
						}
						return result;
					};
				}
				const value = target[prop];
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});
	};
	await receiveAndProcess(env.service);
	assert.equal(dropped, true);
	assert.equal(env.runtime.deliveries.length, 0, 'a lost started response must not deliver before it is confirmed');
	assert.equal([...env.server.changeRequests.values()][0].current.status, 'applying');
	const stored = env.service.store.read().commands[decided.body.command_id];
	assert.equal(stored.remoteStatus, 'received');
	assert.equal(stored.startAckPending, true);
	// Wait out the retry delay without sleeping: move it to now and kick drain.
	env.service.store.update((s) => { s.commands[decided.body.command_id].nextAttemptAt = 0; });
	env.service.kickDrain();
	await settle(env.service);
	assert.equal(env.runtime.deliveries.length, 1);
	assert.equal(env.server.commands.get(decided.body.command_id).status, 'completed');
	assert.equal([...env.server.changeRequests.values()][0].current.status, 'applied');
});

test('resumed started approval waits while access is inactive and re-validates the live CR before delivery', async (t) => {
	const env = await setup(t);
	await pair(env);
	const body = activeChange();
	env.service.enqueueChangeRequest(body);
	await env.service.flushOutbox();
	const decided = env.server.decide(body.id, { version: 1, content_hash: body.content_hash, decision: 'approve' });
	// Simulate a previous plugin process that had already acked started and then died
	// before delivering the message: the command lives in state with remoteStatus started.
	const serverCommand = env.server.commands.get(decided.body.command_id);
	serverCommand.status = 'started';
	serverCommand.history.push({ status: 'started', at: new Date().toISOString(), message: null });
	const crState = env.server.changeRequests.get(`${env.server.workspace.id}:${body.id}`);
	crState.current.status = 'applying';
	env.store.update((s) => {
		s.commands[decided.body.command_id] = {
			id: decided.body.command_id, type: 'change.approve', payload: serverCommand.payload,
			createdAt: serverCommand.createdAt, receivedAtLocal: new Date().toISOString(), serverTimeAtReceipt: null,
			remoteStatus: 'started', startAckPending: false, executionStatus: 'pending', message: null, attempts: 0, nextAttemptAt: 0, lastError: null, done: false,
		};
	});
	env.server.setAccess(false);
	env.service.kickDrain();
	await settle(env.service);
	assert.equal(env.runtime.deliveries.length, 0, 'revoked/inactive access must block a resumed started approval');
	assert.equal(env.server.commands.get(decided.body.command_id).status, 'started');
	assert.equal(env.service.store.read().commands[decided.body.command_id].done, false);
	env.server.setAccess(true);
	await env.service.refreshMe();
	env.service.kickDrain();
	await settle(env.service);
	assert.equal(env.runtime.deliveries.length, 1);
	assert.equal(env.server.commands.get(decided.body.command_id).status, 'completed');
	assert.equal(crState.current.status, 'applied');
});

test('access inactive: /device/me reports it, local data survives; restoring access brings the summary back to active', async (t) => {
	const env = await setup(t);
	await pair(env);
	env.server.setAccess(false);
	const me = await env.service.refreshMe();
	assert.equal(me.status, 'inactive');
	assert.equal(env.service.summary().paired, true);
	await env.service.pollInbox();
	assert.equal(env.service.summary().status, 'inactive');
	assert.equal(env.store.read().device.id !== undefined, true);
	env.server.setAccess(true);
	const back = await env.service.refreshMe();
	assert.equal(back.status, 'active');
});

test('checkNow reports a real result: false when access is inactive, true when the inbox was actually polled', async (t) => {
	const env = await setup(t);
	await pair(env);
	const healthy = await env.service.checkNow();
	assert.equal(healthy.ok, true);
	assert.equal(healthy.summary.status, 'active');
	env.server.setAccess(false);
	const blocked = await env.service.checkNow();
	assert.equal(blocked.ok, false);
	assert.match(blocked.error, /приостановлен|истёк/i);
	assert.equal(blocked.summary.status, 'inactive');
});

test('revoked device token: 401 clears the token and marks the device revoked', async (t) => {
	const env = await setup(t);
	await pair(env);
	for (const device of env.server.devices.values()) device.status = 'revoked';
	await env.service.pollInbox();
	const summary = env.service.summary();
	assert.equal(summary.paired, false);
	assert.equal(summary.status, 'revoked');
	assert.equal(env.tokenStore.read(), null);
	assert.equal(fs.existsSync(env.tokenStore.filePath), false);
	assert.match(summary.poll.lastError, /отключено/);
});

test('proactive analysis: only real user + assistant text reaches the LLM and remote feed; cursors prevent duplicates', async (t) => {
	const env = await setup(t);
	await pair(env);
	const now = Date.now();
	env.runtime.sessions = [
		{ sessionId: 'session-1', updatedAt: now, blank: false, running: false, cwd: 'C:\\Projects\\demo', projections: { values: { title: 'Метатеги' } } },
		{ sessionId: 'sub-1', updatedAt: now, blank: false, running: false, cwd: 'C:\\Projects\\demo', parentSessionId: 'session-1', origin: 'subagent' },
		{ sessionId: 'blank-1', updatedAt: now, blank: true, running: false, cwd: 'C:\\Projects\\demo' },
	];
	env.runtime.surfaces['session-1'] = { events: [
		{ type: 'user/message', seq: 2, time: now - 5000, data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'СЕКРЕТНЫЙ СЛУЖЕБНЫЙ КОНТЕКСТ' }] } },
		{ type: 'user/message', seq: 3, time: now - 4000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Проверь description у категорий каталога' }] } },
		{ type: 'assistant/message', seq: 4, time: now - 3000, data: { turn: 1, step: 1, message: { content: [{ type: 'reasoning', text: 'СКРЫТЫЕ РАССУЖДЕНИЯ' }, { type: 'tool-call', name: 'pwsh', arguments: '{}' }, { type: 'text', text: 'Проверил: у 12 категорий нет description.' }] } } },
		{ type: 'tool/result', seq: 5, time: now - 2500, data: { message: { content: [{ type: 'text', text: 'РЕЗУЛЬТАТ ИНСТРУМЕНТА' }] } } },
		{ type: 'user/message', seq: 6, time: now - 2000, data: { source: { kind: 'system-reminder' }, content: [{ type: 'text', text: 'СЛУЖЕБНОЕ НАПОМИНАНИЕ' }] } },
	] };
	env.runtime.llmText = JSON.stringify({
		entries: [{ session: 'S1', kind: 'result', title: 'Проверка метатегов', summary: 'Проверено 12 категорий без description.', tags: ['seo'] }],
		proposals: [{ session: 'S1', title: 'Заполнить description у 12 категорий', summary: 'Начни с пяти самых посещаемых.', why_now: 'Данные уже собраны.', suggested_action: 'Подготовить description для пяти категорий' }],
	});
	const result = await env.service.analyze({ manual: true });
	assert.equal(result.ok, true);
	assert.equal(result.entries, 1);
	assert.equal(result.proposals, 1);
	assert.equal(env.runtime.llmCalls.length, 1);
	const prompt = env.runtime.llmCalls[0].user;
	assert.match(prompt, /Проверь description у категорий каталога/);
	assert.match(prompt, /12 категорий нет description/);
	assert.equal(prompt.includes('СЕКРЕТНЫЙ СЛУЖЕБНЫЙ КОНТЕКСТ'), false);
	assert.equal(prompt.includes('СКРЫТЫЕ РАССУЖДЕНИЯ'), false);
	assert.equal(prompt.includes('РЕЗУЛЬТАТ ИНСТРУМЕНТА'), false);
	assert.equal(prompt.includes('СЛУЖЕБНОЕ НАПОМИНАНИЕ'), false);
	const entry = [...env.server.entries.values()][0];
	assert.equal(entry.project_key, [...env.server.projects.keys()][0].split(':')[2]);
	assert.equal(entry.local_session_id, 'session-1');
	assert.equal(entry.kind, 'result');
	const proposal = [...env.server.proposals.values()][0];
	assert.equal(proposal.local_session_id, 'session-1');
	assert.equal(proposal.status, 'new');
	assert.equal(env.server.pushEvents.filter((e) => e.type === 'proposal.created').length, 1);
	// Second run: no new messages → no second LLM call and no duplicates.
	const second = await env.service.analyze({ manual: true });
	assert.equal(second.ok, true);
	assert.equal(second.entries, 0);
	assert.equal(env.runtime.llmCalls.length, 1);
	assert.equal(env.server.entries.size, 1);
	assert.equal(env.server.proposals.size, 1);
});

test('running sessions wait; after finishing, their messages are summarized once', async (t) => {
	const env = await setup(t);
	await pair(env);
	const now = Date.now();
	env.runtime.sessions = [{ sessionId: 'session-2', updatedAt: now, blank: false, running: true, cwd: 'C:\\Projects\\demo' }];
	env.runtime.surfaces['session-2'] = { events: [
		{ type: 'user/message', seq: 1, time: now, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Сделай отчёт' }] } },
		{ type: 'assistant/message', seq: 2, time: now, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Отчёт готов.' }] } } },
	] };
	env.runtime.llmText = JSON.stringify({ entries: [{ session: 'S1', kind: 'result', title: 'Отчёт готов', summary: 'Сделан отчёт.' }], proposals: [] });
	const first = await env.service.analyze({ manual: true });
	assert.equal(first.ok, true);
	assert.equal(first.sessions, 0);
	assert.equal(env.runtime.llmCalls.length, 0);
	assert.equal(env.service.store.read().cursors['session-2'].pendingRunning, true);
	env.runtime.sessions[0].running = false;
	env.runtime.sessions[0].updatedAt = now + 1000; // time moves on; updatedAt alone may not, pendingRunning triggers anyway
	const second = await env.service.analyze({ manual: true });
	assert.equal(second.ok, true);
	assert.equal(second.sessions, 1);
	assert.equal(env.runtime.llmCalls.length, 1);
	assert.equal(env.server.entries.size, 1);
});

test('truncated model JSON is logged, retried once with four sessions, then accepted', async (t) => {
	const env = await setup(t);
	await pair(env);
	const now = Date.now();
	env.runtime.sessions = [];
	for (let i = 1; i <= 6; i += 1) {
		const sid = `session-${i}`;
		env.runtime.sessions.push({ sessionId: sid, updatedAt: now - i * 1000, blank: false, running: false, cwd: 'C:\\Projects\\demo' });
		env.runtime.surfaces[sid] = { events: [
			{ type: 'user/message', seq: 1, time: now - i * 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: `Работа в сессии ${i}` }] } },
			{ type: 'assistant/message', seq: 2, time: now - i * 1000 + 100, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: `Итог сессии ${i}` }] } } },
		] };
	}
	const logs = [];
	env.service.log = (line) => logs.push(line);
	let calls = 0;
	const truncated = '{"entries":[{"session":"S1","kind":"result","title":"Начало ответа","summary":"Модель не успела закрыть JSON';
	env.runtime.llmText = async () => {
		calls += 1;
		if (calls === 1) return { text: truncated, finishKind: 'max-tokens' };
		return { text: JSON.stringify({ entries: [{ session: 'S1', kind: 'result', title: 'Сжатая сводка', summary: 'Первая сессия обработана.' }], proposals: [] }), finishKind: 'stop' };
	};
	const result = await env.service.analyze({ manual: true });
	assert.equal(result.ok, true);
	assert.equal(result.sessions, 4, 'the retry must only summarize the four most recent sessions');
	assert.equal(result.entries, 1);
	assert.equal(env.runtime.llmCalls.length, 2);
	assert.equal(env.runtime.llmCalls[0].maxTokens, 4096);
	assert.equal(env.runtime.llmCalls[1].maxTokens, 4096);
	assert.match(env.runtime.llmCalls[1].system, /ПОВТОР/);
	assert.match(env.runtime.llmCalls[0].user, /Работа в сессии 6/);
	assert.match(env.runtime.llmCalls[1].user, /Работа в сессии 4/);
	assert.equal(env.runtime.llmCalls[1].user.includes('Работа в сессии 5'), false);
	// The raw preview goes to the local service log (plugin.log) only.
	assert.equal(logs.length, 1);
	assert.match(logs[0], /analysis parse failed attempt 1\/2/);
	assert.match(logs[0], /finish=max-tokens/);
	assert.match(logs[0], /Начало ответа/);
	const state = env.service.store.read();
	assert.equal(state.analysis.lastError, null);
	assert.equal(state.cursors['session-1'].lastSeq, 2);
	assert.equal(state.cursors['session-5'], undefined, 'unprocessed sessions must stay for the next run');
	assert.equal(env.server.entries.size, 1);
	// The remaining two sessions are picked up by the next analysis.
	env.runtime.llmText = JSON.stringify({ entries: [{ session: 'S1', kind: 'result', title: 'Следующая', summary: 'Обработана следующая сессия.' }], proposals: [] });
	const second = await env.service.analyze({ manual: true });
	assert.equal(second.ok, true);
	assert.equal(second.sessions, 2);
	assert.equal(env.runtime.llmCalls.length, 3);
	assert.match(env.runtime.llmCalls[2].user, /Работа в сессии 5/);
});

test('non-JSON answer after both attempts is stored as an analysis error only; binding and polling keep working', async (t) => {
	const env = await setup(t);
	await pair(env);
	const now = Date.now();
	env.runtime.sessions = [{ sessionId: 'session-1', updatedAt: now, blank: false, running: false, cwd: 'C:\\Projects\\demo' }];
	env.runtime.surfaces['session-1'] = { events: [
		{ type: 'user/message', seq: 1, time: now, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Просто поговорили' }] } },
		{ type: 'assistant/message', seq: 2, time: now, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Хорошо.' }] } } },
	] };
	const logs = [];
	env.service.log = (line) => logs.push(line);
	env.runtime.llmText = () => 'Конечно! Вот мой ответ: сначала я подумал, а JSON не получился.';
	env.runtime.llmFinishKind = 'stop';
	const result = await env.service.analyze({ manual: true });
	assert.equal(result.ok, false);
	assert.match(result.error, /не JSON/);
	assert.equal(env.runtime.llmCalls.length, 2);
	assert.equal(logs.length, 2);
	assert.match(logs[0], /attempt 1\/2/);
	assert.match(logs[1], /attempt 2\/2/);
	assert.match(logs[0], /Конечно! Вот мой ответ/);
	const summary = env.service.summary();
	assert.equal(summary.paired, true);
	assert.equal(summary.status, 'active');
	assert.equal(summary.tokenStorage.configured, true);
	assert.match(summary.analysis.lastError, /не JSON/);
	assert.equal(summary.poll.lastError, null);
	assert.equal(env.server.entries.size, 0);
	// Server polling is independent of the analysis parse error.
	const poll = await env.service.pollInbox();
	assert.equal(poll.ok, true);
	assert.equal(env.service.summary().status, 'active');
});
