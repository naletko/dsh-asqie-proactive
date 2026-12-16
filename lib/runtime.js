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
	async promptAndAwaitTurn(sessionId, text, timeoutMs = 20 * 60_000) {
		const controller = service(this.ctx, 'sessionController');
		if (!controller || typeof controller.prompt !== 'function') throw new Error('DSH sessionController недоступен');
		const requestId = randomUUID();
		return await new Promise((resolve, reject) => {
			let sawOurs = false;
			let admitted = false;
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
					if (event?.type === 'user/message' && event.data?.source?.rpcId === requestId) {
						sawOurs = true;
						return;
					}
					if (event?.type === 'turn/end' && sawOurs) {
						const reason = event.data?.reason;
						if (reason?.kind === 'completed') finish(resolve, { ok: true });
						else finish(resolve, { ok: false, error: describeReason(reason) });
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
					content: [{ type: 'text', text }],
				}, new AbortController().signal);
			} catch (error) {
				finish(reject, error);
				return;
			}
			admission.then((ack) => {
				admitted = ack?.accepted === true;
				if (!admitted) finish(reject, new Error('DSH не принял сообщение в чат'));
			}).catch((error) => finish(reject, error));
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
