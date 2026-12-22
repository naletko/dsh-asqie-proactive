/**
 * Agent-facing tools. They are registered lazily so the plugin can load in a
 * checkout/test without @deepseek-ai/dsh-tools installed. All real work goes
 * through the same AsqieService outbox as the background collector.
 */
import { LIMITS, truncateChars, uuid, nowIso } from './contract.js';
import {
	buildEntry, buildProposal, normalizeChangeRequest,
} from './payloads.js';
import { buildChangeRequestRevision } from './payloads.js';

export const TOOLS_PACKAGE = '@deepseek-ai/dsh-tools';

export async function loadDefineTool(specifier = TOOLS_PACKAGE) {
	try {
		const module = await import(specifier);
		return typeof module?.defineTool === 'function' ? module.defineTool : undefined;
	} catch { return undefined; }
}

function ensurePaired(service) {
	if (!service.hasDevice()) throw new Error('Asqie Proactive is not paired. Open Settings → Asqie Proactive (or the bundle page in Plugins) and enter a pairing code from the PWA.');
	const state = service.store.read();
	if (state.device?.access?.active === false) throw new Error('Asqie Proactive access is inactive. Local data is kept; renew access and the plugin will resume.');
}

function outboxFailure(service, matcher) {
	const op = service.store.read().outbox.find((item) => item.failed && matcher(item));
	return op ? op.lastError || 'The server rejected the operation' : null;
}

function outboxStillPending(service, matcher) {
	return service.store.read().outbox.some((item) => !item.failed && matcher(item));
}

const SIMPLE_OUTPUT = {
	schema: { type: 'object', additionalProperties: true, properties: { message: { type: 'string', required: true, description: 'Short result for the model.' } } },
	render: (_args, value) => [{ type: 'text', text: value.message || 'OK' }],
};

/**
 * @param {Function} defineTool from @deepseek-ai/dsh-tools
 * @param {{ service: import('./service.js').AsqieService, projectForAgent: (agent:any)=>Promise<{sessionId:string, project:any}>|{sessionId:string, project:any} }} deps
 */
