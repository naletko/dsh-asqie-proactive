import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MockAsqieServer } from './mock-server.mjs';
import { StateStore } from '../lib/store.js';
import { TokenStore } from '../lib/token-store.js';
import { AsqieService } from '../lib/service.js';
import { buildProposal } from '../lib/payloads.js';
import { projectDescriptor } from '../lib/projects.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const CWD_A = 'C:\\Projects\\alpha';
const CWD_B = 'C:\\Projects\\beta';
const T0 = Date.parse('2026-12-22T13:00:00+03:00'); // Tuesday, off-peak in Minsk

function fakeClock(start) {
	let value = start;
	const clock = () => value;
	clock.set = (next) => { value = next; };
	clock.advance = (ms) => { value += ms; };
	return clock;
}

class SchedulerRuntime {
	constructor() {
		this.sessions = [];
		this.surfaces = {};
		this.titles = {};
		this.llmCalls = [];
		this.llmHandler = null;
		this.sessionStates = {};
		this.sessionEventHandler = null;
	}
	async listSessions() { return this.sessions; }
	async readSurface(sessionId) { return this.surfaces[sessionId] ?? { events: [] }; }
	async readTitle(sessionId) { return this.titles[sessionId] ?? null; }
	async sessionState(sessionId) { return this.sessionStates[sessionId] ?? { running: false, queue: 0, pendingInput: [] }; }
	subscribeSessionEvents(handler) {
		this.sessionEventHandler = handler;
		return () => { this.sessionEventHandler = null; };
	}
	emit(sessionId, event, session) {
		if (this.sessionEventHandler) this.sessionEventHandler(sessionId, event, session);
	}
	async askLlmDetail({ system, user, maxTokens }) {
		this.llmCalls.push({ system, user, maxTokens });
		const value = await this.llmHandler({ system, user, maxTokens });
		if (value && typeof value === 'object' && typeof value.text === 'string') return { text: value.text, finishKind: value.finishKind ?? 'stop' };
		return { text: String(value), finishKind: 'stop' };
	}
	async askLlm(args) { return (await this.askLlmDetail(args)).text; }
	async deliverCommand() { return { ok: true }; }
}

