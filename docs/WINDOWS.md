# Windows 11: установка и удаление (без административных прав)

Проверено на Windows 11, Node.js v24.21.0, ZCode Desktop 4.0.0 (формат `openai-responses`).
macOS-установщик и `.command`-файлы не изменялись; Windows-путь полностью отдельный.

## Требования и безопасность
- Windows 10/11 x64, Node.js >= 22 (тестировано на 24).
- Права администратора **не нужны**: задача планировщика создаётся от текущего пользователя,
  `LogonType Interactive`, `RunLevel Limited`.
- OAuth-токены (`access/refresh/id_token`), `managementKey` и `localApiKey` хранятся в
  `state.json` **только в виде DPAPI-блоба** (`dpapi:v1:`, CurrentUser). Старый plaintext
  `state.json` v0.1.1 миграции автоматически, с резервной копией `state.json.bak-<ts>`.
- Сервис слушает только `127.0.0.1:19781` (штатный порт), с host/origin-проверками,
  двумя раздельными ключами и SSRF-allowlist на `auth.openai.com` / `api.openai.com`.
- Нет автоматической ротации аккаунтов и нет fallback на платный API: при 401 выполняется
  один refresh того же аккаунта; сеть разрешает только официальные хосты OpenAI.

## Установка
```bat
cd C:\Projects\zai\zcode-chatgpt-bridge\work\zcode-chatgpt-bridge-0.1.1-win
npm install --omit=dev --ignore-scripts
node scripts\install-win.mjs
```
Опции: `--dry-run` (показать план), `--no-task` (без автозапуска), `--task-name=<name>`,
`--register-plugin` (зарегистрировать плагин в ZCode, по умолчанию **выключено**, чтобы не менять
рабочий ZCode).

Что делает установщик:
1. Копирует приложение в `%LOCALAPPDATA%\ZCode ChatGPT Bridge\app` (staged + atomic swap).
2. Бэкапит существующий `data\state.json` в `backups\state-<ts>.json`.
3. Создаёт задачу планировщика «ZCode ChatGPT Bridge» (AtLogOn, Interactive, Limited).
4. Пишет `install-manifest.json`; при любой ошибке — rollback (задача удаляется, app/state
   восстанавливаются).

## Первый запуск и ZCode
```bat
node "%LOCALAPPDATA%\ZCode ChatGPT Bridge\app\bin\bridge.mjs" open
```
1. В консоли отметьте согласие на **фоновые запросы** (заголовки сессий, извлечение и recall
   памяти, обработка WebFetch) — без него OAuth-callback отклоняется (`consent_required`), как
   требует SIWC, а все нестриминговые запросы ZCode получают 403 `background_consent_required`
   ещё до обращения к upstream. По умолчанию согласие **выключено**.
2. «Continue with ChatGPT» → вход на официальной странице OpenAI (браузер; пароль вводите только там).
3. «刷新目录» загрузит реальные модели аккаунта; отображаются email, план и ссылка на
   https://chatgpt.com/settings/usage.
4. В ZCode добавьте провайдера **вручную**: тип `OpenAI Responses`, Base URL
   `http://127.0.0.1:19781/v1`, API key — локальный ключ из консоли (кнопка копирования),
   модели — ID из каталога. Кнопка «应用到 ZCode» тоже есть, но она меняет `provider_config.json`
   (с бэкапом и сохранением чужих провайдеров) — используйте осознанно.

## Удаление
```bat
node "%LOCALAPPDATA%\ZCode ChatGPT Bridge\app\scripts\uninstall-win.mjs"
```
- Бэкапит `state.json` в `backups\uninstall-<ts>\state.json`.
- Останавливает и удаляет задачу; перемещает app в `app-removed-<ts>`.
- Данные и регистрация ChatGPT сохраняются. `--purge` удаляет `data` (после бэкапа).
- `--restore-provider` (opt-in) восстанавливает последний бэкап `provider_config.json`,
  предварительно сохранив текущий. По умолчанию **не трогает** ZCode.
- Плагин ZCode, если регистрировали, остаётся: удалите его в ZCode Settings → Plugins.

## Привязка к ZCode (SIWC: только подключённое приложение)
Статический API-ключ **не является** доказательством привязки: любой локальный процесс с доступом
к `provider_config.json` может его прочитать. Реализована best-effort атрибуция:
- на Windows мост определяет PID клиента по TCP-таблице (`req.socket.remotePort` → OwningProcess)
  и сравнивает путь исполняемого файла с `clientBinding.allow` (по умолчанию `ZCode.exe`);
- режимы: `off`, `warn` (по умолчанию, только предупреждение), `enforce` (403 `client_not_allowed`).
- CLI ZCode работает через `node.exe`; для него нужно добавить `node.exe` в allowlist (слабее,
  разрешает любой Node-процесс).
- Ограничения: same-user процесс может подделать путь; криптографическая аттестация без участия
  ZCode невозможна. Для сильной привязки нужен эфемерный токен, который ZCode получает и подписывает
  (изменение ZCode), либо named-pipe с проверкой подписи процесса.

## Транспорт и диагностика
- `ZCODE_BRIDGE_KEEPALIVE_MS` — keep-alive для HTTP/1.1, по умолчанию 4000 мс.
- `ZCODE_BRIDGE_HTTP2=1` — opt-in HTTP/2 через ALPN; при отказе сервера автоматически
  используется HTTP/1.1.
- `GET /health` → `transport: { keepAliveMs, http2, dispatcher, connectionsOpened, lastAlpn,
  lastConnectionId }`.
- `transport.jsonl` в каталоге данных содержит только метаданные: `error.name`, `error.code`,
  `cause.code`, фазу, ALPN, `conn_N`, признак переиспользования и причину закрытия.
  Токены, промпты, ответы и тела запросов не записываются.

## SIWC UI/UX
В консоли моста реализованы: согласие на фоновые запросы, отображение аккаунта/плана, ссылка
«Manage usage», состояние лимита (`manage_usage_url` в ошибке 429), отзыв (logout с сообщением
о неподтверждённом remote-revoke). Внутри самого ZCode (индикатор «Using ChatGPT plan» у composer,
first-sign-in modal, limit-modal) без изменения ZCode это невозможно — остаётся консоль.

## Тесты
```bat
npm test
```
33/33: исходные 19 (один адаптирован под Windows: DPAPI вместо POSIX 0600), 9 новых Windows
(DPAPI/миграция, consent, binding, no-rotation/no-fallback, installer task, usage URL, enforce)
и 5 совместимости ZCode 4.0.0.