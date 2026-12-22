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
import { DEFAULT_LIVE_APPROVAL_MINUTES, DEFAULT_POLL_INTERVAL_MS, DEFAULT_SERVER_URL } from './contract.js';
import {
	DEFAULT_ANALYSIS_QUIET_MINUTES, DEFAULT_MAX_IDEAS_PER_PROJECT_PER_DAY,
	cleanQuietMinutes, cleanMaxIdeasPerProjectPerDay,
} from './analysis-schedule.js';

export const STATE_VERSION = 1;
export const ANALYSIS_ENGINE_VERSION = 3;

export function freshState() {
	return {
		version: STATE_VERSION,
		config: {
			serverUrl: DEFAULT_SERVER_URL,
			paused: false,
			autoSummarize: true,
			// Background work is no longer a fixed-interval global timer. A
			// project is debriefed after its work goes quiet and only in cheap
			// DeepSeek hours unless the user explicitly asks for a manual run.
			analysisQuietMinutes: DEFAULT_ANALYSIS_QUIET_MINUTES,
			analysisOffPeakOnly: true,
			ideasEnabled: true,
			maxIdeasPerProjectPerDay: DEFAULT_MAX_IDEAS_PER_PROJECT_PER_DAY,
			pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
			initialLookbackHours: 24,
			maxSessionsPerAnalysis: 8,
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
		// Per-project activity/debrief/idea state. Only compact summaries and
		// timestamps live here; raw transcripts and reasoning never do.
		projectAnalysis: {},
		// Agent-submitted ideas waiting for the quiet/cheap-hours gate. They are
		// bounded normalized proposals, not raw transcript text.
		ideaCandidates: [],
		analysis: {
			lastRunAt: null, lastError: null, lastSummary: null, nextRunAt: null,
			engineVersion: ANALYSIS_ENGINE_VERSION, ideaMinActivityAt: 0,
			lastIdeaAt: null, lastIdeaError: null, lastIdeaReview: null,
		},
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
	// Compare the persisted version, not the merged one: the base defaults
	// already carry the current version and would hide an older state file.
	const persistedEngineVersion = raw.analysis && typeof raw.analysis === 'object'
		? raw.analysis.engineVersion
		: undefined;
	const state = {
		...base,
		...raw,
		config: { ...base.config, ...(raw.config && typeof raw.config === 'object' ? raw.config : {}) },
		analysis: { ...base.analysis, ...(raw.analysis && typeof raw.analysis === 'object' ? raw.analysis : {}) },
		poll: { ...base.poll, ...(raw.poll && typeof raw.poll === 'object' ? raw.poll : {}) },
		stats: { ...base.stats, ...(raw.stats && typeof raw.stats === 'object' ? raw.stats : {}) },
	};
	state.version = STATE_VERSION;
	state.config.analysisQuietMinutes = cleanQuietMinutes(state.config.analysisQuietMinutes, DEFAULT_ANALYSIS_QUIET_MINUTES);
	state.config.maxIdeasPerProjectPerDay = cleanMaxIdeasPerProjectPerDay(state.config.maxIdeasPerProjectPerDay, DEFAULT_MAX_IDEAS_PER_PROJECT_PER_DAY);
	state.config.analysisOffPeakOnly = state.config.analysisOffPeakOnly !== false;
	state.config.ideasEnabled = state.config.ideasEnabled !== false;
	if (!Array.isArray(state.outbox)) state.outbox = [];
	if (!Array.isArray(state.recentProposals)) state.recentProposals = [];
	if (!state.projects || typeof state.projects !== 'object') state.projects = {};
	if (!state.sessions || typeof state.sessions !== 'object') state.sessions = {};
	if (!state.cursors || typeof state.cursors !== 'object') state.cursors = {};
	if (!state.projectAnalysis || typeof state.projectAnalysis !== 'object' || Array.isArray(state.projectAnalysis)) state.projectAnalysis = {};
	if (!Array.isArray(state.ideaCandidates)) state.ideaCandidates = [];
	if (persistedEngineVersion !== ANALYSIS_ENGINE_VERSION) {
		// First start on the new scheduler: keep recording debriefs for work
		// already in progress, but only work that happens from now on may
		// produce ideas. This prevents a backlog burst after the update.
		state.analysis.ideaMinActivityAt = Math.max(Number(state.analysis.ideaMinActivityAt) || 0, Date.now());
		state.analysis.engineVersion = ANALYSIS_ENGINE_VERSION;
	}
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
