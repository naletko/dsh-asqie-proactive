# Time Asqie Proactive — контракт для DSH-плагина

**Версия:** 1.0 от 2026-12-16
**Кому:** разработчику открытого плагина для DeepSeek Harness
**Статус:** контракт согласован с заказчиком 16.12.2026. Бэкенд Drupal и PWA ещё не реализованы и делаются параллельно по этому документу. До появления живого API плагин можно разрабатывать и тестировать на моке по этому контракту.

Этот документ — итог обсуждения исходного ТЗ (`backend-tz.md`). Там, где они расходятся, **главный этот документ**.

---

## 1. Что делает продукт и чем занимается плагин

Проактивный агент — часть **timekeeping** (time.asqie.pro). Всё живёт внутри **workspace**:

- **DSH-плагин** на компьютере пользователя периодически присылает короткие итоги работы и идеи «что сделать дальше». Когда агент готов внести конкретные правки — он публикует запрос на согласование с точными изменениями «было → станет».
- **Drupal-бэкенд** (`api.asqie.pro`) — только хранение и API. Он не вызывает LLM, не хранит полный переписки и не выполняет действий на компьютере. Он хранит данные workspace, устройства, идеи, согласования, решения и очередь команд.
- **PWA** — Next.js-приложение внутри time.asqie.pro (не в Drupal). Оно показывает ленту, карточки идей и согласований, устройства и настройки, отправляет Web Push.
- **Плагин** забирает команды с сервера и доставляет их в нужный локальный чат/проект DSH, затем подтверждает этапы их выполнения.

Web Push (VAPID, service worker, рассылка, тихие часы, лимиты) — **не обязанность плагина** и не реализуется в Drupal. Этой частью занимается Next.js-часть PWA.

### Что важно знать до начала

1. Плагин привязывается **к workspace**, а не к «личному кабинету». Код привязки генерируется в PWA внутри выбранного workspace; сервер сам привязывает устройство к этому workspace. Workspace и владелец определяются токеном устройства — **присылать `user_id`, `device_id`, `workspace_id` в теле запросов не нужно**.
2. Плагин присылает `project_key`, `project_title`, `project_path` — это описание **локального DSH-проекта на этом устройстве**. Настоящий проект timekeeping к нему привязывает пользователь в PWA. Сервер сам ведёт реестр локальных DSH-проектов и отдаёт в командах привязку к проекту timekeeping.
3. **Long-poll убран.** `GET /device/inbox` отвечает сразу. Плагин сам опрашивает сервер с паузой (рекомендации в §13). Никаких запросов, висящих 25 секунд.
4. У устройства свой токен. Заголовок — `Authorization: Bearer <device_token>`. Другие способы аутентификации для устройства недоступны.
5. `content_hash` считается плагином по строго описанному ниже канону. Сервер его пересчитывает.
6. Сервер не доверяет идентификаторам из тела: владелец, workspace и устройство берутся из токена. Чужие/несуществующие объекты → `404`/`403` без раскрытия существования.

---

## 2. Базовый URL, формат и идентификаторы

**Production (после выката):**

```
https://api.asqie.pro/api/proactive/v1
```

**Локальная разработка (DDEV):**

```
https://time-asqie-pro.ddev.site/api/proactive/v1
```

Staging-адрес будет сообщён позже. В настройках плагина URL сервера должен быть редактируемым; по умолчанию — production.

- Все запросы и ответы — JSON (`Content-Type: application/json; charset=utf-8`, `Accept: application/json`), кроме пустого тела.
- Все даты в ответах — UTC ISO 8601: `2026-12-16T18:40:00Z`. В запросах присылайте ISO 8601 с `Z`; сервер нормализует к UTC. Даты без времени/таймзоны недопустимы.
- Все идентификаторы — строки UUID (v4). Плагин сам генерирует UUID для entry, proposal, change request; сервер — для устройств, команд и решений.
- Строковые лимиты ниже считаются в символах Unicode; размер тела — в байтах.
- Плагин должен игнорировать неизвестные поля в ответах.
- Никаких персональных данных, полных диалогов, секретов и токенов в логах плагина. Токен устройства хранить в защищённом хранилище ОС (Windows Credential Manager/DPAPI, macOS Keychain), не в обычном конфиге/репозитории.

### Формат ошибок

```json
{
  "error": {
    "code": "validation_error",
    "message": "Поле summary обязательно",
    "fields": { "summary": "This value should not be blank." }
  }
}
```

`fields` — объект (может быть пустым), ключи — пути к полям. Код `code` машинно-читаемый и стабильный; `message` — для человека (язык может меняться). Основные коды:

| HTTP | code | Когда |
|---|---|---|
| 400 | `validation_error` | битый JSON |
| 401 | `invalid_token` | нет/неверный/отозванный токен устройства |
| 401 | `invalid_pairing_code` | неверный, просроченный или уже использованный код привязки |
| 403 | `access_inactive` | доступ к проактивному агенту выключен или истёк |
| 403 | `forbidden` | операция запрещена (например, чужое устройство в том же workspace) |
| 404 | `not_found` | объект не найден в workspace токена |
| 409 | `version_conflict` | `base_version` не совпадает с текущей версией / тот же id с другим содержимым |
| 409 | `already_decided` | действие уже решено пользователем / объект уже изменён после решения |
| 409 | `expired` | срок заявки истёк |
| 409 | `invalid_transition` | недопустимый переход статуса команды по ack |
| 409 | `invalid_state` | операция невозможна в текущем статусе объекта |
| 413 | `payload_too_large` | тело запроса больше лимита |
| 422 | `validation_error` | семантическая ошибка полей, несовпадение `content_hash` |
| 429 | `rate_limited` | превышен лимит; смотрите заголовок `Retry-After` (секунды) |
| 500 | `server_error` | внутренняя ошибка; можно повторить запрос с тем же id |

---

## 3. Привязка устройства

Код привязки создаёт пользователь в PWA в выбранном workspace («Добавить устройство»). Код одноразовый, живёт 10 минут.

### `POST /devices/pair` — без токена

```json
{
  "code": "ABCD-EFGH",
  "name": "Windows-ПК",
  "platform": "windows",
  "plugin_version": "0.1.0"
}
```

- `code` — как ввёл пользователь; сервер сам нормализует регистр и дефис.
- `name` — 1–100 символов.
- `platform` — 1–32 символа, строчными: `windows`, `macos`, `linux` (сервер не обязан отклонять иные значения, но эти — ожидаемые).
- `plugin_version` — 1–32 символа.

Ответ `201 Created`:

