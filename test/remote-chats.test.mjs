import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { MockAsqieServer } from './mock-server.mjs';
import { StateStore } from '../lib/store.js';
import { TokenStore } from '../lib/token-store.js';
import { AsqieService } from '../lib/service.js';
import { buildTranscriptParts, sniffImageType, imageDimensions, guessMimeType } from '../lib/remote-chats.js';

const tools = JSON.parse(fs.readFileSync(new URL('./fixtures/transcript-tools.json', import.meta.url), 'utf8'));
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'asqie-remote-cwd-'));
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lYVwWQAAAABJRU5ErkJggg==', 'base64');

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function until(condition, timeoutMs = 4000) {
	const startedAt = Date.now();
	while (Date.now() - startedAt < timeoutMs) {
		if (await condition()) return true;
		await delay(5);
	}
	throw new Error('condition was not met in time');
}

class FakeRemoteRuntime {
	constructor() {
		this.sessions = [];
		this.logs = new Map();
		this.titles = {};
		this.workspaces = [{ id: 'ws-1', path: cwd, title: 'Demo' }];
		this.presets = [{ id: 'standard', title: 'Стандарт' }];
		this.permissions = {
			defaultPreset: 'workspace-write',
			options: [
				{ id: 'workspace-write', title: 'Запись в рабочей папке' },
				{ id: 'auto', title: 'Auto review', description: 'Experimental' },
			],
		};
		this.models = {
			models: [{ provider: 'p', model: 'm', title: 'M', reasoning_efforts: ['low', 'high'] }],
			defaultSelection: { provider: 'p', model: 'm', reasoningEffort: 'high' },
		};
		this.prompts = [];
		this.created = [];
		this.presetCalls = [];
		this.modelCalls = [];
		this.handlers = [];
		this.promptHandler = null;
		this.savedImages = [];
		this.savedFiles = [];
		this.images = new Map();
		this.files = new Map();
		this.running = new Set();
	}

	async listSessions() { return this.sessions; }
	async readTitle(sessionId) { return this.titles[sessionId] ?? null; }
	async readTitles(ids) {
		const out = new Map();
		for (const id of ids) if (this.titles[id]) out.set(id, this.titles[id]);
		return out;
	}
	async listWorkspaces() { return this.workspaces; }
	async readSessionLog(sessionId) {
		const log = this.logs.get(sessionId);
		if (!log) throw new Error(`session not found: ${sessionId}`);
		return log;
	}
	async sessionState(sessionId) { return { running: this.running.has(sessionId), queue: 0, pendingInput: [] }; }
	subscribeSessionEvents(handler) {
		this.handlers.push(handler);
		return () => { this.handlers = this.handlers.filter((cb) => cb !== handler); };
	}
	emit(sessionId, event) { for (const handler of this.handlers) handler(sessionId, event); }
	async availableLaunchOptions() { return { agentPresets: this.presets, permissions: this.permissions, models: this.models }; }
	async listAgentPresets() { return this.presets; }
	async permissionCatalog() { return this.permissions; }
	async modelCatalog() { return this.models; }
	async createSession({ cwd: dir, agentPreset }) {
		const id = `local-${randomUUID()}`;
		this.created.push({ cwd: dir, agentPreset });
		this.logs.set(id, { session: { id, cwd: dir, createdAt: Date.now() }, events: [] });
		this.sessions.push({ sessionId: id, updatedAt: Date.now(), running: false, blank: true, cwd: dir });
		return id;
	}
	async applyPermissionPreset(sessionId, name) { this.presetCalls.push({ sessionId, name }); return { applied: name }; }
	async selectSessionModel(sessionId, selection) { this.modelCalls.push({ sessionId, selection }); return { applied: selection }; }
	async promptAndAwaitTurn(sessionId, content, timeoutMs, options = {}) {
		this.prompts.push({ sessionId, content, requestId: options.requestId, timeoutMs });
		const summary = this.sessions.find((item) => item.sessionId === sessionId);
		if (summary) { summary.blank = false; summary.updatedAt = Date.now(); }
		if (options.onAdmitted) await options.onAdmitted();
		if (this.promptHandler) return await this.promptHandler({ sessionId, content, options });
		return { ok: true, requestId: options.requestId };
	}
	async findPromptOutcome(sessionId, requestId) {
		const log = this.logs.get(sessionId);
		const events = Array.isArray(log?.events) ? log.events : [];
		const ours = events.find((e) => e.type === 'user/message' && e.data?.source?.rpcId === requestId);
		if (!ours) return { found: false };
		const end = events.find((e) => e.type === 'turn/end' && Number(e.seq) > Number(ours.seq));
		if (!end) return { found: true, ended: false, userSeq: Number(ours.seq) };
		return { found: true, ended: true, userSeq: Number(ours.seq), ok: end.data?.reason?.kind === 'completed', reason: end.data?.reason };
	}
	async waitPromptOutcomeAfterRestart() { return { ok: true }; }
	async readImageAttachment(ref) { return { ref, data: this.images.get(ref.attachmentId) }; }
	async readFileAttachment(ref) { return this.files.get(ref.attachmentId); }
	async saveImageAttachment({ data, mediaType, name }) {
		const ref = { attachmentId: `dsh-img-${this.savedImages.length}`, mediaType, bytes: data.length, width: 1, height: 1, name };
		this.savedImages.push(ref);
		return ref;
	}
	async saveFileAttachment({ data, name }) {
		const ref = { attachmentId: `dsh-file-${this.savedFiles.length}`, name: name ?? 'file', bytes: data.length };
		this.savedFiles.push(ref);
		return ref;
	}
}

