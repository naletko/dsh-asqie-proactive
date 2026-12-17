import test from 'node:test';
import assert from 'node:assert/strict';
import { attachApprovalEvents } from '../lib/approval-events.js';

class FakeEvents {
	constructor() {
		this.hooks = new Map();
		this.registrations = [];
	}
	on(name, listener, options) {
		const entry = { listener, options, removed: false };
		this.registrations.push({ name, entry });
		const list = this.hooks.get(name) ?? [];
		if (options?.prepend) list.unshift(entry);
		else list.push(entry);
		this.hooks.set(name, list);
		return () => {
			if (entry.removed) return false;
			entry.removed = true;
			const current = this.hooks.get(name) ?? [];
			const index = current.indexOf(entry);
			if (index >= 0) current.splice(index, 1);
			return true;
		};
	}
	waterfall(name, ...args) {
		const list = [...(this.hooks.get(name) ?? [])].filter((entry) => !entry.removed);
		const inner = args.pop();
		let index = 0;
		const step = () => {
			const entry = list[index++];
			if (!entry) return inner();
			return entry.listener(...args, step);
		};
		return step();
	}
	async emit(name, ...args) {
		for (const entry of [...(this.hooks.get(name) ?? [])]) {
			if (!entry.removed) await entry.listener(...args);
		}
	}
}

test('approval events are registered with prepend and never change a tools/pre-execute decision', async () => {
	const bus = new FakeEvents();
	const ctx = { on: (name, listener, options) => bus.on(name, listener, options) };
	const calls = [];
	const service = {
		captureToolExecution(exec, cwd) { calls.push(['capture', exec.name, exec.callId, cwd]); },
		forgetToolExecution(exec) { calls.push(['forget', exec.name, exec.callId]); },
		handleApprovalRequest(req, next) { calls.push(['approval', req.toolName]); return next(); },
		handleUserQuestionRequest() { return Promise.reject(new Error('not used')); },
	};
	const dispose = attachApprovalEvents(ctx, service, { resolveCwd: (exec) => exec.host?.cwd ?? '' });
	assert.equal(bus.registrations.find((r) => r.name === 'approval/request').entry.options.prepend, true);
	assert.equal(bus.registrations.find((r) => r.name === 'tools/pre-execute').entry.options.prepend, true);
	assert.equal(bus.registrations.find((r) => r.name === 'tools/result').entry.options.prepend, undefined);

	const decision = { kind: 'ask', reason: 'needs approval' };
	const exec = { name: 'pwsh', callId: 'call-1', arguments: { command: 'x' }, host: { cwd: '/work' } };
	const returned = await bus.waterfall('tools/pre-execute', exec, async () => decision);
	assert.equal(returned, decision, 'the snapshot listener must return next() unchanged');
	assert.deepEqual(calls[0], ['capture', 'pwsh', 'call-1', '/work']);

	await bus.emit('tools/result', exec, { isError: false });
	assert.deepEqual(calls[1], ['forget', 'pwsh', 'call-1']);

	dispose();
	assert.equal(bus.registrations.every((r) => r.entry.removed), true);
	// With no listeners left the old decision path is intact.
	const after = await bus.waterfall('tools/pre-execute', exec, async () => 'original');
	assert.equal(after, 'original');
});

test('the prepended approval listener runs before a browser-style local answerer and still calls next()', async () => {
	const bus = new FakeEvents();
	const ctx = { on: (name, listener, options) => bus.on(name, listener, options) };
	const order = [];
	// The stock browser answerer is registered first and waits for a local click.
	bus.on('approval/request', async (req, next) => {
		order.push('local-answerer');
		return 'allowed-once';
	});
	const service = {
		captureToolExecution() {},
		forgetToolExecution() {},
		handleApprovalRequest(req, next) { order.push('plugin'); return next(); },
		handleUserQuestionRequest() { return Promise.reject(new Error('not used')); },
	};
	attachApprovalEvents(ctx, service);
	const outcome = await bus.waterfall('approval/request', {
		agent: { id: 'session-1' }, toolName: 'pwsh', callId: 'call-1',
	}, async () => { order.push('platform-fallback'); return 'unavailable'; });
	assert.deepEqual(order, ['plugin', 'local-answerer']);
	assert.equal(outcome, 'allowed-once');
	// Without a snapshot the service's own pass-through also preserves the local outcome.
	const service2 = {
		captureToolExecution() {}, forgetToolExecution() {},
		handleApprovalRequest: AsqieServiceHandle,
		handleUserQuestionRequest: AsqieServiceHandle,
	};
	async function AsqieServiceHandle(req, next) { order.push('plugin2'); return next(); }
	const order2 = [];
	const bus2 = new FakeEvents();
	bus2.on('approval/request', async () => { order2.push('local'); return 'rejected'; });
	const ctx2 = { on: (name, listener, options) => bus2.on(name, listener, options) };
	attachApprovalEvents(ctx2, service2);
	const outcome2 = await bus2.waterfall('approval/request', { agent: { id: 's' }, toolName: 't' }, async () => 'unavailable');
	assert.equal(outcome2, 'rejected');
});

test('attachApprovalEvents tolerates an older context without event listeners', () => {
	const dispose = attachApprovalEvents({}, {});
	assert.equal(typeof dispose, 'function');
	dispose();
});


test('user-questions/request is prepended before the browser answerer and still calls next()', async () => {
	const bus = new FakeEvents();
	const ctx = { on: (name, listener, options) => bus.on(name, listener, options) };
	const order = [];
	bus.on('user-questions/request', async () => {
		order.push('local-answerer');
		return { answers: [{ id: 'q1', selected: ['Да'] }] };
	});
	const service = {
		captureToolExecution() {}, forgetToolExecution() {},
		handleUserQuestionRequest(request, next) { order.push('plugin'); return next(); },
	};
	const dispose = attachApprovalEvents(ctx, service);
	const registration = bus.registrations.find((r) => r.name === 'user-questions/request' && r.entry.options?.prepend);
	assert.equal(registration.entry.options.prepend, true);
	assert.equal(registration.entry.options.global, true);
	const questions = [{ id: 'q1', question: 'Продолжить?', options: [{ label: 'Да' }, { label: 'Нет' }] }];
	const outcome = await bus.waterfall('user-questions/request', {
		questions, agent: { id: 'session-1' },
	}, async () => { order.push('platform-fallback'); return { answers: [] }; });
	assert.deepEqual(order, ['plugin', 'local-answerer']);
	assert.deepEqual(outcome, { answers: [{ id: 'q1', selected: ['Да'] }] });
	dispose();
	assert.equal(bus.hooks.get('user-questions/request')?.length ?? 0, 1, 'only the local answerer remains');
});
