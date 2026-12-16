/**
 * In-process mock of the Asqie Proactive device API, following
 * docs/PROACTIVE-AGENT-PLUGIN-CONTRACT.md v1.0. It is intentionally small but
 * enforces the parts that matter to the plugin: auth, idempotency, content
 * hash, versions, inbox delivery and the ack state machine.
 */
import http from 'node:http';
import { randomUUID, randomBytes } from 'node:crypto';
import { computeContentHash } from '../lib/canonical.js';

const PREFIX = '/api/proactive/v1';

function json(res, status, body, headers = {}) {
	const text = JSON.stringify(body);
	res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
	res.end(text);
}

function iso(ms = Date.now()) { return new Date(ms).toISOString(); }
function bool(v) { return v === true; }

async function readBody(req) {
	const chunks = [];
	for await (const chunk of req) chunks.push(chunk);
	if (chunks.length === 0) return {};
	try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return null; }
}

function failure(code, message, fields = {}) {
	return { error: { code, message, fields } };
}

export class MockAsqieServer {
	constructor() {
		this.users = new Map();
		this.workspaces = new Map();
		this.devices = new Map();
		this.tokens = new Map();
		this.pairCodes = new Map();
		this.entries = new Map();
		this.proposals = new Map();
		this.changeRequests = new Map();
		this.projects = new Map();
		this.commands = new Map();
		this.pushEvents = [];
		this.requests = [];
		this.user = {
			id: '0b0b0b0b-0000-4000-8000-000000000001',
			access: { active: true, until: null },
		};
		this.workspace = { id: 'c0a80101-0000-4000-8000-000000000001', title: 'Asqie' };
		this.users.set(this.user.id, this.user);
		this.workspaces.set(this.workspace.id, this.workspace);
		this.server = http.createServer((req, res) => { void this.#handle(req, res); });
		this.baseUrl = '';
	}

	async start() {
		await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
		const port = this.server.address().port;
		this.baseUrl = `http://127.0.0.1:${port}${PREFIX}`;
		return this.baseUrl;
	}

	async stop() {
		await new Promise((resolve) => this.server.close(resolve));
	}

	/** Create a one-time pairing code for the default user/workspace. */
	createPairingCode(code = 'ABCD-EFGH', ttlMs = 10 * 60_000) {
		this.pairCodes.set(code.toUpperCase(), { code: code.toUpperCase(), userId: this.user.id, workspaceId: this.workspace.id, expiresAt: Date.now() + ttlMs, used: false });
		return code;
	}

	setAccess(active, until = null) {
		this.user.access = { active: Boolean(active), until };
	}

	#auth(req) {
		const value = req.headers.authorization ?? '';
		const match = /^Bearer\s+(.+)$/i.exec(value);
		if (!match) return { error: [401, 'invalid_token'] };
		const token = match[1];
		const record = this.tokens.get(token);
		if (!record) return { error: [401, 'invalid_token'] };
		const device = this.devices.get(record.deviceId);
		if (!device || device.status === 'revoked') return { error: [401, 'invalid_token'] };
		return { token, record, device };
	}

	#touchProject(device, body) {
		if (!body || typeof body.project_key !== 'string') return;
		const key = `${device.workspaceId}:${device.id}:${body.project_key}`;
		const old = this.projects.get(key) ?? {};
		this.projects.set(key, {
			project_key: body.project_key,
			project_title: body.project_title ?? old.project_title ?? null,
			project_path: body.project_path ?? old.project_path ?? null,
			updated_at: iso(),
		});
	}

