/**
 * In-process mock of the Asqie Proactive device API, following
 * docs/PROACTIVE-AGENT-PLUGIN-CONTRACT.md v1.0. It is intentionally small but
 * enforces the parts that matter to the plugin: auth, idempotency, content
 * hash, versions, inbox delivery and the ack state machine.
 */
import http from 'node:http';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { computeContentHash, computeLiveApprovalHash, computeUserQuestionHash } from '../lib/canonical.js';
import { normalizeUserQuestions } from '../lib/user-questions.js';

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

async function readMultipart(req) {
	const chunks = [];
	for await (const chunk of req) chunks.push(chunk);
	const buffer = Buffer.concat(chunks);
	const contentType = String(req.headers['content-type'] || '');
	const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
	if (!match) return null;
	const boundary = match[1] || match[2];
	const separator = Buffer.from(`--${boundary}`);
	let index = buffer.indexOf(separator);
	const out = { fields: {}, file: null };
	while (index >= 0) {
		const start = index + separator.length;
		if (buffer.slice(start, start + 2).toString() === '--') break;
		const next = buffer.indexOf(separator, start);
		if (next < 0) break;
		let part = buffer.slice(start, next);
		if (part.slice(0, 2).toString() === '\r\n') part = part.slice(2);
		if (part.slice(-2).toString() === '\r\n') part = part.slice(0, -2);
		const headerEnd = part.indexOf('\r\n\r\n');
		if (headerEnd >= 0) {
			const headerText = part.slice(0, headerEnd).toString('utf8');
			const content = part.slice(headerEnd + 4);
			const nameMatch = /name="([^"]*)"/i.exec(headerText);
			const fileMatch = /filename="([^"]*)"/i.exec(headerText);
			const typeMatch = /content-type:\s*([^\r\n]+)/i.exec(headerText);
			const field = nameMatch ? nameMatch[1] : '';
			if (fileMatch) out.file = { field, name: fileMatch[1], type: typeMatch ? typeMatch[1].trim() : 'application/octet-stream', data: content };
			else out.fields[field] = content.toString('utf8');
		}
		index = next;
	}
	return out;
}

export class MockAsqieServer {
	constructor(options = {}) {
		this.clock = typeof options.clock === 'function' ? options.clock : () => Date.now();
		this.users = new Map();
		this.workspaces = new Map();
		this.devices = new Map();
		this.tokens = new Map();
		this.pairCodes = new Map();
		this.entries = new Map();
		this.proposals = new Map();
		this.changeRequests = new Map();
		this.liveApprovals = new Map();
		this.userQuestions = new Map();
		this.projects = new Map();
		this.commands = new Map();
		this.chatCapabilities = new Map();
		this.chats = new Map();
		this.chatMessages = new Map();
		this.transcriptStaging = new Map();
		this.chatAttachments = new Map();
		this.runs = new Map();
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

	now() { return this.clock(); }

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

	/** Current live_approval object (tests read it directly). */
	getLiveApproval(id) {
		return this.liveApprovals.get(`${this.workspace.id}:${id}`)?.current ?? null;
	}

	#liveRecord(device, id) {
		const record = this.liveApprovals.get(`${device.workspaceId}:${id}`);
		return record && record.deviceId === device.id ? record : null;
	}