```json
{
  "device": {
    "id": "5f1c9a15-8bcc-4c1d-9ab1-6a3e6d1a0001",
    "name": "Windows-ПК",
    "platform": "windows",
    "plugin_version": "0.1.0",
    "status": "active",
    "created_at": "2026-12-16T18:40:00Z"
  },
  "workspace": { "id": "c0a80101-0000-4000-8000-000000000001", "title": "Asqie" },
  "user": { "id": "0b0b0b0b-0000-4000-8000-000000000001" },
  "access": { "active": true, "until": null },
  "device_token": "ЗДЕСЬ_ДЛИННЫЙ_СЛУЧАЙНЫЙ_ТОКЕН_ВЫДАЁТСЯ_ОДИН_РАЗ",
  "server_time": "2026-12-16T18:40:00Z"
}
```

- `device_token` показывается **один раз**. Сохраните его в защищённое хранилище ОС и используйте как `Authorization: Bearer <device_token>`.
- Повторный обмен того же кода → `401 invalid_pairing_code`. Просроченный/неверный код — так же. Число попыток ограничено; при `429` уважайте `Retry-After`.
- Если доступ выключен к моменту обмена — `403 access_inactive`.
- Токен не передавайте в url/логи/заголовки, кроме `Authorization`.

### `GET /device/me`

Возвращает состояние устройства, его workspace, доступ и серверное время. Обновляет `last_seen_at`. Любые запросы с токеном устройства также считаются активностью устройства.

```json
{
  "device": {
    "id": "5f1c9a15-8bcc-4c1d-9ab1-6a3e6d1a0001",
    "name": "Windows-ПК",
    "platform": "windows",
    "plugin_version": "0.1.0",
    "status": "active",
    "last_seen_at": "2026-12-16T18:45:00Z",
    "created_at": "2026-12-16T18:40:00Z"
  },
  "workspace": { "id": "c0a80101-0000-4000-8000-000000000001", "title": "Asqie" },
  "access": { "active": true, "until": null },
  "server_time": "2026-12-16T18:45:00Z"
}
```

- `access.active = false` — доступ приостановлен или истёк. Все остальные методы устройства, кроме `/device/me`, ответят `403 access_inactive`. Не удаляйте локальные данные; приостановите отправку и повторите позже.
- `access.until = null` при `active = true` — бессрочно; иначе — дата окончания. Проверять нужно именно `active`.
- `401 invalid_token` — устройство отозвано/токен недействителен. Прекратите запросы, сотрите токен и покажите «Устройство отключено, привяжите заново».

---

## 4. DSH-проекты и их привязка к проектам timekeeping

В исходном ТЗ были только строки `project_key` и `project_title`. Теперь у каждого локального DSH-проекта есть связь с настоящим проектом timekeeping.

### Что присылает плагин

Во всех сущностях (entry, proposal, change request):

- `project_key` — **обязателен**, строка ≤128. Постоянный ключ локального DSH-проекта **на этом устройстве**.
  - Лучше всего: один раз сгенерировать UUID/строку для папки и хранить её в локальных данных плагина.
  - Если у DSH есть собственный стабильный id проекта — используйте его.
  - Не используйте отображаемое имя как единственный источник: пользователь может его переименовать. Ключ должен оставаться тем же после переименования/перезапуска.
  - `project_key` не является id проекта timekeeping. Он не обязан быть UUID.
- `project_title` — строка ≤255, **рекомендуется всегда присылать**. Это отображаемое имя локального DSH-проекта/папки.
- `project_path` — необязательная строка ≤1024, путь к папке на устройстве (как есть, например `C:\Projects\onbmaster` или `/Users/alex/Web/onbmaster`). Сервер хранит и показывает его в PWA для привязки.

Сервер сам заводит «локальный DSH-проект» по паре (workspace устройства, `device_id`, `project_key`) при первом появлении и обновляет его имя/путь, если они переданы. Он **не** привязывает проект к timekeeping автоматически.

### Как выбирается привязка

- Пользователь в PWA видит локальные DSH-проекты (название, путь, устройство) и выбирает, к какому настоящему проекту timekeeping его привязать.
- Один проект timekeeping может иметь сколько угодно привязанных локальных проектов (Mac + Windows + несколько папок с разными названиями). Один локальный DSH-проект привязан максимум к одному проекту timekeeping.
- Привязка выполняется в workspace: настоящий проект тоже принадлежит этому workspace.
- До привязки записи всё равно принимаются и видны в PWA с пометкой «не привязан». После привязки все записи этой папки (включая уже пришедшие) показываются под выбранным проектом timekeeping.
- В командах плагину сервер передаёт и настоящий проект (`project`), и локальный (`local_project`). Пока привязки нет, `project` равен `null`.

### `GET /device/projects`

Список локальных DSH-проектов **этого устройства** и их текущие привязки. Может использоваться плагином, чтобы понимать, к какому проекту timekeeping привязана папка.

```json
{
  "projects": [
    {
      "project_key": "onbmaster",
      "project_title": "onbmaster.ru",
      "project_path": "C:\\Projects\\onbmaster",
      "timekeeping_project": {
        "id": "a1111111-1111-4111-8111-111111111111",
        "title": "Сайт onbmaster.ru"
      },
      "updated_at": "2026-12-16T18:45:00Z"
    }
  ]
}
```

`timekeeping_project` может быть `null`. `project_path` может быть `null`.

---

## 5. Записи о работе (`entries`)

Плагин присылает пачки. Каждая запись — отдельный UUID, он же ключ идемпотентности.

### `POST /device/entries`

```json
{
  "entries": [
    {
      "id": "e1111111-1111-4111-8111-111111111111",
      "project_key": "onbmaster",
      "project_title": "onbmaster.ru",
      "project_path": "C:\\Projects\\onbmaster",
      "local_session_id": "session-abc",
      "occurred_at": "2026-12-16T18:40:00Z",
      "kind": "result",
      "title": "Заполнил description у 5 страниц",
      "summary": "Коротко, что сделано и что осталось.",
      "tags": ["seo"],
      "details": { "pages": 5 }
    }
  ]
}
```

| Поле | Обязательно | Ограничения |
|---|---|---|
| `id` | да | UUID; idempotency-ключ |
| `project_key` | да | строка ≤128 |
| `project_title` | нет | ≤255, рекомендуется |
| `project_path` | нет | ≤1024 |
| `local_session_id` | нет | ≤255, для сервера непрозрачен |
| `occurred_at` | да | ISO 8601 UTC |
| `kind` | да | `result`, `progress`, `note` |
| `title` | да | ≤300 |
| `summary` | да | ≤8000 |
| `tags` | нет | ≤20 строк, каждая ≤50 |
| `details` | нет | JSON-объект, сериализованный размер ≤16384 байта |