	#findInWorkspace(workspaceId, map, id) {
		return map.get(`${workspaceId}:${id}`);
	}

	#storeInWorkspace(workspaceId, map, id, value) {
		map.set(`${workspaceId}:${id}`, value);
	}

	createCommand(deviceId, type, payload) {
		const id = randomUUID();
		const command = {
			id, deviceId, type, payload, status: 'queued', createdAt: iso(), updatedAt: iso(), attempts: 0,
			history: [],
		};
		this.commands.set(id, command);
		return command;
	}

	/** Simulate the PWA's decision endpoint for a change request. */
	decide(crId, { version, content_hash, decision, comment = null }) {
		const workspaceId = this.workspace.id;
		const cr = this.#findInWorkspace(workspaceId, this.changeRequests, crId);
		if (!cr) return { status: 404, body: failure('not_found', 'Change request not found') };
		const current = cr.current;
		if (current.status === 'expired' || (current.status !== 'cancelled' && current.expires_at && Date.parse(current.expires_at) <= Date.now())) {
			current.status = 'expired';
			return { status: 409, body: failure('expired', 'Change request expired') };
		}
		if (current.status !== 'pending') return { status: 409, body: failure('already_decided', 'Already decided') };
		if (Number(version) !== Number(current.version) || content_hash !== current.content_hash) return { status: 409, body: failure('version_conflict', 'Version or hash mismatch') };
		const device = this.devices.get(cr.deviceId);
		const decisionId = randomUUID();
		const common = {
			change_request_id: crId, version: current.version, content_hash: current.content_hash,
			decision_id: decisionId, expires_at: current.expires_at, title: current.title,
			local_session_id: current.local_session_id, project: null,
			local_project: { project_key: current.project_key, project_title: current.project_title ?? null, project_path: current.project_path ?? null },
		};
		let command;
		if (decision === 'approve') {
			current.status = 'approved';
			command = this.createCommand(cr.deviceId, 'change.approve', { ...common, decision_id: decisionId });
		} else if (decision === 'reject') {
			current.status = 'rejected';
			command = this.createCommand(cr.deviceId, 'change.reject', { ...common, decision_id: decisionId, comment });
		} else if (decision === 'revise') {
			current.status = 'revision_requested';
			command = this.createCommand(cr.deviceId, 'change.revise', { ...common, decision_id: decisionId, text: comment });
		} else {
			return { status: 422, body: failure('validation_error', 'Unknown decision') };
		}
		current.decided_at = iso();
		cr.decisions.push({ id: decisionId, decision, version: current.version, content_hash: current.content_hash, comment, createdAt: iso(), commandId: command.id });
		return { status: 200, body: { ok: true, status: current.status, command_id: command.id } };
	}

	acceptProposal(proposalId) {
		const proposal = this.#findInWorkspace(this.workspace.id, this.proposals, proposalId);
		if (!proposal) return null;
		proposal.status = 'accepted';
		proposal.updated_at = iso();
		return this.createCommand(proposal.deviceId, 'proposal.accept', {
			proposal_id: proposal.id, local_session_id: proposal.local_session_id, project: null,
			local_project: { project_key: proposal.project_key, project_title: proposal.project_title ?? null, project_path: proposal.project_path ?? null },
			context: { title: proposal.title, summary: proposal.summary, why_now: proposal.why_now ?? null, suggested_action: proposal.suggested_action ?? null },
		});
	}

	replyProposal(proposalId, text) {
		const proposal = this.#findInWorkspace(this.workspace.id, this.proposals, proposalId);
		if (!proposal) return null;
		if (!['new', 'accepted', 'in_progress'].includes(proposal.status)) proposal.status = 'accepted';
		proposal.updated_at = iso();
		return this.createCommand(proposal.deviceId, 'proposal.reply', {
			proposal_id: proposal.id, local_session_id: proposal.local_session_id, project: null,
			local_project: { project_key: proposal.project_key, project_title: proposal.project_title ?? null, project_path: proposal.project_path ?? null },
			text,
			context: { title: proposal.title, summary: proposal.summary, why_now: proposal.why_now ?? null, suggested_action: proposal.suggested_action ?? null },
		});
	}

	#refreshProposalStatus(command) {
		const proposalId = command.payload?.proposal_id;
		if (!proposalId) return;
		const proposal = this.#findInWorkspace(this.workspace.id, this.proposals, proposalId);
		if (!proposal) return;
		const related = [...this.commands.values()].filter((c) => c.deviceId === command.deviceId && c.payload?.proposal_id === proposalId && ['received', 'started'].includes(c.status));
		if (command.status === 'started') proposal.status = 'in_progress';
		else if (command.status === 'completed' || command.status === 'failed') {
			if (related.length === 0) proposal.status = command.status === 'completed' ? 'completed' : 'failed';
		}
		proposal.updated_at = iso();
	}

	#refreshChangeStatus(command) {
		if (command.type !== 'change.approve') return;
		const cr = this.#findInWorkspace(this.workspace.id, this.changeRequests, command.payload.change_request_id);
		if (!cr) return;
		if (command.status === 'started') cr.current.status = 'applying';
		else if (command.status === 'completed') cr.current.status = 'applied';
		else if (command.status === 'failed') cr.current.status = 'failed';
		cr.current.updated_at = iso();
	}

	async #handle(req, res) {
		const url = new URL(req.url, 'http://127.0.0.1');
		if (!url.pathname.startsWith(PREFIX)) return json(res, 404, failure('not_found', 'Unknown route'));
		const pathname = url.pathname.slice(PREFIX.length) || '/';
		const method = req.method || 'GET';
		const body = method === 'GET' || method === 'HEAD' ? {} : await readBody(req);
		this.requests.push({ method, path: pathname, query: Object.fromEntries(url.searchParams), body: body ?? undefined });
		if (method !== 'GET' && body === null) return json(res, 400, failure('validation_error', 'Malformed JSON'));
		try {
			// Public pairing.
			if (method === 'POST' && pathname === '/devices/pair') {
				const code = String(body.code ?? '').trim().toUpperCase();
				const record = this.pairCodes.get(code);
				if (!record || record.used || record.expiresAt <= Date.now()) return json(res, 401, failure('invalid_pairing_code', 'Код неверный или истёк'));
				if (!this.user.access.active) return json(res, 403, failure('access_inactive', 'Доступ приостановлен'));
				if (typeof body.name !== 'string' || body.name.length < 1 || body.name.length > 100) return json(res, 422, failure('validation_error', 'Bad name'));
				record.used = true;
				const id = randomUUID();
				const token = `asq_test_${randomBytes(18).toString('hex')}`;
				const device = {
					id, workspaceId: record.workspaceId, userId: record.userId, name: body.name, platform: body.platform ?? 'windows',
					plugin_version: body.plugin_version ?? '0.1.0', status: 'active', created_at: iso(), last_seen_at: iso(),
				};
				this.devices.set(id, device);
				this.tokens.set(token, { deviceId: id });
				return json(res, 201, {
					device: { id, name: device.name, platform: device.platform, plugin_version: device.plugin_version, status: 'active', created_at: device.created_at },
					workspace: this.workspace, user: { id: this.user.id }, access: this.user.access,
					device_token: token, server_time: iso(),
				});
			}

			const auth = this.#auth(req);
			if (auth.error) return json(res, auth.error[0], failure(auth.error[1], 'Invalid or missing device token'));
			const { device } = auth;
			device.last_seen_at = iso();
			const workspaceId = device.workspaceId;
			if (!this.user.access.active && pathname !== '/device/me') return json(res, 403, failure('access_inactive', 'Доступ приостановлен'));

			if (method === 'GET' && pathname === '/device/me') {
				return json(res, 200, {
					device: { id: device.id, name: device.name, platform: device.platform, plugin_version: device.plugin_version, status: device.status, last_seen_at: device.last_seen_at, created_at: device.created_at },
					workspace: this.workspace, access: this.user.access, server_time: iso(),
				});
			}
			if (method === 'GET' && pathname === '/device/projects') {
				const projects = [...this.projects.entries()].filter(([key]) => key.startsWith(`${workspaceId}:${device.id}:`)).map(([, value]) => ({ ...value, timekeeping_project: null }));
				return json(res, 200, { projects });
			}
			if (method === 'GET' && pathname === '/device/inbox') {
				const commands = [...this.commands.values()]
					.filter((c) => c.deviceId === device.id && ['queued', 'delivered'].includes(c.status))
					.sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(0, 50);
				for (const c of commands) { if (c.status === 'queued') c.status = 'delivered'; c.updatedAt = iso(); }
				return json(res, 200, {
					commands: commands.map((c) => ({ id: c.id, type: c.type, created_at: c.createdAt, payload: c.payload })),
					server_time: iso(),
				});
			}
			let m = /^\/device\/commands\/([^/]+)\/ack$/.exec(pathname);
			if (method === 'POST' && m) {
				const command = this.commands.get(decodeURIComponent(m[1]));
				if (!command || command.deviceId !== device.id) return json(res, 404, failure('not_found', 'Command not found'));
				const next = body.status;
				if (!['received', 'started', 'completed', 'failed'].includes(next)) return json(res, 422, failure('validation_error', 'Bad status'));
				const allowed = { queued: ['received'], delivered: ['received'], received: ['started', 'failed'], started: ['completed', 'failed'], completed: [], failed: [], cancelled: [] };
				if (command.status === next) return json(res, 200, { command: { id: command.id, type: command.type, status: command.status } });
				if (!allowed[command.status]?.includes(next)) return json(res, 409, failure('invalid_transition', `Cannot go ${command.status} → ${next}`));
				if (command.type === 'change.approve' && next === 'started' && command.payload.expires_at && Date.parse(command.payload.expires_at) <= Date.now()) {
					return json(res, 409, failure('expired', 'Approval expired'));
				}
				command.status = next;
				command.updatedAt = iso();
				command.history.push({ status: next, at: command.updatedAt, message: body.message ?? null });
				this.#refreshProposalStatus(command);
				this.#refreshChangeStatus(command);
				return json(res, 200, { command: { id: command.id, type: command.type, status: command.status } });
			}
			if (method === 'POST' && pathname === '/device/entries') {
				if (!Array.isArray(body.entries) || body.entries.length < 1 || body.entries.length > 50) return json(res, 422, failure('validation_error', 'entries must contain 1..50 items'));
				const results = [];
				for (let index = 0; index < body.entries.length; index += 1) {
					const entry = body.entries[index];
					const key = `${workspaceId}:${entry?.id}`;
					if (entry && this.entries.has(key)) { results.push({ index, id: entry.id, status: 'duplicate' }); continue; }
					if (!entry || typeof entry.id !== 'string' || !['result', 'progress', 'note'].includes(entry.kind) || typeof entry.title !== 'string' || entry.title === '' || typeof entry.summary !== 'string' || entry.summary === '') {
						results.push({ index, id: entry?.id ?? null, status: 'rejected', error: { code: 'validation_error', message: 'Invalid entry', fields: { summary: 'Invalid or missing value' } } });
						continue;
					}
					this.entries.set(key, { ...entry, deviceId: device.id, received_at: iso(), receivedAtMs: Date.now() });
					this.#touchProject(device, entry);
					results.push({ index, id: entry.id, status: 'accepted' });
				}
				return json(res, 200, { results });
			}
			if (method === 'POST' && pathname === '/device/proposals') {
				const key = `${workspaceId}:${body?.id}`;
				const existing = this.proposals.get(key);
				if (existing) return json(res, 200, { proposal: existing });
				if (typeof body.id !== 'string' || typeof body.project_key !== 'string' || typeof body.local_session_id !== 'string' || typeof body.title !== 'string' || !body.title || typeof body.summary !== 'string' || !body.summary) return json(res, 422, failure('validation_error', 'Invalid proposal'));
				const now = iso();
				const proposal = { ...body, deviceId: device.id, status: 'new', received_at: now, updated_at: now };
				this.proposals.set(key, proposal);
				this.#touchProject(device, body);
				this.pushEvents.push({ type: 'proposal.created', id: body.id });
				return json(res, 201, { proposal });
			}
			if (method === 'POST' && pathname === '/device/change-requests') {
				const key = `${workspaceId}:${body?.id}`;
				const existing = this.changeRequests.get(key);
				if (existing) {
					return json(res, existing.current.content_hash === body.content_hash ? 200 : 409, existing.current.content_hash === body.content_hash ? { change_request: existing.current } : failure('version_conflict', 'Same id, different content'));
				}
				if (typeof body.id !== 'string' || typeof body.title !== 'string' || !Array.isArray(body.items) || body.items.length < 1 || typeof body.content_hash !== 'string') return json(res, 422, failure('validation_error', 'Invalid change request'));
				const computed = computeContentHash(body);
				if (computed !== body.content_hash) return json(res, 422, failure('validation_error', 'content_hash mismatch', { content_hash: 'Computed hash differs' }));
				const now = Date.now();
				const nowIso = iso(now);
				const current = {
					...body,
					deviceId: device.id, version: 1, status: 'pending', received_at: nowIso, updated_at: nowIso, decided_at: null,
					expires_at: body.expires_at ?? iso(now + 24 * 3600_000),
				};
				this.changeRequests.set(key, { id: body.id, deviceId: device.id, current, versions: [structuredClone(current)], decisions: [] });
				this.#touchProject(device, body);
				this.pushEvents.push({ type: 'change_request.created', id: body.id, version: 1 });
				return json(res, 201, { change_request: current });
			}
			m = /^\/device\/change-requests\/([^/]+)$/.exec(pathname);
			if (m && method === 'GET') {
				const cr = this.#findInWorkspace(workspaceId, this.changeRequests, decodeURIComponent(m[1]));
				if (!cr) return json(res, 404, failure('not_found', 'Change request not found'));
				if (['pending', 'revision_requested'].includes(cr.current.status) && cr.current.expires_at && Date.parse(cr.current.expires_at) <= Date.now()) {
					cr.current.status = 'expired'; cr.current.updated_at = iso();
				}
				return json(res, 200, { change_request: cr.current });
			}
			if (m && method === 'PUT') {
				const cr = this.#findInWorkspace(workspaceId, this.changeRequests, decodeURIComponent(m[1]));
				if (!cr) return json(res, 404, failure('not_found', 'Change request not found'));
				if (cr.deviceId !== device.id) return json(res, 403, failure('forbidden', 'Only the creator device may revise'));
				if (!['pending', 'revision_requested'].includes(cr.current.status)) return json(res, 409, failure(cr.current.status === 'expired' ? 'expired' : 'already_decided', 'Cannot edit in this status'));
				if (Number(body.base_version) !== Number(cr.current.version)) return json(res, 409, failure('version_conflict', 'base_version mismatch'));
				const computed = computeContentHash(body);
				if (computed !== body.content_hash) return json(res, 422, failure('validation_error', 'content_hash mismatch', { content_hash: 'Computed hash differs' }));
				const now = Date.now();
				const next = { ...cr.current, ...body, id: cr.id, deviceId: device.id, version: cr.current.version + 1, status: 'pending', decided_at: null, received_at: iso(now), updated_at: iso(now), expires_at: body.expires_at ?? iso(now + 24 * 3600_000) };
				delete next.base_version;
				cr.current = next;
				cr.versions.push(structuredClone(next));
				this.pushEvents.push({ type: 'change_request.created', id: cr.id, version: next.version });
				return json(res, 200, { change_request: next });
			}
			m = /^\/device\/change-requests\/([^/]+)\/cancel$/.exec(pathname);
			if (m && method === 'POST') {
				const cr = this.#findInWorkspace(workspaceId, this.changeRequests, decodeURIComponent(m[1]));
				if (!cr) return json(res, 404, failure('not_found', 'Change request not found'));
				if (cr.deviceId !== device.id) return json(res, 403, failure('forbidden', 'Only creator may cancel'));
				if (cr.current.status === 'cancelled') return json(res, 200, { change_request: cr.current });
				if (cr.current.status === 'expired' || (cr.current.status === 'pending' && cr.current.expires_at && Date.parse(cr.current.expires_at) <= Date.now())) {
					cr.current.status = 'expired';
					return json(res, 409, failure('expired', 'Change request expired'));
				}
				if (!['pending', 'revision_requested'].includes(cr.current.status)) return json(res, 409, failure('already_decided', 'Already decided'));
				cr.current.status = 'cancelled'; cr.current.updated_at = iso();
				return json(res, 200, { change_request: cr.current });
			}
			if (method === 'GET' && pathname === '/device/feed') {
				const items = [];
				for (const [key, entry] of this.entries) {
					if (!key.startsWith(`${workspaceId}:`)) continue;
					items.push({ type: 'entry', ...entry, occurred_at: entry.occurred_at, received_at: entry.received_at });
				}
				for (const [key, proposal] of this.proposals) {
					if (!key.startsWith(`${workspaceId}:`)) continue;
					items.push({ type: 'proposal', ...proposal });
				}
				items.sort((a, b) => String(b.occurred_at ?? b.created_at ?? b.received_at).localeCompare(String(a.occurred_at ?? a.created_at ?? a.received_at)));
				return json(res, 200, { items, next_cursor: null });
			}
			return json(res, 404, failure('not_found', 'Unknown route'));
		} catch (error) {
			return json(res, 500, failure('server_error', error.message || String(error)));
		}
	}
}