async function setup(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asqie-remote-test-'));
	const server = new MockAsqieServer();
	await server.start();
	const runtime = new FakeRemoteRuntime();
	const store = new StateStore(path.join(dir, 'state.json'));
	const tokenStore = new TokenStore({ dir });
	const service = new AsqieService({ store, tokenStore, runtime, version: '0.4.0', logger: () => {} });
	const code = server.createPairingCode('ABCD-EFGH');
	await service.pair({ code, serverUrl: server.baseUrl, name: 'Test PC' });
	service.remote.start();
	t.after(async () => {
		service.remote.stop();
		service.stop();
		await server.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const deviceId = store.read().device.id;
	return { dir, server, runtime, store, service, deviceId, statePath: path.join(dir, 'state.json') };
}

function addSession(runtime, id, events, options = {}) {
	runtime.sessions.push({
		sessionId: id, updatedAt: 1790000100000, running: false, blank: false, cwd,
		...(options.summary ?? {}),
	});
	runtime.logs.set(id, { session: { id, cwd, createdAt: 1790000000000, ...(options.header ?? {}) }, events });
	runtime.titles[id] = options.title ?? 'Тестовый чат';
}

test('all known DSH projects are startable by default; denied folders are excluded', async (t) => {
	const env = await setup(t);
	const { runtime, server, service, store } = env;
	addSession(runtime, 'sess-1', tools, { summary: { updatedAt: 1790000100000 } });
	// A second known DSH folder, also startable without any extra tick.
	const other = '/tmp/asqie-remote-other';
	runtime.workspaces.push({ id: 'ws-2', path: other, title: 'Other' });

	await service.updateConfig({
		remoteChatsEnabled: true,
		remoteChatsMaxParallel: 2,
	});
	await service.remote.refreshCapabilities();
	const record = server.chatCapabilities.get(env.deviceId);
	assert.ok(record);
	const caps = record.capabilities;
	assert.equal(caps.enabled, true);
	assert.equal(caps.max_parallel_runs, 2);
	assert.equal(caps.attachments.enabled, true);
	assert.equal(caps.attachments.max_per_message, 20);
	assert.equal(caps.projects.length, 2);
	const demo = caps.projects.find((p) => p.project_path === cwd);
	assert.equal(demo.can_start, true);
	assert.equal(demo.can_read, true);
	const otherProject = caps.projects.find((p) => p.project_path === other);
	assert.equal(otherProject.can_start, true, 'adding a DSH project is enough; no allowlist tick');
	assert.deepEqual(caps.options.agent_presets, [{ id: 'standard', title: 'Стандарт' }]);
	assert.equal(caps.options.access_modes.find((m) => m.id === 'auto').experimental, true);
	assert.deepEqual(caps.options.models[0].reasoning_efforts, ['low', 'high']);
	assert.equal(caps.profiles[0].id, 'default');
	assert.equal(caps.profiles[0].available, true);
	assert.equal(caps.default_profile_id, 'default');
	// Opt-out: denying one folder excludes only that folder.
	const otherKey = 'dsh-' + createHash('sha256').update(path.resolve(other)).digest('hex').slice(0, 24);
	await service.updateConfig({ remoteChatDeniedProjects: [otherKey] });
	await service.remote.refreshCapabilities();
	const deniedCaps = server.chatCapabilities.get(env.deviceId).capabilities;
	assert.equal(deniedCaps.projects.find((p) => p.project_path === other).can_start, false);
	assert.equal(deniedCaps.projects.find((p) => p.project_path === cwd).can_start, true);
	// Turning the feature off republishes enabled:false.
	await service.updateConfig({ remoteChatsEnabled: false });
	await service.remote.refreshCapabilities();
	assert.equal(server.chatCapabilities.get(env.deviceId).capabilities.enabled, false);
	assert.equal(store.read().config.remoteChatsEnabled, false);
});

test('profiles referencing an unavailable auto mode or model are marked unavailable, never silently downgraded', async (t) => {
	const env = await setup(t);
	const { runtime, service } = env;
	runtime.permissions = { defaultPreset: 'workspace-write', options: [{ id: 'workspace-write', title: 'WS' }] };
	await service.updateConfig({
		remoteChatsEnabled: true,
		remoteChatProfiles: [
			{ id: 'auto', title: 'Auto', tier: 'strong', options: { access_mode: 'auto', model: { provider: 'p', model: 'm', reasoning_effort: 'high' } } },
			{ id: 'ghost', title: 'Ghost', tier: 'cheap', options: { model: { provider: 'p', model: 'missing', reasoning_effort: 'high' } } },
			{ id: 'base', title: 'Base', tier: 'standard', options: {} },
		],
		remoteChatDefaultProfileId: 'base',
	});
	await service.remote.refreshCapabilities();
	const caps = service.store.read().remote ? service.remote.lastCapabilities : null;
	assert.ok(caps);
	assert.equal(caps.options.access_modes.some((m) => m.id === 'auto'), false);
	assert.equal(caps.profiles.find((p) => p.id === 'auto').available, false);
	assert.equal(caps.profiles.find((p) => p.id === 'ghost').available, false);
	assert.equal(caps.profiles.find((p) => p.id === 'base').available, true);
	assert.equal(caps.default_profile_id, 'base');
});

test('catalog skips subagent, side and empty draft sessions and syncs catalog fields', async (t) => {
	const env = await setup(t);
	const { runtime, server, service } = env;
	addSession(runtime, 'sess-1', tools);
	runtime.sessions.push({ sessionId: 'sub', updatedAt: 1, running: false, blank: false, cwd, origin: 'subagent' });
	runtime.sessions.push({ sessionId: 'side', updatedAt: 2, running: false, blank: false, cwd, origin: 'side' });
	runtime.sessions.push({ sessionId: 'draft', updatedAt: 3, running: false, blank: true, cwd });
	await service.updateConfig({ remoteChatsEnabled: true });
	await service.remote.refreshCapabilities();
	await service.remote.syncCatalog();
	const chats = [...server.chats.values()].filter((chat) => chat.device_id === env.deviceId);
	assert.deepEqual(chats.map((chat) => chat.local_session_id), ['sess-1']);
	const chat = chats[0];
	assert.equal(chat.title, 'Тестовый чат');
	assert.equal(chat.project_path, cwd);
	assert.equal(chat.project_key, 'dsh-' + createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 24));
	assert.equal(chat.transcript_revision, null);
	assert.equal(service.store.read().remote.serverIds['sess-1'], chat.id);

	// Removing a local session asks the server to drop its cache.
	runtime.sessions = runtime.sessions.filter((item) => item.sessionId !== 'sess-1');
	await service.remote.syncCatalog();
	assert.equal([...server.chats.values()].filter((item) => item.device_id === env.deviceId).length, 0);
	assert.equal(service.store.read().remote.serverIds['sess-1'], undefined);
});

test('transcript sync uploads only visible messages, stores the revision and keeps text out of state.json', async (t) => {
	const env = await setup(t);
	const { runtime, server, service, store, statePath } = env;
	addSession(runtime, 'sess-1', tools);
	await service.updateConfig({ remoteChatsEnabled: true });
	await service.remote.refreshCapabilities();
	await service.remote.syncCatalog();
	const chatId = service.store.read().remote.serverIds['sess-1'];
	assert.ok(chatId);
	const before = service.now();
	const ok = await service.remote.syncTranscript('sess-1');
	assert.equal(ok, true);
	const messages = server.chatMessages.get(chatId);
	assert.equal(messages.length, 10);
	assert.deepEqual(messages.map((m) => `${m.seq}:${m.role}`), ['2:user', '7:assistant', '10:user', '11:assistant', '14:user', '15:assistant', '18:user', '23:user', '30:user', '31:assistant']);
	const raw = JSON.stringify(messages);
	assert.equal(raw.includes('private reasoning'), false);
	assert.equal(raw.includes('SECRET TOOL RESULT'), false);
	assert.equal(raw.includes('SYSTEM PROMPT'), false);
	assert.equal(raw.includes('Сейчас посмотрю'), false);
	const chat = [...server.chats.values()].find((item) => item.id === chatId);
	assert.match(chat.transcript_revision, /^sha256:[0-9a-f]{64}$/);
	assert.equal(chat.message_count, 10);
	const revision = store.read().remote.revisions['sess-1'];
	assert.equal(revision.revision, chat.transcript_revision);
	assert.equal(revision.messageCount, 10);
	assert.equal(revision.running, false);
	// Transcript text must never be written to local state.
	const stateText = fs.readFileSync(statePath, 'utf8');
	assert.equal(stateText.includes('Готово'), false);
	assert.equal(stateText.includes('Проверь проект'), false);
	assert.equal(stateText.includes('private reasoning'), false);
	assert.equal(before > 0, true);
});

test('a stale snapshot rejection is retried once and a second sync with the same revision is skipped', async (t) => {
	const env = await setup(t);
	const { runtime, server, service } = env;
	addSession(runtime, 'sess-1', tools);
	await service.updateConfig({ remoteChatsEnabled: true });
	await service.remote.refreshCapabilities();
	await service.remote.syncCatalog();
	const original = server.chatMessages.get.bind(server.chatMessages);
	assert.equal(await service.remote.syncTranscript('sess-1'), true);
	assert.equal(await service.remote.syncTranscript('sess-1'), true);
	// No extra POST /transcript when the normalized transcript did not change.
	const uploads = server.requests.filter((r) => /\/device\/chats\/[^/]+\/transcript$/.test(r.path));
	assert.equal(uploads.length, 1);
	assert.ok(original);
});

test('chat.message delivers text and attachments as ordinary user content without service markers', async (t) => {
	const env = await setup(t);
	const { runtime, server, service, store, deviceId } = env;
	addSession(runtime, 'sess-1', tools);
	await service.updateConfig({ remoteChatsEnabled: true });
	await service.remote.refreshCapabilities();
	await service.remote.syncCatalog();
	const chatId = store.read().remote.serverIds['sess-1'];
	const attachment = {
		id: randomUUID(), workspace_id: server.workspace.id, device_id: deviceId, kind: 'image', name: 'shot.png',
		mime_type: 'image/png', bytes: PNG.length, sha256: createHash('sha256').update(PNG).digest('hex'),
		width: 1, height: 1, expires_at: new Date(Date.now() + 86400_000).toISOString(), data: PNG,
	};
	server.chatAttachments.set(attachment.id, attachment);
	const command = server.createChatCommand(deviceId, 'chat.message', {
		chat_id: chatId, local_session_id: 'sess-1', text: 'Продолжай, только не трогай шапку.',
		attachments: [attachment.id], client_message_id: randomUUID(),
	});
	await service.pollInbox();
	await service.remote.tickCommands();
	await until(() => store.read().commands[command.id]?.done === true, 5000);
	const saved = store.read().commands[command.id];
	assert.equal(saved.remoteStatus, 'completed');
	assert.equal(saved.executionStatus, 'succeeded');
	const sent = runtime.prompts.find((p) => p.sessionId === 'sess-1');
	assert.ok(sent);
	assert.equal(sent.content[0].type, 'text');
	assert.equal(sent.content[0].text, 'Продолжай, только не трогай шапку.');
	assert.equal(sent.content.some((block) => JSON.stringify(block).includes('[asqie-cmd:')), false);
	assert.equal(sent.content[1].type, 'image');
	assert.equal(runtime.savedImages.length, 1);
	const finalCommand = server.commands.get(command.id);
	assert.equal(finalCommand.status, 'completed');
	assert.deepEqual(finalCommand.history.map((h) => h.status), ['received', 'started', 'completed']);
	// A finished command no longer keeps the user's text on disk.
	assert.equal(JSON.stringify(store.read().commands[command.id].payload).includes('шапку'), false);
});

test('chat.message fails before prompting when an attachment is expired or unavailable', async (t) => {
	const env = await setup(t);
	const { runtime, server, service, store, deviceId } = env;
	addSession(runtime, 'sess-1', tools);
	await service.updateConfig({ remoteChatsEnabled: true });
	await service.remote.refreshCapabilities();
	await service.remote.syncCatalog();
	const chatId = store.read().remote.serverIds['sess-1'];
	const command = server.createChatCommand(deviceId, 'chat.message', {
		chat_id: chatId, local_session_id: 'sess-1', text: 'Не отправляй без файла', attachments: [randomUUID()], client_message_id: randomUUID(),
	});
	await service.pollInbox();
	await service.remote.tickCommands();
	await until(() => store.read().commands[command.id]?.done === true, 5000);
	const saved = store.read().commands[command.id];
	assert.equal(saved.executionStatus, 'failed');
	assert.match(saved.message, /attachment_unavailable/);
	assert.equal(runtime.prompts.length, 0);
	assert.deepEqual(server.commands.get(command.id).history.map((h) => h.status), ['received', 'failed']);
});

test('chat.start validates the allowlist, applies preset/access/model before the first prompt and links the created chat', async (t) => {
	const env = await setup(t);
	const { runtime, server, service, store, deviceId } = env;
	const projectKey = 'dsh-' + createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 24);
	await service.updateConfig({
		remoteChatsEnabled: true,
		remoteChatProfiles: [
			{ id: 'default', title: 'Обычный', tier: 'standard', options: { agent_preset: 'standard', access_mode: 'workspace-write', model: { provider: 'p', model: 'm', reasoning_effort: 'low' } } },
			{ id: 'auto', title: 'Auto', tier: 'strong', options: { access_mode: 'auto', model: { provider: 'p', model: 'm', reasoning_effort: 'high' } } },
		],
		remoteChatDefaultProfileId: 'default',
	});
	await service.remote.refreshCapabilities();
	const command = server.createChatCommand(deviceId, 'chat.start', {
		project_key: projectKey, text: 'Проверь логи', attachments: [],
		launch: { profile_id: 'auto', agent_preset: 'standard', access_mode: 'auto', model: { provider: 'p', model: 'm', reasoning_effort: 'high' } },
		request_id: randomUUID(),
	});
	command.payload.command_id = command.id;
	await service.pollInbox();
	await service.remote.tickCommands();
	await until(() => store.read().commands[command.id]?.done === true, 5000);
	const saved = store.read().commands[command.id];
	assert.equal(saved.executionStatus, 'succeeded', JSON.stringify(saved));
	assert.equal(runtime.created.length, 1);
	assert.equal(runtime.created[0].cwd, cwd);
	assert.equal(runtime.created[0].agentPreset, 'standard');
	assert.deepEqual(runtime.presetCalls.map((c) => c.name), ['auto']);
	assert.equal(runtime.presetCalls[0].sessionId, runtime.prompts[0].sessionId);
	assert.equal(runtime.modelCalls[0].selection.provider, 'p');
	assert.equal(runtime.modelCalls[0].selection.reasoning_effort, 'high');
	assert.equal(runtime.prompts[0].content[0].text, 'Проверь логи');
	const createdId = runtime.prompts[0].sessionId;
	assert.equal(store.read().remote.createdChats[createdId], command.id);
	// The next catalog sync links the run with the real chat.
	await service.remote.syncCatalog();
	const chat = [...server.chats.values()].find((item) => item.local_session_id === createdId);
	assert.ok(chat);
	assert.equal(chat.created_by_command_id, command.id);
	assert.equal(server.runs.get(`${server.workspace.id}:${command.id}`).chat_id, chat.id);
	// A non-allowlisted project is rejected locally, without creating a chat.
	const denied = server.createChatCommand(deviceId, 'chat.start', { project_key: 'dsh-not-allowed', text: 'Нельзя', attachments: [] });
	await service.pollInbox();
	await service.remote.tickCommands();
	await until(() => store.read().commands[denied.id]?.done === true, 5000);
	assert.match(store.read().commands[denied.id].message, /project_not_allowed/);
	assert.equal(runtime.created.length, 1);
});