Лимиты запроса: **1–50 записей**, тело ≤ **4 МиБ**.

Ответ `200 OK` (даже если часть записей невалидна):

```json
{
  "results": [
    { "index": 0, "id": "e1111111-1111-4111-8111-111111111111", "status": "accepted" },
    { "index": 1, "id": "e2222222-2222-4222-8222-222222222222", "status": "duplicate" },
    {
      "index": 2,
      "id": "e3333333-3333-4333-8333-333333333333",
      "status": "rejected",
      "error": { "code": "validation_error", "message": "Поле summary обязательно", "fields": { "summary": "This value should not be blank." } }
    }
  ]
}
```

- `results` идут в порядке `entries`; `index` — 0-based.
- `accepted` — запись сохранена впервые. `duplicate` — запись с таким id уже есть; содержимое не меняется. `rejected` — запись не сохранена; её можно исправить в локальной очереди и повторить с тем же id.
- Валидные записи из пачки сохраняются независимо от невалидных. Ошибка всей пачки (400/413/422) означает, что ничего не сохранено.
- Повторная отправка валидной записи с тем же id никогда не меняет её.

---

## 6. Идеи (`proposals`)

### `POST /device/proposals`

```json
{
  "id": "11111111-1111-4111-8111-111111111111",
  "project_key": "onbmaster",
  "project_title": "onbmaster.ru",
  "project_path": "C:\\Projects\\onbmaster",
  "local_session_id": "session-abc",
  "title": "Довести до ума метатеги категорий",
  "summary": "Ты уже собрал список из 12 категорий без description. Предлагаю заполнить сначала 5 самых посещаемых.",
  "why_now": "Вчера как раз правили эту страницу.",
  "suggested_action": "Подготовить description для пяти категорий",
  "created_at": "2026-12-16T18:40:00Z"
}
```

Обязательные: `id`, `project_key`, `local_session_id`, `title`, `summary`. Ограничения: `title` ≤300, `summary` ≤8000, `why_now` ≤2000, `suggested_action` ≤2000, `created_at` — необязательная ISO 8601 дата. `project_title`/`project_path` — как в §4.

- Ответ `201 Created`: `{ "proposal": { ...поля запроса..., "status": "new", "received_at": "...", "updated_at": "..." } }`.
- Если `id` уже есть в workspace — `200 OK` с существующим объектом. **Содержимое не меняется, повторного пуша нет.**
- Статусы меняет сервер по действиям пользователя и ack'ам (см. §8, §9): `new → accepted → in_progress → completed | failed`, `new → dismissed`.
- Плагин не отправляет статус идеи; он только ack'ает команды.
- `created_at` можно не присылать; тогда в ответе будет `null`. При сортировке лента использует `created_at`, а если его нет — `received_at`.

---

## 7. Согласования изменений (`change requests`)

### `POST /device/change-requests`

Новая заявка, версия 1, статус `pending`.

```json
{
  "id": "22222222-2222-4222-8222-222222222222",
  "proposal_id": "11111111-1111-4111-8111-111111111111",
  "project_key": "onbmaster",
  "project_title": "onbmaster.ru",
  "project_path": "C:\\Projects\\onbmaster",
  "local_session_id": "session-abc",
  "title": "Заполнить description у категории «Ноутбуки»",
  "summary": "Предлагаю добавить meta description для страницы каталога ноутбуков.",
  "items": [
    {
      "target": "/catalog/noutbuki",
      "label": "Страница «Ноутбуки»",
      "before": "<title>Ноутбуки</title>",
      "after": "<title>Ноутбуки — купить в Минске</title>",
      "note": "Понятнее для поиска"
    }
  ],
  "preview_markdown": "Было: <title>Ноутбуки</title>\nСтанет: <title>Ноутбуки — купить в Минске</title>",
  "content_hash": "sha256:8d040f04e7770ad810a47a2e9c4cdf1e57ebda54ae96eff8cef2c5e673ca1d08",
  "created_at": "2026-12-16T18:41:00Z",
  "expires_at": "2026-12-17T18:41:00Z"
}
```

| Поле | Обязательно | Ограничения |
|---|---|---|
| `id` | да | UUID |
| `proposal_id` | нет | UUID идеи этого же workspace; если указан, должен существовать, иначе 422 |
| `project_key` | да | ≤128 |
| `project_title` / `project_path` | нет | ≤255 / ≤1024 |
| `local_session_id` | да | ≤255 |
| `title` | да | ≤300 |
| `summary` | да | ≤8000 |
| `items` | да | массив 1–100 |
| `items[].target` | да | ≤1024, непустой |
| `items[].label` | нет | ≤300 |
| `items[].before` | да | строка ≤8000, может быть пустой |
| `items[].after` | да | строка ≤8000, может быть пустой |
| `items[].note` | нет | ≤2000 |
| `preview_markdown` | нет | ≤20000 символов |
| `content_hash` | да | `sha256:<64 hex>` по канону §7.1 |
| `created_at` | нет | ISO 8601 |
| `expires_at` | нет | ISO 8601; должен быть в будущем. По умолчанию `received_at + 24 часа` |

Тело запроса (POST и PUT) — ≤ **4 МиБ**.

Ответ `201 Created`:

```json
{
  "change_request": {
    "id": "22222222-2222-4222-8222-222222222222",
    "proposal_id": "11111111-1111-4111-8111-111111111111",
    "project_key": "onbmaster",
    "project_title": "onbmaster.ru",
    "project_path": "C:\\Projects\\onbmaster",
    "local_session_id": "session-abc",
    "title": "Заполнить description у категории «Ноутбуки»",
    "summary": "Предлагаю добавить meta description для страницы каталога ноутбуков.",
    "items": [ { "...": "как в запросе" } ],
    "preview_markdown": "Было: ...\nСтанет: ...",
    "content_hash": "sha256:8d040f04e7770ad810a47a2e9c4cdf1e57ebda54ae96eff8cef2c5e673ca1d08",
    "created_at": "2026-12-16T18:41:00Z",
    "expires_at": "2026-12-17T18:41:00Z",
    "version": 1,
    "status": "pending",
    "received_at": "2026-12-16T18:41:02Z",
    "updated_at": "2026-12-16T18:41:02Z",
    "decided_at": null
  }
}
```

Правила:

