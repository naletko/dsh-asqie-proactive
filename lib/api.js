/**
 * Device-side HTTP client for api.asqie.pro /api/proactive/v1.
 *
 * Deliberately small: one request = one fetch, no hidden retry loop. Retries,
 * backoff and idempotency belong to the durable worker/outbox so a crash
 * cannot lose a side effect. Tokens are never logged or placed in URLs.
 */

export class AsqieApiError extends Error {
	/**
	 * @param {{ status?: number, code?: string, message?: string, fields?: Record<string,string>, retryAfterMs?: number, body?: unknown }} info
	 */
	constructor({ status = 0, code = 'network_error', message = 'Сервер недоступен', fields = {}, retryAfterMs = 0, body = undefined } = {}) {
		super(message);
		this.name = 'AsqieApiError';
		this.status = status;
		this.code = code;
		this.fields = fields && typeof fields === 'object' ? fields : {};
		this.retryAfterMs = retryAfterMs;
		this.body = body;
		this.retryable = status === 0 || status === 429 || status >= 500 || code === 'invalid_response';
	}
}

function retryAfterMs(response) {
	const raw = response.headers?.get?.('retry-after');
	if (!raw) return 0;
	const seconds = Number(raw);
	if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
	const at = Date.parse(raw);
	return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0;
}

function buildUrl(baseUrl, path, query) {
	const base = String(baseUrl ?? '').replace(/\/+$/, '');
	let url = `${base}${path.startsWith('/') ? path : `/${path}`}`;
	if (query && typeof query === 'object') {
		const params = new URLSearchParams();
		for (const [key, value] of Object.entries(query)) {
			if (value === undefined || value === null || value === '') continue;
			params.set(key, String(value));
		}
		const text = params.toString();
		if (text) url += `?${text}`;
	}
	return url;
}

export class AsqieApiClient {
	/**
	 * @param {{ baseUrl: string, token?: string|null, fetchImpl?: typeof fetch, timeoutMs?: number, pluginVersion?: string|null }} options
	 */
	constructor({ baseUrl, token = null, fetchImpl, timeoutMs = 25000, pluginVersion = null }) {
		this.baseUrl = String(baseUrl ?? '').replace(/\/+$/, '');
		this.token = token || null;
		this.fetchImpl = fetchImpl ?? globalThis.fetch;
		this.timeoutMs = timeoutMs;
		this.pluginVersion = typeof pluginVersion === 'string' && pluginVersion.trim() !== '' ? pluginVersion.trim() : null;
		if (typeof this.fetchImpl !== 'function') throw new Error('No fetch implementation available');
	}

	setToken(token) {
		this.token = token || null;
	}

	/**
	 * @param {string} method
	 * @param {string} path
	 * @param {unknown} [body]
	 * @param {{ auth?: boolean, query?: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal }} [options]
	 */
	async request(method, path, body, options = {}) {
		const { auth = true, query, timeoutMs = this.timeoutMs, signal } = options;
		if (auth && !this.token) {
			throw new AsqieApiError({ status: 401, code: 'invalid_token', message: 'Устройство не привязано' });
		}
		const headers = { Accept: 'application/json' };
		if (this.pluginVersion) headers['X-Plugin-Version'] = this.pluginVersion;
		if (body !== undefined) headers['Content-Type'] = 'application/json; charset=utf-8';
		if (auth) headers.Authorization = `Bearer ${this.token}`;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		const onAbort = () => controller.abort();
		if (signal) {
			if (signal.aborted) controller.abort();
			else signal.addEventListener('abort', onAbort, { once: true });
		}
		let response;
		try {
			response = await this.fetchImpl(buildUrl(this.baseUrl, path, query), {
				method,
				headers,
				body: body === undefined ? undefined : JSON.stringify(body),
				redirect: 'manual',
				signal: controller.signal,
			});
		} catch (cause) {
			clearTimeout(timer);
			if (signal) signal.removeEventListener('abort', onAbort);
			throw new AsqieApiError({
				status: 0,
				code: 'network_error',
				message: cause?.name === 'AbortError' ? 'Сервер не ответил вовремя' : 'Нет связи с сервером',
			});
		}
		clearTimeout(timer);
		if (signal) signal.removeEventListener('abort', onAbort);

		let text;
		try { text = await response.text(); } catch { throw new AsqieApiError({ status: 0, code: 'network_error', message: 'Обрыв связи при чтении ответа' }); }
		let parsed = null;
		if (text !== '') {
			try { parsed = JSON.parse(text); } catch {
				if (response.ok) throw new AsqieApiError({ status: response.status, code: 'invalid_response', message: 'Сервер вернул не JSON', retryable: true });
			}
		}
		if (!response.ok) {
			const remote = parsed && typeof parsed === 'object' && parsed.error && typeof parsed.error === 'object' ? parsed.error : {};
			throw new AsqieApiError({
				status: response.status,
				code: typeof remote.code === 'string' && remote.code ? remote.code : (response.status === 401 ? 'invalid_token' : 'http_error'),
				message: typeof remote.message === 'string' && remote.message ? remote.message : `HTTP ${response.status}`,
				fields: remote.fields && typeof remote.fields === 'object' ? remote.fields : {},
				retryAfterMs: retryAfterMs(response),
				body: parsed,
			});
		}
		return parsed;
	}