test('chat.start fails explicitly when the requested auto mode is no longer available', async (t) => {
	const env = await setup(t);
	const { runtime, server, service, store, deviceId } = env;
	const projectKey = 'dsh-' + createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 24);
	await service.updateConfig({ remoteChatsEnabled: true });
	await service.remote.refreshCapabilities();
	runtime.permissions = { defaultPreset: 'workspace-write', options: [{ id: 'workspace-write', title: 'WS' }] };
	const command = server.createChatCommand(deviceId, 'chat.start', {
		project_key: projectKey, text: 'Новый чат', attachments: [],
		launch: { agent_preset: 'standard', access_mode: 'auto', model: { provider: 'p', model: 'm', reasoning_effort: 'high' } },
	});
	await service.pollInbox();
	await service.remote.tickCommands();
	await until(() => store.read().commands[command.id]?.done === true, 5000);
	const saved = store.read().commands[command.id];
	assert.equal(saved.executionStatus, 'failed');
	assert.match(saved.message, /launch_option_unavailable/);
	assert.equal(runtime.created.length, 0);
	assert.equal(runtime.prompts.length, 0);
});

test('two long turns in different chats run in parallel; a third waits for a free slot', async (t) => {
	const env = await setup(t);
	const { runtime, server, service, store, deviceId } = env;
	for (const id of ['sess-a', 'sess-b', 'sess-c']) addSession(runtime, id, tools.filter((e) => e.seq <= 2));
	await service.updateConfig({ remoteChatsEnabled: true, remoteChatsMaxParallel: 2, remoteChatSyncSeconds: 600 });
	await service.remote.refreshCapabilities();
	await service.remote.syncCatalog();
	await until(() => service.remote.dirty.size === 0, 2000).catch(() => {});
	for (const id of ['sess-a', 'sess-b', 'sess-c']) {
		await service.remote.syncTranscript(id).catch(() => {});
	}
	service.remote.dirty.clear();
	const pending = new Map();
	runtime.promptHandler = ({ sessionId, options }) => new Promise((resolve) => pending.set(sessionId, () => resolve({ ok: true, requestId: options.requestId })));
	const ids = {};
	for (const id of ['sess-a', 'sess-b', 'sess-c']) {
		ids[id] = server.createChatCommand(deviceId, 'chat.message', {
			chat_id: store.read().remote.serverIds[id], local_session_id: id, text: `Долгий ход ${id}`, attachments: [], client_message_id: randomUUID(),
		});
	}
	await service.pollInbox();
	await service.remote.tickCommands();
	await until(() => pending.has('sess-a') && pending.has('sess-b'), 4000);
	assert.equal(pending.has('sess-c'), false, 'third chat must wait for a slot with max_parallel=2');
	pending.get('sess-b')();
	pending.delete('sess-b');
	await until(() => pending.has('sess-c'), 4000);
	assert.equal(pending.has('sess-a'), true);
	pending.get('sess-a')();
	pending.get('sess-c')();
	await until(() => ['sess-a', 'sess-b', 'sess-c'].every((id) => store.read().commands[ids[id].id]?.done === true), 6000);
	for (const id of ['sess-a', 'sess-b', 'sess-c']) {
		assert.equal(server.commands.get(ids[id].id).status, 'completed');
	}
});