- Повторный POST с тем же `id`: если `content_hash` совпадает с текущей версией — `200 OK` с существующей заявкой (без нового пуша). Если не совпадает — `409 version_conflict`. Никогда не переиспользуйте `id` для других изменений.
- Версия и `content_hash` после публикации **неизменяемы**. Каждая версия хранится полным снимком.
- Статусы: `pending`, `approved`, `applying`, `applied`, `failed`, `rejected`, `revision_requested`, `expired`, `cancelled`.
- После `approved`/`rejected`/`applied`/`failed` менять заявку нельзя.

### 7.1 `content_hash`

Плагин считает хэш от **канонического JSON** объекта с ровно такими полями:

```json
{
  "items": [
    { "target": "…", "label": "… или null", "before": "…", "after": "…", "note": "… или null" }
  ],
  "local_session_id": "…",
  "preview_markdown": "… или null",
  "project_key": "…",
  "project_title": "… или null",
  "proposal_id": "… или null",
  "summary": "…",
  "title": "…"
}
```

- Отсутствующие необязательные поля (`project_title`, `proposal_id`, `preview_markdown`, `label`, `note`) нормализуются в `null`.
- `items` сохраняет порядок, в котором их прислали.
- В хэш **не входят**: `project_path`, `created_at`, `expires_at`, `id`, `base_version`, сам `content_hash`.
- Канонизация — **RFC 8785 (JCS)**: UTF-8, ключи отсортированы, без лишних пробелов, строки как в JSON.stringify (кириллица не экранируется). Подойдёт готовая js-библиотека JCS, например `canonicalize`.
- `content_hash = "sha256:" + hex(sha256(UTF-8(canonical_json)))` — нижний регистр hex.
- Сервер пересчитывает хэш из присланных полей. Несовпадение → `422 validation_error`, `fields.content_hash`.

Тест-вектор (этот же объект в примере выше):

```
{"items":[{"after":"<title>Ноутбуки — купить в Минске</title>","before":"<title>Ноутбуки</title>","label":"Страница «Ноутбуки»","note":"Понятнее для поиска","target":"/catalog/noutbuki"}],"local_session_id":"session-abc","preview_markdown":"Было: <title>Ноутбуки</title>\nСтанет: <title>Ноутбуки — купить в Минске</title>","project_key":"onbmaster","project_title":"onbmaster.ru","proposal_id":"11111111-1111-4111-8111-111111111111","summary":"Предлагаю добавить meta description для страницы каталога ноутбуков.","title":"Заполнить description у категории «Ноутбуки»"}
```

Ожидаемый хэш:

```
sha256:8d040f04e7770ad810a47a2e9c4cdf1e57ebda54ae96eff8cef2c5e673ca1d08
```

### 7.2 `PUT /device/change-requests/{id}` — новая версия

Разрешён только устройству, создавшему заявку. В теле — `base_version` (текущая версия, которую плагин меняет) и **полное** новое содержимое:

```json
{
  "base_version": 1,
  "project_key": "onbmaster",
  "project_title": "onbmaster.ru",
  "local_session_id": "session-abc",
  "title": "Заполнить description у категории «Ноутбуки»",
  "summary": "Меняю только title страницы «Ноутбуки», как ты попросил.",
  "items": [ { "target": "/catalog/noutbuki", "label": "Страница «Ноутбуки»", "before": "<title>Ноутбуки</title>", "after": "<title>Ноутбуки — купить в Минске</title>" } ],
  "preview_markdown": null,
  "content_hash": "sha256:<новый хэш>",
  "expires_at": "2026-12-17T19:10:00Z"
}
```

- Можно только при текущем статусе `pending` или `revision_requested` и только при `base_version` = текущей версии. Иначе `409 version_conflict` (или `409 already_decided` / `expired` / `invalid_state`).
- Сервер создаёт версию `version + 1`, снова переводит заявку в `pending`, ставит новый `decided_at = null`; `expires_at` — из запроса, иначе `received_at` новой версии + 24 часа. Возвращает `200 OK` с объектом `change_request` (в нём уже новая `version`).
- `id` в теле не нужен и не принимается; тело — полный снимок новой версии. Если `proposal_id` в нём не указан, в версии будет `null` (и в хэше тоже `null`).
- `content_hash` считается от нового содержимого заново.
- PUT не идемпотентен по `base_version`: если ответ потерялся, сделайте `GET /device/change-requests/{id}` и сверьте `version` и `content_hash` (см. §7.3). Повторный PUT с тем же `base_version` вернёт `version_conflict`.
- Старое одобрение к новой версии не относится. Пользователь должен подтвердить новую версию кнопкой.

### 7.3 `GET /device/change-requests/{id}`

Возвращает текущее состояние заявки (текущую версию) — нужно для сверки после сетевых сбоев и перед применением approve. Доступно любому устройству этого workspace; отвечает `200 { "change_request": { ... } }`, формат как в §7. Если id не из этого workspace — `404 not_found`.

### 7.4 `POST /device/change-requests/{id}/cancel`

Снять ещё не решённую заявку. Пустое тело или `{}`. Разрешено только устройству-создателю в статусах `pending` или `revision_requested`.

- Успех `200 { "change_request": { ... "status": "cancelled" ... } }`.
- Повторный cancel уже отменённой — `200` идемпотентно.
- Если уже есть решение пользователя (`approved`/`rejected`/`applied`/...) — `409 already_decided`; если истекла — `409 expired`.
- Отмена не создаёт команду и не шлёт пуш.

### 7.5 Срок и просрочка

- `expires_at` всегда приходит в ответах и в команде `change.approve`.
- Пока заявка `pending`/`revision_requested`, после срока она становится `expired`; PUT и решения дают `409 expired`.
- Если истёк срок у `approved`, но устройство ещё не подтвердило `started`, approve-команда отменяется/не исполняется: плагин проверяет `expires_at` и в случае чего ack'ает `failed`.
- Ack `started` после `expires_at` → сервер отвечает `409 expired`. Если `started` подтверждён до срока — работу можно завершить.
- Просроченную заявку исполнять нельзя.

---

## 8. Команды устройству

Команду создаёт сервер, когда пользователь нажал кнопку в PWA. Плагин получает её через inbox и подтверждает этапы.

### `GET /device/inbox`

- **Отвечает сразу**, без удержания соединения. Параметр `wait` не поддерживается — не передавайте.
- Возвращает до 50 команд, ожидающих подтверждения `received` этим устройством (статусы `queued`/`delivered`), старые первыми. Если вернулось 50 — запросите ещё раз после их обработки.
- Команда остаётся в выдаче, пока плагин не подтвердит `received`. После этого сервер её больше не отдаёт.
- `server_time` используйте для проверки `expires_at`.