	/** Exchange a one-time pairing code for a device token. No Authorization header. */
	async pair(payload) {
		return this.request('POST', '/devices/pair', payload, { auth: false });
	}

	async me() {
		return this.request('GET', '/device/me');
	}

	async projects() {
		return this.request('GET', '/device/projects');
	}

	/** @param {object[]} entries 1..50 locally-validated entries */
	async postEntries(entries) {
		return this.request('POST', '/device/entries', { entries });
	}

	/** @param {object} proposal full proposal with a plugin-generated UUID */
	async createProposal(proposal) {
		return this.request('POST', '/device/proposals', proposal);
	}

	async createChangeRequest(changeRequest) {
		return this.request('POST', '/device/change-requests', changeRequest);
	}

	/** Create a live approval request; idempotent by its plugin-generated UUID. */
	async createLiveApproval(liveApproval) {
		return this.request('POST', '/device/live-approvals', liveApproval);
	}

	async getLiveApproval(id) {
		return this.request('GET', `/device/live-approvals/${encodeURIComponent(id)}`);
	}

	/** Cancel a still-pending live approval. `{}` is the documented body. */
	async cancelLiveApproval(id) {
		return this.request('POST', `/device/live-approvals/${encodeURIComponent(id)}/cancel`, {});
	}

	/** Create a free-text user question request; idempotent by its plugin UUID. */
	async createUserQuestion(userQuestion) {
		return this.request('POST', '/device/user-questions', userQuestion);
	}

	async getUserQuestion(id) {
		return this.request('GET', `/device/user-questions/${encodeURIComponent(id)}`);
	}

	/** Cancel a still-pending user question. `{}` is the documented body. */
	async cancelUserQuestion(id) {
		return this.request('POST', `/device/user-questions/${encodeURIComponent(id)}/cancel`, {});
	}

	/** @param {string} id @param {object} body includes base_version and full new snapshot, never id */
	async updateChangeRequest(id, body) {
		return this.request('PUT', `/device/change-requests/${encodeURIComponent(id)}`, body);
	}

	async getChangeRequest(id) {
		return this.request('GET', `/device/change-requests/${encodeURIComponent(id)}`);
	}

	async cancelChangeRequest(id) {
		return this.request('POST', `/device/change-requests/${encodeURIComponent(id)}/cancel`, {});
	}

	/** Answer immediately; never send `wait`. */
	async inbox() {
		return this.request('GET', '/device/inbox');
	}

	/** @param {string} id @param {{status: 'received'|'started'|'completed'|'failed', message?: string}} payload */
	async ack(id, payload) {
		return this.request('POST', `/device/commands/${encodeURIComponent(id)}/ack`, payload);
	}

	/** @param {{ cursor?: string, limit?: number, project_id?: string, project_key?: string, type?: 'entry'|'proposal', from?: string, to?: string, q?: string }} [query] */
	async feed(query = {}) {
		return this.request('GET', '/device/feed', undefined, { query });
	}

	// ───────────────────────── remote chats ─────────────────────────

	/** Publish the device's remote-chat capabilities snapshot. */
	async putChatCapabilities(capabilities) {
		return this.request('PUT', '/device/chat-capabilities', capabilities);
	}

	/** Upsert a batch (<= 200) of chat catalog rows and removals. */
	async syncChats(payload) {
		return this.request('POST', '/device/chats/sync', payload, { timeoutMs: 60000 });
	}