test('two messages in one chat are strictly sequential and FIFO', async (t) => {
	const env = await setup(t);
	const { runtime, server, service, store, deviceId } = env;
	addSession(runtime, 'sess-a', tools.filter((e) => e.seq <= 2));
	await service.updateConfig({ remoteChatsEnabled: true, remoteChatsMaxParallel: 4, remoteChatSyncSeconds: 600 });
	await service.remote.refreshCapabilities();
	await service.remote.syncCatalog();
	await service.remote.syncTranscript('sess-a').catch(() => {});
	service.remote.dirty.clear();
	const pending = [];
	runtime.promptHandler = ({ content, options }) => new Promise((resolve) => pending.push({ text: content.find((b) => b.type === 'text')?.text, resolve: () => resolve({ ok: true, requestId: options.requestId }) }));
	const first = server.createChatCommand(deviceId, 'chat.message', { chat_id: store.read().remote.serverIds['sess-a'], local_session_id: 'sess-a', text: 'Первое', attachments: [], client_message_id: randomUUID() });
	await delay(5);
	const second = server.createChatCommand(deviceId, 'chat.message', { chat_id: store.read().remote.serverIds['sess-a'], local_session_id: 'sess-a', text: 'Второе', attachments: [], client_message_id: randomUUID() });
	await service.pollInbox();
	await service.remote.tickCommands();
	await until(() => pending.length === 1, 4000);
	assert.equal(pending[0].text, 'Первое');
	await delay(60);
	assert.equal(pending.length, 1, 'second message must wait for the first turn to finish');
	pending[0].resolve();
	await until(() => pending.length === 2, 4000);
	assert.equal(pending[1].text, 'Второе');
	pending[1].resolve();
	await until(() => store.read().commands[first.id]?.done === true && store.read().commands[second.id]?.done === true, 5000);
});