export function createAsqieTools(defineTool, { service, projectForAgent }) {
	const context = async (exec) => {
		if (!exec?.agent) throw new Error('This Asqie tool requires a DSH Agent caller');
		const resolved = await projectForAgent(exec.agent);
		if (!resolved?.sessionId || !resolved?.project) throw new Error('Could not determine the current DSH project for this chat');
		return resolved;
	};

	const sharedFeed = defineTool({
		name: 'asqie_shared_feed',
		host: 'independent',
		description: 'Read the Asqie shared feed: work summaries and ideas from all computers of this workspace, newest first. Use it when the person asks what was done on another machine or what is already known. Read-only; requires a paired Asqie plugin.',
		parameters: {
			limit: { type: 'integer', description: 'Entries to return, 1–100. Default 20.' },
			project_key: { type: 'string', description: 'Filter by a local DSH project key.' },
			type: { type: 'string', enum: ['entry', 'proposal'], description: 'Filter by item type.' },
			q: { type: 'string', description: 'Text search across the feed.' },
		},
		output: SIMPLE_OUTPUT,
		isConcurrencySafe: () => true,
		async execute(args) {
			ensurePaired(service);
			const query = {};
			if (args.limit !== undefined) query.limit = Math.max(1, Math.min(100, Math.trunc(Number(args.limit) || 20)));
			if (args.project_key) query.project_key = args.project_key;
			if (args.type) query.type = args.type;
			if (args.q) query.q = args.q;
			try {
				const response = await service.api().feed(query);
				const items = Array.isArray(response?.items) ? response.items : [];
				return { message: `Asqie feed: ${items.length} item(s)${response?.next_cursor ? '; more available' : ''}.`, items, next_cursor: response?.next_cursor ?? null };
			} catch (error) {
				service.noteAuthFailure(error);
				throw new Error(service.humanError(error));
			}
		},
	});

	const submitEntry = defineTool({
		name: 'asqie_submit_entry',
		host: 'independent',
		description: 'Publish a short work summary (what was done, progress, or an important note) to the person\'s Asqie feed for the current local project. Never include secrets, raw transcripts or code. Requires a paired Asqie plugin.',
		parameters: {
			kind: { type: 'string', enum: ['result', 'progress', 'note'], required: true, description: 'result = completed outcome; progress = intermediate state; note = useful observation.' },
			title: { type: 'string', required: true, description: 'Short headline, up to 300 characters.' },
			summary: { type: 'string', required: true, description: '1–4 sentences: what was done, what came out, what remains.' },
			tags: { type: 'array', items: { type: 'string' }, description: 'Optional up to 20 short tags.' },
		},
		output: SIMPLE_OUTPUT,
		async execute(args, exec) {
			ensurePaired(service);
			const { sessionId, project } = await context(exec);
			let entry;
			try {
				entry = buildEntry({
					id: uuid(), ...project, local_session_id: sessionId, occurred_at: nowIso(),
					kind: args.kind, title: truncateChars(args.title, LIMITS.entryTitle),
					summary: truncateChars(args.summary, LIMITS.entrySummary),
					...(Array.isArray(args.tags) && args.tags.length ? { tags: args.tags.slice(0, LIMITS.tags).map((tag) => truncateChars(String(tag), LIMITS.tag)) } : {}),
				});
			} catch (error) { throw new Error(error.message || String(error)); }
			const opMatch = (op) => op.kind === 'entry' && op.payload?.id === entry.id;
			service.enqueueEntry(entry);
			await service.flushOutbox();
			const failed = outboxFailure(service, opMatch);
			if (failed) throw new Error(`Asqie rejected the entry: ${failed}`);
			const pending = outboxStillPending(service, opMatch);
			return { message: pending ? `Entry ${entry.id} is queued locally and will be sent when the server is reachable.` : `Entry ${entry.id} published to the Asqie feed.`, id: entry.id, queued: pending };
		},
	});

	const submitProposal = defineTool({
		name: 'asqie_submit_proposal',
		host: 'independent',
		description: 'Record a proactive idea candidate for the person\'s current local project. Normally it is NOT published immediately: the plugin waits until the project has been quiet, checks DeepSeek cheap hours, removes duplicates/obvious ideas using project memory and only then may publish it to Asqie (max two ideas per project per day). Use sparingly: only a concrete, useful next step, not small talk. Set deliver_now=true ONLY when the person explicitly asks to publish this idea right now. Requires a paired Asqie plugin.',
		parameters: {
			title: { type: 'string', required: true, description: 'Short idea title, up to 300 characters.' },
			summary: { type: 'string', required: true, description: 'Why and what, 1–4 sentences.' },
			why_now: { type: 'string', description: 'Optional reason this is timely.' },
			suggested_action: { type: 'string', description: 'Optional concrete next action.' },
			deliver_now: { type: 'boolean', description: 'Publish immediately, bypassing the quiet/cheap-hours gate. Only for an explicit user request to send now; never for a proactive suggestion.' },
		},
		output: SIMPLE_OUTPUT,
		async execute(args, exec) {
			ensurePaired(service);
			const { sessionId, project } = await context(exec);
			let proposal;
			try {
				proposal = buildProposal({
					id: uuid(), ...project, local_session_id: sessionId,
					title: truncateChars(args.title, LIMITS.proposalTitle),
					summary: truncateChars(args.summary, LIMITS.proposalSummary),
					why_now: args.why_now ? truncateChars(args.why_now, LIMITS.proposalWhyNow) : undefined,
					suggested_action: args.suggested_action ? truncateChars(args.suggested_action, LIMITS.proposalSuggestedAction) : undefined,
					created_at: nowIso(),
				});
			} catch (error) { throw new Error(error.message || String(error)); }
			if (args.deliver_now === true) {
				await service.submitIdeaCandidate(proposal, { immediate: true });
				const failedNow = outboxFailure(service, (op) => op.kind === 'proposal' && op.payload?.id === proposal.id);
				if (failedNow) throw new Error(`Asqie rejected the proposal: ${failedNow}`);
				const pendingNow = outboxStillPending(service, (op) => op.kind === 'proposal' && op.payload?.id === proposal.id);
				return { message: pendingNow ? `Proposal ${proposal.id} is queued locally and will be sent when the server is reachable.` : `Proposal ${proposal.id} published for review immediately at the person's request.`, id: proposal.id, status: pendingNow ? 'queued' : 'published', queued: pendingNow };
			}
			await service.submitIdeaCandidate(proposal, { immediate: false });
			return {
				message: `Proposal ${proposal.id} saved as a candidate, not published yet. It will be checked only after the project has been quiet in DeepSeek off-peak hours and will be dropped if it is already done, planned or a duplicate. Do not present it to the person as sent.`,
				id: proposal.id, status: 'candidate', queued: true,
			};
		},
	});

	const requestChange = defineTool({
		name: 'asqie_request_change',
		host: 'independent',
		description: 'Ask the person to approve an exact change through their Asqie PWA. Provide one item per concrete change with before and after text. This only creates a pending approval request; it does not change anything itself. The person must press Approve in the PWA. Never call this after already changing files/sites. After calling, wait for the decision to arrive in this chat.',
		parameters: {
			title: { type: 'string', required: true, description: 'Title of the change request, up to 300 characters.' },
			summary: { type: 'string', required: true, description: 'Short explanation of what changes and why.' },
			items: {
				type: 'array', required: true,
				description: 'Concrete before → after items, 1–100. Keep each item small and exact.',
				items: {
					type: 'object', additionalProperties: false,
					properties: {
						target: { type: 'string', required: true, description: 'Page URL, file path or other exact target.' },
						label: { type: 'string', description: 'Human-friendly label for this item.' },
						before: { type: 'string', required: true, description: 'Current value/content (may be empty).' },
						after: { type: 'string', required: true, description: 'Proposed value/content (may be empty).' },
						note: { type: 'string', description: 'Optional short note.' },
					},
				},
			},
			proposal_id: { type: 'string', description: 'Optional UUID of the related Asqie proposal.' },
			preview_markdown: { type: 'string', description: 'Optional short markdown preview/diff (plain text only).' },
			expires_at: { type: 'string', description: 'Optional ISO 8601 UTC deadline. Omit for the server default (24 hours).' },
		},
		output: SIMPLE_OUTPUT,
		async execute(args, exec) {
			ensurePaired(service);
			const { sessionId, project } = await context(exec);
			const id = uuid();
			const input = {
				id, ...project, local_session_id: sessionId, title: args.title, summary: args.summary, items: args.items,
				...(args.proposal_id ? { proposal_id: args.proposal_id } : {}),
				...(args.preview_markdown ? { preview_markdown: args.preview_markdown } : {}),
				...(args.expires_at ? { expires_at: args.expires_at } : {}),
			};
			let normalized;
			try { normalized = normalizeChangeRequest(input).body; } catch (error) {
				const fields = error.fields ? ` (${Object.entries(error.fields).map(([k, v]) => `${k}: ${v}`).join('; ')})` : '';
				throw new Error(`Change request is invalid: ${error.message}${fields}`);
			}
			const opMatch = (op) => op.kind === 'change_request' && op.payload?.id === id;
			service.enqueueChangeRequest(normalized);
			await service.flushOutbox();
			const failed = outboxFailure(service, opMatch);
			if (failed) throw new Error(`Asqie rejected the change request: ${failed}`);
			const pending = outboxStillPending(service, opMatch);
			const cr = service.store.read().changeRequests?.[id];
			return {
				message: pending
					? `Change request ${id} is queued locally (version 1). It will reach the phone when the server is reachable. Do not apply anything yet.`
					: `Change request ${id} (version ${cr?.version ?? 1}) sent for approval in Asqie. Do not apply anything until the approval command arrives in this chat.`,
				id, version: cr?.version ?? 1, status: pending ? 'queued' : (cr?.status ?? 'pending'), content_hash: normalized.content_hash, queued: pending,
			};
		},
	});

	const reviseChange = defineTool({
		name: 'asqie_revise_change',
		host: 'independent',
		description: 'Publish a revised version of a change request after the person asked for changes in Asqie. Supply new title/summary/items (and optionally preview); omitted parts are kept from the current local request. The new version becomes pending and needs a fresh Approve in the PWA; the old approval no longer applies.',
		parameters: {
			id: { type: 'string', required: true, description: 'The change request UUID.' },
			title: { type: 'string', description: 'New title; omit to keep the current one.' },
			summary: { type: 'string', description: 'New summary; omit to keep the current one.' },
			items: {
				type: 'array', description: 'New full list of before → after items. Omit to keep existing items, or provide a changed list.',
				items: {
					type: 'object', additionalProperties: false,
					properties: {
						target: { type: 'string', required: true },
						label: { type: 'string' },
						before: { type: 'string', required: true },
						after: { type: 'string', required: true },
						note: { type: 'string' },
					},
				},
			},
			preview_markdown: { type: 'string', description: 'Optional new preview.' },
			proposal_id: { type: 'string', description: 'Optional related proposal UUID.' },
		},
		output: SIMPLE_OUTPUT,
		async execute(args) {
			ensurePaired(service);
			const id = String(args.id ?? '').trim();
			const snapshot = service.store.read().changeRequests?.[id];
			if (!snapshot) throw new Error(`Change request ${id} is not known locally`);
			const baseVersion = Number(snapshot.version);
			const merged = {
				proposal_id: args.proposal_id !== undefined ? args.proposal_id : (snapshot.proposal_id ?? null),
				project_key: snapshot.project_key,
				project_title: snapshot.project_title ?? null,
				project_path: snapshot.project_path ?? null,
				local_session_id: snapshot.local_session_id,
				title: args.title ?? snapshot.title,
				summary: args.summary ?? snapshot.summary,
				items: args.items ?? snapshot.items,
				preview_markdown: args.preview_markdown !== undefined ? args.preview_markdown : (snapshot.preview_markdown ?? null),
			};
			let body;
			try { body = buildChangeRequestRevision(merged, baseVersion); } catch (error) {
				const fields = error.fields ? ` (${Object.entries(error.fields).map(([k, v]) => `${k}: ${v}`).join('; ')})` : '';
				throw new Error(`Revision is invalid: ${error.message}${fields}`);
			}
			const opMatch = (op) => op.kind === 'change_revision' && op.payload?.id === id && op.payload?.body?.content_hash === body.content_hash;
			service.enqueueChangeRevision(id, body);
			await service.flushOutbox();
			const failed = outboxFailure(service, opMatch);
			if (failed) throw new Error(`Asqie rejected the revision: ${failed}`);
			const pending = outboxStillPending(service, opMatch);
			const cr = service.store.read().changeRequests?.[id];
			const version = cr?.content_hash === body.content_hash ? cr.version : baseVersion + 1;
			return { message: pending ? `Revision of ${id} is queued locally.` : `Revision published: ${id} is now version ${version} and needs a fresh approval in the PWA.`, id, version, status: pending ? 'queued' : 'pending', content_hash: body.content_hash, queued: pending };
		},
	});

	const cancelChange = defineTool({
		name: 'asqie_cancel_change',
		host: 'independent',
		description: 'Withdraw an undecided Asqie change request created by this plugin. Use when the proposed change is no longer relevant and the person has not approved it. Cannot cancel an already decided request.',
		parameters: { id: { type: 'string', required: true, description: 'The change request UUID to withdraw.' } },
		output: SIMPLE_OUTPUT,
		async execute(args) {
			ensurePaired(service);
			const id = String(args.id ?? '').trim();
			const snapshot = service.store.read().changeRequests?.[id];
			if (!snapshot) throw new Error(`Change request ${id} is not known locally`);
			const opMatch = (op) => op.kind === 'change_cancel' && op.payload?.id === id;
			service.enqueueChangeCancel(id);
			await service.flushOutbox();
			const failed = outboxFailure(service, opMatch);
			if (failed) throw new Error(`Asqie rejected the cancellation: ${failed}`);
			const pending = outboxStillPending(service, opMatch);
			return { message: pending ? `Cancellation of ${id} is queued locally.` : `Change request ${id} cancelled.`, id, status: pending ? 'queued' : 'cancelled', queued: pending };
		},
	});

	return [sharedFeed, submitEntry, submitProposal, requestChange, reviseChange, cancelChange];
}
