/**
 * Text handed to the local DSH agent when a command arrives from the phone.
 * These messages are deliberate user-role instructions; server fields quoted
 * inside them remain data prepared by this plugin or typed by the user in PWA.
 */

function clip(value, max = 6000) {
	const text = typeof value === 'string' ? value : '';
	return text.length > max ? `${text.slice(0, max)}…` : text;
}

function contextLines(payload) {
	const context = payload?.context && typeof payload.context === 'object' ? payload.context : {};
	const lines = [];
	if (typeof context.title === 'string' && context.title.trim() !== '') lines.push(`Идея: ${clip(context.title, 600)}`);
	if (typeof context.summary === 'string' && context.summary.trim() !== '') lines.push(`Суть: ${clip(context.summary)}`);
	if (typeof context.why_now === 'string' && context.why_now.trim() !== '') lines.push(`Почему сейчас: ${clip(context.why_now, 2000)}`);
	if (typeof context.suggested_action === 'string' && context.suggested_action.trim() !== '') lines.push(`Предложенное действие: ${clip(context.suggested_action, 2000)}`);
	return lines;
}

const WORK_RULES = [
	'Это сообщение пришло из твоего проактивного ассистента Asqie (пользователь нажал кнопку на телефоне).',
	'Работай в текущем локальном проекте и чате. Конкретные правки, которые пользователь ещё не утверждал, сначала оформи как запрос на согласование инструментом asqie_request_change и дождись решения в PWA. Не применяй их до одобрения.',
	'Если инструмент asqie_request_change недоступен, опиши, какие именно изменения нужно согласовать, и ничего не меняй.',
].join('\n');

/** @param {any} command */
export function proposalAcceptMessage(command) {
	const payload = command?.payload ?? {};
	const lines = ['Пользователь нажал «В работу» по идее из Asqie.', ...contextLines(payload), '', WORK_RULES];
	return lines.join('\n');
}

/** @param {any} command */
export function proposalReplyMessage(command) {
	const payload = command?.payload ?? {};
	const text = typeof payload.text === 'string' ? payload.text.trim() : '';
	return [
		'Пользователь ответил из Asqie на твоё предложение:',
		`«${clip(text, 8000)}»`,
		'',
		...contextLines(payload),
		'',
		WORK_RULES,
	].join('\n');
}

function requestHeader(action, command, snapshot) {
	const id = command?.payload?.change_request_id ?? snapshot?.id ?? '?';
	const version = command?.payload?.version ?? snapshot?.version ?? '?';
	const title = snapshot?.title ?? command?.payload?.title ?? '';
	const lines = [
		`Пользователь ${action} заявку на изменение ${id} (версия ${version}).`,
	];
	if (title) lines.push(`Заявка: ${clip(title, 600)}`);
	if (typeof snapshot?.summary === 'string' && snapshot.summary.trim() !== '') lines.push(`Описание: ${clip(snapshot.summary)}`);
	return lines;
}

/** @param {any} command @param {any} snapshot local CR snapshot (trusted, prepared here) */
export function changeApproveMessage(command, snapshot) {
	return [
		...requestHeader('одобрил', command, snapshot),
		'Разрешение относится ровно к этой версии и её content_hash; действует один раз и до expires_at.',
		'Перед изменением сверься с локальной заявкой. Примени только эти согласованные изменения, затем коротко отчитайся, что сделано и как проверено. Если что-то не совпало, не меняй ничего и скажи почему.',
	].join('\n');
}

/** @param {any} command @param {any} snapshot */
export function changeRejectMessage(command, snapshot) {
	const comment = typeof command?.payload?.comment === 'string' && command.payload.comment.trim() !== ''
		? `\nКомментарий пользователя: «${clip(command.payload.comment, 2000)}»` : '';
	return [
		...requestHeader('отклонил', command, snapshot),
		'Ничего не меняй. Заявка закрыта. Если уместно, коротко предложи следующий шаг или спроси, что поменять.',
		comment,
	].join('\n');
}

/** @param {any} command @param {any} snapshot */
export function changeReviseMessage(command, snapshot) {
	const text = typeof command?.payload?.text === 'string' ? command.payload.text.trim() : '';
	return [
		...requestHeader('попросил изменить', command, snapshot),
		`Текст пользователя: «${clip(text, 4000)}»`,
		'Подготовь новую редакцию заявки с учётом этого текста и опубликуй её инструментом asqie_revise_change с base_version = текущей версии и полным новым содержимым. Старая версия и старое одобрение не действуют. Если инструмент недоступен, опиши новую редакцию текстом и ничего не меняй.',
	].join('\n');
}

export function noticeTextFor(command, snapshot) {
	const title = snapshot?.title ?? command?.payload?.title ?? 'заявка';
	if (command?.type === 'change.approve') return `Пользователь одобрил изменение «${title}».`;
	if (command?.type === 'change.reject') return `Пользователь отклонил изменение «${title}».`;
	if (command?.type === 'change.revise') return `Пользователь попросил изменить «${title}».`;
	return '';
}