async function setup(t, start = T0) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asqie-scheduler-'));
	const server = new MockAsqieServer();
	await server.start();
	const runtime = new SchedulerRuntime();
	const store = new StateStore(path.join(dir, 'state.json'));
	const tokenStore = new TokenStore({ dir });
	const clock = fakeClock(start);
	const logs = [];
	const service = new AsqieService({ store, tokenStore, runtime, version: '0.5.0-test', clock, logger: (line) => logs.push(line) });
	const code = server.createPairingCode('ABCD-EFGH');
	await service.pair({ code, serverUrl: server.baseUrl, name: 'Scheduler Test PC' });
	const env = { dir, server, runtime, store, tokenStore, clock, service, logs };
	env.appendTurn = (sessionId, at, label = 'работа') => appendTurn(env, sessionId, at, label);
	env.finishWork = (sessionId, cwd, at) => {
		env.clock.set(at);
		service._onSessionActivity(sessionId, { type: 'turn/end', data: {} }, { id: sessionId, header: { cwd } });
	};
	t.after(async () => {
		service.stop();
		await server.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	return env;
}

function addSession(env, sessionId, { cwd = CWD_A, updatedAt = env.clock(), running = false, title = 'Рабочий чат' } = {}) {
	env.runtime.sessions.push({
		sessionId, updatedAt, running, blank: false, cwd,
		projections: { values: { title } },
	});
	return env.runtime.sessions[env.runtime.sessions.length - 1];
}

function appendTurn(env, sessionId, at, label = 'работа') {
	const events = (env.runtime.surfaces[sessionId] ??= { events: [] }).events;
	const seq = events.reduce((max, event) => Math.max(max, Number(event.seq) || 0), 0) + 1;
	events.push(
		{ type: 'user/message', seq, time: at, data: { source: { kind: 'user' }, content: [{ type: 'text', text: `Пользователь: ${label} ${seq}` }] } },
		{ type: 'assistant/message', seq: seq + 1, time: at + 1000, data: { turn: seq, step: 1, message: { content: [{ type: 'text', text: `Ассистент: ${label} выполнена ${seq}` }] } } },
	);
}

/**
 * Scripted local model: archivist -> idea generator -> strict reviewer.
 * Counters let a test assert exactly which stages were called.
 */
function installModels(env, { review = () => ({ keep: true, reason: 'Конкретная новая идея' }) } = {}) {
	const counts = { debrief: 0, idea: 0, review: 0 };
	env.counts = counts;
	env.reviewPrompts = [];
	env.runtime.llmHandler = async ({ system, user }) => {
		if (system.includes('архивариус')) {
			counts.debrief += 1;
			const n = counts.debrief;
			return JSON.stringify({
				entries: [{ session: 'S1', kind: 'result', title: `Итог работы ${n}`, summary: `Работа завершена, этап ${n}.`, tags: ['test'] }],
				memory: {
					done: [`Завершён этап ${n}`],
					in_progress: [], planned: [], declined: [],
					observed: [`Осталась конкретная возможность ${n}`],
				},
			});
		}
		if (system.includes('генератор редких')) {
			counts.idea += 1;
			const n = counts.idea;
			return JSON.stringify({ candidate: {
				title: `Полезная идея ${n}`, summary: `Конкретный шаг номер ${n} по итогам работы.`,
				why_now: `Этап ${n} только что завершён.`, suggested_action: `Сделать конкретный шаг ${n}.`,
				evidence: `В памяти записан завершённый этап ${n}.`,
			} });
		}
		if (system.includes('независимый проверяющий')) {
			counts.review += 1;
			env.reviewPrompts.push({ system, user });
			const verdict = typeof review === 'function' ? await review(counts.review, user) : review;
			return JSON.stringify(verdict);
		}
		throw new Error('Unexpected model prompt');
	};
	return counts;
}

function projectState(env) {
	const projects = Object.values(env.store.read().projectAnalysis || {});
	assert.equal(projects.length, 1);
	return projects[0];
}

test('quiet project: no calls during a 3-hour run; one debrief and one reviewed idea exactly 2h after the finish event', async (t) => {
	const env = await setup(t, T0);
	const counts = installModels(env);
	const row = addSession(env, 's1', { updatedAt: T0, running: true });
	env.appendTurn('s1', T0, 'сборка');

	let result = await env.service.analyze({ manual: false });
	assert.equal(result.ok, true);
	assert.equal(result.sessions, 0);
	assert.equal(env.runtime.llmCalls.length, 0);

	// Simulate a long continuous run. row.updatedAt stays at the original prompt
	// time (DSH's updatedAt is max(createdAt, lastPromptAt)); only running/events
	// reveal the real tail of work.
	for (let elapsed = 10; elapsed <= 180; elapsed += 10) {
		env.clock.set(T0 + elapsed * MIN);
		row.running = true;
		row.updatedAt = T0; // deliberately stale
		env.runtime.sessionStates.s1 = { running: true, queue: 0, pendingInput: [] };
		result = await env.service.analyze({ manual: false });
		assert.equal(result.sessions, 0);
		assert.equal(env.runtime.llmCalls.length, 0, `background analysis fired while still working at +${elapsed} min`);
	}

	// Work ends at 16:00. A stale row.updatedAt alone would wrongly allow a
	// summary at 15:00; the live turn/end timestamp moves the quiet boundary.
	const finishAt = T0 + 180 * MIN;
	row.running = false;
	env.runtime.sessionStates.s1 = { running: false, queue: 0, pendingInput: [] };
	env.finishWork('s1', CWD_A, finishAt);

	env.clock.set(finishAt + 119 * MIN);
	result = await env.service.analyze({ manual: false });
	assert.equal(result.sessions, 0);
	assert.equal(env.runtime.llmCalls.length, 0, 'one minute before the quiet boundary is still too early');

	env.clock.set(finishAt + 120 * MIN);
	result = await env.service.analyze({ manual: false });
	assert.equal(result.ok, true);
	assert.equal(result.sessions, 1);
	assert.equal(result.entries, 1);
	assert.equal(result.proposals, 1);
	assert.deepEqual(counts, { debrief: 1, idea: 1, review: 1 });
	assert.equal(env.runtime.llmCalls[0].system.includes('ИДЕИ НЕ ПРЕДЛАГАЙ'), true);
	assert.equal(env.server.entries.size, 1);
	assert.equal(env.server.proposals.size, 1);
	assert.equal(env.server.entries.values().next().value.project_key, projectDescriptor(CWD_A).project_key);
	const state = projectState(env);
	assert.equal(state.ideaDay, '2026-12-22');
	assert.equal(state.ideasToday, 1);
	assert.equal(state.recentEntries.length, 1);
	assert.deepEqual(state.memory.done, ['Завершён этап 1']);
	assert.equal(state.lastIdeaCheckAt >= state.lastDebriefAt, true);

	// No new activity → no new summary, no repeated idea, no model call.
	env.clock.advance(30_000);
	result = await env.service.analyze({ manual: false });
	assert.equal(result.sessions, 0);
	assert.equal(result.proposals, 0);
	assert.deepEqual(counts, { debrief: 1, idea: 1, review: 1 });
	assert.equal(env.server.proposals.size, 1);
});

test('peak hours defer even a quiet project until the 13:00 Minsk off-peak boundary', async (t) => {
	const env = await setup(t, Date.parse('2026-12-22T09:10:00+03:00')); // peak
	const counts = installModels(env);
	await env.service.updateConfig({ ideasEnabled: false });
	const old = Date.parse('2026-12-22T06:50:00+03:00'); // already quiet for 2h20
	addSession(env, 's1', { updatedAt: old, running: false });
	env.appendTurn('s1', old, 'ранняя работа');

	let result = await env.service.analyze({ manual: false });
	assert.equal(result.skipped, 'deepseek-peak');
	assert.equal(env.runtime.llmCalls.length, 0);

	env.clock.set(Date.parse('2026-12-22T12:59:00+03:00'));
	result = await env.service.analyze({ manual: false });
	assert.equal(result.skipped, 'deepseek-peak');
	assert.equal(env.runtime.llmCalls.length, 0);

	env.clock.set(Date.parse('2026-12-22T13:00:00+03:00'));
	result = await env.service.analyze({ manual: false });
	assert.equal(result.ok, true);
	assert.equal(result.entries, 1);
	assert.equal(result.proposals, 0);
	assert.equal(counts.debrief, 1);
	assert.equal(counts.idea, 0);
	assert.equal(env.runtime.llmCalls.length, 1);
	assert.equal(env.server.entries.size, 1);
});

test('activity is tracked per project; another active project does not block A, and a new chat in A resets its clock', async (t) => {
	const env = await setup(t, T0);
	installModels(env);
	await env.service.updateConfig({ ideasEnabled: false });
	const oldA = T0 - 3 * HOUR;
	addSession(env, 'a1', { cwd: CWD_A, updatedAt: oldA, running: false, title: 'Старый чат A' });
	env.appendTurn('a1', oldA, 'старая работа A');
	addSession(env, 'b1', { cwd: CWD_B, updatedAt: T0 - 10 * MIN, running: true, title: 'Активный чат B' });
	env.appendTurn('b1', T0 - 10 * MIN, 'работа B');

	let result = await env.service.analyze({ manual: false });
	assert.equal(result.entries, 1);
	assert.equal(result.sessions, 1);
	const entries = [...env.server.entries.values()];
	assert.equal(entries.length, 1);
	assert.equal(entries[0].project_key, projectDescriptor(CWD_A).project_key);
	assert.equal(entries[0].local_session_id, 'a1');
	assert.equal(env.runtime.llmCalls.length, 1);
	assert.equal(env.runtime.llmCalls[0].user.includes('работа B'), false);

	// A brand-new chat in A is activity for the whole project, even if its
	// updatedAt is the only timestamp pointing at it.
	const newChatAt = T0 + 10 * MIN;
	const a2 = addSession(env, 'a2', { cwd: CWD_A, updatedAt: newChatAt, running: true, title: 'Новый чат A' });
	env.appendTurn('a2', newChatAt, 'новая работа A');
	env.clock.set(newChatAt);
	result = await env.service.analyze({ manual: false });
	assert.equal(result.sessions, 0);
	assert.equal(env.runtime.llmCalls.length, 1, 'running new chat must not be summarized');
	a2.running = false;
	const finishAt = newChatAt + 5 * MIN;
	env.finishWork('a2', CWD_A, finishAt);

	env.clock.set(finishAt + 119 * MIN);
	result = await env.service.analyze({ manual: false });
	assert.equal(result.sessions, 0);
	assert.equal(env.runtime.llmCalls.length, 1, 'new chat reset the project quiet period');

	env.clock.set(finishAt + 120 * MIN);
	result = await env.service.analyze({ manual: false });
	assert.equal(result.sessions, 1);
	assert.equal(result.entries, 1);
	assert.equal(env.runtime.llmCalls.length, 2);
	const latest = [...env.server.entries.values()].sort((a, b) => String(a.occurred_at).localeCompare(String(b.occurred_at))).at(-1);
	assert.equal(latest.local_session_id, 'a2');
	assert.equal(latest.project_key, projectDescriptor(CWD_A).project_key);
	assert.equal(env.server.entries.size, 2, 'only project A produced work records');
});

test('per-project daily cap: max two ideas per Minsk calendar day, summaries still recorded, counter resets next day', async (t) => {
	const env = await setup(t, T0);
	const counts = installModels(env);
	const old = T0 - 3 * HOUR;
	const row = addSession(env, 's1', { updatedAt: old, running: false });
	env.appendTurn('s1', old, 'первый этап');

	// Cycle 1 — 13:00, first debrief + first idea.
	let result = await env.service.analyze({ manual: false });
	assert.equal(result.entries, 1);
	assert.equal(result.proposals, 1);
	assert.equal(projectState(env).ideasToday, 1);

	// Cycle 2 — new work ends at 13:15; debrief + second idea at 15:15.
	const work2 = T0 + 10 * MIN;
	row.updatedAt = work2;
	env.appendTurn('s1', work2, 'второй этап');
	const finish2 = T0 + 15 * MIN;
	env.finishWork('s1', CWD_A, finish2);
	env.clock.set(finish2 + 120 * MIN);
	result = await env.service.analyze({ manual: false });
	assert.equal(result.entries, 1);
	assert.equal(result.proposals, 1);
	assert.equal(projectState(env).ideasToday, 2);

	// Cycle 3 — earlier than the next day. The third debrief is stored, but no
	// idea-generation/reviewer call is allowed for this project today.
	const work3 = env.clock() + 10 * MIN;
	row.updatedAt = work3;
	env.appendTurn('s1', work3, 'третий этап');
	const finish3 = work3 + 1 * MIN;
	env.finishWork('s1', CWD_A, finish3);
	env.clock.set(finish3 + 120 * MIN);
	result = await env.service.analyze({ manual: false });
	assert.equal(result.entries, 1);
	assert.equal(result.proposals, 0);
	assert.deepEqual(counts, { debrief: 3, idea: 2, review: 2 });
	assert.equal(env.server.entries.size, 3);
	assert.equal(env.server.proposals.size, 2);
	assert.equal(projectState(env).ideasToday, 2);

	// Next Minsk calendar day: new work → the debrief is allowed to consider an idea again.
	const nextDayWork = Date.parse('2026-12-23T13:00:00+03:00');
	row.updatedAt = nextDayWork;
	env.appendTurn('s1', nextDayWork, 'работа следующего дня');
	const nextDayFinish = nextDayWork + 1 * MIN;
	env.finishWork('s1', CWD_A, nextDayFinish);
	env.clock.set(nextDayFinish + 120 * MIN);
	result = await env.service.analyze({ manual: false });
	assert.equal(result.entries, 1);
	assert.equal(result.proposals, 1);
	assert.deepEqual(counts, { debrief: 4, idea: 3, review: 3 });
	const state = projectState(env);
	assert.equal(state.ideaDay, '2026-12-23');
	assert.equal(state.ideasToday, 1);
	assert.equal(env.server.proposals.size, 3);
});

test('agent-submitted idea is only a candidate until the quiet/off-peak review; immediate mode publishes on explicit request and counts', async (t) => {
	const env = await setup(t, T0);
	const counts = installModels(env);
	const project = projectDescriptor(CWD_A);
	addSession(env, 's1', { updatedAt: T0, running: true });
	env.appendTurn('s1', T0, 'работа для агентской идеи');
	const proposal = buildProposal({
		...project, local_session_id: 's1', title: 'Агентская идея про кэш',
		summary: 'Конкретно поменять политику кэша на странице каталога.', why_now: 'Сегодня нашли лишние пересчёты.',
		suggested_action: 'Проверить правила кэша каталога.',
	});

	const queued = await env.service.submitIdeaCandidate(proposal, { immediate: false });
	assert.equal(queued.queued, true);
	assert.equal(queued.status, 'candidate');
	assert.equal(env.store.read().ideaCandidates.length, 1);
	assert.equal(env.server.proposals.size, 0);
	assert.equal(env.runtime.llmCalls.length, 0);
	await env.service.flushOutbox();
	assert.equal(env.server.proposals.size, 0, 'queued candidate must not enter the outbox');

	env.runtime.sessions[0].running = false;
	env.clock.set(T0 + 5 * MIN);
	env.finishWork('s1', CWD_A, T0 + 5 * MIN);
	let result = await env.service.analyze({ manual: false });
	assert.equal(result.sessions, 0);
	assert.equal(result.proposals, 0);
	assert.equal(env.server.proposals.size, 0);
	assert.equal(env.store.read().ideaCandidates.length, 1);

	env.clock.set(T0 + 5 * MIN + 120 * MIN);
	result = await env.service.analyze({ manual: false });
	assert.equal(result.entries, 1);
	assert.equal(result.proposals, 1);
	assert.equal(counts.debrief, 1);
	assert.equal(counts.idea, 0, 'the queued agent candidate replaces generator call');
	assert.equal(counts.review, 1);
	assert.match(env.reviewPrompts[0].user, /Агентская идея про кэш/);
	assert.equal(env.server.proposals.size, 1);
	assert.equal([...env.server.proposals.values()][0].id, proposal.id);
	assert.equal(env.store.read().ideaCandidates.length, 0);
	assert.equal(projectState(env).ideasToday, 1);

	const urgent = buildProposal({
		...project, local_session_id: 's1', title: 'Срочная идея по прямой просьбе',
		summary: 'Опубликовать сейчас, потому что пользователь явно попросил.', why_now: 'Явная просьба.', suggested_action: 'Отправить.',
	});
	const beforeCalls = env.runtime.llmCalls.length;
	const immediate = await env.service.submitIdeaCandidate(urgent, { immediate: true });
	assert.equal(immediate.queued, false);
	assert.equal(immediate.status, 'published');
	assert.equal(env.server.proposals.size, 2);
	assert.equal(env.runtime.llmCalls.length, beforeCalls, 'immediate publishing spends no extra model call');
	assert.equal(projectState(env).ideasToday, 2);
});

test('previous ideas with server statuses reach the reviewer; a rejected or already completed idea is not re-published', async (t) => {
	const env = await setup(t, T0);
	const project = projectDescriptor(CWD_A);
	const old = T0 - 3 * HOUR;
	addSession(env, 's1', { updatedAt: old, running: false });
	env.appendTurn('s1', old, 'работа после старой идеи');
	const previous = buildProposal({
		...project, local_session_id: 's1', title: 'Старая идея про описания',
		summary: 'Заполнить description у категорий.', created_at: new Date(old).toISOString(),
	});
	env.service.enqueueProposal(previous);
	await env.service.flushOutbox();
	const serverProposal = [...env.server.proposals.values()][0];
	serverProposal.status = 'completed';
	serverProposal.updated_at = new Date(T0).toISOString();
	installModels(env, {
		review: (_n, prompt) => ({
			keep: false,
			reason: prompt.includes('[completed] Старая идея про описания') ? 'Это перефразировка уже выполненной идеи' : 'Нет статуса старой идеи',
		}),
	});
	env.runtime.llmHandler = ((base) => async (args) => {
		if (args.system.includes('генератор редких')) {
			env.counts.idea += 1;
			return JSON.stringify({ candidate: {
				title: 'Иначе заполнить описания категорий', summary: 'Заполнить description у категорий другим способом.',
				why_now: 'Работа снова была рядом.', suggested_action: 'Заполнить description у категорий.',
				evidence: 'В записях упомянуты категории.',
			} });
		}
		return base(args);
	})(env.runtime.llmHandler);

	const result = await env.service.analyze({ manual: false });
	assert.equal(result.ok, true);
	assert.equal(result.entries, 1);
	assert.equal(result.proposals, 0);
	assert.equal(env.counts.debrief, 1);
	assert.equal(env.counts.idea, 1);
	assert.equal(env.counts.review, 1);
	assert.match(env.reviewPrompts[0].user, /\[completed\] Старая идея про описания/);
	assert.equal(env.server.proposals.size, 1, 'only the original completed proposal exists');
	assert.equal(projectState(env).ideasToday, 0);
});

test('manual debrief runs during peak hours but ideas wait for quiet and then for the next off-peak window', async (t) => {
	const env = await setup(t, Date.parse('2026-12-22T09:30:00+03:00')); // peak
	const counts = installModels(env);
	const promptAt = Date.parse('2026-12-22T09:20:00+03:00');
	addSession(env, 's1', { updatedAt: promptAt, running: false });
	env.appendTurn('s1', promptAt, 'утренняя работа');

	// Background pass at peak makes no model call at all.
	let result = await env.service.analyze({ manual: false });
	assert.equal(result.skipped, 'deepseek-peak');
	assert.equal(env.runtime.llmCalls.length, 0);

	// Explicit manual click: debrief now, but the project is not quiet yet → no idea call.
	result = await env.service.analyze({ manual: true });
	assert.equal(result.ok, true);
	assert.equal(result.entries, 1);
	assert.equal(result.proposals, 0);
	assert.deepEqual(counts, { debrief: 1, idea: 0, review: 0 });
	assert.equal(env.runtime.llmCalls.length, 1);
	assert.equal(env.server.proposals.size, 0);
	assert.equal(projectState(env).lastIdeaCheckAt < projectState(env).lastDebriefAt, true, 'the idea review stays pending');

	// Quiet is reached at 11:20, but it is still DeepSeek peak time: defer.
	env.clock.set(Date.parse('2026-12-22T11:30:00+03:00'));
	result = await env.service.analyze({ manual: false });
	assert.equal(result.skipped, 'deepseek-peak');
	assert.deepEqual(counts, { debrief: 1, idea: 0, review: 0 });

	// 13:00 Minsk — off-peak. No new chat messages exist; the pending idea is now reviewed.
	env.clock.set(Date.parse('2026-12-22T13:00:00+03:00'));
	result = await env.service.analyze({ manual: false });
	assert.equal(result.ok, true);
	assert.equal(result.sessions, 0);
	assert.equal(result.entries, 0);
	assert.equal(result.proposals, 1);
	assert.deepEqual(counts, { debrief: 1, idea: 1, review: 1 });
	assert.equal(env.server.entries.size, 1);
	assert.equal(env.server.proposals.size, 1);
});

test('heartbeat never starts background work at peak and wakes the automatic pass off-peak', async (t) => {
	const peak = await setup(t, Date.parse('2026-12-22T10:00:00+03:00'));
	installModels(peak);
	peak.runtime.sessions = [{ sessionId: 's1', updatedAt: T0 - 5 * HOUR, running: false, blank: false, cwd: CWD_A }];
	peak.appendTurn('s1', T0 - 5 * HOUR, 'давняя работа');
	peak.service.heartbeat();
	assert.equal(peak.service.analysisInFlight, null);
	assert.equal(peak.service.nextAnalysisPollAt, Date.parse('2026-12-22T13:00:00+03:00'));
	assert.equal(peak.runtime.llmCalls.length, 0);

	const offpeak = await setup(t, T0);
	installModels(offpeak);
	offpeak.runtime.sessions = [{ sessionId: 's1', updatedAt: T0 - 3 * HOUR, running: false, blank: false, cwd: CWD_A }];
	offpeak.appendTurn('s1', T0 - 3 * HOUR, 'работа до тишины');
	offpeak.service.heartbeat();
	for (let i = 0; i < 400 && offpeak.service.analysisInFlight; i += 1) {
		await offpeak.service.analysisInFlight;
		await new Promise((resolve) => setImmediate(resolve));
	}
	assert.equal(offpeak.service.analysisInFlight, null);
	assert.equal(offpeak.server.entries.size, 1);
	assert.equal(offpeak.server.proposals.size, 1);
	assert.equal(offpeak.runtime.llmCalls.length, 3);
});

test('start subscribes to public session events; an event updates activity memory without persisting chat text', async (t) => {
	const env = await setup(t, T0);
	await env.service.updateConfig({ autoSummarize: false });
	env.service.start();
	const before = JSON.stringify(env.store.read());
	env.runtime.emit('fresh-session', {
		type: 'tool/result', seq: 7, data: { secret: 'НЕ ДОЛЖНО ПОПАСТЬ В STATE' },
	}, { id: 'fresh-session', header: { cwd: CWD_B } });
	const key = projectDescriptor(CWD_B).project_key;
	assert.equal(env.service.projectActivityMem.get(key), T0);
	assert.equal(env.service.sessionDirty.has('fresh-session'), true);
	assert.equal(JSON.stringify(env.store.read()), before, 'memory-only activity tracking writes nothing yet');
	env.service.stop();
	assert.equal(env.runtime.sessionEventHandler, null, 'stop removes the subscription');
	assert.equal(JSON.stringify(env.store.read()).includes('НЕ ДОЛЖНО'), false);
});
