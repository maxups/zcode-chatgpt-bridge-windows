# ZCode ChatGPT Bridge — Windows 11

Локальный мост подписки ChatGPT для ZCode Desktop 4.0.0 под Windows.
ZCode не модифицируется: он подключается как обычный провайдер **OpenAI Responses**.
Основано на [weixshaw/zcode-chatgpt-bridge](https://github.com/weixshaw/zcode-chatgpt-bridge) v0.1.1 (MIT).
Оригинальный README: [README.upstream.zh.md](README.upstream.zh.md) (китайский).

[Репозиторий](https://github.com/maxups/zcode-chatgpt-bridge-windows) · [Лицензия](LICENSE) · [Третьи стороны](THIRD_PARTY_NOTICES.md)

## Возможности
- Работа через собственный план ChatGPT: вход выполняет пользователь на официальной странице OpenAI.
- Локальный сервис только на `127.0.0.1:19781`, два раздельных ключа (управление и модель).
- Учётные данные (OAuth-токены, ключи) хранятся в `state.json` только как DPAPI-блоб (CurrentUser).
- Автозапуск: задача планировщика от текущего пользователя (Interactive, Limited), без администратора.
- Языки: русский по умолчанию, переключатель **Русский / English / 中文**; выбор сохраняется.
- Согласие на фоновые запросы; отзыв согласия немедленно останавливает идущие фоновые запросы.
- Без автоматической ротации аккаунтов и без переключения на платный API.
- Совместимость с ZCode 4.0.0: `store:false`, `stream:true`, MCP-инструменты, многоходовой контекст.
- ZCode 4.1.2+: индикатор **«Используется ChatGPT …»** в `composer.status` только при выбранном
  и авторизованном SIWC-провайдере; клик открывает view с официальной страницей управления квотой.
- Локальный `usage.jsonl` и панель статистики за 5 часов / 24 часа / 7 дней с разбивкой по моделям.
  Это не остаток подписочной квоты; промпты, ответы и токены в журнал не пишутся.

## Что нового
### 2026-12-02 — WebSocket-транспорт и кэш 99,25%
- Эксперимент G: Responses WebSocket (default lane) поднял cache hit до **99,25% после
  прогрева** (34% на HTTP/2 + SSE). Рабочая версия зафиксирована тегом `stable-ws-cache-v1`.
- Транспорт — официальный публичный режим `wss://api.openai.com/v1/responses` (websocket mode);
  используется только существующая SIWC-авторизация, без Codex-файлов, `backend-api`
  и недокументированных заголовков. store:false, HTTP-поля `stream`/`background` не отправляются.
- Флаги (все opt-in, по умолчанию выключены):
  - `ZCODE_BRIDGE_WEBSOCKET=1` — включить WebSocket-транспорт (иначе HTTP/2 + SSE);
  - `ZCODE_BRIDGE_WS_CONTINUATION=1` — continuation через `previous_response_id` (дельта-запросы).
    При выключенном флаге каждый ход передаёт полный контекст по WebSocket;
  - `ZCODE_BRIDGE_WS_DEFAULT_LANE=1` — единый lane без `stream_id` для последовательной сессии.
- Параллельные запросы в default lane не смешиваются: занятый lane не принимает второй
  запрос, и он прозрачно уходит на резервный HTTP/2 + SSE (событие `ws_fallback` в
  `transport.jsonl`, причины `connect_failed` / `default_lane_busy`). Начатая генерация
  никогда не дублируется: fallback происходит только до отправки create.
- Диагностика в `transport.jsonl`: `ws_connected/ws_disconnected` (close code, очищенная
  причина ≤120 ASCII-символов, инициатор bridge/server), `ws_request` (continuation,
  fullReplay, inputItemsSent, createFields, toolTypes), `ws_event` (типы серверных событий),
  `ws_completed` (cachedTokens/inputTokens/outputTokens), `ws_fallback`. Токены, промпты,
  история и ответы не пишутся.
- `/health` показывает `websocket.{enabled,endpoint,defaultLane,continuation,connections,lanes}`.
- Откат на HTTP/2 + SSE: снять флаг `ZCODE_BRIDGE_WEBSOCKET` и перезапустить задачу
  «ZCode ChatGPT Bridge» (или `git checkout stable-ws-cache-v1` для возврата кода).
  `ZCODE_BRIDGE_KEEPALIVE_MS=60000` и `ZCODE_BRIDGE_HTTP2=1` остаются в силе.
- Тесты: 101/101, включая mock-WS: continuation, изоляция аккаунтов/lanes, busy default lane,
  fallback без дублирования, обрывы, отмена, близ коды, лимиты.

### 2026-12-02 — нестриминговые запросы и согласие
- Отсутствующее поле `stream` трактуется как `stream:false` по спецификации Responses API.
- Согласие на фоновые запросы проверяется **до обращения к upstream** и по умолчанию выключено.
  Без согласия ZCode получает `403 background_consent_required` для заголовков сессий,
  извлечения/recall памяти и обработки WebFetch; основной ход (streaming) продолжает работать.
- Non-streaming клиенты получают собранный до `response.completed` SSE в виде JSON.
  `response.failed` и `response.incomplete` возвращаются как HTTP 429/502 (код
  `incomplete_<reason>`), тайм-аут — 504 `request_timeout`.
- Upstream всегда получает `stream:true` и `store:false`; toolset, reasoning и кэширование
  не менялись. `reasoning=none` не считается признаком фонового запроса.
- Тесты: 71/71.

### 2026-12-02 — транспорт и диагностика
- `ZCODE_BRIDGE_KEEPALIVE_MS` (по умолчанию 4000) и `ZCODE_BRIDGE_HTTP2=1` — независимые
  параметры транспорта; HTTP/2 включается только явно, иначе остаётся HTTP/1.1 + SSE.
- `/health` показывает эффективные `keepAliveMs`, `http2`, тип dispatcher, число открытых
  соединений, последний ALPN и обезличенный id соединения.
- Переменные окружения: `ZCODE_BRIDGE_KEEPALIVE_MS` (мс, по умолчанию 4000) и
  `ZCODE_BRIDGE_HTTP2=1` (opt-in; без него только HTTP/1.1).
- `transport.jsonl` в каталоге данных: `error.name`, `error.code`, `cause.code`, фаза,
  ALPN, `conn_N`, признак переиспользования и причина закрытия. Токены, промпты, ответы
  и тела запросов не пишутся.
- `err.bridge_error` локализован для ru/en/zh; китайский fallback больше не попадает
  в журнал ZCode при русской локали.
- Тесты: 71/71, включая локальный TLS mock: reuse HTTP/1.1 через 5–10 с, ALPN h2,
  fallback на HTTP/1.1, SSE, отмена, тайм-аут и разрыв потока без лишних retry.

### 2026-12-01/02 — статистика, индикатор и диагностика
- Локальный `usage.jsonl` (модель, effort, input/cached/output/reasoning, длительность,
  foreground/background, HTTP-статус/ошибка) и панель 5ч/24ч/7д по моделям в консоли.
- Плагин: провайдер-зависимый индикатор `composer.status` и view с официальной страницей квоты
  и локальными таблицами; для чужих провайдеров индикатор скрыт.
- Opt-in диагностика кэша (`ZCODE_BRIDGE_CACHE_DIAGNOSTICS`, `ZCODE_BRIDGE_CACHE_KEY`;
  по умолчанию выключены): HMAC-хэши префиксов без содержимого, `cache_write_tokens`,
  сравнение toolset/order/schema.

## Требования
- Windows 10/11 x64, Node.js **>= 22** (проверено на 24).
- Своя подписка ChatGPT. Пароль нигде не сохраняется; токены — только локально (DPAPI).

## Установка
```bat
git clone https://github.com/maxups/zcode-chatgpt-bridge-windows.git
cd zcode-chatgpt-bridge-windows
npm install --omit=dev --ignore-scripts
node scripts\install-win.mjs
```
Установщик копирует приложение в `%LOCALAPPDATA%\ZCode ChatGPT Bridge\app`, делает резервную
копию `data\state.json` в `backups\`, создаёт/переиспользует задачу планировщика
«ZCode ChatGPT Bridge» и при ошибке откатывается.

Опции: `--dry-run`, `--no-task`, `--task-name=<name>`, `--register-plugin`.

## Первый запуск
```bat
node "%LOCALAPPDATA%\ZCode ChatGPT Bridge\app\bin\bridge.mjs" open
```
1. Отметьте согласие на фоновые запросы (заголовки сессий, извлечение и recall памяти, обработка
   WebFetch). По умолчанию оно выключено: нестриминговые запросы ZCode отклоняются до upstream.
2. Нажмите **Continue with ChatGPT** и завершите вход на официальной странице OpenAI.
3. Консоль покажет аккаунт, план, ссылку «Посмотреть использование ChatGPT» и каталог моделей.
4. В ZCode добавьте провайдера: формат **OpenAI Responses**, базовый URL
   `http://127.0.0.1:19781/v1`, имя **«ChatGPT — подписка»**, локальный API-ключ из консоли,
   ID моделей — из каталога (не переименовывать).

## Языки
Переключатель в шапке консоли; выбор сохраняется в `state.locale` (по умолчанию `ru`).
Ошибки сервера и CLI, а также команды плагина отвечают на выбранном языке. Названия моделей
и технические идентификаторы остаются оригинальными.

## Команды плагина
| Команда | Назначение |
| --- | --- |
| `/chatgpt-connect` | Открыть консоль, подключить аккаунт и провайдера |
| `/chatgpt-status` | Состояние сервиса, аккаунта, плана и согласия |
| `/chatgpt-models` | Обновить каталог моделей аккаунта |
| `/chatgpt-doctor` | Диагностика сервиса, авторизации и каталога |

## Индикатор и статистика
- В ZCode 4.1.2+ плагин добавляет слот `composer.status`. Текст «Используется ChatGPT Plus»
  (или другой план из `planType`) виден только для провайдера `custom:zcode-chatgpt-bridge`
  и только при активной авторизации; для deepseek и других провайдеров слот скрыт.
- Клик по индикатору открывает view: официальная страница
  `https://chatgpt.com/settings/usage` и локальные таблицы 5ч/24ч/7д по моделям
  (данные из `usage-summary.json`, без секретов). Числовых данных квоты в SIWC API нет.
- `usage.jsonl` в каталоге данных пишется только по фактическим `response.completed`:
  время, модель, `reasoning.effort`, input/cached/output/reasoning tokens, длительность,
  foreground/background, HTTP-статус и код ошибки. Отсутствующие метрики не заменяются нулями.
- Панель моста агрегирует 5 часов / 24 часа / 7 дней по моделям; `429` и SSE
  `response.failed` с кодом лимита ссылаются на страницу управления квотой.
- Локальная статистика токенов **не является остатком подписочной квоты**. Legacy Codex OAuth,
  `backend-api/wham/usage` и файлы Codex не используются.

## Обновление
```bat
git pull
npm install --omit=dev --ignore-scripts
node scripts\install-win.mjs
```
Данные и настройки сохраняются; существующая задача планировщика переиспользуется.

## Удаление
```bat
node "%LOCALAPPDATA%\ZCode ChatGPT Bridge\app\scripts\uninstall-win.mjs"
```
Данные и регистрация сохраняются. `--purge` удаляет `data` (после бэкапа),
`--restore-provider` восстанавливает последний бэкап `provider_config.json` (opt-in).
Провайдеры ZCode не изменяются, если восстановление не запрошено.

## Безопасность
- `state.json` — DPAPI (CurrentUser); на Windows `chmod` не используется как защита.
- Только loopback, проверки Host/Origin, CSP, SSRF-allowlist на официальные хосты.
- Client binding: `off | warn | enforce` — атрибуция процесса по TCP-таблице Windows (best-effort).
- `localApiKey` хранится в `provider_config.json` ZCode (особенность ZCode), это не OAuth-токен.

## Ограничения
- DPAPI привязан к пользователю Windows: перенос `state.json` на другого пользователя невозможен.
- Client binding не является криптографической аттестацией.
- Бейдж плана появляется после входа, выполненного этой версией (claim `chatgpt_plan_type`).
  Для старого аккаунта без claim показывается «Используется ChatGPT» без названия плана.
- Числовой остаток квоты ChatGPT недоступен: официальная страница usage открывается из view;
  локальная статистика токенов — не квота.
- Использование только со своей подпиской, без передачи аккаунтов/токенов и обхода лимитов.

## Тесты
```bat
npm test
```
71/71: базовые, Windows/DPAPI, consent/binding, совместимость ZCode 4.0.0, локализация,
журнал `usage.jsonl`, агрегаты 5ч/24ч/7д, HTTP 429 и SSE `response.failed`, plugin-status без секретов,
нестриминговые клиенты, обработка `response.incomplete` и тайм-аутов, TLS-транспорт.

---

## English summary
Windows build of the local ChatGPT subscription bridge for ZCode Desktop 4.0.0/4.1.2+ (based on
weixshaw/zcode-chatgpt-bridge v0.1.1, MIT). No ZCode modification: add an **OpenAI Responses**
provider at `http://127.0.0.1:19781/v1` with the local key from the console. ZCode 4.1.2+ also gets a
provider-aware `composer.status` indicator and a quota-page view. Local `usage.jsonl` statistics
(5h/24h/7d by model) are not remaining subscription quota; prompts and tokens are never logged.
Install: `npm install --omit=dev --ignore-scripts && node scripts/install-win.mjs`.
Console languages: Russian (default) / English / 中文. Credentials are DPAPI-protected.
Tests: 71/71. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).