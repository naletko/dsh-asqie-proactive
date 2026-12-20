/**
 * dsh-asqie-proactive — host half.
 *
 * A private, local-first bridge between DeepSeek Harness and the Asqie
 * Proactive service at api.asqie.pro. The plugin owns pairing, the durable
 * outbox/inbox, local delivery into DSH chats, the background summarizer and
 * six agent tools. It never handles Web Push or PWA pages.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AsqieApiError } from './lib/api.js';
import { StateStore, safeStateDir } from './lib/store.js';
import { TokenStore, detectSafeStorageCodecSync, plainFileCodec } from './lib/token-store.js';
import { DshRuntime } from './lib/runtime.js';
import { AsqieService } from './lib/service.js';
import { createAsqieTools, loadDefineTool } from './lib/tools.js';
import { projectDescriptor, projectKeyForLabel } from './lib/projects.js';
import { truncateChars } from './lib/contract.js';
import { attachApprovalEvents } from './lib/approval-events.js';

const ROUTE_PREFIX = '/api/asqie-proactive';
const REQUEST_HEADER = 'x-asqie-proactive';
const MANIFEST = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const VERSION = typeof MANIFEST.version === 'string' ? MANIFEST.version : '0.0.0';

export const name = 'asqie-proactive';
// Cordis only exposes declared services on the plugin context. ctx.get() on an
// undeclared name returns undefined, which is exactly how the live Desktop
// taught this plugin that sessionController et al. must be declared here.
export const inject = [
	'webServer',
	'sessionController',
	'sessionQuery',
	'llm',
	'agentDefaultModel',
	'agents',
	'workspaceRegistry',
	'workingDirectory',
	// Used by the remote chats runtime. Without these declarations Cordis
	// returns undefined from ctx.get() and attachment upload / launch options
	// silently degrade (that caused attachment-only transcript sync to fail).
	'agentPresets',
	'permissionPresets',
	'modelController',
	'attachments',
];

function getService(ctx, serviceName) {
	try {
		const direct = ctx?.[serviceName];
		if (direct !== undefined) return direct;
		return typeof ctx?.get === 'function' ? ctx.get(serviceName) : undefined;
	} catch { return undefined; }
}

function isLocalRequest(req) {
	const address = req?.socket?.remoteAddress ?? '';
	const local = address === '' || address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
	if (!local) return false;
	const origin = req?.headers?.origin;
	if (typeof origin === 'string' && origin !== '') {
		if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(origin) && origin !== 'dsh-app://app' && !origin.startsWith('dsh-app://')) return false;
	}
	return true;
}

function sendJson(res, status, body) {
	const text = JSON.stringify(body);
	res.writeHead(status, {
		'Content-Type': 'application/json; charset=utf-8',
		'Content-Length': Buffer.byteLength(text),
		'Cache-Control': 'no-store',
	});
	res.end(text);
}

async function readJsonBody(req) {
	let size = 0;
	const chunks = [];
	for await (const chunk of req) {
		size += chunk.length;
		if (size > 256 * 1024) throw new Error('Слишком большой запрос');
		chunks.push(chunk);
	}
	if (chunks.length === 0) return {};
	try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Error('Некорректный JSON'); }
}

function attachTools(ctx, service, projectForAgent, log = () => {}) {
	ctx.inject(['tools'], (scope) => {
		let closed = false;
		const disposers = [];
		void loadDefineTool().then((defineTool) => {
			if (closed) return;
			if (!defineTool) { log('tools: defineTool is unavailable'); return; }
			for (const [index, tool] of createAsqieTools(defineTool, { service, projectForAgent }).entries()) {
				try {
					disposers.push(scope.effect(() => scope.tools.register(tool), `asqie-proactive: tool ${index}`));
					log(`tool registered: ${index}`);
				} catch (error) {
					// A single rejected definition must not prevent the rest from registering.
					log(`tool ${index} registration failed: ${error?.message || error}`);
					console.error(`[asqie-proactive] tool ${index} registration failed: ${error?.message || error}`);
				}
			}
		}).catch((error) => {
			log(`tools unavailable: ${error?.message || error}`);
			console.error(`[asqie-proactive] tools unavailable: ${error?.message || error}`);
		});
		return () => {
			closed = true;
			for (const dispose of disposers.splice(0)) {
				try { if (typeof dispose === 'function') dispose(); } catch { /* ignore */ }
			}
		};
	});
}

