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

class LiveRuntime {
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
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asqie-live-'));
	const time = clock ?? { now: Date.now() };
	const server = new MockAsqieServer({ clock: () => time.now });
	await server.start();
	const runtime = new LiveRuntime();
	const store = new StateStore(path.join(dir, 'state.json'));
	const tokenStore = new TokenStore({ dir, codec: plainFileCodec() });
	const logs = [];
	const service = new AsqieService({ store, tokenStore, runtime, version: '0.2.0', clock: () => time.now, logger: (line) => logs.push(line) });
	t.after(async () => {
		service.stop();
		await server.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	await service.pair({ code: server.createPairingCode('LIVE-CODE'), serverUrl: server.baseUrl, name: 'Test PC' });
	return { dir, time, server, runtime, store, tokenStore, logs, service };
}

function deferred() {
	let resolve;
	const promise = new Promise((fulfill) => { resolve = fulfill; });
	return { promise, resolve };
}

function capture(service, {
	session = 'session-1', callId = 'call-1', tool = 'pwsh',
	args = { command: 'Get-ChildItem .\\logs', description: 'Посмотреть логи' }, cwd = '/work/demo',
} = {}) {
	service.captureToolExecution({
		name: tool, callId, arguments: args,
		agent: { id: session, session: { header: { cwd } } },
		host: { cwd },
		definition: { presentCall: () => ({ card: 'terminal', title: 'DSH card title' }) },
	});
}

function startApproval(service, local, {
	session = 'session-1', callId = 'call-1', tool = 'pwsh',
	reason = 'Auto review просит подтвердить вызов', displayReason, signal,
} = {}) {
	return service.handleApprovalRequest({
		agent: { id: session }, toolName: tool, callId, reason, displayReason, signal,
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

async function waitLiveReady(env, count = 1) {
	await waitFor(() => {
		if (env.server.liveApprovals.size !== count) return false;
		const ready = [...env.service.liveWaitings.values()]
			.filter((w) => w.remoteState === 'pending' && w.remoteKnown && w.expiresAtIso).length;
		return ready >= count;
	});
}

async function settleLive(service) {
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
	throw new Error('live drain did not settle');
}

function commandPayload(la, extra = {}) {
	return {
		live_approval_id: la.id, version: la.version, content_hash: la.content_hash,
		decision_id: randomUUID(), expires_at: la.expires_at, tool_name: la.tool_name,
		title: la.title, local_session_id: la.local_session_id, project: null,
		local_project: { project_key: la.project_key, project_title: la.project_title ?? null, project_path: la.project_path ?? null },
		...extra,
	};
}

function adoptServerCommand(env, command) {
	env.store.update((s) => {
		s.commands[command.id] = {
			id: command.id, type: command.type, payload: structuredClone(command.payload), createdAt: command.createdAt,
			receivedAtLocal: env.service.iso(), serverTimeAtReceipt: null, remoteStatus: null,
			startAckPending: false, executionStatus: 'pending', message: null, attempts: 0,
			nextAttemptAt: 0, lastError: null, done: false,
		};
	});
	env.service.kickLiveDrain();
	return command;
}

function injectCommand(env, type, payload) {
	const deviceId = [...env.server.devices.keys()][0];
	const command = env.server.createCommand(deviceId, type, payload);
	env.store.update((s) => {
		s.commands[command.id] = {
			id: command.id, type, payload: structuredClone(payload), createdAt: command.createdAt,
			receivedAtLocal: env.service.iso(), serverTimeAtReceipt: null, remoteStatus: null,
			startAckPending: false, executionStatus: 'pending', message: null, attempts: 0,
			nextAttemptAt: 0, lastError: null, done: false,
		};
	});
	env.service.kickLiveDrain();
	return command;
}

test('live: create → remote approve → allowed-once → completed; late local answer is ignored', async (t) => {
	const env = await setup(t);
	const local = deferred();
	capture(env.service);
	let nextCalled = false;
	const approval = env.service.handleApprovalRequest({
		agent: { id: 'session-1' }, toolName: 'pwsh', callId: 'call-1',
		reason: 'Auto review просит подтвердить вызов',
	}, () => { nextCalled = true; return local.promise; });
	assert.equal(nextCalled, true, 'the local DSH card chain must be called immediately');
	await waitLiveReady(env, 1);
	const id = [...env.server.liveApprovals.values()][0].id;
	const rec = env.server.getLiveApproval(id);
	assert.equal(rec.status, 'pending');
	assert.equal(rec.version, 1);
	assert.equal(rec.delivery_status, null);
	assert.equal(rec.title, 'Выполнить команду PowerShell');
	assert.match(rec.preview_markdown, /Get-ChildItem \.\\logs/);
	assert.match(rec.preview_markdown, /\/work\/demo/);
	assert.equal(rec.session_title ?? null, null);
	for (const serverOwned of ['status', 'version', 'received_at', 'decided_at', 'resolved_at', 'delivery_status', 'decision_id']) {
		assert.ok(Object.hasOwn(rec, serverOwned), `${serverOwned} is assigned by the server`);
	}
	const createRequest = env.server.requests.find((r) => r.method === 'POST' && r.path === '/device/live-approvals');
	for (const serverOwned of ['user_id', 'device_id', 'workspace_id', 'status', 'version', 'received_at', 'decided_at', 'resolved_at', 'delivery_status', 'decision_id']) {
		assert.equal(Object.hasOwn(createRequest.body, serverOwned), false, `${serverOwned} must not be sent by the plugin`);
	}
	// state.json contains only minimal pending ids; arguments and preview stay in memory.
	const stateText = fs.readFileSync(path.join(env.dir, 'state.json'), 'utf8');
	assert.equal(stateText.includes('Get-ChildItem'), false);
	assert.equal(stateText.includes('preview_markdown'), false);
	const pending = env.store.read().livePending;
	assert.equal(pending.length, 1);
	assert.deepEqual(Object.keys(pending[0]).sort(), ['call_id', 'expires_at', 'id', 'local_session_id']);
	assert.equal(stateText.includes(env.tokenStore.read()), false);

	const decided = env.server.decideLive(id, { version: rec.version, content_hash: rec.content_hash, decision: 'approve' });
	assert.equal(decided.status, 200);
	await env.service.pollInbox();
	await settleLive(env.service);
	assert.equal(await approval, 'allowed-once');
	const serverCommand = env.server.commands.get(decided.body.command_id);
	assert.equal(serverCommand.status, 'completed');
	assert.deepEqual(serverCommand.history.map((h) => h.status), ['received', 'started', 'completed']);
	const final = env.server.getLiveApproval(id);
	assert.equal(final.status, 'allowed');
	assert.equal(final.delivery_status, 'delivered');
	assert.equal(env.service.liveWaitings.size, 0);
	assert.equal(env.store.read().livePending.length, 0);

	// A late click in the still-open DSH card cannot change the outcome or re-grant.
	local.resolve('rejected');
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(env.server.getLiveApproval(id).status, 'allowed');
	assert.equal(env.server.commands.get(decided.body.command_id).status, 'completed');
	assert.equal(env.service.liveWaitings.size, 0);
	assert.equal(env.service.liveSnapshots.size, 0);
});

test('live: remote reject returns rejected and marks the decision delivered', async (t) => {
	const env = await setup(t);
	const local = deferred();
	capture(env.service);
	const approval = startApproval(env.service, local);
	await waitLiveReady(env, 1);
	const id = [...env.server.liveApprovals.values()][0].id;
	const rec = env.server.getLiveApproval(id);
	const decided = env.server.decideLive(id, { version: rec.version, content_hash: rec.content_hash, decision: 'reject' });
	assert.equal(decided.status, 200);
	await env.service.pollInbox();
	await settleLive(env.service);
	assert.equal(await approval, 'rejected');
	const final = env.server.getLiveApproval(id);
	assert.equal(final.status, 'rejected');
	assert.equal(final.delivery_status, 'delivered');
	assert.equal(env.server.commands.get(decided.body.command_id).status, 'completed');
	// A repeated tap for the same decision is idempotent and creates no second command.
	const before = [...env.server.commands.values()].filter((c) => c.type.startsWith('live_approval.')).length;
	const again = env.server.decideLive(id, { version: rec.version, content_hash: rec.content_hash, decision: 'reject' });
	assert.equal(again.status, 200);
	assert.equal(again.body.command_id, decided.body.command_id);
	assert.equal([...env.server.commands.values()].filter((c) => c.type.startsWith('live_approval.')).length, before);
	const opposite = env.server.decideLive(id, { version: rec.version, content_hash: rec.content_hash, decision: 'approve' });
	assert.equal(opposite.status, 409);
});

test('live: local DSH decision wins, cancels the remote card and a late approve command fails closed', async (t) => {
	const env = await setup(t);
	const local = deferred();
	capture(env.service);
	const approval = startApproval(env.service, local);
	await waitLiveReady(env, 1);
	const id = [...env.server.liveApprovals.values()][0].id;
	const rec = env.server.getLiveApproval(id);
	// The PWA had already decided; its command is in flight when the local card answers.
	const decided = env.server.decideLive(id, { version: rec.version, content_hash: rec.content_hash, decision: 'approve' });
	assert.equal(decided.status, 200);
	local.resolve('allowed-once');
	assert.equal(await approval, 'allowed-once');
	// The PWA decision is already approved, so cancel gets a conflict; the
	// already-created command must still be consumed without a second grant.
	adoptServerCommand(env, env.server.commands.get(decided.body.command_id));
	await settleLive(env.service);
	const command = env.server.commands.get(decided.body.command_id);
	assert.equal(command.status, 'failed');
	assert.match(command.history.at(-1).message, /не ждёт|уже не/i);
	assert.equal(env.server.getLiveApproval(id).status, 'failed');
	assert.equal(env.service.liveWaitings.size, 0);
	assert.equal(env.server.getLiveApproval(id).status === 'allowed', false);
});

test('live: local unavailable is not a refusal while the remote card is pending', async (t) => {
	const env = await setup(t);
	capture(env.service);
	let nextCalled = false;
	const approval = env.service.handleApprovalRequest({
		agent: { id: 'session-1' }, toolName: 'pwsh', callId: 'call-1', reason: 'r',
	}, async () => { nextCalled = true; return 'unavailable'; });
	await waitLiveReady(env, 1);
	assert.equal(nextCalled, true);
	assert.equal(env.service.liveWaitings.size, 1, 'must keep waiting for the phone decision');
	let settled = false;
	void approval.then(() => { settled = true; });
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(settled, false);
	const id = [...env.server.liveApprovals.values()][0].id;
	const rec = env.server.getLiveApproval(id);
	assert.equal(env.server.decideLive(id, { version: rec.version, content_hash: rec.content_hash, decision: 'approve' }).status, 200);
	await env.service.pollInbox();
	await settleLive(env.service);
	assert.equal(await approval, 'allowed-once');
	assert.equal(env.server.getLiveApproval(id).status, 'allowed');
});

test('live: local rejected is a real human decision and cancels a pending remote request', async (t) => {
	const env = await setup(t);
	const local = deferred();
	capture(env.service);
	const approval = startApproval(env.service, local);
	await waitLiveReady(env, 1);
	const id = [...env.server.liveApprovals.values()][0].id;
	const rec = env.server.getLiveApproval(id);
	local.resolve('rejected');
	assert.equal(await approval, 'rejected');
	await waitFor(() => env.server.getLiveApproval(id).status === 'cancelled');
	assert.equal(env.server.getLiveApproval(id).status, 'cancelled');
	const late = env.server.decideLive(id, { version: rec.version, content_hash: rec.content_hash, decision: 'reject' });
	assert.equal(late.status, 409);
	assert.equal(env.server.commands.size, 0);
});

test('live: expiry settles cancelled without a grant and a late approve command is acknowledged failed', async (t) => {
	const env = await setup(t);
	const local = deferred();
	capture(env.service);
	const approval = startApproval(env.service, local);
	await waitLiveReady(env, 1);
	const id = [...env.server.liveApprovals.values()][0].id;
	const rec = env.server.getLiveApproval(id);
	env.time.now = Date.parse(rec.expires_at) + 1000;
	env.service._expireLiveWaitings();
	assert.equal(await approval, 'cancelled');
	await waitFor(() => env.server.getLiveApproval(id).status === 'expired');
	assert.equal(env.server.getLiveApproval(id).status, 'expired');
	const command = injectCommand(env, 'live_approval.approve', commandPayload(rec));
	await settleLive(env.service);
	assert.equal(env.server.commands.get(command.id).status, 'failed');
	assert.match(env.server.commands.get(command.id).history.at(-1).message, /истёк|не ждёт/i);
	assert.equal(env.server.getLiveApproval(id).status, 'expired');
	assert.notEqual(env.server.getLiveApproval(id).status, 'allowed');
	// The still-open local card cannot revive an expired remote request either.
	local.resolve('allowed-once');
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(env.server.getLiveApproval(id).status, 'expired');
	assert.equal(env.service.liveWaitings.size, 0);
});

test('live: mismatched version/hash/expiry/tool/session/title or a foreign id never grants', async (t) => {
	const env = await setup(t);
	const local = deferred();
	capture(env.service);
	const approval = startApproval(env.service, local);
	await waitLiveReady(env, 1);
	const id = [...env.server.liveApprovals.values()][0].id;
	const rec = env.server.getLiveApproval(id);
	const badPayloads = [
		commandPayload(rec, { content_hash: 'sha256:' + 'f'.repeat(64) }),
		commandPayload(rec, { version: 2 }),
		commandPayload(rec, { expires_at: new Date(Date.parse(rec.expires_at) + 5000).toISOString() }),
		commandPayload(rec, { expires_at: 'not-a-date' }),
		commandPayload(rec, { tool_name: 'bash' }),
		commandPayload(rec, { local_session_id: 'other-session' }),
		commandPayload(rec, { title: 'Другое название' }),
		commandPayload(rec, { live_approval_id: randomUUID() }),
	];
	for (const [index, payload] of badPayloads.entries()) {
		const command = injectCommand(env, 'live_approval.approve', payload);
		await settleLive(env.service);
		const stored = env.server.commands.get(command.id);
		assert.equal(stored.status, 'failed', `bad payload #${index} (${Object.keys(payload).join(',')}) command ${command.id} must be failed, was ${stored.status}`);
		assert.match(stored.history.at(-1).message, /не совпадает|не ждёт|не найдено|некоррект|истёк/i);
	}
	let resolved = false;
	void approval.then(() => { resolved = true; });
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(resolved, false, 'invalid commands must not resolve the waiting with a grant');
	assert.notEqual(env.server.getLiveApproval(id).status, 'allowed');
	local.resolve('rejected');
	assert.equal(await approval, 'rejected');
});

test('live: two waitings are independent (one approved, one rejected)', async (t) => {
	const env = await setup(t);
	const localA = deferred();
	const localB = deferred();
	capture(env.service, { session: 'session-1', callId: 'call-a', args: { command: 'Get-ChildItem', description: 'a' } });
	const approvalA = startApproval(env.service, localA, { session: 'session-1', callId: 'call-a' });
	capture(env.service, { session: 'session-2', callId: 'call-b', tool: 'bash', args: { command: 'ls -la', description: 'b' } });
	const approvalB = startApproval(env.service, localB, { session: 'session-2', callId: 'call-b', tool: 'bash' });
	await waitLiveReady(env, 2);
	const records = [...env.server.liveApprovals.values()].map((r) => r.current);
	const recA = records.find((r) => r.local_session_id === 'session-1');
	const recB = records.find((r) => r.local_session_id === 'session-2');
	assert.ok(recA && recB);
	assert.notEqual(recA.id, recB.id);
	assert.equal(recA.tool_name, 'pwsh');
	assert.equal(recB.tool_name, 'bash');
	const decideA = env.server.decideLive(recA.id, { version: recA.version, content_hash: recA.content_hash, decision: 'approve' });
	const decideB = env.server.decideLive(recB.id, { version: recB.version, content_hash: recB.content_hash, decision: 'reject' });
	assert.equal(decideA.status, 200);
	assert.equal(decideB.status, 200);
	await env.service.pollInbox();
	await settleLive(env.service);
	assert.equal(await approvalA, 'allowed-once');
	assert.equal(await approvalB, 'rejected');
	assert.equal(env.server.getLiveApproval(recA.id).status, 'allowed');
	assert.equal(env.server.getLiveApproval(recB.id).status, 'rejected');
	assert.equal(env.server.getLiveApproval(recB.id).delivery_status, 'delivered');
	assert.equal(env.server.commands.get(decideA.body.command_id).status, 'completed');
	assert.equal(env.server.commands.get(decideB.body.command_id).status, 'completed');
	localA.resolve('rejected');
	localB.resolve('allowed-once');
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(env.server.getLiveApproval(recA.id).status, 'allowed');
	assert.equal(env.server.getLiveApproval(recB.id).status, 'rejected');
});

test('live: a live approval command runs while a long proposal delivery occupies the normal drain', async (t) => {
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
	capture(env.service, { session: 'session-1', callId: 'call-1', args: { command: 'whoami', description: 'who' } });
	const approval = startApproval(env.service, local);
	await waitLiveReady(env, 1);
	const rec = [...env.server.liveApprovals.values()][0].current;
	const decided = env.server.decideLive(rec.id, { version: rec.version, content_hash: rec.content_hash, decision: 'approve' });
	assert.equal(decided.status, 200);

	await env.service.pollInbox();
	await deliveryStarted.promise;
	assert.ok(env.service.drainInFlight, 'the normal sequential drain must still be busy');
	assert.equal(env.runtime.deliveries.length, 1);
	// The live command must not wait for the 20-minute chat delivery behind it.
	const outcome = await Promise.race([
		approval,
		new Promise((resolve) => setTimeout(() => resolve('timeout'), 1500)),
	]);
	assert.equal(outcome, 'allowed-once');
	await settleLive(env.service);
	assert.equal(env.server.getLiveApproval(rec.id).status, 'allowed');
	assert.equal(env.server.commands.get(decided.body.command_id).status, 'completed');
	assert.notEqual(env.server.commands.get(proposalCommand.id).status, 'completed');
	gate.resolve();
	await env.service.drainInFlight;
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(env.server.commands.get(proposalCommand.id).status, 'completed');
});

test('live: disabled, paused, unpaired or inactive degrades to next() without creating remote requests', async (t) => {
	const env = await setup(t);
	const before = () => env.server.requests.filter((r) => r.method === 'POST' && r.path === '/device/live-approvals').length;
	assert.equal(before(), 0);
	// Disabled.
	await env.service.updateConfig({ liveApprovals: false, liveApprovalTtlMinutes: 5 });
	assert.equal(env.service.summary().config.liveApprovals, false);
	assert.equal(env.service.summary().liveApprovals.enabled, false);
	capture(env.service, { callId: 'off-1' });
	let result = await env.service.handleApprovalRequest({ agent: { id: 'session-1' }, toolName: 'pwsh', callId: 'off-1', reason: 'r' }, async () => 'allowed-once');
	assert.equal(result, 'allowed-once');
	assert.equal(before(), 0);
	// Re-enabled; the TTL setting clamps to 1..60.
	await env.service.updateConfig({ liveApprovals: true, liveApprovalTtlMinutes: 0 });
	assert.equal(env.service.summary().config.liveApprovalTtlMinutes, 1);
	await env.service.updateConfig({ liveApprovalTtlMinutes: 999 });
	assert.equal(env.service.summary().config.liveApprovalTtlMinutes, 60);
	await env.service.updateConfig({ liveApprovalTtlMinutes: 15 });
	// Paused: local only.
	await env.service.updateConfig({ paused: true });
	capture(env.service, { callId: 'paused-1' });
	result = await env.service.handleApprovalRequest({ agent: { id: 'session-1' }, toolName: 'pwsh', callId: 'paused-1', reason: 'r' }, async () => 'rejected');
	assert.equal(result, 'rejected');
	assert.equal(before(), 0);
	await env.service.updateConfig({ paused: false });
	// Inactive access: local only, even if a snapshot exists.
	capture(env.service, { callId: 'inactive-1' });
	env.server.setAccess(false);
	await env.service.refreshMe();
	result = await env.service.handleApprovalRequest({ agent: { id: 'session-1' }, toolName: 'pwsh', callId: 'inactive-1', reason: 'r' }, async () => 'unavailable');
	assert.equal(result, 'unavailable');
	assert.equal(before(), 0);
	env.server.setAccess(true);
	await env.service.refreshMe();
	// Unpaired: local only.
	await env.service.disconnect();
	capture(env.service, { callId: 'unpaired-1' });
	result = await env.service.handleApprovalRequest({ agent: { id: 'session-1' }, toolName: 'pwsh', callId: 'unpaired-1', reason: 'r' }, async () => 'rejected');
	assert.equal(result, 'rejected');
	assert.equal(before(), 0);
});

test('live: a 404/405 server degrades to the local card and remembers the unsupported endpoint', async (t) => {
	const env = await setup(t);
	const originalApi = env.service.api.bind(env.service);
	let createAttempts = 0;
	env.service.api = () => {
		const client = originalApi();
		return new Proxy(client, {
			get(target, prop) {
				if (prop === 'createLiveApproval') {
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
	const local = deferred();
	capture(env.service, { callId: 'unsupported-1' });
	const approval = startApproval(env.service, local, { callId: 'unsupported-1' });
	await waitFor(() => createAttempts === 1);
	assert.equal(env.service.summary().liveApprovals.serverUnsupported, true);
	local.resolve('allowed-once');
	assert.equal(await approval, 'allowed-once');
	assert.equal(createAttempts, 1);
	// A later request while the cooldown is active goes straight to next().
	capture(env.service, { callId: 'unsupported-2' });
	const result = await env.service.handleApprovalRequest({ agent: { id: 'session-1' }, toolName: 'pwsh', callId: 'unsupported-2', reason: 'r' }, async () => 'unavailable');
	assert.equal(result, 'unavailable');
	assert.equal(createAttempts, 1);
	assert.equal(env.server.liveApprovals.size, 0);
});

test('live: a failed create does not delay or break the local card and is not queued in the outbox', async (t) => {
	const env = await setup(t);
	const originalApi = env.service.api.bind(env.service);
	let createAttempts = 0;
	env.service.api = () => {
		const client = originalApi();
		return new Proxy(client, {
			get(target, prop) {
				if (prop === 'createLiveApproval') {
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
	capture(env.service, { callId: 'network-1' });
	const approval = env.service.handleApprovalRequest({ agent: { id: 'session-1' }, toolName: 'pwsh', callId: 'network-1', reason: 'r' }, async () => 'unavailable');
	assert.equal(await approval, 'unavailable');
	assert.equal(createAttempts, 1, 'creation is ephemeral, never retried forever or queued');
	assert.equal(env.store.read().outbox.length, 0);
	assert.equal(env.store.read().livePending.length, 0);
	assert.equal(env.service.liveWaitings.size, 0);
});

test('live: aborting the request settles cancelled, cancels the remote record and ignores a late approve', async (t) => {
	const env = await setup(t);
	const controller = new AbortController();
	const local = deferred();
	capture(env.service, { callId: 'abort-1' });
	const approval = startApproval(env.service, local, { callId: 'abort-1', signal: controller.signal });
	await waitLiveReady(env, 1);
	const id = [...env.server.liveApprovals.values()][0].id;
	const rec = env.server.getLiveApproval(id);
	controller.abort();
	assert.equal(await approval, 'cancelled');
	await waitFor(() => env.server.getLiveApproval(id).status === 'cancelled');
	assert.equal(env.server.getLiveApproval(id).status, 'cancelled');
	assert.equal(env.service.liveWaitings.size, 0);
	assert.equal(env.server.decideLive(id, { version: rec.version, content_hash: rec.content_hash, decision: 'approve' }).status, 409);
	local.resolve('allowed-once');
	await new Promise((resolve) => setImmediate(resolve));
	assert.notEqual(env.server.getLiveApproval(id).status, 'allowed');
	// An already aborted signal must not even create a remote record.
	capture(env.service, { callId: 'abort-2' });
	const aborted = new AbortController();
	aborted.abort();
	const result = await env.service.handleApprovalRequest({ agent: { id: 'session-1' }, toolName: 'pwsh', callId: 'abort-2', signal: aborted.signal, reason: 'r' }, async () => 'unavailable');
	assert.equal(result, 'unavailable');
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(env.server.liveApprovals.size, 1);
});

test('live: lost started/completed acks are retried idempotently; the grant is not returned before confirmation', async (t) => {
	const env = await setup(t);
	const local = deferred();
	capture(env.service);
	const approval = startApproval(env.service, local);
	await waitLiveReady(env, 1);
	const id = [...env.server.liveApprovals.values()][0].id;
	const rec = env.server.getLiveApproval(id);
	const decided = env.server.decideLive(id, { version: rec.version, content_hash: rec.content_hash, decision: 'approve' });
	assert.equal(decided.status, 200);
	const originalApi = env.service.api.bind(env.service);
	let droppedStarted = false;
	let droppedCompleted = false;
	env.service.api = () => {
		const client = originalApi();
		const originalAck = client.ack.bind(client);
		return new Proxy(client, {
			get(target, prop) {
				if (prop === 'ack') {
					return async (commandId, payload) => {
						const result = await originalAck(commandId, payload);
						if (!droppedStarted && payload?.status === 'started') {
							droppedStarted = true;
							throw new AsqieApiError({ status: 0, code: 'network_error', message: 'simulated lost started' });
						}
						if (!droppedCompleted && payload?.status === 'completed') {
							droppedCompleted = true;
							throw new AsqieApiError({ status: 0, code: 'network_error', message: 'simulated lost completed' });
						}
						return result;
					};
				}
				const value = target[prop];
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});
	};
	await env.service.pollInbox();
	await settleLive(env.service);
	assert.equal(droppedStarted, true);
	assert.equal(env.server.commands.get(decided.body.command_id).status, 'started');
	const stored = env.store.read().commands[decided.body.command_id];
	assert.equal(stored.remoteStatus, 'received');
	assert.equal(stored.startAckPending, true);
	let settled = false;
	void approval.then(() => { settled = true; });
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(settled, false, 'a lost started response must not grant early');
	env.store.update((s) => { s.commands[decided.body.command_id].nextAttemptAt = 0; });
	env.service.kickLiveDrain();
	await settleLive(env.service);
	assert.equal(await approval, 'allowed-once');
	assert.equal(droppedCompleted, true);
	assert.equal(env.server.getLiveApproval(id).status, 'allowed');
	assert.equal(env.server.commands.get(decided.body.command_id).status, 'completed');
	const retryStored = env.store.read().commands[decided.body.command_id];
	assert.equal(retryStored.done, false);
	env.store.update((s) => { s.commands[decided.body.command_id].nextAttemptAt = 0; });
	env.service.kickLiveDrain();
	await settleLive(env.service);
	assert.equal(env.store.read().commands[decided.body.command_id].done, true);
	assert.equal(env.server.getLiveApproval(id).status, 'allowed');
	assert.equal(env.server.commands.get(decided.body.command_id).history.filter((h) => h.status === 'completed').length, 1);
});

test('live: graceful stop cancels a pending record and fails the local wait closed', async (t) => {
	const env = await setup(t);
	const local = deferred();
	capture(env.service);
	const approval = startApproval(env.service, local);
	await waitLiveReady(env, 1);
	const id = [...env.server.liveApprovals.values()][0].id;
	env.service.stop();
	assert.equal(await approval, 'cancelled');
	await waitFor(() => env.server.getLiveApproval(id).status === 'cancelled');
	assert.equal(env.server.getLiveApproval(id).status, 'cancelled');
	local.resolve('allowed-once');
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(env.server.getLiveApproval(id).status, 'cancelled');
});

test('live: a new process cancels stale pending records on start and late commands fail', async (t) => {
	const env = await setup(t);
	const local = deferred();
	capture(env.service);
	const approval = startApproval(env.service, local);
	await waitLiveReady(env, 1);
	const id = [...env.server.liveApprovals.values()][0].id;
	const rec = env.server.getLiveApproval(id);
	// Simulate an unclean crash: a second service is built over the same state;
	// the first process never got to stop() or cancel.
	const store2 = new StateStore(path.join(env.dir, 'state.json'));
	const tokenStore2 = new TokenStore({ dir: env.dir, codec: plainFileCodec() });
	const runtime2 = new LiveRuntime();
	const logs2 = [];
	const service2 = new AsqieService({ store: store2, tokenStore: tokenStore2, runtime: runtime2, version: '0.2.0', clock: () => env.time.now, logger: (l) => logs2.push(l) });
	t.after(() => service2.stop());
	service2.start();
	await waitFor(() => env.server.getLiveApproval(id).status === 'cancelled');
	await waitFor(() => !service2.liveCleanupInFlight);
	service2.stop();
	assert.equal(store2.read().livePending.length, 0);
	// A late approve command for the old id is delivered to the new process.
	const command = env.server.createCommand([...env.server.devices.keys()][0], 'live_approval.approve', commandPayload(rec));
	store2.update((s) => {
		s.commands[command.id] = {
			id: command.id, type: 'live_approval.approve', payload: structuredClone(command.payload), createdAt: command.createdAt,
			receivedAtLocal: service2.iso(), serverTimeAtReceipt: null, remoteStatus: null, startAckPending: false,
			executionStatus: 'pending', message: null, attempts: 0, nextAttemptAt: 0, lastError: null, done: false,
		};
	});
	service2.kickLiveDrain();
	await settleLive(service2);
	assert.equal(env.server.commands.get(command.id).status, 'failed');
	assert.equal(env.server.getLiveApproval(id).status, 'cancelled');
	assert.equal(runtime2.deliveries.length, 0);
	// The old in-memory waiter must not be revived by the command either.
	local.resolve('rejected');
	assert.equal(await approval, 'rejected');
	assert.notEqual(env.server.getLiveApproval(id).status, 'allowed');
});

test('live: secrets never reach the mock API, state.json or the plugin log', async (t) => {
	const env = await setup(t);
	const local = deferred();
	const secret = 'sk-supersecretvalue0123456789abcdef';
	capture(env.service, { callId: 'secret-1', args: { command: `pwsh -c "Write-Output ${secret}; $env:API_KEY='querysecret123'"`, description: 'test' } });
	const approval = startApproval(env.service, local, { callId: 'secret-1' });
	await waitLiveReady(env, 1);
	const rec = [...env.server.liveApprovals.values()][0].current;
	assert.equal(rec.preview_markdown.includes(secret), false);
	assert.equal(rec.preview_markdown.includes('querysecret123'), false);
	assert.match(rec.preview_markdown, /\[скрыто\]/);
	const createRequest = env.server.requests.find((r) => r.method === 'POST' && r.path === '/device/live-approvals');
	assert.equal(JSON.stringify(createRequest.body).includes(secret), false);
	assert.equal(JSON.stringify(createRequest.body).includes('querysecret123'), false);
	const stateText = fs.readFileSync(path.join(env.dir, 'state.json'), 'utf8');
	assert.equal(stateText.includes(secret), false);
	assert.equal(stateText.includes('querysecret123'), false);
	assert.equal(stateText.includes('preview_markdown'), false);
	// The original call arguments are untouched (the real tool still gets the secret).
	// Only ids/statuses appear in the log, never the payload.
	env.server.decideLive(rec.id, { version: rec.version, content_hash: rec.content_hash, decision: 'approve' });
	await env.service.pollInbox();
	await settleLive(env.service);
	assert.equal(await approval, 'allowed-once');
	const allLogs = env.logs.join('\n');
	assert.equal(allLogs.includes(secret), false);
	assert.equal(allLogs.includes('querysecret123'), false);
	assert.equal(allLogs.includes('pwsh -c'), false);
});

test('live: tool snapshots are bounded by count and age and are removed after the call', async (t) => {
	const env = await setup(t);
	for (let i = 0; i < 200; i += 1) {
		env.service.captureToolExecution({
			name: 'pwsh', callId: `snap-${i}`, arguments: { command: `echo ${i}`, description: 'd' },
			agent: { id: 'session-1', session: { header: { cwd: '/work/demo' } } }, host: { cwd: '/work/demo' },
		});
	}
	assert.equal(env.service.liveSnapshots.size, 128);
	assert.equal(env.service.liveSnapshots.has('session-1\u0000snap-0'), false);
	assert.equal(env.service.liveSnapshots.has('session-1\u0000snap-199'), true);
	env.service.forgetToolExecution({ agent: { id: 'session-1' }, callId: 'snap-199' });
	assert.equal(env.service.liveSnapshots.has('session-1\u0000snap-199'), false);
	env.time.now += 6 * 60_000;
	env.service.captureToolExecution({
		name: 'pwsh', callId: 'fresh', arguments: { command: 'echo fresh', description: 'd' },
		agent: { id: 'session-1', session: { header: { cwd: '/work/demo' } } }, host: { cwd: '/work/demo' },
	});
	assert.equal(env.service.liveSnapshots.size, 1);
	assert.equal(env.service.liveSnapshots.has('session-1\u0000fresh'), true);
});

test('live: a remote decision aborts the local approval-card signal but not the tool signal', async (t) => {
	const env = await setup(t);
	const local = deferred();
	capture(env.service);
	const outer = new AbortController();
	let localSignal = null;
	const request = {
		agent: { id: 'session-1' }, toolName: 'pwsh', callId: 'call-1',
		reason: 'Auto review просит подтвердить вызов', signal: outer.signal,
	};
	const approval = env.service.handleApprovalRequest(request, () => {
		localSignal = request.signal;
		return local.promise;
	});
	await waitLiveReady(env, 1);
	assert.ok(localSignal, 'the local approval card receives a signal');
	assert.notEqual(localSignal, outer.signal, 'the local card gets a derived signal');
	assert.equal(localSignal.aborted, false);
	const id = [...env.server.liveApprovals.values()][0].id;
	const rec = env.server.getLiveApproval(id);
	const decided = env.server.decideLive(id, { version: rec.version, content_hash: rec.content_hash, decision: 'approve' });
	assert.equal(decided.status, 200);
	await env.service.pollInbox();
	await settleLive(env.service);
	assert.equal(await approval, 'allowed-once');
	assert.equal(localSignal.aborted, true, 'the stale local approval card is aborted');
	assert.equal(outer.signal.aborted, false, 'the real tool signal stays alive');
});
