/**
 * Pure normalizer for the visible remote-chat transcript.
 *
 * Input: raw DSH session events as returned by the public
 * `sessionQuery.readSession()` / `readSurface()` APIs. Output: only what a
 * person actually sees in a normal chat — user messages and the final visible
 * assistant answer of each completed turn, with descriptors for visible
 * attachments. Reasoning, tool calls/results, attempts, system/developer
 * messages and sub-agent chatter never leave this module.
 *
 * No DSH services here. The one non-pure input is `options.cwd`, used only to
 * recognise local Markdown links; the caller resolves and reads their bytes.
 */
import path from 'node:path';

export const TRANSCRIPT_TEXT_LIMIT = 1_000_000;
export const MAX_ATTACHMENTS_PER_MESSAGE = 20;
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 100 * 1024 * 1024;

const IMAGE_EXT = new Map([
	['png', 'image/png'],
	['jpg', 'image/jpeg'],
	['jpeg', 'image/jpeg'],
	['webp', 'image/webp'],
	['gif', 'image/gif'],
]);
const IMAGE_MEDIA_TYPES = new Set(IMAGE_EXT.values());

/** Join only visible text blocks, preserving everything exactly as stored. */
export function textOfBlocks(blocks) {
	if (!Array.isArray(blocks)) return '';
	let out = '';
	for (const block of blocks) {
		if (block && block.type === 'text' && typeof block.text === 'string') out += block.text;
	}
	return out;
}