export function apply(ctx, _config = {}) {
	const stateDir = safeStateDir();
	fs.mkdirSync(stateDir, { recursive: true });
	const logPath = path.join(stateDir, 'plugin.log');
	const appendLog = (line) => {
		try {
			// Parser failures append a bounded raw-model preview (<= ~800 chars) for
			// local diagnosis, so a single service line may be longer than 500 chars.
			fs.appendFileSync(logPath, `${new Date().toISOString()} ${String(line).replace(/[\r\n]+/g, ' ').slice(0, 2200)}\n`, { encoding: 'utf8', mode: 0o600 });
		} catch { /* logging must never break the plugin */ }
	};
	appendLog(`apply ${VERSION}`);
	const store = new StateStore(path.join(stateDir, 'state.json'));
	// DSH Desktop runs in Electron; prefer OS-protected safeStorage there.
	// CLI/Web under plain Node has no Electron module and uses an owner-only file.
	const codec = detectSafeStorageCodecSync() ?? plainFileCodec();
	const tokenStore = new TokenStore({ dir: stateDir, codec });
	const runtime = new DshRuntime(ctx, { store, logger: appendLog });
	const service = new AsqieService({ store, tokenStore, runtime, version: VERSION });
	service.log = (line) => { appendLog(line); try { console.error(`[asqie-proactive] ${line}`); } catch { /* ignore */ } };

	const projectForAgent = async (agent) => {
		const sessionId = String(agent?.id ?? agent?.session?.id ?? agent?.session?.header?.id ?? '');
		let cwd = '';
		try {
			const directory = getService(ctx, 'workingDirectory');
			if (directory && typeof directory.get === 'function' && agent?.session) cwd = directory.get(agent.session) || '';
		} catch { /* fall through */ }
		if (!cwd) cwd = agent?.session?.header?.cwd ?? agent?.session?.cwd ?? '';
		const project = typeof cwd === 'string' && cwd.trim() !== ''
			? projectDescriptor(cwd)
			: { project_key: projectKeyForLabel(sessionId || 'dsh'), project_title: 'DSH' };
		return { sessionId, project };
	};

	try { attachTools(ctx, service, projectForAgent, appendLog); } catch (error) { appendLog(`attachTools failed: ${error?.message || error}`); }

	// Live approvals: public events only. prepend keeps this pass-through ahead
	// of the stock browser answerer, and it always calls next() so the local
	// DSH card continues to work. The snapshot listener never changes a decision.
	const cwdForExecution = (exec) => {
		let cwd = typeof exec?.host?.cwd === 'string' ? exec.host.cwd : '';
		if (!cwd) {
			try {
				const directory = getService(ctx, 'workingDirectory');
				if (directory && typeof directory.get === 'function' && exec?.agent?.session) cwd = directory.get(exec.agent.session) || '';
			} catch { /* fall through */ }
		}
		if (!cwd) cwd = exec?.agent?.session?.header?.cwd ?? exec?.agent?.session?.cwd ?? '';
		return typeof cwd === 'string' ? cwd : '';
	};
	try {
		ctx.effect(() => attachApprovalEvents(ctx, service, { resolveCwd: cwdForExecution }), 'asqie-proactive: live approval events');
	} catch (error) { appendLog(`approval events unavailable: ${error?.message || error}`); }

	ctx.effect(() => {
		service.start();
		return () => service.stop();
	}, 'asqie-proactive: scheduler');

	ctx.effect(() => ctx.webServer.register({
		kind: 'prefix',
		path: ROUTE_PREFIX,
		handler: async (req, res) => {
			// Default webServer admission applies (authenticated same-origin Peer).
			if (!isLocalRequest(req)) return sendJson(res, 403, { ok: false, error: 'Только локальные запросы этого DSH' });
			if (req.headers?.[REQUEST_HEADER] !== '1') return sendJson(res, 403, { ok: false, error: 'Нет обязательного заголовка запроса' });
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			const route = url.pathname.slice(ROUTE_PREFIX.length) || '/';
			const method = req.method || 'GET';
			try {
				if (method === 'GET' && route === '/state') {
					return sendJson(res, 200, { ok: true, ...service.summary() });
				}
				if (method !== 'POST') return sendJson(res, 404, { ok: false, error: 'Не найдено' });
				let body;
				try { body = await readJsonBody(req); } catch (error) { return sendJson(res, 400, { ok: false, error: error.message }); }
				if (route === '/pair') {
					const summary = await service.pair({ code: body.code, name: body.name, serverUrl: body.serverUrl });
					return sendJson(res, 200, { ok: true, ...summary });
				}
				if (route === '/disconnect') {
					const summary = await service.disconnect();
					return sendJson(res, 200, { ok: true, ...summary });
				}
				if (route === '/config') {
					const summary = await service.updateConfig(body);
					return sendJson(res, 200, { ok: true, ...summary });
				}
				if (route === '/pause') {
					const summary = await service.updateConfig({ paused: body.paused === true });
					return sendJson(res, 200, { ok: true, ...summary });
				}
				if (route === '/check') {
					let result;
					try { result = await service.checkNow(); }
					catch (error) {
						service.noteAuthFailure(error);
						return sendJson(res, 200, { ok: false, error: service.humanError(error), ...service.summary() });
					}
					if (!result.ok) return sendJson(res, 200, { ok: false, error: result.error, ...result.summary });
					return sendJson(res, 200, { ok: true, ...result.summary });
				}
				if (route === '/analyze') {
					const result = await service.analyzeNow();
					if (!result.ok) return sendJson(res, 200, { ok: false, error: result.error || 'Анализ не выполнен', ...(result.summary || service.summary()) });
					return sendJson(res, 200, { ok: true, entries: result.entries, proposals: result.proposals, sessions: result.sessions, ...(result.summary || service.summary()) });
				}
				return sendJson(res, 404, { ok: false, error: 'Не найдено' });
			} catch (error) {
				const text = error instanceof AsqieApiError ? service.humanError(error) : (error?.message || String(error));
				return sendJson(res, 400, { ok: false, error: truncateChars(text, 2000) });
			}
		},
	}), 'asqie-proactive: local settings routes');
}