```json
{
  "commands": [
    {
      "id": "33333333-3333-4333-8333-333333333333",
      "type": "proposal.reply",
      "created_at": "2026-12-16T18:47:00Z",
      "payload": { "...": "см. §8.1" }
    }
  ],
  "server_time": "2026-12-16T18:47:01Z"
}
```

**Доставка at-least-once.** Команда может прийти повторно, пока не подтверждён `received`. Плагин обязан быть идемпотентным по `id` команды: сначала сохранить команду в долговременную локальную очередь, потом ack'ать `received`, а повтор с тем же `id` не исполнять второй раз.

### 8.1 Payload команд

Общие поля для всех команд (кроме оговорённых):

```json
{
  "local_session_id": "session-abc",
  "project": { "id": "<uuid проекта timekeeping>", "title": "Сайт onbmaster.ru" },
  "local_project": { "project_key": "onbmaster", "project_title": "onbmaster.ru", "project_path": "C:\\Projects\\onbmaster" }
}
```

`project` может быть `null`, пока пользователь не привязал DSH-проект к проекту timekeeping. `local_project` есть всегда; `project_title`/`project_path` в нём могут быть `null`.

**`proposal.accept`** — «В работу»:

```json
{
  "proposal_id": "11111111-1111-4111-8111-111111111111",
  "local_session_id": "session-abc",
  "project": { "id": "<uuid>", "title": "Сайт onbmaster.ru" },
  "local_project": { "project_key": "onbmaster", "project_title": "onbmaster.ru", "project_path": "C:\\Projects\\onbmaster" },
  "context": {
    "title": "Довести до ума метатеги категорий",
    "summary": "Ты уже собрал список из 12 категорий без description...",
    "why_now": "Вчера как раз правили эту страницу.",
    "suggested_action": "Подготовить description для пяти категорий"
  }
}
```

`why_now`/`suggested_action` могут быть `null`. Доставить идею в локальный чат `local_session_id` как указание пользователя начать работу.

**`proposal.reply`** — «Ответить»:

```json
{
  "proposal_id": "11111111-1111-4111-8111-111111111111",
  "local_session_id": "session-abc",
  "project": { "id": "<uuid>", "title": "Сайт onbmaster.ru" },
  "local_project": { "project_key": "onbmaster", "project_title": "onbmaster.ru", "project_path": "C:\\Projects\\onbmaster" },
  "text": "Да, давай, поправим вот такую-то штуку",
  "context": { "title": "…", "summary": "…", "why_now": null, "suggested_action": "…" }
}
```

`text` — непустая строка от пользователя. Это указание пользователя для локального чата `local_session_id`.

**`change.approve`** — пользователь нажал «Разрешить»:

```json
{
  "change_request_id": "22222222-2222-4222-8222-222222222222",
  "version": 1,
  "content_hash": "sha256:8d040f04e7770ad810a47a2e9c4cdf1e57ebda54ae96eff8cef2c5e673ca1d08",
  "decision_id": "44444444-4444-4444-8444-444444444444",
  "expires_at": "2026-12-17T18:41:00Z",
  "title": "Заполнить description у категории «Ноутбуки»",
  "local_session_id": "session-abc",
  "project": { "id": "<uuid>", "title": "Сайт onbmaster.ru" },
  "local_project": { "project_key": "onbmaster", "project_title": "onbmaster.ru", "project_path": "C:\\Projects\\onbmaster" }
}
```

Разрешение действительно **только** для этой заявки, этой `version`, этого `content_hash`, до `expires_at`, один раз. Перед применением:

1. Проверить `expires_at` по `server_time`.
2. Убедиться, что это ровно та версия и хэш, которую подготовил плагин.
3. Убедиться через `GET /device/me`, что доступ активен (а при необходимости — через `GET /device/change-requests/{id}`, что статус `approved` и version/hash совпадают).
4. Если что-то не совпало/истекло — не применять; ack `failed` с коротким `message`.

**`change.reject`** — «Отклонить»:

```json
{
  "change_request_id": "22222222-2222-4222-8222-222222222222",
  "version": 1,
  "content_hash": "sha256:8d040f04e7770ad810a47a2e9c4cdf1e57ebda54ae96eff8cef2c5e673ca1d08",
  "decision_id": "55555555-5555-4555-8555-555555555555",
  "expires_at": "2026-12-17T18:41:00Z",
  "comment": null,
  "title": "Заполнить description у категории «Ноутбуки»",
  "local_session_id": "session-abc",
  "project": { "id": "<uuid>", "title": "Сайт onbmaster.ru" },
  "local_project": { "project_key": "onbmaster", "project_title": "onbmaster.ru", "project_path": "C:\\Projects\\onbmaster" }
}
```

`comment` — строка или `null`.

**`change.revise`** — «Изменить» текстом:

```json
{
  "change_request_id": "22222222-2222-4222-8222-222222222222",
  "version": 1,
  "content_hash": "sha256:8d040f04e7770ad810a47a2e9c4cdf1e57ebda54ae96eff8cef2c5e673ca1d08",
  "decision_id": "66666666-6666-4666-8666-666666666666",
  "expires_at": "2026-12-17T18:41:00Z",
  "text": "не трогай вторую страницу",
  "title": "Заполнить description у категории «Ноутбуки»",
  "local_session_id": "session-abc",
  "project": { "id": "<uuid>", "title": "Сайт onbmaster.ru" },
  "local_project": { "project_key": "onbmaster", "project_title": "onbmaster.ru", "project_path": "C:\\Projects\\onbmaster" }
}
```

На `change.revise` плагин должен подготовить новую редакцию с учётом текста и опубликовать её через `PUT /device/change-requests/{id}` (§7.2), а затем ack'ать `completed`. Если не получилось — ack `failed`.

### 8.2 `POST /device/commands/{id}/ack`

Тело:

```json
{ "status": "received" }
```

или `started`, `completed`, `failed`. Для `failed` можно (и полезно) добавить `"message": "короткое объяснение"` (≤2000 символов); PWA покажет его пользователю. `message` можно передавать и с другими статусами, но отображается он в итоге.

Допустимые переходы:

```
queued / delivered → received → started → completed | failed
```