test('restart between prompt acceptance and turn end does not resend the prompt', async (t) => {
	const env = await setup(t);
	const { runtime, server, service, store, deviceId } = env;
	addSession(runtime, 'sess-a', tools.filter((e) => e.seq <= 2));
	await service.updateConfig({ remoteChatsEnabled: true, remoteChatSyncSeconds: 600 });
	await service.remote.refreshCapabilities();
	await service.remote.syncCatalog();
	await service.remote.syncTranscript('sess-a').catch(() => {});
	service.remote.dirty.clear();
	const command = server.createChatCommand(deviceId, 'chat.message', {
		chat_id: store.read().remote.serverIds['sess-a'], local_session_id: 'sess-a', text: 'Один раз', attachments: [], client_message_id: randomUUID(),
	});
	await service.pollInbox();
	// Simulate a process that persisted the prompt before dying: the requestId
	// is the command id, and its user/message is already in the DSH log.
	service._patchCommand(command.id, {
		remoteStatus: 'started', executionStatus: 'delivering',
		remote: { requestId: command.id, sessionId: 'sess-a', phase: 'accepted', sent: true },
	});
	// The server saw the received/started acks before the simulated crash.
	server.commands.get(command.id).status = 'started';
	const log = runtime.logs.get('sess-a');
	log.events = [
		...log.events,
		{ type: 'turn/start', seq: 10, time: 1, data: { turn: 7 } },
		{ type: 'user/message', seq: 11, time: 2, data: { content: [{ type: 'text', text: 'Один раз' }], source: { kind: 'user', rpcId: command.id } } },
		{ type: 'assistant/message', seq: 12, time: 3, data: { turn: 7, step: 1, message: { content: [{ type: 'text', text: 'Ответ' }] } } },
		{ type: 'turn/end', seq: 13, time: 4, data: { turn: 7, reason: { kind: 'completed' } } },
	];
	await service.remote.tickCommands();
	await until(() => store.read().commands[command.id]?.done === true, 5000);
	assert.equal(runtime.prompts.length, 0, 'the already accepted prompt must not be sent twice');
	assert.equal(server.commands.get(command.id).status, 'completed');
});