/** ISO timestamp from a DSH Unix-ms event time. */
export function isoFromEventTime(time) {
	const ms = Number(time);
	if (!Number.isFinite(ms) || ms <= 0) return null;
	const date = new Date(ms);
	return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function isSafeRelativePath(cwd, absolutePath) {
	const root = path.resolve(cwd);
	const relative = path.relative(root, absolutePath);
	return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

function posixRelative(cwd, absolutePath) {
	try {
		return path.relative(path.resolve(cwd), absolutePath).split(path.sep).join('/');
	} catch { return path.basename(absolutePath); }
}

function guessImageMime(name) {
	const ext = path.extname(String(name || '')).slice(1).toLowerCase();
	return IMAGE_EXT.get(ext) ?? null;
}

function blockDescriptor(block) {
	const attachment = block?.attachment;
	if (!attachment || typeof attachment !== 'object') return null;
	if (block.type === 'image') {
		const mime = typeof attachment.mediaType === 'string' ? attachment.mediaType : 'image/png';
		const kind = IMAGE_MEDIA_TYPES.has(mime) ? 'image' : 'file';
		return {
			kind,
			name: typeof attachment.name === 'string' && attachment.name.trim() !== '' ? attachment.name : 'image',
			mime_type: mime,
			bytes: Number.isFinite(Number(attachment.bytes)) ? Number(attachment.bytes) : null,
			width: Number.isFinite(Number(attachment.width)) ? Number(attachment.width) : null,
			height: Number.isFinite(Number(attachment.height)) ? Number(attachment.height) : null,
			sha256: null,
			source_path: null,
			_priority: 0,
			_source: { type: 'attachment', blockType: 'image', ref: attachment },
		};
	}
	if (block.type === 'file') {
		return {
			kind: 'file',
			name: typeof attachment.name === 'string' && attachment.name.trim() !== '' ? attachment.name : 'file',
			mime_type: null,
			bytes: Number.isFinite(Number(attachment.bytes)) ? Number(attachment.bytes) : null,
			sha256: null,
			source_path: null,
			_priority: 0,
			_source: { type: 'attachment', blockType: 'file', ref: attachment },
		};
	}
	return null;
}

function messageBlockAttachments(content) {
	const out = [];
	if (!Array.isArray(content)) return out;
	for (const block of content) {
		if (!block || (block.type !== 'image' && block.type !== 'file')) continue;
		const descriptor = blockDescriptor(block);
		if (descriptor) out.push(descriptor);
	}
	return out;
}

/**
 * Find local Markdown links (`[x](path)`, `![alt](path)`). External URLs,
 * anchors and non-file schemes are not attachments. Returns targets in text
 * order, preserving duplicates so the caller can decide how to dedupe.
 */
export function extractLocalLinks(text) {
	const links = [];
	if (typeof text !== 'string' || text === '') return links;
	const re = /!?\[[^\]]*\]\(\s*(<[^>\n]+>|[^)\s]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\s*\)/g;
	let match;
	while ((match = re.exec(text)) !== null) {
		let target = match[1];
		if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1);
		target = target.trim();
		if (!target || target.startsWith('#') || target.startsWith('//')) continue;
		if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) {
			const scheme = target.slice(0, target.indexOf(':')).toLowerCase();
			if (!(scheme === 'file' && /^file:\/\//i.test(target))) continue;
			if (scheme === 'file') {
				try { target = decodeURIComponent(target.replace(/^file:\/\//i, '')); } catch { continue; }
			} else {
				continue;
			}
		}
		let decoded = target;
		try { decoded = decodeURIComponent(target); } catch { /* keep raw */ }
		decoded = decoded.replace(/[?#].*$/, '');
		if (!decoded) continue;
		links.push({ index: match.index, target: decoded });
	}
	return links;
}

function pathDescriptor(rawPath, { cwd, via, presentPaths }) {
	const absolute = path.isAbsolute(rawPath) ? path.normalize(rawPath) : path.resolve(cwd || '.', rawPath);
	const inside = cwd ? isSafeRelativePath(cwd, absolute) : false;
	const explicitlyPresented = presentPaths.has(absolute) || presentPaths.has(path.resolve(rawPath));
	if (via === 'markdown' && !inside && !explicitlyPresented) {
		// Never read arbitrary absolute paths from model text. Keep the link as
		// text and let the UI show the explicit "attachment unavailable" notice.
		return { refused: true };
	}
	const name = path.basename(absolute);
	const mime = guessImageMime(name);
	const sourcePath = inside ? posixRelative(cwd, absolute) : path.basename(absolute);
	return {
		kind: mime ? 'image' : 'file',
		name,
		mime_type: mime,
		bytes: null,
		width: null,
		height: null,
		sha256: null,
		source_path: sourcePath,
		_priority: via === 'markdown' ? 1 : 2,
		_source: { type: 'path', path: absolute, via },
		_displayPath: sourcePath,
	};
}

function dedupeKey(descriptor) {
	if (!descriptor) return null;
	const source = descriptor._source;
	if (source?.type === 'attachment') return `att:${source.blockType}:${source.ref?.attachmentId ?? ''}`;
	if (source?.type === 'path') return `path:${path.normalize(source.path)}`;
	return null;
}

function emptyTurn(turn) {
	return { turn, startSeq: null, endSeq: null, ended: false, endReason: null, assistants: [], presents: [], startOrder: 0 };
}

/**
 * @typedef {object} NormalizeOptions
 * @property {string} [cwd] workspace folder used to resolve local links
 * @property {(rpcId: string) => (string|null)} [resolveOriginRunId] maps a
 *   plugin requestId to the Asqie run id it was sent for
 */

/**
 * Normalize a raw DSH event array into visible messages.
 *
 * @param {any[]} events
 * @param {NormalizeOptions} [options]
 * @returns {{ messages: any[], errors: Array<{seq:number, code:string, source_path?:string}> }}
 */
export function normalizeTranscript(events, options = {}) {
	const cwd = typeof options.cwd === 'string' ? options.cwd : '';
	const resolveOriginRunId = typeof options.resolveOriginRunId === 'function' ? options.resolveOriginRunId : () => null;

	// Seq is the stable identity. De-duplicate a repeated event and sort.
	const bySeq = new Map();
	for (const event of Array.isArray(events) ? events : []) {
		if (!event || typeof event !== 'object') continue;
		const seq = Number(event.seq);
		if (!Number.isInteger(seq) || seq <= 0) continue;
		if (!bySeq.has(seq)) bySeq.set(seq, event);
	}
	const ordered = [...bySeq.values()].sort((a, b) => Number(a.seq) - Number(b.seq));

	const turns = new Map();
	let activeTurn = null;
	for (const event of ordered) {
		const seq = Number(event.seq);
		if (event.type === 'turn/start') {
			const number = Number(event.data?.turn ?? 0);
			const turn = turns.get(number) ?? emptyTurn(number);
			turn.startSeq = seq;
			turn.startOrder = seq;
			turns.set(number, turn);
			activeTurn = turn;
		} else if (event.type === 'turn/end') {
			const number = Number(event.data?.turn ?? activeTurn?.turn ?? 0);
			const turn = turns.get(number) ?? emptyTurn(number);
			turn.endSeq = seq;
			turn.ended = true;
			turn.endReason = event.data?.reason ?? null;
			if (!turns.has(number)) turns.set(number, turn);
			if (activeTurn === turn) activeTurn = null;
		} else if (event.type === 'assistant/message') {
			const number = Number(event.data?.turn ?? 0);
			const turn = turns.get(number) ?? emptyTurn(number);
			turn.assistants.push(event);
			if (!turns.has(number)) turns.set(number, turn);
		} else if (event.type === 'deliverables/presented') {
			const number = Number(event.data?.turn ?? activeTurn?.turn ?? 0);
			const turn = turns.get(number) ?? emptyTurn(number);
			turn.presents.push(event);
			if (!turns.has(number)) turns.set(number, turn);
		}
	}

	const messages = [];
	const errors = [];

	// User messages: real human input only, from any point in the raw log
	// (including turns that were compacted out of the model's current surface).
	for (const event of ordered) {
		if (event.type !== 'user/message') continue;
		if (event.data?.source?.kind !== 'user') continue;
		const seq = Number(event.seq);
		const text = textOfBlocks(event.data?.content);
		const attachments = messageBlockAttachments(event.data?.content);
		if (text.trim() === '' && attachments.length === 0) continue;
		let turn = null;
		for (const candidate of turns.values()) {
			if (candidate.startSeq !== null && candidate.startSeq < seq
				&& (candidate.endSeq === null || candidate.endSeq > seq)) {
				turn = candidate.turn;
			}
		}
		const rpcId = typeof event.data?.source?.rpcId === 'string' ? event.data.source.rpcId : '';
		const originRunId = rpcId ? (resolveOriginRunId(rpcId) ?? null) : null;
		messages.push({
			seq, role: 'user', text,
			created_at: isoFromEventTime(event.time),
			turn,
			origin_run_id: typeof originRunId === 'string' && originRunId !== '' ? originRunId : null,
			attachments,
			attachment_errors: [],
		});
	}

	// Assistant: exactly one final bubble per completed turn.
	for (const turn of [...turns.values()].sort((a, b) => (a.startOrder ?? 0) - (b.startOrder ?? 0))) {
		if (!turn.ended) continue; // a running turn shows status, never a partial answer
		if (turn.assistants.length === 0) continue;
		const last = turn.assistants[turn.assistants.length - 1];
		const content = last.data?.message?.content;
		const text = textOfBlocks(content);
		const hasText = text.trim() !== '';

		// Files explicitly presented in this turn are visible attachments.
		const presentPaths = new Set();
		for (const presentEvent of turn.presents) {
			const files = Array.isArray(presentEvent.data?.files) ? presentEvent.data.files : [];
			for (const file of files) {
				if (!file || typeof file.path !== 'string' || file.path === '') continue;
				const absolute = path.isAbsolute(file.path) ? path.normalize(file.path) : path.resolve(cwd || '.', file.path);
				presentPaths.add(absolute);
			}
		}

		const turnErrors = [];
		const collected = [];
		const pushDescriptor = (descriptor) => {
			if (!descriptor) return;
			const key = dedupeKey(descriptor);
			if (key && collected.some((item) => dedupeKey(item) === key)) return;
			collected.push(descriptor);
		};
		for (const descriptor of messageBlockAttachments(content)) pushDescriptor(descriptor);
		for (const link of extractLocalLinks(text)) {
			const descriptor = pathDescriptor(link.target, { cwd, via: 'markdown', presentPaths });
			if (descriptor?.refused) {
				turnErrors.push({ code: 'attachment_unavailable', source_path: link.target });
				continue;
			}
			pushDescriptor(descriptor);
		}
		// Only explicit presentables whose path was reported in this turn.
		for (const presentEvent of turn.presents) {
			const files = Array.isArray(presentEvent.data?.files) ? presentEvent.data.files : [];
			for (const file of files) {
				if (!file || typeof file.path !== 'string' || file.path === '') continue;
				pushDescriptor(pathDescriptor(file.path, { cwd, via: 'present', presentPaths }));
			}
		}

		if (!hasText && collected.length === 0) continue; // no answer at all

		const attachments = collected.slice(0, MAX_ATTACHMENTS_PER_MESSAGE);
		if (collected.length > MAX_ATTACHMENTS_PER_MESSAGE) {
			turnErrors.push({ code: 'attachment_too_many' });
		}
		messages.push({
			seq: Number(last.seq), role: 'assistant', text,
			created_at: isoFromEventTime(last.time),
			turn: turn.turn,
			origin_run_id: null,
			attachments,
			attachment_errors: turnErrors,
		});
	}

	messages.sort((a, b) => a.seq - b.seq);
	for (const message of messages) {
		for (const error of message.attachment_errors) {
			errors.push({ seq: message.seq, ...error });
		}
	}
	return { messages, errors };
}

/** Strip internal descriptor fields; a server attachment id is required. */
export function publicAttachment(descriptor, id, extra = {}) {
	const out = {
		id,
		kind: descriptor.kind === 'image' ? 'image' : 'file',
		name: typeof descriptor.name === 'string' && descriptor.name !== '' ? descriptor.name : 'file',
		mime_type: typeof descriptor.mime_type === 'string' && descriptor.mime_type !== '' ? descriptor.mime_type : 'application/octet-stream',
		bytes: Number(descriptor.bytes) || 0,
		sha256: descriptor.sha256 ?? null,
	};
	if (out.kind === 'image') {
		if (Number.isFinite(Number(descriptor.width))) out.width = Number(descriptor.width);
		if (Number.isFinite(Number(descriptor.height))) out.height = Number(descriptor.height);
	}
	if (typeof descriptor.source_path === 'string' && descriptor.source_path !== '') out.source_path = descriptor.source_path;
	if (extra && typeof extra === 'object') Object.assign(out, extra);
	return out;
}

/** Transport DTO for one normalized message. Unknown fields are dropped. */
export function transportMessage(message) {
	const out = {
		seq: Number(message.seq),
		role: message.role,
		text: message.text,
		created_at: message.created_at ?? null,
		turn: Number.isInteger(message.turn) ? message.turn : null,
		origin_run_id: message.role === 'user' && message.origin_run_id ? message.origin_run_id : null,
		attachments: (message.attachments ?? []).map((attachment) => ({ ...attachment })),
	};
	if (Array.isArray(message.attachment_errors) && message.attachment_errors.length > 0) {
		out.attachment_errors = message.attachment_errors;
	}
	return out;
}