- Каждый переход — отдельный вызов ack. Нельзя перескочить `received`/`started` и нельзя откатывать статус назад (`409 invalid_transition`).
- Повтор того же ack идемпотентен: `200` и тот же результат.
- Ответ `200`: `{ "command": { "id": "…", "type": "…", "status": "started" } }`.
- Если сервер уже отменил команду (отзыв устройства, истечение approve) или срок истёк — возможны `409 expired`/`invalid_state`; не выполняйте действие.
- **После успешного ack `received` сервер команду не отдаёт.** Поэтому до ack `received` плагин обязан сохранить команду в долговременную локальную очередь и уметь продолжить её обработку после перезапуска.

Семантика этапов:

| Команда | `received` | `started` | `completed` / `failed` |
|---|---|---|---|
| `proposal.accept` | сохранил локально | начал работу по идее | агент успешно завершил / не смог; ack влияет на статус идеи |
| `proposal.reply` | сохранил текст | начал обработку указания | завершил / ошибка |
| `change.approve` | сохранил | начал применять изменение; статус заявки → `applying` | применил → `applied` / ошибка → `failed` |
| `change.reject` | сохранил | принял к сведению | завершил/ошибка; статус заявки не меняется (она уже `rejected`) |
| `change.revise` | сохранил | начал готовить новую версию | новая версия опубликована (`PUT`) / ошибка; статус заявки меняет только `PUT` |

Сводно по статусам идеи: ack `started` по любой её команде → `in_progress`; если активных команд не осталось, итог последней завершившейся (`completed` → `completed`, `failed` → `failed`). Повторное «В работу» вторую accept-команду не создаёт. `change.reject`/`change.revise` статус заявки не меняют; только `PUT` переводит её в `pending`, а `change.approve` — в `applying`/`applied`/`failed`.

**Отзыв устройства или выключение доступа.** Если сервер вернул `401 invalid_token` или `403 access_inactive`, не исполняйте сохранённые команды. Перед применением отложенной команды (особенно `change.approve`) проверяйте `GET /device/me` и актуальное состояние заявки. При отзыве устройства все его незавершённые команды отменяются на сервере.

---

## 9. Лента устройства — `GET /device/feed`

Что уже известно серверу по этому workspace (записи и идеи со всех его устройств), чтобы локальный агент мог учесть работу на других машинах. Только чтение. Аутентификация — токен устройства.

Параметры: `cursor` (непрозрачный из ответа), `limit` (по умолчанию 20, максимум 100), `project_id` (UUID проекта timekeeping), `project_key` (локальный ключ), `type` (`entry` | `proposal`), `from`, `to` (ISO 8601), `q` (поиск). Новые сверху по времени события; курсор защищён от дублей.

```json
{
  "items": [
    {
      "type": "entry",
      "id": "e1111111-1111-4111-8111-111111111111",
      "occurred_at": "2026-12-16T18:40:00Z",
      "received_at": "2026-12-16T18:40:02Z",
      "kind": "result",
      "title": "Заполнил description у 5 страниц",
      "summary": "Коротко, что сделано и что осталось.",
      "tags": ["seo"],
      "details": { "pages": 5 },
      "local_session_id": "session-abc",
      "project_key": "onbmaster",
      "project_title": "onbmaster.ru",
      "project_path": "C:\\Projects\\onbmaster",
      "project": { "id": "<uuid>", "title": "Сайт onbmaster.ru" },
      "device": { "id": "<uuid>", "name": "Windows-ПК", "platform": "windows" }
    },
    {
      "type": "proposal",
      "id": "11111111-1111-4111-8111-111111111111",
      "status": "new",
      "title": "…",
      "summary": "…",
      "why_now": "…",
      "suggested_action": "…",
      "created_at": "2026-12-16T18:40:00Z",
      "received_at": "2026-12-16T18:40:02Z",
      "updated_at": "2026-12-16T18:40:02Z",
      "local_session_id": "session-abc",
      "project_key": "onbmaster",
      "project": { "id": "<uuid>", "title": "Сайт onbmaster.ru" },
      "device": { "id": "<uuid>", "name": "Windows-ПК", "platform": "windows" }
    }
  ],
  "next_cursor": "opaque-string-or-null"
}
```

`next_cursor = null` — больше нет. `project` может быть `null`. В ленту не входят change requests.

---

## 10. Лимиты, ретраи и поведение при ошибках

- **Лимит частоты:** 120 запросов в минуту на устройство. При превышении — `429 rate_limited` и `Retry-After` (секунды). Уважайте `Retry-After`.
- **Размеры тела:** 256 КиБ для обычных запросов; `POST /device/entries`, `POST /device/change-requests`, `PUT /device/change-requests/{id}` — до 4 МиБ. Больше — `413 payload_too_large`.
- **Повтор после сетевой ошибки/5xx:** используйте тот же id сущности (entry/proposal/change request) — сервер идемпотентен по нему. Для ack повтор того же статуса безопасен.
- **`401 invalid_token`:** остановить отправку, очистить токен, показать «устройство отключено, привяжите заново».
- **`403 access_inactive`:** не удалять локальные данные; приостановить отправку, периодически проверять `/device/me`.
- **`429`:** ждать `Retry-After`.
- **4xx (кроме 429):** не повторять вслепую; прочитать `error.fields` и исправить.
- Не более одного одновременного запроса `GET /device/inbox` из плагина.

---

## 11. Безопасность и приватность

- Только HTTPS. Проверять TLS-сертификат.
- `device_token` хранить только в защищённом хранилище ОС; никогда не писать в логи, не отправлять в аналитику, не класть в git.
- Не отправлять полные диалоги, промпты, ключи, пароли и прочие секреты. Только структурированные записи/идеи/изменения. `details` — только безопасные доп. данные, не сырые переписки.
- Строки от сервера (`title`, `summary`, `text`, `comment`, `preview_markdown`, `items.*`) — недоверенные данные. Плагин показывает их человеку, но не исполняет как код/команды. Применять изменение можно только из собственного подготовленного CR и только после проверки version/hash/expiry.
- Отзыв устройства и отключение доступа: сервер перестаёт принимать токен/команды. Плагин не должен обходить это локальной очередью: перед исполнением сохранённой команды, особенно approve, проверять `/device/me`/актуальный CR.
- Сервер не вызывает LLM, не хранит API-ключи моделей, не подключается к компьютерам. Плагин сам генерирует сводки/идеи/изменения локальной моделью.

---

## 12. Что плагин НЕ делает

- Не отправляет Web Push и не хранит VAPID-ключи.
- Не отдаёт PWA-страницы — это Next.js.
- Не вызывает LLM для сервера; сервер не принимает от него сырые диалоги.
- Не шлёт `user_id`, `device_id`, `workspace_id` — их определяет сервер.
- Не использует long-poll `wait`.
- Не создаёт привязку DSH-проекта к проекту timekeeping (это делает пользователь в PWA); плагин только присылает `project_key`/`project_title`/`project_path`.

