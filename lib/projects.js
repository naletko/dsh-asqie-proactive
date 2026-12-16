/**
 * Stable local project identity derived from the folder path. The server owns
 * the binding to a real timekeeping project; this plugin only describes the
 * local DSH project (contract §4).
 */
import path from 'node:path';
import { createHash } from 'node:crypto';
import { truncateChars, LIMITS } from './contract.js';

function identityPath(projectPath, platform = process.platform) {
	const resolved = path.resolve(projectPath);
	const normalised = resolved.replaceAll('\\', '/').replace(/\/+$/, '');
	return platform === 'win32' ? normalised.toLowerCase() : normalised;
}

/**
 * Opaque, stable key: derived from the absolute folder path once and kept in
 * every payload. Renaming the folder changes the key (a different project),
 * while renaming the display title never does.
 */
export function projectKeyForPath(projectPath, platform = process.platform) {
	const digest = createHash('sha256').update(identityPath(projectPath, platform), 'utf8').digest('hex').slice(0, 24);
	return `dsh-${digest}`;
}

export function projectTitleForPath(projectPath) {
	const resolved = path.resolve(projectPath);
	const base = path.basename(resolved) || resolved;
	return truncateChars(base, LIMITS.projectTitle) || 'DSH';
}

/** The three optional fields repeated in every server payload. */
export function projectDescriptor(projectPath, platform = process.platform) {
	if (typeof projectPath !== 'string' || projectPath.trim() === '') return null;
	const absolute = path.resolve(projectPath);
	return {
		project_key: projectKeyForPath(absolute, platform),
		project_title: projectTitleForPath(absolute),
		project_path: truncateChars(absolute, LIMITS.projectPath),
	};
}

/** Identity of a project selected by the user/agent when no folder path exists. */
export function projectKeyForLabel(label) {
	const digest = createHash('sha256').update(`label:${String(label ?? 'general')}`, 'utf8').digest('hex').slice(0, 24);
	return `dsh-${digest}`;
}
