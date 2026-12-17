/**
 * Public Cordis event wiring for live tool approvals.
 *
 * Only documented public events are used: `tools/pre-execute` (waterfall,
 * snapshot and always next()), `tools/result` (emit, cleanup),
 * `approval/request` and `user-questions/request` (waterfalls, both prepended
 * so the local browser answerer cannot claim the request before this
 * pass-through sees it). The local answerer always stays in the chain via
 * next().
 */
export function attachApprovalEvents(ctx, service, { resolveCwd } = {}) {
	const disposers = [];
	const add = (name, listener, options) => {
		try {
			const dispose = ctx.on(name, listener, options);
			if (typeof dispose === 'function') disposers.push(dispose);
		} catch { /* an older DSH without this event simply keeps the local card */ }
	};
	if (ctx && typeof ctx.on === 'function') {
		add('tools/pre-execute', (exec, next) => {
			try {
				const cwd = typeof resolveCwd === 'function' ? resolveCwd(exec) : undefined;
				service.captureToolExecution(exec, cwd);
			} catch { /* never block the tool decision */ }
			return next();
		}, { prepend: true, global: true });
		add('tools/result', (exec) => {
			try { service.forgetToolExecution(exec); } catch { /* ignore */ }
		}, { global: true });
		add('approval/request', (req, next) => service.handleApprovalRequest(req, next), { prepend: true, global: true });
		add('user-questions/request', (request, next) => service.handleUserQuestionRequest(request, next), { prepend: true, global: true });
	}
	return () => {
		for (const dispose of disposers.splice(0)) {
			try { dispose(); } catch { /* ignore */ }
		}
	};
}