	/** Upload one message-bounded part of a transcript snapshot. */
	async postTranscript(chatId, payload) {
		return this.request('POST', `/device/chats/${encodeURIComponent(chatId)}/transcript`, payload, { timeoutMs: 120000 });
	}

	/**
	 * Upload attachment bytes from DSH (multipart). Returns
	 * `{ attachment: { id, kind, name, mime_type, bytes, sha256, width, height, expires_at } }`.
	 */
	async uploadChatAttachment({ data, name, mimeType }) {
		if (!this.token) throw new AsqieApiError({ status: 401, code: 'invalid_token', message: 'Устройство не привязано' });
		const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
		const form = new FormData();
		const blobType = typeof mimeType === 'string' && mimeType ? mimeType : 'application/octet-stream';
		form.append('file', new Blob([bytes], { type: blobType }), typeof name === 'string' && name ? name : 'attachment.bin');
		const headers = { Accept: 'application/json', Authorization: `Bearer ${this.token}` };
		if (this.pluginVersion) headers['X-Plugin-Version'] = this.pluginVersion;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 120000);
		let response;
		try {
			response = await this.fetchImpl(buildUrl(this.baseUrl, '/device/chat-attachments'), {
				method: 'POST', headers, body: form, signal: controller.signal,
			});
		} catch {
			throw new AsqieApiError({ status: 0, code: 'network_error', message: 'Нет связи с сервером при загрузке вложения' });
		} finally { clearTimeout(timer); }
		return this.#parseResponse(response, 'upload_attachment');
	}

	/** Metadata of one server attachment (for device-side import). */
	async getChatAttachment(id) {
		return this.request('GET', `/device/chat-attachments/${encodeURIComponent(id)}`);
	}

	/**
	 * Download attachment bytes for import into DSH. The endpoint may redirect
	 * to a short-lived signed object URL; redirects are followed here only.
	 */
	async downloadChatAttachment(id) {
		if (!this.token) throw new AsqieApiError({ status: 401, code: 'invalid_token', message: 'Устройство не привязано' });
		const headers = { Accept: '*/*', Authorization: `Bearer ${this.token}` };
		let response;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 120000);
		try {
			response = await this.fetchImpl(buildUrl(this.baseUrl, `/device/chat-attachments/${encodeURIComponent(id)}/content`), {
				method: 'GET', headers, redirect: 'follow', signal: controller.signal,
			});
		} catch {
			throw new AsqieApiError({ status: 0, code: 'network_error', message: 'Нет связи при скачивании вложения', retryable: true });
		} finally { clearTimeout(timer); }
		if (!response.ok) {
			const body = await response.text().catch(() => '');
			let remote = {};
			try { remote = JSON.parse(body)?.error ?? {}; } catch { /* not JSON */ }
			throw new AsqieApiError({
				status: response.status,
				code: typeof remote.code === 'string' && remote.code ? remote.code : 'attachment_unavailable',
				message: typeof remote.message === 'string' && remote.message ? remote.message : `HTTP ${response.status}`,
			});
		}
		const buffer = Buffer.from(await response.arrayBuffer());
		return { bytes: buffer, contentType: response.headers?.get?.('content-type') ?? null };
	}

	async #parseResponse(response, fallbackCode) {
		let text = '';
		try { text = await response.text(); } catch { /* ignore */ }
		let parsed = null;
		try { parsed = text ? JSON.parse(text) : null; } catch { /* ignore */ }
		if (!response.ok) {
			const remote = parsed && typeof parsed === 'object' && parsed.error && typeof parsed.error === 'object' ? parsed.error : {};
			throw new AsqieApiError({
				status: response.status,
				code: typeof remote.code === 'string' && remote.code ? remote.code : (response.status === 401 ? 'invalid_token' : fallbackCode),
				message: typeof remote.message === 'string' && remote.message ? remote.message : `HTTP ${response.status}`,
				fields: remote.fields && typeof remote.fields === 'object' ? remote.fields : {},
				retryAfterMs: retryAfterMs(response),
				body: parsed,
			});
		}
		if (text === '') return null;
		if (parsed === null) throw new AsqieApiError({ status: response.status, code: 'invalid_response', message: 'Сервер вернул не JSON' });
		return parsed;
	}
}
