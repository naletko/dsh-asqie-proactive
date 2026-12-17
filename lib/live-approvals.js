/**
 * Pure helpers for live tool approvals: deterministic card text from the
 * actual call arguments, secret redaction, bounds and the payload builder.
 *
 * Nothing here talks to DSH or the network. The caller already captured the
 * actual tool execution in memory; this module turns it into the immutable
 * live_approval content described by LIVE-APPROVAL-TZ §5 and §8.1.
 */
import { LIMITS, charLength, isPlainObject, truncateChars } from './contract.js';
import { normalizeLiveApproval } from './payloads.js';

const REDACTED = '[скрыто]';
const SUMMARY = 'DSH просит подтвердить действие, которое не было разрешено автоматически. Разрешение действует только на этот один вызов.';
const DEFAULT_REASON = 'DSH запросил подтверждение этого вызова.';

const TOOL_TITLES = new Map([
	['pwsh', 'Выполнить команду PowerShell'],
	['powershell', 'Выполнить команду PowerShell'],
	['bash', 'Выполнить команду Bash'],
	['sh', 'Выполнить команду Bash'],
	['zsh', 'Выполнить команду Bash'],
	['cmd', 'Выполнить команду CMD'],
	['terminal', 'Выполнить команду в терминале'],
	['write', 'Записать файл'],
	['edit', 'Изменить файл'],
	['apply_patch', 'Применить патч к файлам'],
	['read', 'Прочитать файл'],
	['glob', 'Найти файлы по шаблону'],
	['grep', 'Найти текст в файлах'],
	['web_fetch', 'Загрузить веб-страницу'],
	['web_search', 'Найти информацию в интернете'],
	['present', 'Показать результат пользователю'],
	['todo_write', 'Обновить список задач'],
]);

const SHELL_TOOLS = new Map([
	['pwsh', 'powershell'], ['powershell', 'powershell'],
	['bash', 'bash'], ['sh', 'bash'], ['zsh', 'bash'],
	['cmd', 'bat'], ['terminal', 'text'],
]);

/** Remove control characters that could break a one-line payload field. */
function oneLine(value) {
	return String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Strip NUL and non-printable control characters while keeping newlines/tabs. */
function cleanText(value) {
	return String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
}

function truncateWithMarker(value, max) {
	const text = String(value ?? '');
	if (charLength(text) <= max) return text;
	if (max <= 1) return truncateChars(text, max);
	return `${truncateChars(text, max - 1)}…`;
}

/**
 * True for argument names that commonly carry credentials. camelCase is split
 * so `apiKey`/`accessToken`/`clientSecret` are recognized as well.
 */
export function isSensitiveKeyName(name) {
	if (typeof name !== 'string' || name === '') return false;
	const snake = name
		.replace(/([a-z0-9])([A-Z])/g, '$1_$2')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '_')
		.replace(/^_+|_+$/g, '');
	if (snake === '') return false;
	const parts = snake.split('_');
	const direct = new Set(['authorization', 'cookie', 'cookies', 'token', 'tokens', 'password', 'passwd', 'pwd', 'secret', 'secrets', 'credential', 'credentials', 'apikey', 'bearer', 'signature', 'signatures', 'auth', 'dsn']);
	if (parts.some((part) => direct.has(part))) return true;
	if (parts.includes('key')) {
		const qualifiers = new Set(['api', 'private', 'access', 'secret', 'account', 'shared', 'client', 'ssh', 'signing', 'encryption', 'master']);
		if (parts.some((part) => qualifiers.has(part))) return true;
	}
	if (snake.includes('password') || snake.includes('passwd') || snake.includes('token') || snake.includes('secret')
		|| snake.includes('authorization') || snake.includes('cookie') || snake.includes('apikey')
		|| snake.includes('credential') || snake.includes('connectionstring') || snake.includes('accesskey')) return true;
	if ((parts.includes('connection') && parts.includes('string')) || (parts.includes('access') && parts.includes('key'))) return true;
	return false;
}

