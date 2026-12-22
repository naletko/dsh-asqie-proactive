/**
 * dsh-asqie-proactive — browser half.
 *
 * A plain window.__ModuleLoader__ registration (no bundler). It puts one
 * settings panel on the bundle page, on the plugin row's Configure page and in
 * Settings → Asqie Proactive. All network work happens on the Host; the browser
 * only calls the same-origin /api/asqie-proactive routes with a custom header
 * that cross-site forms cannot set.
 */
window.__ModuleLoader__.load({
	id: 'dsh-asqie-proactive',
	factory(require) {
		const React = require('react');
		const { createElement: h, useState, useEffect, useCallback, useRef } = React;
		const API = '/api/asqie-proactive';
		const STYLE_ID = 'dsh-asqie-proactive-style';

		const STRINGS = {
			ru: {
				nav: 'Asqie Proactive',
				title: 'Asqie Proactive',
				subtitle: 'Проактивный ассистент для вашего рабочего пространства time.asqie.pro',
				summary: 'Подключение к time.asqie.pro, сводки работы и согласования изменений.',
				loading: 'Читаю состояние…',
				refresh: 'Обновить',
				serverUrl: 'Адрес API',
				serverUrlHint: 'По умолчанию production. Для локальной разработки можно указать адрес DDEV.',
				advanced: 'Дополнительно: адрес сервера',
				pairTitle: 'Привязать это устройство',
				pairHint: 'Получите одноразовый код в PWA time.asqie.pro → нужное рабочее пространство → «Добавить устройство». Код действует 10 минут.',
				pairCode: 'Код привязки',
				pairCodePlaceholder: 'ABCD-EFGH',
				connect: 'Подключить',
				pairing: 'Подключаю…',
				reconnect: 'Привязать заново',
				disconnect: 'Отключить',
				confirmDisconnect: 'Отключить это устройство? Локальная очередь и данные плагина будут очищены. Токен будет удалён.',
				statusLabel: 'Статус',
				status: { unpaired: 'Не привязано', active: 'Работает', paused: 'На паузе', inactive: 'Доступ приостановлен', revoked: 'Устройство отключено на сервере', token_missing: 'Токен не найден' },
				device: 'Устройство',
				workspace: 'Рабочее пространство',
				access: 'Доступ',
				accessActive: 'активен',
				accessUntil: 'до',
				accessInactive: 'приостановлен',
				token: 'Хранение токена',
				lastCheck: 'Последняя проверка',
				lastAnalysis: 'Последний анализ',
				never: 'ещё не было',
				queue: 'Очередь',
				outboxPending: 'к отправке',
				outboxFailed: 'с ошибкой',
				commandsActive: 'команд в работе',
				autoTitle: 'Фоновый разбор работы',
				autoLabel: 'Собирать сводки после того, как работа в проекте затихла',
				quietLabel: 'Тишина проекта, минут',
				offPeakLabel: 'Только в дешёвые часы DeepSeek (в Минске)',
				offPeakHint: 'Официальный непиковый тариф DeepSeek: пн–пт по Минску 00:00–04:00, 07:00–09:00 и 13:00–24:00; выходные — круглосуточно. В эти часы токены вдвое дешевле. Ручной запуск работает сразу.',
				ideasLabel: 'Предлагать идеи после сводки',
				ideasPerDayLabel: 'Идей на проект в день, 0–10',
				ideasHint: 'Идея — только после успешной сводки, когда проект всё ещё тихий. Отдельная проверка отбрасывает уже сделанное, запланированное, отклонённое и повторы прежних идей, включая идеи с других устройств.',
				ideasError: 'Укажите целое число от 0 до 10.',
				save: 'Сохранить настройки',
				saving: 'Сохраняю…',
				updating: 'Обновляю…',
				saved: 'Настройки сохранены.',
				intervalError: 'Укажите целое число минут от 1 до 1440.',
				cheapNow: 'Сейчас дешёвые часы DeepSeek — фоновый анализ разрешён.',
				peakWait: 'Сейчас пиковые часы DeepSeek. Следующее окно для фонового анализа: {time}.',
				liveTitle: 'Живые подтверждения инструментов',
				liveLabel: 'Присылать подтверждения в Asqie',
				liveMinutesLabel: 'Срок подтверждения, минут',
				liveMinutesError: 'Укажите целое число минут от 1 до 60.',
				liveHint: 'Предупреждение: чтобы подтвердить действие с телефона, фрагмент действия — команда, путь, diff и отредактированные аргументы — отправляется в облако Asqie. Секреты по шаблонам заменяются на [скрыто], но остальной фрагмент покидает компьютер. В DSH по-прежнему показывается локальная карточка.',
				liveStateOn: 'Канал в Asqie включён.',
				liveStateOff: 'Канал в Asqie выключен: подтверждения остаются только в DSH.',
				liveStateUnavailable: 'Канал в Asqie сейчас недоступен (пауза, нет пары или активного доступа). Локальная карточка DSH работает как раньше.',
				liveStateUnsupported: 'Сервер не поддерживает живые подтверждения (404/405). Локальная карточка DSH работает как раньше.',
				liveWaiting: 'Ждут решения в DSH',
				questionsTitle: 'Вопросы агента',
				questionsLabel: 'Присылать вопросы агента в Asqie',
				questionsHint: 'Предупреждение: когда DSH задаёт вопрос через ask_user_question, текст вопросов, варианты ответов и ваш ответ отправляются в облако Asqie. Секреты здесь не редактируются — не задавайте вопросы с секретами, если не хотите отправить их в облако. В DSH по-прежнему показывается локальная карточка.',
				questionsStateOn: 'Канал вопросов в Asqie включён.',
				questionsStateOff: 'Канал вопросов в Asqie выключен: вопросы остаются только в DSH.',
				questionsStateUnavailable: 'Канал вопросов в Asqie сейчас недоступен (пауза, нет пары или активного доступа). Локальная карточка DSH работает как раньше.',
				questionsStateUnsupported: 'Сервер не поддерживает вопросы агента (404/405). Локальная карточка DSH работает как раньше.',
				questionsWaiting: 'Ждут ответа в DSH',
				remoteTitle: 'Удалённые чаты и управление',
				remoteLabel: 'Включить удалённые чаты на этом устройстве',
				remoteWarn: 'Предупреждение: полный видимый текст переписки и видимые вложения (включая возможные секреты, код и файлы из ответов) временно сохраняются на сервере Asqie и в R2 (до 30 дней). Рассуждения модели и вызовы инструментов не отправляются. Включайте, только если понимаете риск. По умолчанию функция выключена.',
				remoteMaxLabel: 'Одновременных ходов, 1–8',
				remoteTimeoutLabel: 'Таймаут ожидания хода, минут',
				remoteProjectsLabel: 'Запретить новые чаты в выбранных папках',
				remoteNoProjects: 'В DSH на этом компьютере пока нет добавленных папок/проектов. Добавьте проект в DSH и обновите состояние.',
				remoteProfilesLabel: 'Профили запуска',
				remoteProfileTitle: 'Название',
				remoteProfileTier: 'Метка экономики',
				remotePreset: 'Пресет агента',
				remoteAccessMode: 'Режим доступа',
				remoteModel: 'Модель',
				remoteEffort: 'Усилие рассуждений',
				remoteDefault: 'Профиль по умолчанию',
				remoteAddProfile: 'Добавить профиль',
				remoteRemove: 'Удалить',
				remoteAutoWarning: 'Auto review экспериментальный: каждый проверяемый вызов инструмента — дополнительный запрос к той же модели сессии и расход токенов. Он не является жёсткой песочницей и может ошибочно разрешать действия.',
				remoteProjectsHint: 'Все папки и проекты, уже добавленные в DSH на этом компьютере, доступны для новых чатов из PWA — галочки не нужны. Отметьте папку ниже, только если хотите её запретить.',
				remoteHint: 'Профили и папки настраиваются здесь, на компьютере. PWA выбирает только из опубликованных возможностей. Сообщения и вложения синхронизируются, пока переключатель включён.',
				remoteEnabledState: 'Удалённые чаты включены.',
				remoteDisabledState: 'Удалённые чаты выключены: переписка не отправляется на сервер.',
				pause: 'Поставить на паузу',
				resume: 'Возобновить',
				checkNow: 'Проверить сейчас',
				analyzeNow: 'Анализировать сейчас',
				analyzing: 'Анализирую…',
				checking: 'Проверяю…',
				actionDone: 'Готово.',
				checkDone: 'Сервер проверен, очередь команд получена.',
				analysisResult: 'Анализ — сессий: {sessions}, записей: {entries}, идей: {proposals}.',
				analysisEmpty: 'Новых завершённых сообщений для сводки нет.',
				lastError: 'Последняя ошибка',
				pollError: 'Ошибка связи с сервером',
				analysisError: 'Ошибка анализа (локальная модель)',
				ideaError: 'Ошибка проверки идей (локальная модель)',
				pausedNotice: 'Автоматические опросы сервера и анализ приостановлены. Кнопки «Проверить сейчас» и «Анализировать сейчас» работают вручную.',
				inactiveNotice: 'Доступ приостановлен или истёк. Локальные данные сохранены; плагин сам проверит доступ позже и продолжит работу, когда он снова активен.',
				revokedNotice: 'Устройство отключено на сервере. Привяжите его заново новым кодом из PWA.',
				tokenMissing: 'Токен устройства не найден. Привяжите устройство заново.',
				howItWorks: 'Что уходит на сервер',
				howItWorksText: 'Только короткие структурированные сводки, идеи и заявки на изменение. Полные диалоги, промпты и секреты остаются локально. Автосуммаризация читает последние завершённые сообщения в ваших обычных чатах DSH, не трогая служебный контекст, вызовы инструментов и рассуждения модели; результат отправляется в time.asqie.pro. Если включены живые подтверждения, при запросе подтверждения инструмента в облако уходит отредактированный фрагмент действия (аргументы, путь, diff). Если включены вопросы агента, в облако уходят текст вопросов, варианты ответов и ваш ответ.',
				backlogNote: 'Новые чаты и изменения появляются в PWA после проверки. Устройство опрашивает сервер примерно каждые {seconds} с. Если DSH закрыт, плагин не работает; команды ждут в PWA до следующего запуска.',
				localErrorTitle: 'Ошибки',
				started: 'Запущено.',
				seconds: 'с',
				version: 'версия',
				languageSwitch: 'Язык панели',
				invalidCode: 'Введите код из PWA.',
				networkError: 'Нет связи с DSH. Попробуйте ещё раз.',
				staleNotice: 'Не удалось обновить состояние — показаны последние известные данные.',
				tokenKinds: {
					'os-dpapi': 'Защищённое хранилище Windows (DPAPI)',
					'os-keychain': 'Связка ключей macOS (Keychain)',
					'os-safeStorage': 'Защищённое хранилище операционной системы',
					'file-0600': 'Файл, доступный только владельцу',
				},
			},
			en: {
				nav: 'Asqie Proactive',
				title: 'Asqie Proactive',
				subtitle: 'A proactive assistant for your time.asqie.pro workspace',
				summary: 'Connect to time.asqie.pro, review work summaries and approve changes.',
				loading: 'Reading state…',
				refresh: 'Refresh',
				serverUrl: 'API address',
				serverUrlHint: 'Production by default. Point it at DDEV for local development.',
				advanced: 'Advanced: server address',
				pairTitle: 'Pair this device',
				pairHint: 'Create a one-time code in the time.asqie.pro PWA → the needed workspace → “Add device”. The code lives for 10 minutes.',
				pairCode: 'Pairing code',
				pairCodePlaceholder: 'ABCD-EFGH',
				connect: 'Connect',
				pairing: 'Connecting…',
				reconnect: 'Pair again',
				disconnect: 'Disconnect',
				confirmDisconnect: 'Disconnect this device? Local queue and plugin state will be cleared. The token will be removed.',
				statusLabel: 'Status',
				status: { unpaired: 'Not paired', active: 'Working', paused: 'Paused', inactive: 'Access suspended', revoked: 'Device revoked on the server', token_missing: 'Token missing' },
				device: 'Device',
				workspace: 'Workspace',
				access: 'Access',
				accessActive: 'active',
				accessUntil: 'until',
				accessInactive: 'suspended',
				token: 'Token storage',
				lastCheck: 'Last check',
				lastAnalysis: 'Last analysis',
				never: 'never',
				queue: 'Queue',
				outboxPending: 'to send',
				outboxFailed: 'failed',
				commandsActive: 'commands in progress',
				autoTitle: 'Background work debrief',
				autoLabel: 'Summarize after work goes quiet in a project',
				quietLabel: 'Project quiet period, minutes',
				offPeakLabel: 'Only during DeepSeek off-peak hours (Minsk time)',
				offPeakHint: 'Official DeepSeek off-peak pricing: Mon–Fri Minsk 00:00–04:00, 07:00–09:00 and 13:00–24:00; weekends all day. Tokens cost half in these hours. Manual runs start immediately.',
				ideasLabel: 'Suggest ideas after a debrief',
				ideasPerDayLabel: 'Ideas per project per day, 0–10',
				ideasHint: 'An idea is considered only after a successful debrief while the project is still quiet. A separate review rejects already done, planned or declined work, obvious advice and paraphrases of previous ideas, including ideas from other devices.',
				ideasError: 'Enter a whole number from 0 to 10.',
				save: 'Save settings',
				saving: 'Saving…',
				updating: 'Refreshing…',
				saved: 'Settings saved.',
				intervalError: 'Enter a whole number of minutes from 1 to 1440.',
				cheapNow: 'DeepSeek off-peak hours now — background analysis is allowed.',
				peakWait: 'DeepSeek peak hours now. The next background window starts at {time}.',
				liveTitle: 'Live tool approvals',
				liveLabel: 'Send approvals to Asqie',
				liveMinutesLabel: 'Approval lifetime, minutes',
				liveMinutesError: 'Enter a whole number of minutes from 1 to 60.',
				liveHint: 'Warning: to approve from your phone, a fragment of the action — command, path, diff and redacted arguments — is sent to the Asqie cloud. Secret-looking values are replaced with [скрыто], but the rest of the fragment leaves this computer. DSH still shows its local card.',
				liveStateOn: 'Asqie channel is on.',
				liveStateOff: 'Asqie channel is off: approvals stay local in DSH.',
				liveStateUnavailable: 'Asqie channel is currently unavailable (paused, not paired or no active access). The local DSH card works as before.',
				liveStateUnsupported: 'The server does not support live approvals (404/405). The local DSH card works as before.',
				liveWaiting: 'Waiting for a decision in DSH',
				questionsTitle: 'Agent questions',
				questionsLabel: 'Send agent questions to Asqie',
				questionsHint: 'Warning: when DSH asks through ask_user_question, the question text, answer options and your answer are sent to the Asqie cloud. Secrets are not redacted here — do not ask questions containing secrets if you do not want them sent to the cloud. DSH still shows its local card.',
				questionsStateOn: 'Asqie question channel is on.',
				questionsStateOff: 'Asqie question channel is off: questions stay local in DSH.',
				questionsStateUnavailable: 'Asqie question channel is currently unavailable (paused, not paired or no active access). The local DSH card works as before.',
				questionsStateUnsupported: 'The server does not support agent questions (404/405). The local DSH card works as before.',
				questionsWaiting: 'Waiting for an answer in DSH',
				remoteTitle: 'Remote chats and control',
				remoteLabel: 'Enable remote chats on this device',
				remoteWarn: 'Warning: the full visible message text and visible attachments (including possible secrets, code and files from answers) are temporarily stored on the Asqie server and in R2 (up to 30 days). Model reasoning and tool calls are not sent. Enable only if you understand the risk. The feature is off by default.',
				remoteMaxLabel: 'Concurrent turns, 1–8',
				remoteTimeoutLabel: 'Turn wait timeout, minutes',
				remoteProjectsLabel: 'Deny new chats in selected folders',
				remoteNoProjects: 'DSH on this computer has no added folders/projects yet. Add a project in DSH and refresh.',
				remoteProfilesLabel: 'Launch profiles',
				remoteProfileTitle: 'Title',
				remoteProfileTier: 'Economy label',
				remotePreset: 'Agent preset',
				remoteAccessMode: 'Access mode',
				remoteModel: 'Model',
				remoteEffort: 'Reasoning effort',
				remoteDefault: 'Default profile',
				remoteAddProfile: 'Add profile',
				remoteRemove: 'Remove',
				remoteAutoWarning: 'Auto review is experimental: every reviewed tool call is an extra request to the same session model and spends tokens. It is not a hard sandbox and may allow actions by mistake.',
				remoteProjectsHint: 'Every folder/project already added to DSH on this computer is available for new chats from the PWA — no ticks needed. Tick a folder below only to deny it.',
				remoteHint: 'Profiles and folders are configured here, on the computer. The PWA only picks from published capabilities. Messages and attachments are synced while the switch is on.',
				remoteEnabledState: 'Remote chats are enabled.',
				remoteDisabledState: 'Remote chats are off: conversations are not uploaded.',
				pause: 'Pause',
				resume: 'Resume',
				checkNow: 'Check now',
				analyzeNow: 'Analyze now',
				analyzing: 'Analyzing…',
				checking: 'Checking…',
				actionDone: 'Done.',
				checkDone: 'Server checked, command queue received.',
				analysisResult: 'Analysis — sessions: {sessions}, entries: {entries}, ideas: {proposals}.',
				analysisEmpty: 'No new finished messages to debrief.',
				lastError: 'Last error',
				pollError: 'Server connection error',
				analysisError: 'Analysis error (local model)',
				ideaError: 'Idea review error (local model)',
				pausedNotice: 'Automatic server polling and analysis are paused. Check now and Analyze now still run manually.',
				inactiveNotice: 'Access is suspended or expired. Local data is kept; the plugin will probe access again and resume when it is active.',
				revokedNotice: 'The device was revoked on the server. Pair it again with a new code from the PWA.',
				tokenMissing: 'The device token is missing. Pair the device again.',
				howItWorks: 'What is sent to the server',
				howItWorksText: 'Only short structured summaries, ideas and change requests. Full chats, prompts and secrets stay local. Auto-summarization reads recent finished messages from your ordinary DSH chats — not runtime context, tool calls or model reasoning — and sends the result to time.asqie.pro. When live approvals are enabled, a redacted fragment of the action (arguments, path, diff) is sent to the cloud when DSH asks for approval. When agent questions are enabled, the question text, options and your answer are sent to the cloud.',
				backlogNote: 'New chats and changes appear in the PWA after a check. The device polls the server about every {seconds} s. With DSH closed the plugin is not running; commands wait in the PWA until the next launch.',
				localErrorTitle: 'Errors',
				started: 'Started.',
				seconds: 's',
				version: 'version',
				languageSwitch: 'Panel language',
				invalidCode: 'Enter the code from the PWA.',
				networkError: 'Cannot reach DSH. Please try again.',
				staleNotice: 'Could not refresh the state — showing the last known values.',
				tokenKinds: {
					'os-dpapi': 'Windows protected storage (DPAPI)',
					'os-keychain': 'macOS Keychain',
					'os-safeStorage': 'OS-protected storage',
					'file-0600': 'Owner-only file',
				},
			},
		};

		function currentLanguage() {
			try {
				const lang = (document.documentElement.lang || navigator.language || 'ru').toLowerCase();
				return lang.startsWith('ru') ? 'ru' : 'en';
			} catch { return 'en'; }
		}
		function strings() { return STRINGS[currentLanguage()]; }
		function format(template, values) {
			return String(template).replace(/\{(\w+)\}/g, (_match, key) => (values && values[key] !== undefined ? String(values[key]) : `{${key}}`));
		}
		function timeText(value, never) {
			if (!value) return never;
			const date = new Date(value);
			if (!Number.isFinite(date.getTime())) return String(value);
			try { return date.toLocaleString(currentLanguage() === 'ru' ? 'ru-RU' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' }); }
			catch { return date.toISOString(); }
		}

		const CSS = `
.asq-panel { display: flex; flex-direction: column; gap: 14px; padding: 2px 0 10px; max-width: 820px; color: var(--dsw-alias-label-primary, #e9ecf1); font-size: 13px; line-height: 1.5; }
.asq-head h3 { margin: 0; font-size: 18px; font-weight: 600; }
.asq-sub { margin: 4px 0 0; font-size: 12.5px; color: var(--dsw-alias-label-tertiary, #8b93a1); }
.asq-card { border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.2)); border-radius: 10px; padding: 12px 14px; background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.05)); display: flex; flex-direction: column; gap: 10px; }
.asq-card h4 { margin: 0; font-size: 13px; font-weight: 600; }
.asq-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.asq-grid { display: grid; grid-template-columns: minmax(110px, max-content) 1fr; gap: 5px 14px; margin: 0; }
.asq-grid dt { color: var(--dsw-alias-label-tertiary, #8b93a1); font-size: 12px; }
.asq-grid dd { margin: 0; word-break: break-word; }
.asq-field { display: flex; flex-direction: column; gap: 5px; }
.asq-label { font-size: 12px; color: var(--dsw-alias-label-secondary, #b8bfca); }
.asq-input { box-sizing: border-box; width: 100%; min-height: 32px; padding: 6px 9px; border-radius: 7px; border: 1px solid var(--dsw-alias-border-l3, rgba(128,128,128,0.3)); background: var(--dsw-alias-bg-layer-3, rgba(128,128,128,0.08)); color: var(--dsw-alias-label-primary, #e9ecf1); font: inherit; }
.asq-input:focus { outline: none; border-color: var(--dsw-alias-brand-primary, #3b6ef5); }
.asq-input:disabled { opacity: 0.6; }
.asq-button { min-height: 32px; padding: 5px 12px; border-radius: 7px; border: 1px solid var(--dsw-alias-border-l3, rgba(128,128,128,0.3)); background: var(--dsw-alias-button-elevated-fill, rgba(128,128,128,0.1)); color: var(--dsw-alias-label-primary, #e9ecf1); font: inherit; cursor: pointer; }
.asq-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.18)); }
.asq-button:disabled { opacity: 0.5; cursor: default; }
.asq-button-primary { background: var(--dsw-alias-button-primary-fill, #3b6ef5); border-color: transparent; color: var(--dsw-alias-label-primary-inverted, #fff); }
.asq-button-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover, #325fd6); }
.asq-button-danger { color: var(--dsw-alias-state-error-primary, #e5646a); }
.asq-button-danger:hover:not(:disabled) { color: var(--dsw-alias-state-error-primary, #e5646a); background: var(--dsw-alias-interactive-bg-hover-danger, rgba(229,100,106,0.16)); }
.asq-hint { margin: 0; font-size: 12px; line-height: 1.55; color: var(--dsw-alias-label-tertiary, #8b93a1); }
.asq-error { margin: 0; font-size: 12.5px; color: var(--dsw-alias-state-error-primary, #e5646a); }
.asq-ok { margin: 0; font-size: 12.5px; color: var(--dsw-alias-state-success-primary, #3fa96b); }
.asq-banner { border-radius: 8px; padding: 8px 11px; font-size: 12.5px; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.2)); }
.asq-banner-warn { border-color: var(--dsw-alias-state-warn-primary, #e0a63a); color: var(--dsw-alias-label-secondary, #d0d4dc); }
.asq-banner-error { border-color: var(--dsw-alias-state-error-primary, #e5646a); color: var(--dsw-alias-state-error-primary, #e5646a); }
.asq-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 6px; background: var(--dsw-alias-label-tertiary, #8b93a1); }
.asq-dot-on { background: var(--dsw-alias-state-success-primary, #3fa96b); }
.asq-dot-warn { background: var(--dsw-alias-state-warn-primary, #e0a63a); }
.asq-dot-off { background: var(--dsw-alias-state-error-primary, #e5646a); }
.asq-check { display: flex; gap: 8px; align-items: flex-start; cursor: pointer; }
.asq-check input { margin-top: 3px; }
.asq-inline { display: flex; flex-wrap: wrap; gap: 10px; align-items: end; }
.asq-inline .asq-field { min-width: 180px; }
.asq-details { font-size: 12px; color: var(--dsw-alias-label-tertiary, #8b93a1); }
.asq-details summary { cursor: pointer; }
.asq-details p { margin: 6px 0 0; line-height: 1.55; }
`;
		function useStyles() {
			useEffect(() => {
				if (typeof document === 'undefined') return undefined;
				if (document.getElementById(STYLE_ID)) return undefined;
				const style = document.createElement('style');
				style.id = STYLE_ID;
				style.textContent = CSS;
				document.head.appendChild(style);
				return undefined;
			}, []);
		}

		async function api(route, init) {
			const headers = { 'x-asqie-proactive': '1' };
			if (init && init.body) headers['Content-Type'] = 'application/json';
			let response;
			try {
				response = await fetch(`${API}${route}`, { cache: 'no-store', ...init, headers });
			} catch {
				throw new Error(strings().networkError);
			}
			let body;
			try { body = await response.json(); } catch { body = null; }
			if (!body || body.ok !== true) throw new Error((body && body.error) || `HTTP ${response.status}`);
			return body;
		}

		function StatusDot({ status }) {
			const kind = status === 'active' ? 'on' : (status === 'paused' || status === 'inactive') ? 'warn' : (status === 'unpaired' || status === 'token_missing') ? '' : 'off';
			return h('span', { className: `asq-dot ${kind ? `asq-dot-${kind}` : ''}`, 'aria-hidden': true });
		}

		/** Friendly, localized name for the token store; the raw codec name is implementation detail. */
		function tokenStorageLabel(dict, tokenStorage) {
			if (!tokenStorage) return '—';
			const kind = tokenStorage.protectionKind;
			return (dict.tokenKinds && kind && dict.tokenKinds[kind]) || tokenStorage.protection || kind || '—';
		}

		function AsqiePanel({ view }) {
			const dict = strings();
			const [state, setState] = useState(null);
			const [loadError, setLoadError] = useState('');
			const [busy, setBusy] = useState('');
			const [notice, setNotice] = useState('');
			const [error, setError] = useState('');
			const [serverDraft, setServerDraft] = useState(null);
			const [codeDraft, setCodeDraft] = useState('');
			const [autoDraft, setAutoDraft] = useState(null);
			const [quietDraft, setQuietDraft] = useState(null);
			const [offPeakDraft, setOffPeakDraft] = useState(null);
			const [ideasDraft, setIdeasDraft] = useState(null);
			const [ideasPerDayDraft, setIdeasPerDayDraft] = useState(null);
			const [liveDraft, setLiveDraft] = useState(null);
			const [liveMinutesDraft, setLiveMinutesDraft] = useState(null);
			const [questionsDraft, setQuestionsDraft] = useState(null);
			const [remoteEnabledDraft, setRemoteEnabledDraft] = useState(null);
			const [remoteMaxDraft, setRemoteMaxDraft] = useState(null);
			const [remoteTimeoutDraft, setRemoteTimeoutDraft] = useState(null);
			const [remoteProjectsDraft, setRemoteProjectsDraft] = useState(null);
			const [remoteProfilesDraft, setRemoteProfilesDraft] = useState(null);
			const [remoteDefaultDraft, setRemoteDefaultDraft] = useState(null);
			const mounted = useRef(true);

			useStyles();

			const load = useCallback(async () => {
				try {
					const body = await api('/state');
					if (!mounted.current) return;
					setState(body);
					setLoadError('');
				} catch (failure) {
					if (mounted.current) setLoadError(failure.message || String(failure));
				}
			}, []);

			useEffect(() => {
				mounted.current = true;
				void load();
				const timer = setInterval(() => { void load(); }, 4000);
				return () => { mounted.current = false; clearInterval(timer); };
			}, [load]);

			useEffect(() => {
				if (!state) return;
				if (serverDraft === null) setServerDraft(state.serverUrl || '');
				if (autoDraft === null) setAutoDraft(state.config ? state.config.autoSummarize !== false : true);
				if (quietDraft === null) setQuietDraft(state.config ? (state.config.analysisQuietMinutes ?? 120) : 120);
				if (offPeakDraft === null) setOffPeakDraft(state.config ? state.config.analysisOffPeakOnly !== false : true);
				if (ideasDraft === null) setIdeasDraft(state.config ? state.config.ideasEnabled !== false : true);
				if (ideasPerDayDraft === null) setIdeasPerDayDraft(state.config ? (state.config.maxIdeasPerProjectPerDay ?? 2) : 2);
				if (liveDraft === null) setLiveDraft(state.config ? state.config.liveApprovals !== false : true);
				if (liveMinutesDraft === null) setLiveMinutesDraft(state.config ? (state.config.liveApprovalTtlMinutes ?? 15) : 15);
				if (questionsDraft === null) setQuestionsDraft(state.config ? state.config.userQuestions !== false : true);
				if (remoteEnabledDraft === null) setRemoteEnabledDraft(state.config ? state.config.remoteChatsEnabled === true : false);
				if (remoteMaxDraft === null) setRemoteMaxDraft(state.config ? (state.config.remoteChatsMaxParallel ?? 4) : 4);
				if (remoteTimeoutDraft === null) setRemoteTimeoutDraft(state.config ? (state.config.remoteChatTimeoutMinutes ?? 240) : 240);
				if (remoteProjectsDraft === null) setRemoteProjectsDraft(state.config && Array.isArray(state.config.remoteChatDeniedProjects) ? [...state.config.remoteChatDeniedProjects] : []);
				if (remoteProfilesDraft === null) setRemoteProfilesDraft(state.config && Array.isArray(state.config.remoteChatProfiles) ? JSON.parse(JSON.stringify(state.config.remoteChatProfiles)) : []);
				if (remoteDefaultDraft === null) setRemoteDefaultDraft(state.config ? (state.config.remoteChatDefaultProfileId || 'default') : 'default');
			}, [state, serverDraft, autoDraft, quietDraft, offPeakDraft, ideasDraft, ideasPerDayDraft, liveDraft, liveMinutesDraft, questionsDraft, remoteEnabledDraft, remoteMaxDraft, remoteTimeoutDraft, remoteProjectsDraft, remoteProfilesDraft, remoteDefaultDraft]);

			const run = async (label, action, onDone) => {
				setBusy(label);
				setError('');
				setNotice('');
				try {
					const body = await action();
					if (mounted.current) {
						if (body && typeof body === 'object') setState(body);
						if (onDone) onDone(body);
					}
				} catch (failure) {
					if (mounted.current) setError(failure.message || String(failure));
				} finally {
					if (mounted.current) setBusy('');
				}
			};

			const pair = async () => {
				const code = codeDraft.trim();
				if (!code) { setError(dict.invalidCode); return; }
				await run('pair', async () => {
					const body = await api('/pair', {
						method: 'POST',
						body: JSON.stringify({ code, serverUrl: (serverDraft === null ? (state && state.serverUrl) : serverDraft) || '' }),
					});
					setCodeDraft('');
					setServerDraft(body.serverUrl || null);
					setAutoDraft(null);
					setQuietDraft(null);
					setOffPeakDraft(null);
					setIdeasDraft(null);
					setIdeasPerDayDraft(null);
					setLiveDraft(null);
					setLiveMinutesDraft(null);
					setQuestionsDraft(null);
					setRemoteEnabledDraft(null);
					setRemoteMaxDraft(null);
					setRemoteTimeoutDraft(null);
					setRemoteProjectsDraft(null);
					setRemoteProfilesDraft(null);
					setRemoteDefaultDraft(null);
					setNotice(dict.started);
					return body;
				});
			};

			if (view === 'summary') {
				return h('span', null, state ? (dict.status[state.status] || state.status) : dict.summary);
			}

			const paired = Boolean(state && state.paired);
			const status = state ? state.status : 'unpaired';
			const showPair = !!state && !paired;
			const access = state && state.access;
			const device = state && state.device;
			const workspace = state && state.workspace;
			const analysis = state && state.analysis;
			const poll = state && state.poll;
			const outbox = state && state.outbox;
			const commands = state && state.commands;
			const tokenStorage = state && state.tokenStorage;
			const canAct = paired;
			const config = state && state.config ? state.config : { autoSummarize: true, analysisQuietMinutes: 120, analysisOffPeakOnly: true, ideasEnabled: true, maxIdeasPerProjectPerDay: 2, pollIntervalSeconds: 5, liveApprovals: true, liveApprovalTtlMinutes: 15, userQuestions: true };
			const live = state && state.liveApprovals;
			const liveStateText = !live ? '' : (!live.enabled ? dict.liveStateOff : live.serverUnsupported ? dict.liveStateUnsupported : live.available ? dict.liveStateOn : dict.liveStateUnavailable);
			const questions = state && state.userQuestions;
			const questionsStateText = !questions ? '' : (!questions.enabled ? dict.questionsStateOff : questions.serverUnsupported ? dict.questionsStateUnsupported : questions.available ? dict.questionsStateOn : dict.questionsStateUnavailable);
			const remoteInfo = state && state.remoteChats ? state.remoteChats : null;
			const remoteOptions = (remoteInfo && remoteInfo.options) || { agent_presets: [], access_modes: [], models: [] };
			const remoteOn = remoteEnabledDraft === null ? Boolean(config && config.remoteChatsEnabled) : remoteEnabledDraft;
			const remoteProfileList = Array.isArray(remoteProfilesDraft) ? remoteProfilesDraft : [];
			const knownRemoteProjects = remoteInfo && Array.isArray(remoteInfo.knownProjects) ? remoteInfo.knownProjects : [];
			const selectedRemoteProjects = Array.isArray(remoteProjectsDraft) ? remoteProjectsDraft : [];
			const updateRemoteProfile = (index, patch) => setRemoteProfilesDraft((previous) => (previous || []).map((profile, i) => (i === index ? { ...profile, ...patch } : profile)));
			const toggleRemoteProject = (key) => setRemoteProjectsDraft((previous) => {
				const list = Array.isArray(previous) ? previous : [];
				return list.includes(key) ? list.filter((item) => item !== key) : [...list, key];
			});
			const pendingBusy = busy !== '';
			const accessText = access ? (access.active ? `${dict.accessActive}${access.until ? ` ${dict.accessUntil} ${timeText(access.until, dict.never)}` : ''}` : dict.accessInactive) : '—';

			return h('section', { className: 'asq-panel', 'aria-label': dict.title },
				h('header', { className: 'asq-head' },
					h('h3', null, dict.title),
					h('p', { className: 'asq-sub' }, `${dict.subtitle} · ${dict.version} ${state ? state.version : ''}`.trim())),
				loadError ? h('p', { className: 'asq-error', role: 'alert' }, loadError) : null,
				loadError && state ? h('div', { className: 'asq-banner asq-banner-warn' }, dict.staleNotice) : null,
				!state && !loadError ? h('p', { className: 'asq-hint', role: 'status' }, dict.loading) : null,
				state ? h('div', { className: 'asq-card' },
					h('div', { className: 'asq-row' },
						h('span', { style: { display: 'inline-flex', alignItems: 'center' } },
							h(StatusDot, { status }),
							h('strong', null, dict.status[status] || status)),
						state.paused ? h('span', { className: 'asq-hint' }, dict.status.paused) : null),
					h('dl', { className: 'asq-grid' },
						device ? h(React.Fragment, null,
							h('dt', null, dict.device), h('dd', null, `${device.name || device.id}${device.platform ? ` · ${device.platform}` : ''}`)) : null,
						workspace ? h(React.Fragment, null,
							h('dt', null, dict.workspace), h('dd', null, workspace.title || workspace.id)) : null,
						h('dt', null, dict.access), h('dd', null, accessText),
						tokenStorage ? h(React.Fragment, null, h('dt', null, dict.token), h('dd', null, tokenStorageLabel(dict, tokenStorage))) : null,
						h('dt', null, dict.lastCheck), h('dd', null, timeText(poll && poll.lastPollAt, dict.never)),
						h('dt', null, dict.lastAnalysis), h('dd', null, timeText(analysis && analysis.lastRunAt, dict.never))),
					h('p', { className: 'asq-hint' },
						`${dict.queue}: ${dict.outboxPending} ${outbox ? outbox.pending : 0}${outbox && outbox.failed ? ` · ${dict.outboxFailed} ${outbox.failed}` : ''} · ${dict.commandsActive}: ${commands ? commands.active : 0}`),
					analysis && analysis.lastSummary && !analysis.lastSummary.empty ? h('p', { className: 'asq-hint' }, format(dict.analysisResult, { sessions: analysis.lastSummary.sessions ?? 0, entries: analysis.lastSummary.entries ?? 0, proposals: analysis.lastSummary.proposals ?? 0 })) : null,
					analysis && config.analysisOffPeakOnly !== false ? h('p', { className: 'asq-hint' }, analysis.cheapNow ? dict.cheapNow : format(dict.peakWait, { time: timeText(analysis.nextCheapAt, dict.never) })) : null,
					poll && poll.lastError ? h('p', { className: 'asq-error' }, `${dict.pollError}: ${poll.lastError}`) : null,
					analysis && analysis.lastError ? h('p', { className: 'asq-error' }, `${dict.analysisError}: ${analysis.lastError}`) : null,
					analysis && analysis.lastIdeaError ? h('p', { className: 'asq-error' }, `${dict.ideaError}: ${analysis.lastIdeaError}`) : null,
					outbox && outbox.lastError && outbox.failed > 0 ? h('p', { className: 'asq-error' }, `${dict.lastError}: ${outbox.lastError}`) : null,
					commands && commands.lastError ? h('p', { className: 'asq-error' }, `${dict.lastError}: ${commands.lastError}`) : null) : null,

				state && status === 'paused' ? h('div', { className: 'asq-banner asq-banner-warn' }, dict.pausedNotice) : null,
				state && status === 'inactive' ? h('div', { className: 'asq-banner asq-banner-warn' }, dict.inactiveNotice) : null,
				state && status === 'revoked' ? h('div', { className: 'asq-banner asq-banner-error' }, dict.revokedNotice) : null,
				state && status === 'token_missing' ? h('div', { className: 'asq-banner asq-banner-warn' }, dict.tokenMissing) : null,

				showPair ? h('div', { className: 'asq-card' },
					h('h4', null, status === 'unpaired' ? dict.pairTitle : dict.reconnect),
					h('p', { className: 'asq-hint' }, dict.pairHint),
					h('label', { className: 'asq-field', htmlFor: 'asq-pair-code' },
						h('span', { className: 'asq-label' }, dict.pairCode),
						h('input', {
							id: 'asq-pair-code', className: 'asq-input', type: 'text', autoComplete: 'off', autoCapitalize: 'characters', spellCheck: false,
							placeholder: dict.pairCodePlaceholder, value: codeDraft, disabled: pendingBusy,
							onChange: (event) => setCodeDraft(event.target.value),
							onKeyDown: (event) => { if (event.key === 'Enter' && codeDraft.trim() !== '' && !pendingBusy) void pair(); },
						})),
					h('details', { className: 'asq-details' },
						h('summary', null, dict.advanced),
						h('label', { className: 'asq-field', htmlFor: 'asq-server-url', style: { marginTop: 8 } },
							h('span', { className: 'asq-label' }, dict.serverUrl),
							h('input', {
								id: 'asq-server-url', className: 'asq-input', type: 'url', inputMode: 'url', spellCheck: false,
								value: serverDraft === null ? (state ? state.serverUrl : '') : serverDraft,
								disabled: pendingBusy,
								onChange: (event) => { setServerDraft(event.target.value); setError(''); },
							}),
							h('span', { className: 'asq-hint' }, dict.serverUrlHint))),
					h('div', { className: 'asq-row' },
						h('button', {
							type: 'button', className: 'asq-button asq-button-primary',
							disabled: pendingBusy || codeDraft.trim() === '',
							onClick: () => void pair(),
						}, busy === 'pair' ? dict.pairing : (status === 'unpaired' ? dict.connect : dict.reconnect)),
						h('button', { type: 'button', className: 'asq-button', disabled: pendingBusy, onClick: () => { void run('refresh', () => api('/state')); } }, busy === 'refresh' ? dict.updating : dict.refresh))) : null,

				paired ? h('div', { className: 'asq-card' },
					h('h4', null, dict.autoTitle),
					h('label', { className: 'asq-check' },
						h('input', {
							type: 'checkbox', checked: autoDraft === null ? config.autoSummarize !== false : autoDraft,
							disabled: pendingBusy, onChange: (event) => { setAutoDraft(event.target.checked); setNotice(''); setError(''); },
						}),
						h('span', null, dict.autoLabel)),
					h('label', { className: 'asq-field', htmlFor: 'asq-quiet', style: { marginTop: 8, maxWidth: 320 } },
						h('span', { className: 'asq-label' }, dict.quietLabel),
						h('input', {
							id: 'asq-quiet', className: 'asq-input', type: 'number', min: 1, max: 1440, step: 1,
							value: quietDraft === null ? (config.analysisQuietMinutes ?? 120) : quietDraft,
							disabled: pendingBusy,
							onChange: (event) => { setQuietDraft(event.target.value); setNotice(''); setError(''); },
						})),
					h('label', { className: 'asq-check' },
						h('input', {
							type: 'checkbox', checked: offPeakDraft === null ? config.analysisOffPeakOnly !== false : offPeakDraft,
							disabled: pendingBusy, onChange: (event) => { setOffPeakDraft(event.target.checked); setNotice(''); setError(''); },
						}),
						h('span', null, dict.offPeakLabel)),
					h('p', { className: 'asq-hint' }, dict.offPeakHint),
					h('label', { className: 'asq-check' },
						h('input', {
							type: 'checkbox', checked: ideasDraft === null ? config.ideasEnabled !== false : ideasDraft,
							disabled: pendingBusy, onChange: (event) => { setIdeasDraft(event.target.checked); setNotice(''); setError(''); },
						}),
						h('span', null, dict.ideasLabel)),
					h('label', { className: 'asq-field', htmlFor: 'asq-ideas-per-day', style: { marginTop: 8, maxWidth: 320 } },
						h('span', { className: 'asq-label' }, dict.ideasPerDayLabel),
						h('input', {
							id: 'asq-ideas-per-day', className: 'asq-input', type: 'number', min: 0, max: 10, step: 1,
							value: ideasPerDayDraft === null ? (config.maxIdeasPerProjectPerDay ?? 2) : ideasPerDayDraft,
							disabled: pendingBusy,
							onChange: (event) => { setIdeasPerDayDraft(event.target.value); setNotice(''); setError(''); },
						})),
					h('p', { className: 'asq-hint' }, dict.ideasHint),
					h('div', { className: 'asq-row' },
						h('button', {
							type: 'button', className: 'asq-button', disabled: pendingBusy,
							onClick: () => {
								const rawQuiet = quietDraft === null ? (config.analysisQuietMinutes ?? 120) : quietDraft;
								const quietMinutes = Number(rawQuiet);
								const rawIdeas = ideasPerDayDraft === null ? (config.maxIdeasPerProjectPerDay ?? 2) : ideasPerDayDraft;
								const ideasPerDay = Number(rawIdeas);
								if (String(rawQuiet).trim() === '' || !Number.isInteger(quietMinutes) || quietMinutes < 1 || quietMinutes > 1440) {
									setNotice('');
									setError(dict.intervalError);
									return;
								}
								if (String(rawIdeas).trim() === '' || !Number.isInteger(ideasPerDay) || ideasPerDay < 0 || ideasPerDay > 10) {
									setNotice('');
									setError(dict.ideasError);
									return;
								}
								void run('save', async () => {
									const body = await api('/config', { method: 'POST', body: JSON.stringify({
										autoSummarize: autoDraft === null ? config.autoSummarize !== false : autoDraft,
										analysisQuietMinutes: quietMinutes,
										analysisOffPeakOnly: offPeakDraft === null ? config.analysisOffPeakOnly !== false : offPeakDraft,
										ideasEnabled: ideasDraft === null ? config.ideasEnabled !== false : ideasDraft,
										maxIdeasPerProjectPerDay: ideasPerDay,
									}) });
									setAutoDraft(body.config ? body.config.autoSummarize !== false : autoDraft);
									setQuietDraft(body.config ? body.config.analysisQuietMinutes : quietDraft);
									setOffPeakDraft(body.config ? body.config.analysisOffPeakOnly !== false : offPeakDraft);
									setIdeasDraft(body.config ? body.config.ideasEnabled !== false : ideasDraft);
									setIdeasPerDayDraft(body.config ? body.config.maxIdeasPerProjectPerDay : ideasPerDayDraft);
									setNotice(dict.saved);
									return body;
								});
							},
						}, busy === 'save' ? dict.saving : dict.save)),
					h('div', { className: 'asq-row' },
						h('button', { type: 'button', className: 'asq-button asq-button-primary', disabled: pendingBusy, onClick: () => void run('analyze', async () => {
							const body = await api('/analyze', { method: 'POST', body: JSON.stringify({}) });
							if ((body.sessions ?? 0) === 0 && (body.proposals ?? 0) === 0) setNotice(dict.analysisEmpty);
							else setNotice(format(dict.analysisResult, { sessions: body.sessions ?? 0, entries: body.entries ?? 0, proposals: body.proposals ?? 0 }));
							return body;
						}) }, busy === 'analyze' ? dict.analyzing : dict.analyzeNow),
						h('button', { type: 'button', className: 'asq-button', disabled: pendingBusy, onClick: () => void run('check', async () => {
							const body = await api('/check', { method: 'POST', body: JSON.stringify({}) });
							setNotice(dict.checkDone);
							return body;
						}) }, busy === 'check' ? dict.checking : dict.checkNow),
						h('button', { type: 'button', className: 'asq-button', disabled: pendingBusy, onClick: () => void run('pause', () => api('/pause', { method: 'POST', body: JSON.stringify({ paused: !config.paused }) })) },
							config.paused ? dict.resume : dict.pause),
						h('button', { type: 'button', className: 'asq-button asq-button-danger', disabled: pendingBusy, onClick: () => {
							if (typeof window !== 'undefined' && !window.confirm(dict.confirmDisconnect)) return;
							void run('disconnect', async () => {
								const body = await api('/disconnect', { method: 'POST', body: JSON.stringify({}) });
								setNotice('');
								setError('');
								setCodeDraft('');
								setServerDraft(null);
								setAutoDraft(null);
								setQuietDraft(null);
								setOffPeakDraft(null);
								setIdeasDraft(null);
								setIdeasPerDayDraft(null);
								setLiveDraft(null);
								setLiveMinutesDraft(null);
								setQuestionsDraft(null);
								setRemoteEnabledDraft(null);
								setRemoteMaxDraft(null);
								setRemoteTimeoutDraft(null);
								setRemoteProjectsDraft(null);
								setRemoteProfilesDraft(null);
								setRemoteDefaultDraft(null);
								return body;
							});
						} }, dict.disconnect)),
					h('p', { className: 'asq-hint' }, format(dict.backlogNote, { seconds: (config && config.pollIntervalSeconds) || 5 })),
					h('div', { className: 'asq-row' },
						h('button', { type: 'button', className: 'asq-button', disabled: pendingBusy, onClick: () => void run('refresh', () => api('/state')) }, busy === 'refresh' ? dict.updating : dict.refresh))) : null,

				paired ? h('div', { className: 'asq-card' },
					h('h4', null, dict.liveTitle),
					h('label', { className: 'asq-check' },
						h('input', {
							type: 'checkbox', checked: liveDraft === null ? config.liveApprovals !== false : liveDraft,
							disabled: pendingBusy, onChange: (event) => { setLiveDraft(event.target.checked); setNotice(''); setError(''); },
						}),
						h('span', null, dict.liveLabel)),
					h('div', { className: 'asq-inline' },
						h('label', { className: 'asq-field', htmlFor: 'asq-live-minutes' },
							h('span', { className: 'asq-label' }, dict.liveMinutesLabel),
							h('input', {
								id: 'asq-live-minutes', className: 'asq-input', type: 'number', min: 1, max: 60, step: 1,
								value: liveMinutesDraft === null ? (config.liveApprovalTtlMinutes ?? 15) : liveMinutesDraft,
								disabled: pendingBusy,
								onChange: (event) => { setLiveMinutesDraft(event.target.value); setNotice(''); setError(''); },
							})),
						h('button', {
							type: 'button', className: 'asq-button', disabled: pendingBusy,
							onClick: () => {
								const raw = liveMinutesDraft === null ? (config.liveApprovalTtlMinutes ?? 15) : liveMinutesDraft;
								const minutes = Number(raw);
								if (String(raw).trim() === '' || !Number.isInteger(minutes) || minutes < 1 || minutes > 60) {
									setNotice('');
									setError(dict.liveMinutesError);
									return;
								}
								void run('saveLive', async () => {
									const body = await api('/config', {
										method: 'POST',
										body: JSON.stringify({
											liveApprovals: liveDraft === null ? config.liveApprovals !== false : liveDraft,
											liveApprovalTtlMinutes: minutes,
										}),
									});
									setLiveDraft(body.config ? body.config.liveApprovals !== false : liveDraft);
									setLiveMinutesDraft(body.config ? body.config.liveApprovalTtlMinutes : liveMinutesDraft);
									setNotice(dict.saved);
									return body;
								});
							},
						}, busy === 'saveLive' ? dict.saving : dict.save)),
					h('p', { className: 'asq-hint' }, dict.liveHint),
					liveStateText ? h('p', { className: 'asq-hint' }, liveStateText) : null,
					live && live.waiting ? h('p', { className: 'asq-hint' }, `${dict.liveWaiting}: ${live.waiting}`) : null) : null,

				paired ? h('div', { className: 'asq-card' },
					h('h4', null, dict.questionsTitle),
					h('label', { className: 'asq-check' },
						h('input', {
							type: 'checkbox', checked: questionsDraft === null ? config.userQuestions !== false : questionsDraft,
							disabled: pendingBusy, onChange: (event) => { setQuestionsDraft(event.target.checked); setNotice(''); setError(''); },
						}),
						h('span', null, dict.questionsLabel)),
					h('div', { className: 'asq-row' },
						h('button', {
							type: 'button', className: 'asq-button', disabled: pendingBusy,
							onClick: () => {
								void run('saveQuestions', async () => {
									const body = await api('/config', {
										method: 'POST',
										body: JSON.stringify({ userQuestions: questionsDraft === null ? config.userQuestions !== false : questionsDraft }),
									});
									setQuestionsDraft(body.config ? body.config.userQuestions !== false : questionsDraft);
									setNotice(dict.saved);
									return body;
								});
							},
						}, busy === 'saveQuestions' ? dict.saving : dict.save)),
					h('p', { className: 'asq-hint' }, dict.questionsHint),
					questionsStateText ? h('p', { className: 'asq-hint' }, questionsStateText) : null,
					questions && questions.waiting ? h('p', { className: 'asq-hint' }, `${dict.questionsWaiting}: ${questions.waiting}`) : null) : null,

				paired ? h('div', { className: 'asq-card' },
					h('h4', null, dict.remoteTitle),
					h('label', { className: 'asq-check' },
						h('input', {
							type: 'checkbox', checked: remoteOn,
							disabled: pendingBusy, onChange: (event) => { setRemoteEnabledDraft(event.target.checked); setNotice(''); setError(''); },
						}),
						h('span', null, dict.remoteLabel)),
					h('p', { className: 'asq-hint' }, remoteOn ? dict.remoteWarn : dict.remoteDisabledState),
					remoteOn ? h(React.Fragment, null,
						h('div', { className: 'asq-inline' },
							h('label', { className: 'asq-field', htmlFor: 'asq-remote-max' },
								h('span', { className: 'asq-label' }, dict.remoteMaxLabel),
								h('input', {
									id: 'asq-remote-max', className: 'asq-input', type: 'number', min: 1, max: 8, step: 1,
									value: remoteMaxDraft === null ? 4 : remoteMaxDraft, disabled: pendingBusy,
									onChange: (event) => setRemoteMaxDraft(event.target.value),
								})),
							h('label', { className: 'asq-field', htmlFor: 'asq-remote-timeout' },
								h('span', { className: 'asq-label' }, dict.remoteTimeoutLabel),
								h('input', {
									id: 'asq-remote-timeout', className: 'asq-input', type: 'number', min: 1, max: 1440, step: 1,
									value: remoteTimeoutDraft === null ? 240 : remoteTimeoutDraft, disabled: pendingBusy,
									onChange: (event) => setRemoteTimeoutDraft(event.target.value),
								}))),
						h('div', { className: 'asq-field' },
							h('span', { className: 'asq-label' }, dict.remoteProjectsLabel),
							h('p', { className: 'asq-hint' }, dict.remoteProjectsHint),
							knownRemoteProjects.length === 0 ? h('p', { className: 'asq-hint' }, dict.remoteNoProjects) : null,
							knownRemoteProjects.map((project) => h('label', { key: project.project_key, className: 'asq-check' },
								h('input', {
									type: 'checkbox', checked: selectedRemoteProjects.includes(project.project_key),
									disabled: pendingBusy,
									onChange: () => toggleRemoteProject(project.project_key),
								}),
								h('span', null, `${project.project_title || project.project_key}${project.project_path ? ` · ${project.project_path}` : ''}`)))),
						h('div', { className: 'asq-field' },
							h('span', { className: 'asq-label' }, dict.remoteProfilesLabel),
							remoteProfileList.length === 0 ? h('p', { className: 'asq-hint' }, '—') : null,
							remoteProfileList.map((profile, index) => {
								const profileOptions = profile.options && typeof profile.options === 'object' ? profile.options : {};
								const modelValue = profileOptions.model && profileOptions.model.provider ? `${profileOptions.model.provider}::${profileOptions.model.model}` : '';
								const modelChoices = Array.isArray(remoteOptions.models) ? remoteOptions.models : [];
								const selectedModel = modelChoices.find((model) => `${model.provider}::${model.model}` === modelValue);
								const effortChoices = selectedModel && Array.isArray(selectedModel.reasoning_efforts) ? selectedModel.reasoning_efforts : [];
								const presetChoices = Array.isArray(remoteOptions.agent_presets) ? remoteOptions.agent_presets : [];
								const modeChoices = Array.isArray(remoteOptions.access_modes) ? remoteOptions.access_modes : [];
								return h('div', { key: profile.id || index, style: { border: '1px solid rgba(255,255,255,0.08)', borderRadius: 10, padding: 10, marginTop: 8 } },
									h('div', { className: 'asq-inline' },
										h('label', { className: 'asq-field' },
											h('span', { className: 'asq-label' }, dict.remoteProfileTitle),
											h('input', { className: 'asq-input', type: 'text', value: profile.title || '', disabled: pendingBusy, onChange: (event) => updateRemoteProfile(index, { title: event.target.value }) })),
										h('label', { className: 'asq-field' },
											h('span', { className: 'asq-label' }, dict.remoteProfileTier),
											h('input', { className: 'asq-input', type: 'text', value: profile.tier || '', disabled: pendingBusy, onChange: (event) => updateRemoteProfile(index, { tier: event.target.value }) }))),
									h('div', { className: 'asq-inline' },
										h('label', { className: 'asq-field' },
											h('span', { className: 'asq-label' }, dict.remotePreset),
											h('select', {
												className: 'asq-input', value: profileOptions.agent_preset || '', disabled: pendingBusy,
												onChange: (event) => updateRemoteProfile(index, { options: { ...profileOptions, agent_preset: event.target.value || undefined } }),
											},
												h('option', { value: '' }, '—'),
												presetChoices.map((preset) => h('option', { key: preset.id, value: preset.id }, preset.title || preset.id)),
												profileOptions.agent_preset && !presetChoices.some((preset) => preset.id === profileOptions.agent_preset)
													? h('option', { value: profileOptions.agent_preset }, `${profileOptions.agent_preset} (${dict.remoteUnavailable || 'недоступен'})`) : null)),
										h('label', { className: 'asq-field' },
											h('span', { className: 'asq-label' }, dict.remoteAccessMode),
											h('select', {
												className: 'asq-input', value: profileOptions.access_mode || '', disabled: pendingBusy,
												onChange: (event) => updateRemoteProfile(index, { options: { ...profileOptions, access_mode: event.target.value || undefined } }),
											},
												h('option', { value: '' }, '—'),
												modeChoices.map((mode) => h('option', { key: mode.id, value: mode.id }, mode.title || mode.id)),
												profileOptions.access_mode && !modeChoices.some((mode) => mode.id === profileOptions.access_mode)
													? h('option', { value: profileOptions.access_mode }, `${profileOptions.access_mode} (${dict.remoteUnavailable || 'недоступен'})`) : null))),
									profileOptions.access_mode === 'auto' ? h('p', { className: 'asq-hint' }, dict.remoteAutoWarning) : null,
									h('div', { className: 'asq-inline' },
										h('label', { className: 'asq-field' },
											h('span', { className: 'asq-label' }, dict.remoteModel),
											h('select', {
												className: 'asq-input', value: modelValue, disabled: pendingBusy,
												onChange: (event) => {
													const raw = event.target.value;
													const [provider, ...rest] = raw.split('::');
													const modelId = rest.join('::');
													const nextModel = provider && modelId ? { provider, model: modelId } : undefined;
													updateRemoteProfile(index, { options: { ...profileOptions, model: nextModel } });
												},
											},
												h('option', { value: '' }, '—'),
												modelChoices.map((model) => h('option', { key: `${model.provider}::${model.model}`, value: `${model.provider}::${model.model}` }, model.title || model.model)),
												modelValue && !selectedModel ? h('option', { value: modelValue }, `${modelValue} (${dict.remoteUnavailable || 'недоступна'})`) : null)),
										h('label', { className: 'asq-field' },
											h('span', { className: 'asq-label' }, dict.remoteEffort),
											h('select', {
												className: 'asq-input', value: (profileOptions.model && profileOptions.model.reasoning_effort) || '',
												disabled: pendingBusy || !modelValue,
												onChange: (event) => updateRemoteProfile(index, { options: { ...profileOptions, model: { ...(profileOptions.model || {}), reasoning_effort: event.target.value || undefined } } }),
											},
												h('option', { value: '' }, '—'),
												effortChoices.map((effort) => h('option', { key: effort, value: effort }, effort))))),
									h('div', { className: 'asq-row' },
										h('button', {
											type: 'button', className: 'asq-button asq-button-danger', disabled: pendingBusy || remoteProfileList.length <= 1,
											onClick: () => setRemoteProfilesDraft((previous) => (previous || []).filter((_, i) => i !== index)),
										}, dict.remoteRemove)));
							}),
							h('div', { className: 'asq-row' },
								h('button', {
									type: 'button', className: 'asq-button', disabled: pendingBusy,
									onClick: () => setRemoteProfilesDraft((previous) => [...(previous || []), { id: `profile-${Date.now().toString(36)}`, title: 'Новый профиль', tier: 'standard', options: {} }]),
								}, dict.remoteAddProfile)),
							h('label', { className: 'asq-field', htmlFor: 'asq-remote-default' },
								h('span', { className: 'asq-label' }, dict.remoteDefault),
								h('select', {
									id: 'asq-remote-default', className: 'asq-input',
									value: remoteDefaultDraft || (remoteProfileList[0] && remoteProfileList[0].id) || '',
									disabled: pendingBusy,
									onChange: (event) => setRemoteDefaultDraft(event.target.value),
								}, remoteProfileList.map((profile) => h('option', { key: profile.id, value: profile.id }, profile.title || profile.id))))) ,
					) : null,
					h('div', { className: 'asq-row' },
						h('button', {
							type: 'button', className: 'asq-button asq-button-primary', disabled: pendingBusy,
							onClick: () => {
								const maxRuns = Number(remoteMaxDraft === null ? 4 : remoteMaxDraft);
								const timeoutMinutes = Number(remoteTimeoutDraft === null ? 240 : remoteTimeoutDraft);
								if (!Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > 8) { setError(dict.intervalError); return; }
								if (!Number.isInteger(timeoutMinutes) || timeoutMinutes < 1 || timeoutMinutes > 1440) { setError(dict.intervalError); return; }
								void run('saveRemote', async () => {
									const body = await api('/config', {
										method: 'POST',
										body: JSON.stringify({
											remoteChatsEnabled: remoteEnabledDraft === null ? Boolean(config && config.remoteChatsEnabled) : remoteEnabledDraft,
											remoteChatsMaxParallel: maxRuns,
											remoteChatTimeoutMinutes: timeoutMinutes,
											remoteChatDeniedProjects: selectedRemoteProjects,
											remoteChatProfiles: remoteProfileList,
											remoteChatDefaultProfileId: remoteDefaultDraft || (remoteProfileList[0] && remoteProfileList[0].id) || 'default',
										}),
									});
									setRemoteEnabledDraft(body.config ? body.config.remoteChatsEnabled === true : remoteEnabledDraft);
									setRemoteMaxDraft(body.config ? body.config.remoteChatsMaxParallel : maxRuns);
									setRemoteTimeoutDraft(body.config ? body.config.remoteChatTimeoutMinutes : timeoutMinutes);
									setRemoteProjectsDraft(body.config && Array.isArray(body.config.remoteChatDeniedProjects) ? [...body.config.remoteChatDeniedProjects] : selectedRemoteProjects);
									setRemoteProfilesDraft(body.config && Array.isArray(body.config.remoteChatProfiles) ? JSON.parse(JSON.stringify(body.config.remoteChatProfiles)) : remoteProfileList);
									setRemoteDefaultDraft(body.config ? body.config.remoteChatDefaultProfileId : remoteDefaultDraft);
									setNotice(dict.saved);
									return body;
								});
							},
						}, busy === 'saveRemote' ? dict.saving : dict.save)),
					h('p', { className: 'asq-hint' }, remoteOn ? dict.remoteHint : dict.remoteDisabledState)) : null,

				notice ? h('p', { className: 'asq-ok', role: 'status' }, notice) : null,
				error ? h('p', { className: 'asq-error', role: 'alert' }, error) : null,
				h('details', { className: 'asq-details' },
					h('summary', null, dict.howItWorks),
					h('p', null, dict.howItWorksText)));
		}

		return {
			inject: ['slots'],
			__test: { STRINGS, format, timeText },
			apply(ctx) {
				ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
					name: 'plugins.bundle.config', key: 'dsh-asqie-proactive',
				}, AsqiePanel));
				ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
					name: 'plugins.row.config', key: 'dsh-asqie-proactive#asqie-proactive',
				}, AsqiePanel));
				ctx.slots.inject('settings.section', () => ctx.slots.register({
					name: 'settings.section', id: 'asqie-proactive', order: 100, label: () => strings().nav,
				}, AsqiePanel));
			},
		};
	},
});