	#liveLazyExpire(record) {
		if (!record) return;
		const la = record.current;
		const expiresMs = Date.parse(la.expires_at);
		if (!Number.isFinite(expiresMs) || expiresMs > this.now()) return;
		const nowIso = iso(this.now());
		if (la.status === 'pending') {
			la.status = 'expired'; la.updated_at = nowIso; la.resolved_at = nowIso;
		} else if (la.status === 'approved' && la.delivery_status !== 'started' && la.delivery_status !== 'delivered') {
			la.status = 'expired'; la.delivery_status = null; la.updated_at = nowIso; la.resolved_at = nowIso;
		} else if (la.status === 'rejected' && la.delivery_status !== 'delivered' && la.delivery_status !== 'failed') {
			la.delivery_status = 'failed'; la.delivery_message = 'Срок доставки истёк'; la.updated_at = nowIso; la.resolved_at = nowIso;
		}
	}

	/** Simulate the PWA decision endpoint for a live approval. */
	decideLive(liveId, { version, content_hash, decision } = {}) {
		const record = this.liveApprovals.get(`${this.workspace.id}:${liveId}`);
		if (!record) return { status: 404, body: failure('not_found', 'Live approval not found') };
		this.#liveLazyExpire(record);
		const la = record.current;
		if (decision !== 'approve' && decision !== 'reject') return { status: 422, body: failure('validation_error', 'Unknown decision') };
		if (la.last_decision === decision && ['approved', 'rejected', 'allowed'].includes(la.status)) {
			return { status: 200, body: { live_approval: la, command_id: la.last_command_id, server_time: iso(this.now()) } };
		}
		if (la.status === 'expired') return { status: 409, body: { ...failure('expired', 'Live approval expired'), live_approval: la } };
		if (la.status !== 'pending') return { status: 409, body: { ...failure('already_decided', 'Already decided'), live_approval: la } };
		if (Number(version) !== Number(la.version) || content_hash !== la.content_hash) {
			return { status: 409, body: { ...failure('version_conflict', 'Version or hash mismatch'), live_approval: la } };
		}
		const nowIso = iso(this.now());
		const decisionId = randomUUID();
		la.status = decision === 'approve' ? 'approved' : 'rejected';
		la.delivery_status = 'queued';
		la.decided_at = nowIso;
		la.updated_at = nowIso;
		la.decision_id = decisionId;
		la.last_decision = decision;
		const command = this.createCommand(record.deviceId, decision === 'approve' ? 'live_approval.approve' : 'live_approval.reject', {
			live_approval_id: la.id, version: la.version, content_hash: la.content_hash, decision_id: decisionId,
			expires_at: la.expires_at, tool_name: la.tool_name, title: la.title,
			local_session_id: la.local_session_id, project: null,
			local_project: { project_key: la.project_key, project_title: la.project_title ?? null, project_path: la.project_path ?? null },
		});
		la.last_command_id = command.id;
		record.decisions.push({ id: decisionId, decision, createdAt: nowIso });
		return { status: 200, body: { live_approval: la, command_id: command.id, server_time: nowIso } };
	}

	/** Current user_question object (tests read it directly). */
	getUserQuestion(id) {
		return this.userQuestions.get(`${this.workspace.id}:${id}`)?.current ?? null;
	}

	#userQuestionRecord(device, id) {
		const record = this.userQuestions.get(`${device.workspaceId}:${id}`);
		return record && record.deviceId === device.id ? record : null;
	}

	#userQuestionLazyExpire(record) {
		if (!record) return;
		const uq = record.current;
		if (uq.status !== 'pending') return;
		const expiresMs = Date.parse(uq.expires_at);
		if (Number.isFinite(expiresMs) && expiresMs <= this.now()) {
			uq.status = 'expired'; uq.updated_at = iso(this.now()); uq.resolved_at = iso(this.now());
		}
	}

	/** Simulate the PWA answers endpoint for a user question. */
	answerUserQuestion(questionId, { version, content_hash, answers } = {}) {
		const record = this.userQuestions.get(`${this.workspace.id}:${questionId}`);
		if (!record) return { status: 404, body: failure('not_found', 'User question not found') };
		this.#userQuestionLazyExpire(record);
		const uq = record.current;
		const answersJson = JSON.stringify(answers);
		if (uq.status === 'answered') {
			if (Number(version) === Number(uq.version) && content_hash === uq.content_hash && answersJson === JSON.stringify(uq.last_answers)) {
				return { status: 200, body: { user_question: uq, command_id: uq.last_command_id, server_time: iso(this.now()) } };
			}
			return { status: 409, body: { ...failure('already_answered', 'Already answered'), user_question: uq } };
		}
		if (uq.status === 'expired') return { status: 409, body: { ...failure('expired', 'User question expired'), user_question: uq } };
		if (uq.status !== 'pending') return { status: 409, body: { ...failure('already_answered', 'Not pending'), user_question: uq } };
		if (Number(version) !== Number(uq.version) || content_hash !== uq.content_hash) {
			return { status: 409, body: { ...failure('version_conflict', 'Version or hash mismatch'), user_question: uq } };
		}
		if (!Array.isArray(answers)) return { status: 422, body: failure('validation_error', 'answers must be an array') };
		const nowIso = iso(this.now());
		const answerId = randomUUID();
		uq.status = 'answered';
		uq.delivery_status = 'queued';
		uq.updated_at = nowIso;
		uq.answered_at = nowIso;
		uq.answer_id = answerId;
		uq.last_answers = structuredClone(answers);
		const command = this.createCommand(record.deviceId, 'user_question.answer', {
			user_question_id: uq.id, version: uq.version, content_hash: uq.content_hash, answer_id: answerId,
			expires_at: uq.expires_at, answers: structuredClone(answers), local_session_id: uq.local_session_id,
			project: null,
			local_project: { project_key: uq.project_key, project_title: uq.project_title ?? null, project_path: uq.project_path ?? null },
		});
		uq.last_command_id = command.id;
		record.answers = structuredClone(answers);
		return { status: 200, body: { user_question: uq, command_id: command.id, server_time: nowIso } };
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
		let body = {};
		let multipart = null;
		if (method !== 'GET' && method !== 'HEAD') {
			if (/^multipart\/form-data/i.test(String(req.headers['content-type'] || ''))) {
				multipart = await readMultipart(req);
				if (!multipart) return json(res, 400, failure('validation_error', 'Malformed multipart'));
			} else {
				body = await readBody(req);
			}
		}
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
					device_token: token, server_time: iso(this.now()),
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
					workspace: this.workspace, access: this.user.access, server_time: iso(this.now()),
				});
			}
			if (method === 'GET' && pathname === '/device/projects') {
				const projects = [...this.projects.entries()].filter(([key]) => key.startsWith(`${workspaceId}:${device.id}:`)).map(([, value]) => ({ ...value, timekeeping_project: null }));
				return json(res, 200, { projects });
			}
			if (method === 'GET' && pathname === '/device/inbox') {
				const commands = [...this.commands.values()]
					.filter((c) => c.deviceId === device.id && ['queued', 'delivered'].includes(c.status))
					.filter((c) => {
						if (c.type === 'user_question.answer') {
							const record = this.userQuestions.get(`${workspaceId}:${c.payload?.user_question_id}`);
							this.#userQuestionLazyExpire(record);
							const uq = record?.current;
							if (!uq) return false;
							return uq.status === 'answered' && ['queued', 'started'].includes(uq.delivery_status);
						}
						if (c.type !== 'live_approval.approve' && c.type !== 'live_approval.reject') return true;
						const record = this.liveApprovals.get(`${workspaceId}:${c.payload?.live_approval_id}`);
						this.#liveLazyExpire(record);
						const la = record?.current;
						if (!la) return false;
						const expected = c.type === 'live_approval.approve' ? 'approved' : 'rejected';
						return la.status === expected && ['queued', 'started'].includes(la.delivery_status);
					})
					.sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(0, 50);
				for (const c of commands) { if (c.status === 'queued') c.status = 'delivered'; c.updatedAt = iso(); }
				return json(res, 200, {
					commands: commands.map((c) => ({ id: c.id, type: c.type, created_at: c.createdAt, payload: c.payload })),
					server_time: iso(this.now()),
				});
			}
			if (method === 'POST' && pathname === '/device/user-questions') {
				const bad = (fields) => json(res, 422, failure('validation_error', 'Invalid user question', fields));
				if (typeof body.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.id)) return bad({ id: 'Expected UUID v4' });
				for (const field of ['project_key', 'local_session_id', 'tool_name', 'title']) {
					if (typeof body[field] !== 'string' || body[field].trim() === '') return bad({ [field]: 'Required non-empty string' });
				}
				let questions;
				try { questions = normalizeUserQuestions(body.questions); }
				catch (error) { return bad({ questions: error.message }); }
				const computed = computeUserQuestionHash({ ...body, questions });
				if (computed !== body.content_hash) return bad({ content_hash: 'Computed hash differs' });
				const key = `${workspaceId}:${body.id}`;
				const existing = this.userQuestions.get(key);
				if (existing) {
					if (existing.current.content_hash === computed) {
						this.#userQuestionLazyExpire(existing);
						return json(res, 200, { user_question: existing.current });
					}
					return json(res, 409, failure('version_conflict', 'Same id, different content'));
				}
				const nowMs = this.now();
				let expiresMs;
				if (body.expires_at !== undefined) {
					if (typeof body.expires_at !== 'string' || !Number.isFinite(Date.parse(body.expires_at))) return bad({ expires_at: 'Expected ISO date' });
					expiresMs = Date.parse(body.expires_at);
					if (expiresMs <= nowMs || expiresMs > nowMs + 60 * 60_000) return bad({ expires_at: 'Must be in the future and within 60 minutes' });
				} else expiresMs = nowMs + 60 * 60_000;
				const nowIso = iso(nowMs);
				const current = {
					id: body.id, project_key: body.project_key,
					project_title: body.project_title ?? null, project_path: body.project_path ?? null,
					local_session_id: body.local_session_id, session_title: body.session_title ?? null,
					tool_name: body.tool_name, title: body.title, questions, content_hash: computed,
					version: 1, status: 'pending', delivery_status: null, delivery_message: null,
					received_at: nowIso, updated_at: nowIso, answered_at: null, resolved_at: null,
					expires_at: iso(expiresMs), device_id: device.id, deviceId: device.id, last_answers: null, last_command_id: null,
				};
				this.userQuestions.set(key, { id: body.id, deviceId: device.id, current, answers: null });
				this.#touchProject(device, body);
				this.pushEvents.push({ type: 'user_question.created', id: body.id });
				return json(res, 201, { user_question: current });
			}
			const uqCancelMatch = /^\/device\/user-questions\/([^/]+)\/cancel$/.exec(pathname);
			if (uqCancelMatch && method === 'POST') {
				const record = this.#userQuestionRecord(device, decodeURIComponent(uqCancelMatch[1]));
				if (!record) return json(res, 404, failure('not_found', 'User question not found'));
				this.#userQuestionLazyExpire(record);
				const uq = record.current;
				if (uq.status === 'cancelled') return json(res, 200, { user_question: uq });
				if (uq.status === 'expired') return json(res, 409, failure('expired', 'User question expired'));
				if (uq.status === 'answered') return json(res, 409, failure('already_answered', 'Already answered'));
				if (uq.status !== 'pending') return json(res, 409, failure('invalid_state', `User question is ${uq.status}`));
				uq.status = 'cancelled'; uq.updated_at = iso(this.now()); uq.resolved_at = iso(this.now());
				return json(res, 200, { user_question: uq });
			}
			const uqGetMatch = /^\/device\/user-questions\/([^/]+)$/.exec(pathname);
			if (uqGetMatch && method === 'GET') {
				const record = this.#userQuestionRecord(device, decodeURIComponent(uqGetMatch[1]));
				if (!record) return json(res, 404, failure('not_found', 'User question not found'));
				this.#userQuestionLazyExpire(record);
				return json(res, 200, { user_question: record.current });
			}
			if (method === 'POST' && pathname === '/device/live-approvals') {
				const bad = (fields) => json(res, 422, failure('validation_error', 'Invalid live approval', fields));
				if (typeof body.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.id)) return bad({ id: 'Expected UUID v4' });
				for (const key of ['project_key', 'local_session_id', 'tool_name', 'title', 'summary', 'reason', 'preview_markdown']) {
					if (typeof body[key] !== 'string' || body[key].trim() === '') return bad({ [key]: 'Required non-empty string' });
				}
				if (computeLiveApprovalHash(body) !== body.content_hash) return bad({ content_hash: 'Computed hash differs' });
				const key = `${workspaceId}:${body.id}`;
				const existing = this.liveApprovals.get(key);
				if (existing) {
					if (existing.current.content_hash === body.content_hash) {
						this.#liveLazyExpire(existing);
						return json(res, 200, { live_approval: existing.current });
					}
					return json(res, 409, failure('version_conflict', 'Same id, different content'));
				}
				const nowMs = this.now();
				let expiresMs;
				if (body.expires_at !== undefined) {
					if (typeof body.expires_at !== 'string' || !Number.isFinite(Date.parse(body.expires_at))) return bad({ expires_at: 'Expected ISO date' });
					expiresMs = Date.parse(body.expires_at);
					if (expiresMs <= nowMs || expiresMs > nowMs + 60 * 60_000) return bad({ expires_at: 'Must be in the future and within 60 minutes' });
				} else expiresMs = nowMs + 15 * 60_000;
				const nowIso = iso(nowMs);
				const current = {
					...body, deviceId: device.id, version: 1, status: 'pending', delivery_status: null,
					delivery_message: null, received_at: nowIso, updated_at: nowIso, decided_at: null, resolved_at: null,
					expires_at: iso(expiresMs), decision_id: null,
				};
				this.liveApprovals.set(key, { id: body.id, deviceId: device.id, current, decisions: [] });
				this.#touchProject(device, body);
				this.pushEvents.push({ type: 'live_approval.created', id: body.id });
				return json(res, 201, { live_approval: current });
			}
			const liveCancelMatch = /^\/device\/live-approvals\/([^/]+)\/cancel$/.exec(pathname);
			if (liveCancelMatch && method === 'POST') {
				const record = this.#liveRecord(device, decodeURIComponent(liveCancelMatch[1]));
				if (!record) return json(res, 404, failure('not_found', 'Live approval not found'));
				this.#liveLazyExpire(record);
				const la = record.current;
				if (la.status === 'cancelled') return json(res, 200, { live_approval: la });
				if (la.status === 'expired') return json(res, 409, failure('expired', 'Live approval expired'));
				if (la.status !== 'pending') return json(res, 409, failure('already_decided', 'Already decided'));
				la.status = 'cancelled'; la.updated_at = iso(this.now()); la.resolved_at = iso(this.now());
				return json(res, 200, { live_approval: la });
			}
			const liveGetMatch = /^\/device\/live-approvals\/([^/]+)$/.exec(pathname);
			if (liveGetMatch && method === 'GET') {
				const record = this.#liveRecord(device, decodeURIComponent(liveGetMatch[1]));
				if (!record) return json(res, 404, failure('not_found', 'Live approval not found'));
				this.#liveLazyExpire(record);
				return json(res, 200, { live_approval: record.current });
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
				const isLiveCommand = command.type === 'live_approval.approve' || command.type === 'live_approval.reject';
				if (isLiveCommand) {
					const liveId = command.payload?.live_approval_id;
					const record = this.liveApprovals.get(`${workspaceId}:${liveId}`);
					this.#liveLazyExpire(record);
					const la = record?.current;
					if (!la && next !== 'failed' && next !== 'received') return json(res, 409, failure('invalid_state', 'Live approval not found'));
					if (la && next === 'started') {
						if (!Number.isFinite(Date.parse(command.payload.expires_at)) || Date.parse(command.payload.expires_at) <= this.now()) return json(res, 409, failure('expired', 'Approval expired'));
						const expected = command.type === 'live_approval.approve' ? 'approved' : 'rejected';
						if (la.status !== expected) return json(res, la.status === 'expired' ? 409 : 409, failure(la.status === 'expired' ? 'expired' : 'invalid_state', `Live approval is ${la.status}`));
						if (la.content_hash !== command.payload.content_hash || Number(la.version) !== Number(command.payload.version)) return json(res, 409, failure('invalid_state', 'Live approval version or hash mismatch'));
						la.delivery_status = 'started'; la.updated_at = iso(this.now());
					} else if (la && next === 'completed') {
						if (command.type === 'live_approval.approve') {
							if (la.status !== 'approved' && la.status !== 'allowed') return json(res, 409, failure('invalid_state', `Live approval is ${la.status}`));
							la.status = 'allowed';
						} else if (la.status !== 'rejected') return json(res, 409, failure('invalid_state', `Live approval is ${la.status}`));
						la.delivery_status = 'delivered'; la.updated_at = iso(this.now()); la.resolved_at = iso(this.now());
					} else if (la && next === 'failed') {
						la.delivery_message = body.message ?? null; la.updated_at = iso(this.now());
						if (command.type === 'live_approval.approve') {
							if (la.status === 'approved' || la.status === 'pending') {
								la.status = 'failed'; la.delivery_status = 'failed'; la.resolved_at = iso(this.now());
							}
						} else if (la.status === 'rejected') {
							la.delivery_status = 'failed'; la.resolved_at = iso(this.now());
						}
					}
				}
				const isUserQuestionCommand = command.type === 'user_question.answer';
				if (isUserQuestionCommand) {
					const uqId = command.payload?.user_question_id;
					const record = this.userQuestions.get(`${workspaceId}:${uqId}`);
					this.#userQuestionLazyExpire(record);
					const uq = record?.current;
					if (!uq && next !== 'failed' && next !== 'received') return json(res, 409, failure('invalid_state', 'User question not found'));
					if (uq && next === 'started') {
						if (!Number.isFinite(Date.parse(command.payload.expires_at)) || Date.parse(command.payload.expires_at) <= this.now()) return json(res, 409, failure('expired', 'User question expired'));
						if (uq.status !== 'answered') return json(res, uq.status === 'expired' ? 409 : 409, failure(uq.status === 'expired' ? 'expired' : 'invalid_state', `User question is ${uq.status}`));
						if (uq.content_hash !== command.payload.content_hash || Number(uq.version) !== Number(command.payload.version)) return json(res, 409, failure('invalid_state', 'User question version or hash mismatch'));
						uq.delivery_status = 'started'; uq.updated_at = iso(this.now());
					} else if (uq && next === 'completed') {
						if (uq.status !== 'answered') return json(res, 409, failure('invalid_state', `User question is ${uq.status}`));
						uq.delivery_status = 'delivered'; uq.updated_at = iso(this.now()); uq.resolved_at = iso(this.now());
					} else if (uq && next === 'failed') {
						uq.delivery_message = body.message ?? null; uq.updated_at = iso(this.now());
						if (uq.status === 'answered' && uq.delivery_status !== 'delivered') { uq.delivery_status = 'failed'; uq.resolved_at = iso(this.now()); }
					}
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

			// ───────────── remote chats (mock) ─────────────
			if (method === 'PUT' && pathname === '/device/chat-capabilities') {
				if (!body || typeof body !== 'object' || typeof body.enabled !== 'boolean') return json(res, 422, failure('validation_error', 'Bad chat capabilities'));
				this.chatCapabilities.set(device.id, { capabilities: body, updated_at: iso(this.now()) });
				return json(res, 200, { chat_capabilities: body, server_time: iso(this.now()) });
			}
			if (method === 'POST' && pathname === '/device/chats/sync') {
				const chats = Array.isArray(body.chats) ? body.chats : [];
				if (chats.length > 200) return json(res, 422, failure('validation_error', 'Too many chats'));
				const responseChats = [];
				for (const input of chats) {
					if (!input || typeof input.local_session_id !== 'string' || input.local_session_id === '') continue;
					const key = `${workspaceId}:${device.id}:${input.local_session_id}`;
					const existing = this.chats.get(key);
					const id = existing?.id ?? randomUUID();
					const chat = {
						...(existing ?? {}), ...input, id,
						workspace_id: workspaceId, device_id: device.id,
						transcript_revision: existing?.transcript_revision ?? null,
						synced_at: existing?.synced_at ?? null,
					};
					this.chats.set(key, chat);
					const run = input.created_by_command_id ? this.runs.get(`${workspaceId}:${input.created_by_command_id}`) : null;
					if (run && !run.chat_id) run.chat_id = id;
					responseChats.push({ id, local_session_id: input.local_session_id, stored_revision: chat.transcript_revision ?? null, synced_at: chat.synced_at ?? iso(this.now()) });
				}
				for (const gone of Array.isArray(body.removed_local_session_ids) ? body.removed_local_session_ids : []) {
					const key = `${workspaceId}:${device.id}:${gone}`;
					const existing = this.chats.get(key);
					if (existing) { this.chatMessages.delete(existing.id); }
					this.chats.delete(key);
				}
				return json(res, 200, { chats: responseChats, server_time: iso(this.now()) });
			}
			let chatMatch = /^\/device\/chats\/([^/]+)\/transcript$/.exec(pathname);
			if (method === 'POST' && chatMatch) {
				const chatId = decodeURIComponent(chatMatch[1]);
				const chat = [...this.chats.values()].find((item) => item.id === chatId && item.device_id === device.id);
				if (!chat) return json(res, 404, failure('not_found', 'Chat not found'));
				if (!body || typeof body.snapshot_id !== 'string' || !Array.isArray(body.messages)) return json(res, 422, failure('validation_error', 'Bad snapshot'));
				const stagingKey = `${chatId}:${body.snapshot_id}`;
				const staging = this.transcriptStaging.get(stagingKey) ?? { parts: new Map(), partsCount: Number(body.parts), revision: body.revision, running: body.running === true };
				if (!Number.isInteger(body.part) || body.part < 1 || body.part > Number(body.parts) || Number(body.parts) !== staging.partsCount) return json(res, 422, failure('validation_error', 'Bad parts'));
				staging.parts.set(body.part, body.messages);
				staging.running = body.running === true;
				this.transcriptStaging.set(stagingKey, staging);
				if (staging.parts.size < staging.partsCount) return json(res, 200, { complete: false });
				const messages = [];
				for (let part = 1; part <= staging.partsCount; part += 1) messages.push(...(staging.parts.get(part) ?? []));
				let prev = 0;
				for (const message of messages) {
					if (!Number.isInteger(message.seq) || message.seq <= prev) return json(res, 422, failure('validation_error', 'seq must strictly increase'));
					if (!['user', 'assistant'].includes(message.role)) return json(res, 422, failure('validation_error', 'Bad role'));
					if (typeof message.text !== 'string' || [...message.text].length > 1_000_000) return json(res, 413, failure('payload_too_large', 'Bad text'));
					prev = message.seq;
				}
				this.transcriptStaging.delete(stagingKey);
				this.chatMessages.set(chatId, messages);
				chat.transcript_revision = staging.revision;
				chat.running = staging.running;
				chat.message_count = messages.length;
				chat.synced_at = iso(this.now());
				return json(res, 200, { complete: true, stored_revision: chat.transcript_revision, synced_at: chat.synced_at, message_count: messages.length });
			}
			if (method === 'POST' && pathname === '/device/chat-attachments') {
				if (!multipart?.file) return json(res, 422, failure('validation_error', 'No file'));
				const data = multipart.file.data;
				const sha = createHash('sha256').update(data).digest('hex');
				let found = null;
				for (const item of this.chatAttachments.values()) {
					if (item.workspace_id === workspaceId && item.device_id === device.id && item.sha256 === sha) { found = item; break; }
				}
				if (!found) {
					const caps = this.chatCapabilities.get(device.id)?.capabilities;
					if (!caps?.attachments?.enabled) return json(res, 409, failure('chat_disabled', 'Attachments are disabled'));
					const image = data.length >= 4 && data[0] === 0x89 && data[1] === 0x50;
					found = {
						id: randomUUID(), workspace_id: workspaceId, device_id: device.id, kind: image ? 'image' : 'file',
						name: multipart.file.name || 'file', mime_type: multipart.file.type || 'application/octet-stream',
						bytes: data.length, sha256: sha, width: image ? 1 : null, height: image ? 1 : null,
						expires_at: iso(this.now() + 30 * 86400_000), data,
					};
					this.chatAttachments.set(found.id, found);
				}
				return json(res, 200, { attachment: this.#attachmentOut(found) });
			}
			chatMatch = /^\/device\/chat-attachments\/([^/]+)\/content$/.exec(pathname);
			if (method === 'GET' && chatMatch) {
				const item = this.chatAttachments.get(decodeURIComponent(chatMatch[1]));
				if (!item || item.workspace_id !== workspaceId) return json(res, 404, failure('attachment_not_found', 'Attachment not found'));
				if (Date.parse(item.expires_at) <= this.now()) return json(res, 404, failure('attachment_expired', 'Attachment expired'));
				res.writeHead(200, { 'Content-Type': item.mime_type });
				return res.end(item.data);
			}
			chatMatch = /^\/device\/chat-attachments\/([^/]+)$/.exec(pathname);
			if (method === 'GET' && chatMatch) {
				const item = this.chatAttachments.get(decodeURIComponent(chatMatch[1]));
				if (!item || item.workspace_id !== workspaceId) return json(res, 404, failure('attachment_not_found', 'Attachment not found'));
				return json(res, 200, { attachment: this.#attachmentOut(item) });
			}
			return json(res, 404, failure('not_found', 'Unknown route'));
		} catch (error) {
			return json(res, 500, failure('server_error', error.message || String(error)));
		}
	}

	#attachmentOut(item) {
		return {
			id: item.id, kind: item.kind, name: item.name, mime_type: item.mime_type, bytes: item.bytes,
			sha256: item.sha256, width: item.width ?? null, height: item.height ?? null,
			expires_at: item.expires_at, origin: 'dsh_attachment',
		};
	}

	/** Test helper: add a command addressed to a device. */
	createChatCommand(deviceId, type, payload) {
		const id = payload?.command_id ?? randomUUID();
		const command = {
			id, deviceId, type, payload: { ...payload, run_id: payload?.run_id ?? id }, status: 'queued',
			createdAt: iso(this.now()), updatedAt: iso(this.now()), attempts: 0, history: [],
		};
		this.commands.set(id, command);
		const workspaceId = this.devices.get(deviceId)?.workspaceId;
		if (workspaceId) this.runs.set(`${workspaceId}:${id}`, { id, device_id: deviceId, kind: type === 'chat.start' ? 'new_chat' : type === 'chat.message' ? 'message' : 'refresh', chat_id: payload?.chat_id ?? null, text: payload?.text ?? '', status: 'queued' });
		return command;
	}
}