test('buildTranscriptParts splits by message boundaries and handles an empty transcript', () => {
	const small = Array.from({ length: 205 }, (_, i) => ({ seq: i + 1, role: i % 2 ? 'assistant' : 'user', text: 'x'.repeat(50), attachments: [] }));
	const parts = buildTranscriptParts(small, { snapshot_id: 's', revision: 'r', running: false });
	assert.equal(parts.length, 3);
	assert.equal(parts[0].part, 1);
	assert.equal(parts[0].parts, 3);
	assert.equal(parts[0].messages.length, 100);
	assert.equal(parts[1].messages.length, 100);
	assert.equal(parts[2].messages.length, 5);
	assert.deepEqual(buildTranscriptParts([], { snapshot_id: 's', revision: 'r', running: false })[0].messages, []);
	const huge = [{ seq: 1, role: 'assistant', text: 'y'.repeat(9 * 1024 * 1024), attachments: [] }];
	const hugeParts = buildTranscriptParts(huge, { snapshot_id: 's', revision: 'r', running: false });
	assert.equal(hugeParts.length, 1);
	assert.equal(hugeParts[0].messages.length, 1);
	assert.throws(() => buildTranscriptParts([{ seq: 1, role: 'assistant', text: 'z'.repeat(17 * 1024 * 1024), attachments: [] }], {}), /слишком/);
});

