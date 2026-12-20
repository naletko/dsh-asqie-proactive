/**
 * Durable local state for the Asqie Proactive host plugin.
 *
 * One JSON file, written atomically. It NEVER contains the device token: the
 * token lives in the separate secure TokenStore (safeStorage/Keychain/DPAPI or
 * an owner-only fallback file).
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DEFAULT_ANALYZE_EVERY_MINUTES, DEFAULT_LIVE_APPROVAL_MINUTES, DEFAULT_POLL_INTERVAL_MS, DEFAULT_SERVER_URL } from './contract.js';

export const STATE_VERSION = 1;

export function freshState() {
	return {
		version: STATE_VERSION,
		config: {
			serverUrl: DEFAULT_SERVER_URL,
			paused: false,
			autoSummarize: true,
			analyzeEveryMinutes: DEFAULT_ANALYZE_EVERY_MINUTES,
			pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
			initialLookbackHours: 24,
			maxSessionsPerAnalysis: 8,
			maxProposalsPerAnalysis: 3,
			liveApprovals: true,
			liveApprovalTtlMinutes: DEFAULT_LIVE_APPROVAL_MINUTES,
			userQuestions: true,
			// Remote chats are opt-in after the update: nothing is uploaded until
			// the user explicitly enables the master switch.
			remoteChatsEnabled: false,
			remoteChatsMaxParallel: 4,
			remoteChatTimeoutMinutes: 240,
			remoteChatSyncSeconds: 45,
			remoteChatProjects: [],
			remoteChatDeniedProjects: [],
			remoteChatProfiles: [{ id: 'default', title: 'Обычный', tier: 'standard', options: {} }],
			remoteChatDefaultProfileId: 'default',
		},
		device: null,
		projects: {},
		sessions: {},
		cursors: {},
		outbox: [],
		commands: {},
		changeRequests: {},
		// Minimal ids of remote live approvals this process still has to cancel
		// after an unclean shutdown. Never stores arguments, previews or tokens.
		livePending: [],
		// Minimal ids of remote user questions that may still need cancellation on
		// an unclean start: id, session, deadline only. Never question text/answers.
		userQuestionsPending: [],
		recentProposals: [],
		analysis: { lastRunAt: null, lastError: null, lastSummary: null, nextRunAt: null },
		poll: { lastPollAt: null, lastError: null, backoffMs: 0, nextPollAt: null, failures: 0 },
		fallbackSessions: {},
		// Remote chats: only ids, hashes, revisions and cursors. Never transcript
		// text, attachment bytes, local paths of attachments or tokens.
		remote: {
			serverIds: {},
			revisions: {},
			createdChats: {},
			originRequests: {},
			syncErrors: {},
			lastCatalogIds: [],
			capabilitiesAt: null,
			catalogAt: null,
		},
		stats: { requests: 0, entriesAccepted: 0, proposalsSent: 0, commandsCompleted: 0, lastSuccessAt: null },
	};
}

function atomicWrite(filePath, text) {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const temp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
	fs.writeFileSync(temp, text, { encoding: 'utf8', mode: 0o600 });
	try {
		fs.renameSync(temp, filePath);
	} catch (error) {
		try { fs.rmSync(temp, { force: true }); } catch { /* best-effort cleanup */ }
		throw error;
	}
}

function mergeLoaded(raw) {
	const base = freshState();
	if (!raw || typeof raw !== 'object') return { state: base, loadError: 'state file is not an object' };
	const state = {
		...base,
		...raw,
		config: { ...base.config, ...(raw.config && typeof raw.config === 'object' ? raw.config : {}) },
		analysis: { ...base.analysis, ...(raw.analysis && typeof raw.analysis === 'object' ? raw.analysis : {}) },
		poll: { ...base.poll, ...(raw.poll && typeof raw.poll === 'object' ? raw.poll : {}) },
		stats: { ...base.stats, ...(raw.stats && typeof raw.stats === 'object' ? raw.stats : {}) },
	};
	state.version = STATE_VERSION;
	if (!Array.isArray(state.outbox)) state.outbox = [];
	if (!Array.isArray(state.recentProposals)) state.recentProposals = [];
	if (!state.projects || typeof state.projects !== 'object') state.projects = {};
	if (!state.sessions || typeof state.sessions !== 'object') state.sessions = {};
	if (!state.cursors || typeof state.cursors !== 'object') state.cursors = {};
	if (!state.commands || typeof state.commands !== 'object') state.commands = {};
	if (!state.changeRequests || typeof state.changeRequests !== 'object') state.changeRequests = {};
	if (!Array.isArray(state.livePending)) state.livePending = [];
	if (!Array.isArray(state.userQuestionsPending)) state.userQuestionsPending = [];
	if (!state.remote || typeof state.remote !== 'object') state.remote = { ...base.remote };
	else state.remote = { ...base.remote, ...state.remote };
	if (!Array.isArray(state.config.remoteChatProjects)) state.config.remoteChatProjects = [];
	if (!Array.isArray(state.config.remoteChatDeniedProjects)) state.config.remoteChatDeniedProjects = [];
	if (!Array.isArray(state.config.remoteChatProfiles) || state.config.remoteChatProfiles.length === 0) {
		state.config.remoteChatProfiles = base.config.remoteChatProfiles;
	}
	return { state, loadError: null };
}

export class StateStore {
	/** @param {string} filePath absolute path to state.json */
	constructor(filePath) {
		this.filePath = filePath;
		this.loadError = null;
		this.state = freshState();
		this.load();
	}

	load() {
		try {
			if (!fs.existsSync(this.filePath)) { this.state = freshState(); this.loadError = null; return this.state; }
			const text = fs.readFileSync(this.filePath, 'utf8');
			const raw = JSON.parse(text);
			const merged = mergeLoaded(raw);
			this.state = merged.state;
			this.loadError = merged.loadError;
			if (this.loadError) this.#quarantine('invalid');
		} catch (error) {
			this.state = freshState();
			this.loadError = `state.json повреждён: ${error.message}`;
			this.#quarantine('corrupt');
		}
		return this.state;
	}

	#quarantine(reason) {
		try {
			const backup = `${this.filePath}.${reason}-${Date.now()}.bak`;
			fs.renameSync(this.filePath, backup);
		} catch { /* a failed quarantine must not block startup */ }
	}

	/** Current in-memory state. Treat as read-only outside update(). */
	read() {
		return this.state;
	}

	save() {
		atomicWrite(this.filePath, JSON.stringify(this.state, null, 2));
	}

	/**
	 * Apply a synchronous mutation to a structured clone; persist on success.
	 * @template T
	 * @param {(draft: ReturnType<typeof freshState>) => T} mutator
	 * @returns {T}
	 */
	update(mutator) {
		const draft = structuredClone(this.state);
		const result = mutator(draft);
		this.state = draft;
		this.save();
		return result;
	}

	/** Replace the state wholesale (used after pairing/disconnect). */
	replace(next) {
		this.state = next;
		this.save();
		return this.state;
	}

	/** Replace the state wholesale (used after a failed load or disconnect). */
	reset() {
		this.state = freshState();
		this.save();
	}
}

export function safeStateDir() {
	// One shared plugin state under the harness home. DSH_HOME is optional in
	// Desktop, where ~/.dsh is the documented default.
	const home = process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh');
	return path.join(home, 'asqie-proactive');
}