---

## 13. Рекомендации по опросу inbox

- While DSH активен и пользователь работает: `GET /device/inbox` раз в ~5 секунд.
- При простое: увеличьте паузу до 15–30 секунд, при длительном простое — до 60 секунд. Добавляйте небольшой jitter, чтобы избежать синхронных запросов.
- Когда DSH/плагин не запущен — не опрашивать.
- На сетевых ошибках/5xx — экспоненциальный backoff (1→2→5→…→60 секунд). На `429` — по `Retry-After`.
- Не запускать новый inbox-запрос, пока не завершён предыдущий.
- Устройство считается активным по запросам с его токеном; сервер использует это для режима уведомлений.

---

## 14. Чек-лист приёмочной проверки плагина

1. Привязка валидным кодом → 201, токен сохранён один раз; повторный/просроченный/неверный код → `invalid_pairing_code`.
2. `GET /device/me` возвращает device/workspace/access/server_time; после отзыва из PWA — `401 invalid_token`.
3. Пакет entries: 50 записей; `accepted` для новых, `duplicate` при повторе, `rejected` с ошибочной записью; валидные записи не теряются.
4. Повтор proposal с тем же id → 200 существующий объект, без второго пуша.
5. Change request: версия 1, статус `pending`; повтор с тем же id и тем же хэшем → 200; тот же id с другим хэшем → `version_conflict`.
6. `content_hash` совпадает с тест-вектором §7.1; сервер принял хэш (или вернул `validation_error` при несовпадении).
7. Inbox отвечает сразу; команда повторяется до ack `received`; после `received` не появляется в следующих inbox.
8. Ack идут строго `received → started → completed|failed`; повтор того же ack — 200; перескок/откат — `invalid_transition`.
9. `change.approve` с истёкшим `expires_at` или другим version/hash/non-привязанным CR — плагин не применяет изменение, ack `failed`.
10. `change.revise` → плагин публикует версию 2 через PUT с `base_version: 1` и новым `content_hash`; старая версия и старое одобрение больше не действуют.
11. После перезапуска плагин продолжает команды, подтверждённые `received`, из локальной очереди и не исполняет их дважды.
12. При `access_inactive` плагин не теряет данные, периодически проверяет доступ и возобновляет работу после включения.
13. Отзыв устройства: незавершённые команды отменены на сервере; плагин не применяет сохранённый approve без успешной проверки `/device/me`.
14. `GET /device/projects` показывает привязку локального DSH-проекта к проекту timekeeping; команды по его записям содержат `project.id` (или `null` до привязки).

---

## 15. Краткая шпаргалка методов

| Метод | Назначение | Особенности |
|---|---|---|
| `POST /devices/pair` | обменять код привязки на токен | без Authorization; 201; код одноразовый |
| `GET /device/me` | устройство, workspace, доступ, server_time | обновляет last_seen_at |
| `GET /device/projects` | локальные DSH-проекты устройства и их привязка | |
| `POST /device/entries` | пачка записей места работы | до 50; results accepted/duplicate/rejected |
| `POST /device/proposals` | создать идею | 201 new; повтор id → 200 |
| `POST /device/change-requests` | создать согласование v1 | 201 pending; content_hash |
| `PUT /device/change-requests/{id}` | новая версия | base_version; только создатель; pending/revision_requested |
| `GET /device/change-requests/{id}` | состояние заявки для сверки | |
| `POST /device/change-requests/{id}/cancel` | отменить нерешённую заявку | только создатель |
| `GET /device/inbox` | получить неподтверждённые команды | ответ сразу; до 50; без wait |
| `POST /device/commands/{id}/ack` | подтвердить этап команды | received → started → completed/failed |
| `GET /device/feed` | данные workspace со всех устройств | cursor/limit/filters |

**Согласовано:** 16.12.2026. Изменения в этот контракт после начала разработки плагина — только новой версией документа с явным списком отличий.

---

## 16. Удалённые чаты и управление DSH (ТЗ v1.1, 2026-12-20)

Раздел дополняет контракт v1.0. Он заменяет утверждение «полные переписки не отправляются на сервер»: при явно включённом на устройстве мастере «Удалённые чаты и управление» на сервер временно отправляется полный **видимый** текст переписки и видимые вложения. Рассуждения модели, `assistant/attempt`, tool-call/tool-result, системные/developer-сообщения и служебные инъекции не передаются и не хранятся. Мастер по умолчанию выключен. Нормативный документ — `docs/TZ-Asqie-remote-chats-v1.1.md`.

### 16.1. Device API (Bearer device token)

| Метод | Назначение |
|---|---|
| `PUT /device/chat-capabilities` | Снимок возможностей устройства: `enabled`, `max_parallel_runs`, `attachments{...}`, `projects[]`, `profiles[]`, `default_profile_id`, `options{agent_presets,access_modes,models}`. Публикуется при старте, смене настроек и каталогов (плагин — раз в 5 минут). |
| `POST /device/chats/sync` | Идемпотентный upsert каталога (до 200 чатов) + `removed_local_session_ids`. Ответ: серверные `id`, `local_session_id`, `stored_revision`, `synced_at`. Связывает `chat.start` с чатом по `created_by_command_id`. |
| `POST /device/chats/{id}/transcript` | Часть снимка видимого транскрипта: `snapshot_id, revision, part, parts, running, messages`. До 100 сообщений и 8 МиБ JSON на часть (одиночное сообщение — до 16 МиБ). Применяется атомарно после последней части; часть с `seq` строго возрастает; `role` только `user|assistant`; текст 0…1 000 000 символов, пустой допустим только с вложениями (≤20). Более старый снимок получает `409 stale_snapshot`. |
| `POST /device/chat-attachments` | multipart, поле `file` (DSH → телефон). Принимает до 20 МиБ изображения (png/jpeg/webp/gif) и до 50 МиБ файла; идемпотентно по `sha256` внутри workspace/device. |
| `GET /device/chat-attachments/{id}` | Метаданные вложения для импорта в DSH. |
| `GET /device/chat-attachments/{id}/content` | `302` на короткоживущий подписанный URL (≤15 минут). Доступно вложениям этого устройства либо тем, на которые ссылается один из его запусков. |