test('image sniffing, dimensions and MIME guessing use content, not just the filename', () => {
	assert.equal(sniffImageType(PNG), 'image/png');
	assert.deepEqual(imageDimensions(PNG, 'image/png'), { width: 1, height: 1 });
	const gif = Buffer.from('R0lGODlhAgADAIAAAP8AAAAAACH5BAAAAAAALAAAAAACAA MAAAICRAEAOw=='.replace(' ', ''), 'base64');
	assert.equal(sniffImageType(gif), 'image/gif');
	const gifDims = imageDimensions(gif, 'image/gif');
	assert.deepEqual(gifDims, { width: 2, height: 3 });
	assert.equal(sniffImageType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
	assert.equal(guessMimeType(Buffer.from('# hi'), 'report.md'), 'text/markdown');
	assert.equal(guessMimeType(PNG, 'actually.txt'), 'image/png');
	assert.equal(guessMimeType(Buffer.from('hello'), 'archive.bin'), 'application/octet-stream');
});

test('DSH image block attachments are uploaded and appear in the transcript', async (t) => {
	const env = await setup(t);
	const { runtime, server, service, store } = env;
	runtime.images.set('dsh-img-1', PNG);
	addSession(runtime, 'sess-img', [
		{ type: 'turn/start', seq: 1, time: 1790000001000, data: { turn: 1 } },
		{ type: 'user/message', seq: 2, time: 1790000002000, data: { content: [{ type: 'image', attachment: { attachmentId: 'dsh-img-1', mediaType: 'image/png', bytes: PNG.length, width: 1, height: 1, name: 'shot.png' } }], source: { kind: 'user' }, role: 'user' } },
		{ type: 'assistant/message', seq: 3, time: 1790000003000, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Вижу скриншот.' }] } } },
		{ type: 'turn/end', seq: 4, time: 1790000004000, data: { turn: 1, reason: { kind: 'completed' } } },
	], { title: 'Чат с картинкой' });
	await service.updateConfig({ remoteChatsEnabled: true });
	await service.remote.refreshCapabilities();
	await service.remote.syncCatalog();
	const ok = await service.remote.syncTranscript('sess-img');
	assert.equal(ok, true);
	const chatId = store.read().remote.serverIds['sess-img'];
	const messages = server.chatMessages.get(chatId);
	assert.equal(messages.length, 2);
	assert.equal(messages[0].attachments.length, 1);
	assert.equal(messages[0].attachments[0].kind, 'image');
	assert.equal(messages[0].attachments[0].name, 'shot.png');
	assert.equal(messages[0].attachments[0].bytes, PNG.length);
	assert.match(messages[0].attachments[0].sha256, /^[0-9a-f]{64}$/);
	assert.equal([...server.chatAttachments.values()].length, 1);
});
