/**
 * The DSH-facing half of the host plugin: reading recent local chats, waking
 * an existing chat with a user-role message, waiting for its turn to end, and
 * one direct streaming LLM call for the background summarizer.
 *
 * Everything here is injected into AsqieService as a plain runtime interface,
 * so the service's queue/outbox logic can be tested with a fake runtime.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

function service(ctx, name) {
	try {
		const direct = ctx?.[name];
		if (direct !== undefined) return direct;
		return typeof ctx?.get === 'function' ? ctx.get(name) : undefined;
	} catch {
		return undefined;
	}
}

function textOf(blocks) {
	if (!Array.isArray(blocks)) return '';
	return blocks.filter((block) => block && block.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n');
}

function describeReason(reason) {
	if (!reason || typeof reason !== 'object') return 'ход завершился без результата';
	const kind = String(reason.kind ?? 'unknown');
	if (kind === 'completed') return '';
	if (reason.error && typeof reason.error.message === 'string') return `${kind}: ${reason.error.message}`;
	return `ход завершился со статусом ${kind}`;
}

export class DshRuntime {
	/**
	 * @param {any} ctx Cordis context
	 * @param {{ store: import('./store.js').StateStore, logger?: (line: string) => void }} options
	 */
	constructor(ctx, { store, logger = () => {} }) {
		this.ctx = ctx;
		this.store = store;
		this.log = logger;
		this.fetchImpl = (...args) => globalThis.fetch(...args);
	}

	/** @returns {Promise<Array<any>>} root-session summaries ordered by activity (latest human prompt first). */
	async listSessions() {
		const controller = service(this.ctx, 'sessionController');
		if (!controller || typeof controller.list !== 'function') throw new Error('DSH sessionController недоступен');
		const result = await controller.list({}, AbortSignal.timeout(20_000));
		return Array.isArray(result?.items) ? result.items : [];
	}

	/** Read the current model surface of a session without activating its Agent. */
	async readSurface(sessionId) {
		const query = service(this.ctx, 'sessionQuery');
		if (!query || typeof query.readSurface !== 'function') throw new Error('DSH sessionQuery недоступен');
		return query.readSurface(sessionId);
	}

	async readTitle(sessionId) {
		try {
			const query = service(this.ctx, 'sessionQuery');
			const title = query && typeof query.readTitle === 'function' ? await query.readTitle(sessionId) : undefined;
			return typeof title?.title === 'string' ? title.title : null;
		} catch { return null; }
	}

	/** Batch title read when the runtime offers it; falls back to readTitle per id. */
	async readTitles(sessionIds) {
		const ids = Array.isArray(sessionIds) ? sessionIds.filter((id) => typeof id === 'string' && id !== '') : [];
		const out = new Map();
		if (ids.length === 0) return out;
		const query = service(this.ctx, 'sessionQuery');
		if (query && typeof query.readTitleSnapshots === 'function') {
			try {
				const rows = await query.readTitleSnapshots(ids);
				if (Array.isArray(rows)) {
					for (const row of rows) {
						const id = row?.sessionId ?? row?.id ?? row?.session?.id;
						const title = row?.value?.title?.title ?? row?.title?.title ?? row?.snapshot?.title ?? row?.title;
						if (typeof id === 'string' && typeof title === 'string' && title.trim() !== '') out.set(id, title);
					}
				}
			} catch { /* fall through to per-id reads */ }
		}
		const missing = ids.filter((id) => !out.has(id));
		if (missing.length > 0) {
			const settled = await Promise.allSettled(missing.map((id) => this.readTitle(id)));
			settled.forEach((result, index) => {
				if (result.status === 'fulfilled' && typeof result.value === 'string' && result.value.trim() !== '') {
					out.set(missing[index], result.value);
				}
			});
		}
		return out;
	}

	/** Workspace registry entries: { id, path, title, ... }. Never throws. */
	async listWorkspaces() {
		try {
			const registry = service(this.ctx, 'workspaceRegistry');
			if (!registry || typeof registry.list !== 'function') return [];
			const list = await registry.list();
			return Array.isArray(list) ? list : [];
		} catch { return []; }
	}

	/**
	 * Full raw session log (including history compacted out of the model's
	 * current surface). Falls back to the surface snapshot if unavailable.
	 */
	async readSessionLog(sessionId) {
		const query = service(this.ctx, 'sessionQuery');
		if (!query) throw new Error('DSH sessionQuery недоступен');
		let snapshot = null;
		if (typeof query.readSession === 'function') {
			try { snapshot = await query.readSession(sessionId); } catch (error) {
				if (typeof query.readSurface !== 'function') throw error;
			}
		}
		if (!snapshot) {
			if (typeof query.readSurface !== 'function') throw new Error('DSH sessionQuery недоступен');
			const surface = await query.readSurface(sessionId);
			return {
				session: surface?.session ?? null,
				events: Array.isArray(surface?.events) ? surface.events : [],
				inheritedEventCount: surface?.inheritedEventCount ?? 0,
				capturedThroughSeq: surface?.capturedThroughSeq ?? null,
			};
		}
		return snapshot;
	}

	/** Passive live state of a session, without resuming it. */
	async sessionState(sessionId) {
		try {
			const controller = service(this.ctx, 'sessionController');
			if (!controller || typeof controller.state !== 'function') return null;
			const state = await controller.state({ sessionId }, AbortSignal.timeout(15_000));
			if (!state || typeof state !== 'object') return null;
			return {
				running: state.running === true,
				active: state.active === true,
				queue: Array.isArray(state.queue) ? state.queue.length : 0,
				pendingInput: Array.isArray(state.pendingInput) ? state.pendingInput : [],
			};
		} catch { return null; }
	}

	/** Subscribe to public session events. Returns a disposer. */
	subscribeSessionEvents(handler) {
		if (typeof this.ctx?.on !== 'function' || typeof handler !== 'function') return () => {};
		try {
			const off = this.ctx.on('session/event', (session, event) => {
				try { handler(String(session?.id ?? session?.sessionId ?? ''), event, session); } catch { /* listener must not throw */ }
			});
			return typeof off === 'function' ? off : () => {};
		} catch { return () => {}; }
	}

	// ───────────────────── remote chats: catalogs ─────────────────────

	/** Agent presets available for a new session: [{ id, title }]. */
	async listAgentPresets() {
		try {
			const presets = service(this.ctx, 'agentPresets');
			if (!presets || typeof presets.list !== 'function') return [];
			const rows = await presets.list();
			if (!Array.isArray(rows)) return [];
			return rows
				.filter((row) => row && typeof row.id === 'string' && row.broken === undefined)
				.map((row) => ({ id: row.id, title: typeof row.name === 'string' && row.name ? row.name : row.id }));
		} catch { return []; }
	}

	/** Permission presets as DSH itself shows them, including live `auto`. */
	async permissionCatalog() {
		try {
			const presets = service(this.ctx, 'permissionPresets');
			if (!presets || typeof presets.catalog !== 'function') return null;
			const catalog = presets.catalog();
			if (!catalog || !Array.isArray(catalog.options)) return null;
			return {
				defaultPreset: typeof catalog.defaultPreset === 'string' ? catalog.defaultPreset : null,
				options: catalog.options.map((option) => ({
					id: String(option?.value ?? option?.id ?? ''),
					title: String(option?.name ?? option?.title ?? option?.value ?? ''),
					description: typeof option?.description === 'string' ? option.description : null,
				})).filter((option) => option.id !== ''),
			};
		} catch { return null; }
	}

	/** Models and reasoning efforts that are currently routable. */
	async modelCatalog() {
		try {
			const controller = service(this.ctx, 'modelController');
			if (!controller || typeof controller.catalog !== 'function') return null;
			const catalog = await controller.catalog();
			if (!catalog || !Array.isArray(catalog.groups)) return null;
			const models = [];
			for (const group of catalog.groups) {
				const provider = String(group?.id ?? '');
				if (!provider) continue;
				for (const model of Array.isArray(group?.models) ? group.models : []) {
					const efforts = Array.isArray(model?.reasoning?.efforts)
						? model.reasoning.efforts.map((effort) => String(effort?.id ?? '')).filter(Boolean)
						: [];
					models.push({
						provider,
						model: String(model?.id ?? ''),
						title: String(model?.name ?? model?.id ?? ''),
						reasoning_efforts: efforts,
					});
				}
			}
			return {
				models: models.filter((model) => model.model !== ''),
				defaultSelection: catalog.default && typeof catalog.default === 'object' ? catalog.default : null,
			};
		} catch { return null; }
	}

	// ─────────────────── remote chats: live-session options ───────────────────

	/** Create a fresh ordinary visible session in an allowed folder. */
	async createSession({ cwd, agentPreset }) {
		const controller = service(this.ctx, 'sessionController');
		if (!controller || typeof controller.create !== 'function') throw new Error('DSH sessionController недоступен');
		const request = { cwd };
		if (typeof agentPreset === 'string' && agentPreset !== '') request.agentPreset = agentPreset;
		const created = await controller.create(request);
		const sessionId = created?.sessionId;
		if (typeof sessionId !== 'string' || sessionId === '') throw new Error('DSH не создал чат');
		return sessionId;
	}

	/** Resolve the live Agent of one session (resumes it through the public controller). */
	async resolveAgent(sessionId) {
		const controller = service(this.ctx, 'sessionController');
		if (!controller || typeof controller.resolveAgent !== 'function') throw new Error('DSH sessionController недоступен');
		const resolved = await controller.resolveAgent(sessionId);
		if (!resolved || !resolved.agent) {
			const code = resolved?.error?.code ?? '';
			const error = new Error(resolved?.error?.message ?? 'DSH не открыл сессию');
			if (code) error.code = code;
			throw error;
		}
		return resolved.agent;
	}

	/** Apply an installed permission preset (including live `auto`) to this session only. */
	async applyPermissionPreset(sessionId, name) {
		const presets = service(this.ctx, 'permissionPresets');
		if (!presets || typeof presets.set !== 'function') throw new Error('DSH permissionPresets недоступен');
		const agent = await this.resolveAgent(sessionId);
		const session = agent?.session ?? agent?.ctx?.session;
		if (!session) throw new Error('DSH не вернул живой чат для смены режима доступа');
		presets.set(session, name);
		const effective = typeof presets.current === 'function' ? presets.current(session) : name;
		if (effective !== name) throw new Error(`Режим доступа «${name}» не применился (DSH выбрал «${effective}»)`.slice(0, 300));
		return { applied: name };
	}

	/** Session-local model selection; never touches the user's global default. */
	async selectSessionModel(sessionId, selection) {
		const agent = await this.resolveAgent(sessionId);
		if (!agent?.model || typeof agent.model.select !== 'function') throw new Error('DSH не поддерживает выбор модели для чата');
		const chosen = { provider: selection.provider, model: selection.model };
		if (selection.reasoning_effort || selection.reasoningEffort) chosen.reasoningEffort = selection.reasoning_effort ?? selection.reasoningEffort;
		agent.model.select(chosen);
		const current = typeof agent.model.current === 'function' ? agent.model.current() : null;
		if (current && (current.provider !== chosen.provider || current.model !== chosen.model
			|| (current.reasoningEffort ?? null) !== (chosen.reasoningEffort ?? null))) {
			throw new Error('DSH не применил выбранную модель к чату');
		}
		return { applied: current ?? chosen };
	}

	/** All presets/modes/models currently available on this machine. */
	async availableLaunchOptions() {
		const [agentPresets, permissions, models] = await Promise.all([
			this.listAgentPresets(), this.permissionCatalog(), this.modelCatalog(),
		]);
		return { agentPresets, permissions, models };
	}

	// ───────────────────── remote chats: attachments ─────────────────────

	async readImageAttachment(ref) {
		const attachments = service(this.ctx, 'attachments');
		if (!attachments || typeof attachments.readImage !== 'function') throw new Error('DSH attachments недоступен');
		const stored = await attachments.readImage(ref);
		return { ref: stored?.ref ?? ref, data: stored?.data };
	}

	async readFileAttachment(ref) {
		const attachments = service(this.ctx, 'attachments');
		if (!attachments) throw new Error('DSH attachments недоступен');
		if (typeof attachments.readFileStream === 'function') {
			const chunks = [];
			for await (const chunk of attachments.readFileStream(ref)) chunks.push(Buffer.from(chunk));
			return Buffer.concat(chunks);
		}
		if (typeof attachments.readFile === 'function') {
			const stored = await attachments.readFile(ref);
			return Buffer.from(stored?.data ?? stored ?? []);
		}
		throw new Error('DSH attachments не умеет читать файлы');
	}

	async saveImageAttachment({ data, mediaType, name }) {
		const attachments = service(this.ctx, 'attachments');
		if (!attachments) throw new Error('DSH attachments недоступен');
		const input = { data, mediaType };
		if (typeof name === 'string' && name !== '') input.name = name;
		if (typeof attachments.saveImages === 'function') {
			const refs = await attachments.saveImages([input]);
			if (!Array.isArray(refs) || !refs[0]) throw new Error('DSH не сохранил изображение');
			return refs[0];
		}
		if (typeof attachments.saveImage === 'function') return attachments.saveImage(input);
		throw new Error('DSH attachments не умеет сохранять изображения');
	}

	async saveFileAttachment({ data, name }) {
		const attachments = service(this.ctx, 'attachments');
		if (!attachments || typeof attachments.saveFile !== 'function') throw new Error('DSH attachments недоступен');
		const input = { data };
		if (typeof name === 'string' && name !== '') input.name = name;
		return attachments.saveFile(input);
	}

	/**
	 * One direct streaming call with the default model. No session log is
	 * created; the prompt contains only bounded excerpts of recent work.
	 * @param {{ system: string, user: string, maxTokens?: number, timeoutMs?: number }} input
	 * @returns {Promise<string>}
	 */
	async askLlm({ system, user, maxTokens = 1400, timeoutMs = 120_000 }) {
		return (await this.askLlmDetail({ system, user, maxTokens, timeoutMs })).text;
	}

	/**
	 * Same call as askLlm, but keeps the stream finish kind so the analyzer can
	 * distinguish a truncated JSON answer (`max-tokens`) from prose and reduce
	 * its prompt on retry. `text` is still exactly the model-visible answer.
	 *
	 * @param {{ system: string, user: string, maxTokens?: number, timeoutMs?: number }} input
	 * @returns {Promise<{ text: string, finishKind: string|null }>}
	 */
	async askLlmDetail({ system, user, maxTokens = 1400, timeoutMs = 120_000 }) {
		const llm = service(this.ctx, 'llm');
		const defaults = service(this.ctx, 'agentDefaultModel');
		if (!llm || typeof llm.stream !== 'function') throw new Error('Сервис LLM недоступен');
		const selection = defaults?.currentSelection?.();
		if (!selection?.provider || !selection?.model) throw new Error('Модель по умолчанию не выбрана');
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		let text = '';
		let finish = null;
		try {
			for await (const chunk of llm.stream({
				provider: selection.provider,
				model: selection.model,
				...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
				system,
				messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
				maxTokens,
				signal: controller.signal,
			})) {
				if (chunk?.type === 'text-delta') text += chunk.text ?? '';
				else if (chunk?.type === 'block-end' && chunk.block?.type === 'text' && text === '') text = chunk.block.text ?? '';
				else if (chunk?.type === 'finish') finish = chunk.reason ?? null;
			}
		} catch (error) {
			if (error?.name === 'AbortError') throw new Error('Модель не ответила вовремя');
			throw error;
		} finally {
			clearTimeout(timer);
		}
		const kind = finish?.kind;
		if (kind === 'error' || kind === 'aborted') {
			throw new Error(finish?.failure?.message || `Модель не смогла ответить (${kind})`);
		}
		if (!text.trim()) throw new Error('Модель вернула пустой ответ');
		return { text: text.trim(), finishKind: finish?.kind ?? null };
	}

	/**
	 * Admit one text message into an existing ordinary DSH Session and wait for
	 * its turn to finish. sessionController.prompt resumes a cold session.
	 *
	 * @param {string} sessionId
	 * @param {string} text
	 * @param {number} timeoutMs
	 * @returns {Promise<{ok:boolean, error?:string}>}
	 */
	async promptAndAwaitTurn(sessionId, contentOrText, timeoutMs = 20 * 60_000, options = {}) {
		const controller = service(this.ctx, 'sessionController');
		if (!controller || typeof controller.prompt !== 'function') throw new Error('DSH sessionController недоступен');
		const requestId = typeof options.requestId === 'string' && options.requestId !== '' ? options.requestId : randomUUID();
		const content = typeof contentOrText === 'string'
			? [{ type: 'text', text: contentOrText }]
			: (Array.isArray(contentOrText) ? contentOrText : []);
		return await new Promise((resolve, reject) => {
			let sawOurs = false;
			let ourTurn = null;
			let liveTurn = null;
			let completed = false;
			let off = null;
			let timer = null;
			const cleanup = () => {
				if (off) { try { off(); } catch { /* ignore */ } off = null; }
				if (timer) { clearTimeout(timer); timer = null; }
			};
			const finish = (fn, value) => {
				if (completed) return;
				completed = true;
				cleanup();
				fn(value);
			};
			timer = setTimeout(() => {
				finish(reject, Object.assign(new Error('Агент не завершил ход за отведённое время'), { code: 'turn_timeout' }));
			}, timeoutMs);
			try {
				off = this.ctx.on('session/event', (session, event) => {
					if (String(session?.id ?? session?.sessionId) !== String(sessionId)) return;
					if (event?.type === 'turn/start') { liveTurn = event.data?.turn ?? null; return; }
					if (event?.type === 'user/message' && event.data?.source?.rpcId === requestId) {
						sawOurs = true;
						ourTurn = liveTurn;
						return;
					}
					if (event?.type === 'turn/end' && sawOurs && (ourTurn === null || event.data?.turn === ourTurn)) {
						const reason = event.data?.reason;
						if (reason?.kind === 'completed') finish(resolve, { ok: true, requestId, turn: event.data?.turn ?? null });
						else finish(resolve, { ok: false, error: describeReason(reason), code: reason?.kind || 'turn_failed', requestId, turn: event.data?.turn ?? null });
					}
				});
			} catch (error) {
				finish(reject, error);
				return;
			}
			let admission;
			try {
				admission = controller.prompt({
					sessionId,
					requestId,
					mode: 'queue',
					content,
				}, new AbortController().signal);
			} catch (error) {
				finish(reject, error);
				return;
			}
			admission.then((ack) => {
				if (ack?.accepted !== true) finish(reject, new Error('DSH не принял сообщение в чат'));
			}).catch((error) => finish(reject, error));
		});
	}

	/**
	 * Locate the turn that owns a prompt identified by its DSH rpcId/requestId.
	 * Passive: never wakes an Agent. Used after a restart to avoid resending.
	 *
	 * @returns {Promise<{found:boolean, ended?:boolean, turn?:number|null, reason?:any, userSeq?:number}>}
	 */
	async findPromptOutcome(sessionId, requestId) {
		const snapshot = await this.readSessionLog(sessionId);
		const events = [...(Array.isArray(snapshot?.events) ? snapshot.events : [])].sort((a, b) => Number(a.seq) - Number(b.seq));
		let userSeq = null;
		for (const event of events) {
			if (event?.type === 'user/message' && event.data?.source?.rpcId === requestId) { userSeq = Number(event.seq); break; }
		}
		if (userSeq === null) return { found: false };
		let turnNumber = null;
		let turnStartSeq = -1;
		for (const event of events) {
			if (event?.type === 'turn/start' && Number(event.seq) < userSeq && Number(event.seq) > turnStartSeq) {
				turnStartSeq = Number(event.seq);
				turnNumber = event.data?.turn ?? null;
			}
		}
		let endEvent = null;
		for (const event of events) {
			if (event?.type === 'turn/end' && Number(event.seq) > userSeq && (turnNumber === null || event.data?.turn === turnNumber)) {
				endEvent = event;
				break;
			}
		}
		if (endEvent) {
			const reason = endEvent.data?.reason;
			return { found: true, ended: true, turn: turnNumber, reason, userSeq, ok: reason?.kind === 'completed' };
		}
		return { found: true, ended: false, turn: turnNumber, userSeq };
	}

	/**
	 * After a restart: wait for the turn that owns requestId to finish. Checks
	 * the durable log before and after attaching the listener to close the race.
	 */
	async waitPromptOutcomeAfterRestart(sessionId, requestId, timeoutMs = 20 * 60_000) {
		const initial = await this.findPromptOutcome(sessionId, requestId);
		if (initial.found && initial.ended) {
			return initial.ok ? { ok: true, requestId, turn: initial.turn ?? null } : { ok: false, error: describeReason(initial.reason), code: initial.reason?.kind || 'turn_failed', requestId, turn: initial.turn ?? null };
		}
		return await new Promise((resolve) => {
			let done = false;
			let off = null;
			let timer = null;
			const finish = (value) => {
				if (done) return;
				done = true;
				if (off) { try { off(); } catch { /* ignore */ } }
				if (timer) clearTimeout(timer);
				resolve(value);
			};
			timer = setTimeout(() => finish({ ok: false, error: 'Агент не завершил ход за отведённое время', code: 'turn_timeout', requestId }), timeoutMs);
			try {
				off = this.ctx.on('session/event', (session, event) => {
					if (String(session?.id ?? session?.sessionId) !== String(sessionId)) return;
					if (event?.type !== 'turn/end') return;
					if (initial.turn !== null && initial.turn !== undefined && event.data?.turn !== initial.turn) return;
					const reason = event.data?.reason;
					if (reason?.kind === 'completed') finish({ ok: true, requestId, turn: event.data?.turn ?? null });
					else finish({ ok: false, error: describeReason(reason), code: reason?.kind || 'turn_failed', requestId, turn: event.data?.turn ?? null });
				});
			} catch (error) {
				finish({ ok: false, error: error?.message || String(error), code: 'subscribe_failed', requestId });
				return;
			}
			// Close the race: the turn may have ended between the first read and
			// the listener becoming active.
			void this.findPromptOutcome(sessionId, requestId).then((again) => {
				if (!again.found || !again.ended) return;
				if (again.ok) finish({ ok: true, requestId, turn: again.turn ?? null });
				else finish({ ok: false, error: describeReason(again.reason), code: again.reason?.kind || 'turn_failed', requestId, turn: again.turn ?? null });
			}).catch(() => {});
		});
	}

	/**
	 * Recovery probe after a crash between prompt admission and the local
	 * execution marker write: each delivered message ends with an opaque
	 * `[asqie-cmd:<uuid>]` line. Reading the surface is passive and does not
	 * wake an Agent. Returns false on any read error so the caller can decide
	 * conservatively.
	 */
	async hasDeliveredCommand(sessionId, commandId) {
		if (typeof sessionId !== 'string' || typeof commandId !== 'string') return false;
		try {
			const surface = await this.readSurface(sessionId);
			const marker = `[asqie-cmd:${commandId}]`;
			for (const event of Array.isArray(surface?.events) ? surface.events : []) {
				if (event?.type !== 'user/message' || event.data?.source?.kind !== 'user') continue;
				if (textOf(event.data?.content).includes(marker)) return true;
			}
			return false;
		} catch { return false; }
	}

	/**
	 * Deliver a command's message to the local chat. If the original chat is
	 * gone, open (once per project) a normal, visible fallback chat in the
	 * project folder and deliver there.
	 *
	 * @param {{ payload: any, text: string }} input
	 * @returns {Promise<{ok:boolean, error?:string, sessionId?:string, fallback?:boolean}>}
	 */
	async deliverCommand({ payload, text }) {
		const sessionId = typeof payload?.local_session_id === 'string' ? payload.local_session_id : '';
		if (!sessionId) return { ok: false, error: 'В команде нет local_session_id' };
		try {
			const result = await this.promptAndAwaitTurn(sessionId, text);
			return { ...result, sessionId };
		} catch (error) {
			const missing = /not-found/i.test(String(error?.code ?? '')) || /not found|not-found|не найден/i.test(String(error?.message ?? ''));
			if (!missing) return { ok: false, error: error?.message || String(error) };
			const local = payload?.local_project && typeof payload.local_project === 'object' ? payload.local_project : {};
			const projectPath = typeof local.project_path === 'string' && local.project_path.trim() !== '' ? local.project_path : '';
			const projectKey = typeof local.project_key === 'string' && local.project_key !== '' ? local.project_key : sessionId;
			if (!projectPath) return { ok: false, error: 'Исходный чат не найден, а путь проекта не передан — открыть запасной чат негде' };
			const isMissing = (cause) => /not-found/i.test(String(cause?.code ?? '')) || /not found|not-found|не найден/i.test(String(cause?.message ?? ''));
			const clearCache = () => this.store.update((state) => {
				if (state.fallbackSessions && typeof state.fallbackSessions === 'object') delete state.fallbackSessions[projectKey];
			});
			try {
				const fallback = await this.ensureFallbackSession(projectKey, projectPath, local.project_title || path.basename(projectPath));
				try {
					const result = await this.promptAndAwaitTurn(fallback, text);
					return { ...result, sessionId: fallback, fallback: true };
				} catch (missingAgain) {
					if (!isMissing(missingAgain)) throw missingAgain;
					// The cached fallback chat may have been deleted by the user: forget it and
					// open one fresh fallback chat for this project, once.
					clearCache();
					const recreated = await this.ensureFallbackSession(projectKey, projectPath, local.project_title || path.basename(projectPath));
					const result = await this.promptAndAwaitTurn(recreated, text);
					return { ...result, sessionId: recreated, fallback: true };
				}
			} catch (fallbackError) {
				return { ok: false, error: `Исходный чат не найден; запасной чат не помог: ${fallbackError?.message || fallbackError}` };
			}
		}
	}

	async ensureFallbackSession(projectKey, projectPath, projectTitle) {
		const controller = service(this.ctx, 'sessionController');
		const registry = service(this.ctx, 'workspaceRegistry');
		let stat;
		try { stat = fs.statSync(projectPath); } catch { throw new Error('Папка проекта недоступна'); }
		if (!stat.isDirectory()) throw new Error('Путь проекта не является папкой');
		const existing = this.store.read().fallbackSessions?.[projectKey];
		if (typeof existing === 'string' && existing !== '') return existing;
		let workspaceId;
		if (registry) {
			let workspace = await registry.resolveByPath?.(projectPath);
			if (!workspace) workspace = await registry.create?.(projectPath, projectTitle);
			workspaceId = workspace?.id;
		}
		const request = workspaceId ? { workspaceId } : { cwd: projectPath };
		const created = await controller.create(request);
		const sessionId = created?.sessionId;
		if (typeof sessionId !== 'string' || sessionId === '') throw new Error('DSH не создал запасной чат');
		this.store.update((state) => {
			if (!state.fallbackSessions || typeof state.fallbackSessions !== 'object') state.fallbackSessions = {};
			state.fallbackSessions[projectKey] = sessionId;
		});
		try { await controller.rename?.({ sessionId, title: `Asqie · ${projectTitle}` }); } catch { /* renaming is cosmetic */ }
		return sessionId;
	}
}