Новые команды: `chat.message`, `chat.start`, `chat.refresh`. Цепочка ack прежняя (`received → started → completed | failed`), но для `chat.*` сервер дополнительно принимает `failed` из `received`/`delivered` — до отправки промпта плагин может отказать (проект запрещён, вложение истекло). Каждый `chat.message`, `chat.start` и срабатывание расписания — запись запуска `run` с UUID (совпадает с id команды). Статусы запуска: `queued → delivered → running → completed | failed`; у расписаний также `skipped` и `cancelled`.

В `chat.message` payload: `chat_id, local_session_id, text, attachments[], client_message_id, run_id`. В `chat.start`: `request_id, command_id, text, attachments[], project_key, launch{profile_id?, agent_preset?, access_mode?, model{provider,model,reasoning_effort?}}, run_id`. Плагин принимает только `project_key` из локально известных workspace DSH (по умолчанию разрешены все такие папки; в настройках можно запретить отдельные — `remoteChatDeniedProjects`), путь из сети не принимает; повторно проверяет доступность режима/модели и применяет их к новой живой сессии **до первого промпта**; недоступный вариант — `failed` без тихого понижения. Для новых команд в текст сообщения служебные маркеры не добавляются; идемпотентность — через `requestId` (`source.rpcId` в DSH) и durable-состояние.

### 16.2. PWA API (cookie + CSRF)

- `GET /chats` — кэшированные чаты workspace: `device_id, project_key, q, timekeeping_project_id, limit, offset`; ответ содержит `items, has_more, next_offset, active_runs, server_time`.
- `POST /chats` — новый чат (`device_id, project_key, text, attachments[], client_message_id, profile_id | launch, origin_task_id?`), `202 {run}`.
- `GET /chats/{id}` — карточка чата, `active_runs`, `recent_runs`, `capabilities`, флаги устаревания.
- `GET /chats/{id}/messages?before_seq=&limit=` — страница видимого транскрипта в хронологическом порядке; `messages[], has_more, next_before_seq, synced_at, running, chat`.
- `POST /chats/{id}/messages` — `{text, attachments[], client_message_id, origin_task_id?}`, `202 {run, attachment_ids}`; пустое сообщение отклоняется; текст после trim ≤100 000 символов; идемпотентно по `client_message_id`.
- `POST /chats/{id}/refresh` — команда `chat.refresh`; `DELETE /chats/{id}` — очистить кэш на сервере.
- `POST /attachments` (multipart, поля `file`/`files`, `device_id?`) → `{attachments[]}`; `GET /attachments/{id}/content` → `302` на подписанный URL.
- `GET /runs?status=active|...&chat_id=&device_id=&schedule_id=&origin_task_id=` и `GET /runs/{id}`.
- `GET /devices/{id}/chat-capabilities` — снимок возможностей + `stale`.
- Расписания: `GET/POST /schedules`, `GET/PATCH/DELETE /schedules/{id}`, `POST /schedules/{id}/run`, `GET /schedules/{id}/runs`.
  Модель: `title, device_id, project_key, prompt, timing{kind: once|daily|weekly|interval|cron, time_zone(IANA), at?, time?, weekdays?(1=Пн..7=Вс), every_minutes?(≥60), cron?}, destination{mode: new_chat|existing_chat, chat_id?}, launch{default:{profile_id?,...снимок}, windows[{days[],from,to,time_zone,profile_id?...}]}, active, catch_up: latest|none`.
  Сервер хранит расписания и сам создаёт запуски (UTC `next_run_at`); плагин их только исполняет. `catch_up:"latest"` оставляет одно самое свежее ожидающее срабатывание, старые `queued` помечает `skipped`; `none` не догоняет. «Запустить сейчас» идемпотентно по `client_message_id` и не сдвигает `next_run_at`.

### 16.3. Видимый транскрипт и вложения

В сообщении DTO только: `seq, role, text, created_at, turn, origin_run_id, attachments[]` и служебное `attachment_errors[{code, source_path?}]`. Вложение: `id, kind(image|file), name, mime_type, bytes, sha256, width?, height?`; для Markdown-ссылок дополнительно `source_path` (относительный путь — только для подмены ссылки при рендеринге, не для показа пользователю). Байты и base64 в JSON не входят.

- `user` — только `user/message` с `data.source.kind === 'user'` и непустым текстом/видимыми вложениями.
- `assistant` — только финальный видимый ответ завершённого хода (`turn/end`): последнее `assistant/message` хода с непустыми text-блоками; если текста нет, но есть явные видимые вложения — пузырь с пустым текстом и `seq` последнего `assistant/message`. Промежуточные реплики и ранние сообщения не откатываются.
- Вложения: image/file-блоки пользователя и финального сообщения, локальные Markdown-ссылки внутри workspace, `deliverables/presented` этого хода. Порядок: блоки → ссылки → present; дубли по `sha256`/нормализованному пути схлопываются (приоритет блока). Внешние URL и произвольные абсолютные пути из текста не скачиваются; при недоступном файле в сообщении остаётся `attachment_errors`.
- История берётся из полного raw-лога сессии (включая вытесненное компакцией) через публичные сервисы DSH; история не обрезается по числу сообщений/символов.
- Временное хранение: temporary bucket `asqie_storage` (`asqie_storage.asset_manager`), запись `asqie_proactive_chat_attachment` с `expires_at` (по умолчанию 30 дней). PWA-загрузки-сироты удаляются через 24 часа; staging-части транскрипта — 24 часа. При удалении чата/устройства/очистке кэша объекты и связи удаляются; истёкшее вложение получает `attachment_expired`, текст без него не отправляется.
- Изображения отдаются inline только с проверенным MIME (png/jpeg/webp/gif); SVG/HTML/исполняемое — `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`. Постоянных публичных URL нет; подписанный URL — ≤15 минут.

### 16.4. Приватность и настройки плагина

- Мастер `remoteChatsEnabled` по умолчанию `false`; включается в Settings → Asqie Proactive с явным предупреждением. При выключении синхронизация и приём `chat.*` прекращаются, сервер получает `enabled:false`, локальные чаты DSH не трогаются.
- В `state.json` и `plugin.log` не пишутся текст переписки и байты/имена/пути вложений; хранятся только id команд/вложений, хэши, ревизии, курсоры, id чатов и служебные карты. Текст команды живёт в durable-записи до её завершения, затем вычищается. Токен — как прежде, только в защищённом хранилище ОС.
- Профили запуска, запрет отдельных папок (по умолчанию все известные DSH-папки разрешены), default-профиль, лимит параллельности и таймаут настраиваются локально; сервер и PWA работают только со снимком `capabilities` и не принимают произвольные пути/модели.