const SECRET_REPLACERS = [
	// PEM/OpenSSH private key blocks, before anything that might split lines.
	[/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, () => '[скрыто: приватный ключ]'],
	// Whole Authorization/Cookie header lines, including "Bearer …".
	[/\b((?:proxy-)?authorization\s*:\s*)[^\r\n"']+/gi, (_m, prefix) => `${prefix}${REDACTED}`],
	[/\b((?:set-)?cookie\s*:\s*)[^\r\n"']+/gi, (_m, prefix) => `${prefix}${REDACTED}`],
	[/\b((?:x-api-key|api-key|x-auth-token)\s*:\s*)[^\r\n"']+/gi, (_m, prefix) => `${prefix}${REDACTED}`],
	[/\$env:([A-Za-z_][A-Za-z0-9_]*)\s*=\s*("[^"]*"|'[^']*'|[^\s;]+)/gi, (match, name) => (isSensitiveKeyName(name) ? `$env:${name}=${REDACTED}` : match)],
	// Credentials embedded in URLs / connection strings.
	[/\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@:]+):([^\s/@]+)@/gi, (_m, scheme) => `${scheme}${REDACTED}@`],
	[/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]+/gi, (_m, scheme) => `${scheme} ${REDACTED}`],
	// Widely used standalone token shapes.
	[/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, () => REDACTED],
	[/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g, () => REDACTED],
	[/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, () => REDACTED],
	[/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, () => REDACTED],
	[/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, () => REDACTED],
	[/\bAKIA[0-9A-Z]{16}\b/g, () => REDACTED],
	[/\bAIza[0-9A-Za-z_-]{20,}\b/g, () => REDACTED],
	[/\b(?:glpat-|npm_)[A-Za-z0-9_-]{16,}\b/g, () => REDACTED],
];

// key=value / key: value (also JSON-like quoted pairs and URL query params).
const KEY_VALUE_RE = /(^|[^A-Za-z0-9_-])(["']?)([A-Za-z][A-Za-z0-9_.-]{0,63})\2(\s*[:=]\s*)(?!\/\/)("[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&]+)/g;
// --flag value and --flag=value for credential-looking flags.
const CLI_FLAG_RE = /(^|\s)(--?[A-Za-z][A-Za-z0-9-]*)(=|\s+)("[^"]*"|'[^']*'|[^\s]+)/g;

/**
 * Redact one string value. Returns the sanitized string and whether anything
 * was replaced. Never mutates the input.
 */
export function redactString(value) {
	let text = typeof value === 'string' ? value : String(value ?? '');
	const before = text;
	for (const [pattern, replacement] of SECRET_REPLACERS) {
		text = text.replace(pattern, replacement);
	}
	text = text.replace(KEY_VALUE_RE, (match, prefix, quote, key, sep, rawValue) => {
		if (!isSensitiveKeyName(key) || rawValue.includes(REDACTED)) return match;
		const q = rawValue.startsWith('"') ? '"' : (rawValue.startsWith("'") ? "'" : '');
		const replacement = q ? `${q}${REDACTED}${q}` : REDACTED;
		return `${prefix}${quote}${key}${quote}${sep}${replacement}`;
	});
	text = text.replace(CLI_FLAG_RE, (match, prefix, flag, sep, rawValue) => {
		if (!isSensitiveKeyName(flag.replace(/^-+/, '')) || rawValue.includes(REDACTED)) return match;
		const q = rawValue.startsWith('"') ? '"' : (rawValue.startsWith("'") ? "'" : '');
		const replacement = q ? `${q}${REDACTED}${q}` : REDACTED;
		return `${prefix}${flag}${sep}${replacement}`;
	});
	return { text, redacted: text !== before };
}

/**
 * Recursively redact parsed tool arguments. Secret-looking keys lose their
 * value entirely; all remaining strings pass through string-level patterns.
 * Header arrays of the form [{ name, value }] are recognized too.
 */
export function redactArguments(value) {
	const state = { redacted: false };
	const visit = (node, key, depth) => {
		if (depth > 40) { state.redacted = true; return REDACTED; }
		if (key && isSensitiveKeyName(key)) {
			state.redacted = true;
			return REDACTED;
		}
		if (typeof node === 'string') {
			const result = redactString(node);
			if (result.redacted) state.redacted = true;
			return result.text;
		}
		if (Array.isArray(node)) {
			return node.map((item) => visit(item, '', depth + 1));
		}
		if (node && typeof node === 'object') {
			// Header/cookie lists: { name: 'Authorization', value: '…' }.
			const nameValue = typeof node.name === 'string' ? node.name : (typeof node.key === 'string' ? node.key : '');
			if (nameValue && 'value' in node && isSensitiveKeyName(nameValue)) {
				state.redacted = true;
				const out = {};
				for (const [k, v] of Object.entries(node)) out[k] = k === 'value' ? REDACTED : visit(v, k, depth + 1);
				return out;
			}
			const out = {};
			for (const [k, v] of Object.entries(node)) out[k] = visit(v, k, depth + 1);
			return out;
		}
		return node;
	};
	const result = visit(value, '', 0);
	return { value: result, redacted: state.redacted };
}

function fence(content, language = 'text') {
	const text = String(content ?? '');
	let longest = 0;
	for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
	const ticks = '`'.repeat(Math.max(3, longest + 1));
	return `\n${ticks}${language}\n${text}\n${ticks}\n`;
}

function clipForBlock(content, limit) {
	const text = String(content ?? '');
	if (charLength(text) <= limit) return { shown: text, note: '' };
	return {
		shown: truncateChars(text, limit),
		note: `\n…показаны первые ${limit} символов; полный аргумент не отправлялся.\n`,
	};
}

function fencedField(label, content, language, limit) {
	const { shown, note } = clipForBlock(content, limit);
	return `${label}\n${fence(shown, language)}${note}`;
}

function prettyJson(value) {
	try {
		const text = JSON.stringify(value, null, 2);
		if (text !== undefined) return text;
	} catch { /* fall through */ }
	return String(value);
}

function leftoverArgs(args, usedKeys) {
	if (!isPlainObject(args)) return Object.keys(usedKeys).length ? '' : `Аргументы:\n${fence(prettyJson(args), 'json')}`;
	const rest = {};
	for (const [key, value] of Object.entries(args)) {
		if (!usedKeys.has(key)) rest[key] = value;
	}
	if (Object.keys(rest).length === 0) return '';
	return fencedField('Прочие аргументы:', prettyJson(rest), 'json', 3000);
}

function capPreview(text) {
	const limit = LIMITS.livePreviewMarkdown;
	if (charLength(text) <= limit) return text;
	let cut = limit - 240;
	let note = '';
	for (let attempt = 0; attempt < 20; attempt += 1) {
		note = `\n\n…показаны первые ${cut} символов; оставшаяся часть действия не отправлялась.`;
		if (charLength(truncateChars(text, cut)) + charLength(note) <= limit) break;
		cut -= 80;
	}
	if (cut < 1) cut = 1;
	return `${truncateChars(text, cut)}${note}`;
}

/**
 * Deterministic Markdown description of the actual action. Every untrusted
 * value is inside a dynamically-sized code fence (so raw HTML cannot escape
 * as markup); long values carry an explicit truncation note.
 */
export function buildPreviewMarkdown({ toolName, args, cwd, presentTitle = '', redacted = false }) {
	const tool = String(toolName ?? '');
	const lower = tool.toLowerCase();
	const cwdText = typeof cwd === 'string' ? cwd : '';
	const sections = [];
	const used = new Set();

	if (SHELL_TOOLS.has(lower) && isPlainObject(args) && typeof args.command === 'string') {
		const language = SHELL_TOOLS.get(lower);
		sections.push(fencedField('Команда:', args.command, language, 6000));
		used.add('command');
		used.add('description');
		if (typeof args.description === 'string' && args.description.trim() !== '') {
			sections.push(fencedField('Описание от агента:', args.description, 'text', 800));
		}
		sections.push(fencedField('Рабочий каталог:', cwdText || '(не указан)', 'text', 1100));
	} else if (lower === 'write' && isPlainObject(args) && typeof args.file_path === 'string' && typeof args.content === 'string') {
		sections.push(fencedField('Файл:', args.file_path, 'text', 1100));
		sections.push(fencedField(`Записываемое содержимое (${charLength(args.content)} символов):`, args.content || '(пусто)', 'text', 6000));
		used.add('file_path'); used.add('content');
	} else if (lower === 'edit' && isPlainObject(args) && typeof args.file_path === 'string' && typeof args.old_string === 'string' && typeof args.new_string === 'string') {
		sections.push(fencedField('Файл:', args.file_path, 'text', 1100));
		sections.push(fencedField('Было:', args.old_string || '(пусто)', 'text', 3000));
		sections.push(fencedField('Станет:', args.new_string || '(пусто)', 'text', 3000));
		if (args.replace_all === true) sections.push('Заменяются все вхождения.\n');
		used.add('file_path'); used.add('old_string'); used.add('new_string'); used.add('replace_all');
	} else if (lower === 'apply_patch' && isPlainObject(args) && typeof args.input === 'string') {
		const paths = [];
		for (const line of args.input.split(/\r?\n/)) {
			const match = /^\*\*\* (?:Add|Update|Delete) File:\s*(.+?)\s*$/.exec(line);
			if (match && paths.length < 20) paths.push(match[1]);
		}
		if (paths.length) sections.push(fencedField('Файлы в патче:', paths.join('\n'), 'text', 1600));
		sections.push(fencedField('Патч:', args.input, 'diff', 8000));
		used.add('input');
	} else if (lower === 'read' && isPlainObject(args) && typeof args.file_path === 'string') {
		sections.push(fencedField('Файл:', args.file_path, 'text', 1100));
		const offset = Number.isFinite(Number(args.offset)) ? Number(args.offset) : 1;
		const limit = Number.isFinite(Number(args.limit)) ? Number(args.limit) : null;
		sections.push(`Диапазон: строки с ${offset}${limit !== null ? `, не больше ${limit}` : ''}.\n`);
		used.add('file_path'); used.add('offset'); used.add('limit');
	} else if ((lower === 'glob' || lower === 'grep') && isPlainObject(args) && typeof args.pattern === 'string') {
		sections.push(fencedField('Шаблон:', args.pattern, 'text', 1200));
		used.add('pattern');
		if (typeof args.path === 'string') { sections.push(fencedField('Где искать:', args.path, 'text', 1100)); used.add('path'); }
		if (typeof args.include === 'string') { sections.push(fencedField('Фильтр файлов:', args.include, 'text', 400)); used.add('include'); }
	} else if (lower === 'web_fetch' && isPlainObject(args) && typeof args.url === 'string') {
		sections.push(fencedField('URL:', args.url, 'text', 2000));
		used.add('url');
	} else if (lower === 'web_search' && isPlainObject(args) && Array.isArray(args.queries)) {
		sections.push(fencedField('Запросы:', prettyJson(args.queries), 'json', 4000));
		used.add('queries');
	} else {
		sections.push(`Инструмент:\n${fence(tool, 'text')}`);
		sections.push(fencedField('Аргументы:', prettyJson(args), 'json', 9000));
		for (const key of isPlainObject(args) ? Object.keys(args) : []) used.add(key);
	}

	if (!(SHELL_TOOLS.has(lower) && typeof args?.command === 'string') && cwdText) {
		sections.push(fencedField('Рабочий каталог:', cwdText, 'text', 1100));
	}

	if (isPlainObject(args) && used.size > 0) {
		const rest = leftoverArgs(args, used);
		if (rest) sections.push(rest);
	}

	if (typeof presentTitle === 'string' && presentTitle.trim() !== '') {
		sections.push(fencedField('Подпись DSH:', presentTitle, 'text', 500));
	}

	const prefix = redacted ? `> Часть значений скрыта: секреты заменены на ${REDACTED}.\n\n` : '';
	return capPreview(`${prefix}${sections.join('\n').trim()}\n`);
}

/**
 * Pick the human reason: localized displayReason.ru, then .en, then req.reason,
 * then a neutral plugin phrase. Secrets are redacted and length is bounded.
 */
export function pickReason({ displayReason, reason } = {}) {
	if (displayReason && typeof displayReason === 'object') {
		for (const locale of ['ru', 'en']) {
			const value = displayReason[locale];
			if (typeof value === 'string' && value.trim() !== '') return value;
		}
	}
	if (typeof reason === 'string' && reason.trim() !== '') return reason;
	return DEFAULT_REASON;
}

/**
 * Build a validated, server-ready live_approval body (including content_hash).
 *
 * @param {{
 *   id: string,
 *   snapshot: { sessionId: string, callId: string, toolName: string, args: unknown, cwd?: string, presentTitle?: string },
 *   displayReason?: unknown, reason?: unknown, sessionTitle?: string|null,
 *   project: { project_key: string, project_title?: string|null, project_path?: string|null },
 *   expiresAt?: string,
 * }} input
 */
export function buildLiveApprovalPayload({ id, snapshot, displayReason, reason, sessionTitle, project, expiresAt }) {
	if (!snapshot || typeof snapshot !== 'object') throw new Error('Нет снимка вызова');
	if (snapshot.args === undefined) throw new Error('Аргументы вызова не захвачены');
	const sessionId = oneLine(snapshot.sessionId);
	if (!sessionId) throw new Error('Не известна сессия вызова');
	const rawTool = oneLine(snapshot.toolName);
	if (!rawTool) throw new Error('Не известно имя инструмента');
	const toolName = truncateChars(rawTool, LIMITS.liveToolName);

	const redaction = { redacted: false };
	const argsResult = redactArguments(snapshot.args);
	redaction.redacted ||= argsResult.redacted;

	const rawReason = cleanText(pickReason({ displayReason, reason })).replace(/\r\n?/g, '\n');
	const reasonResult = redactString(rawReason);
	redaction.redacted ||= reasonResult.redacted;
	const reasonText = truncateWithMarker(reasonResult.text.trim() || DEFAULT_REASON, LIMITS.liveReason);

	let sessionTitleText;
	if (typeof sessionTitle === 'string' && sessionTitle.trim() !== '') {
		const titleResult = redactString(oneLine(sessionTitle));
		redaction.redacted ||= titleResult.redacted;
		sessionTitleText = truncateChars(titleResult.text, LIMITS.liveSessionTitle) || undefined;
	}
	let presentTitle = '';
	if (typeof snapshot.presentTitle === 'string' && snapshot.presentTitle.trim() !== '') {
		const presentResult = redactString(cleanText(snapshot.presentTitle));
		redaction.redacted ||= presentResult.redacted;
		presentTitle = truncateChars(presentResult.text, 600);
	}
	let projectTitle;
	if (typeof project?.project_title === 'string' && project.project_title.trim() !== '') {
		const titleResult = redactString(oneLine(project.project_title));
		redaction.redacted ||= titleResult.redacted;
		projectTitle = truncateChars(titleResult.text, LIMITS.projectTitle) || undefined;
	}

	const mapped = TOOL_TITLES.get(toolName) ?? TOOL_TITLES.get(toolName.toLowerCase());
	const titleBase = mapped ?? `Подтвердить вызов инструмента: ${toolName}`;
	const title = truncateWithMarker(titleBase, LIMITS.liveTitle);
	const summary = truncateWithMarker(`${SUMMARY}${redaction.redacted ? ' Часть аргументов скрыта перед отправкой.' : ''}`, LIMITS.liveSummary);
	const preview = buildPreviewMarkdown({
		toolName,
		args: argsResult.value,
		cwd: typeof snapshot.cwd === 'string' ? snapshot.cwd : '',
		presentTitle,
		redacted: redaction.redacted,
	});

	const body = {
		id,
		project_key: project?.project_key,
		project_title: projectTitle,
		project_path: typeof project?.project_path === 'string' && project.project_path !== '' ? truncateChars(project.project_path, LIMITS.projectPath) : undefined,
		local_session_id: truncateChars(sessionId, LIMITS.localSessionId),
		session_title: sessionTitleText,
		tool_name: toolName,
		title,
		summary,
		reason: reasonText,
		preview_markdown: preview,
	};
	if (expiresAt) body.expires_at = expiresAt;
	return normalizeLiveApproval(body);
}

export const LIVE_APPROVAL_TEXT = Object.freeze({ summary: SUMMARY, defaultReason: DEFAULT_REASON, redacted: REDACTED });
