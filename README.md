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
1. Отметьте согласие на фоновые запросы (заголовки сессий и извлечение памяти).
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
- Встроенного индикатора плана у composer ZCode нет; статус — в консоли и командах плагина.
- Использование только со своей подпиской, без передачи аккаунтов/токенов и обхода лимитов.

## Тесты
```bat
npm test
```
41/41: базовые, Windows/DPAPI, consent/binding, совместимость ZCode 4.0.0, локализация.

---

## English summary
Windows build of the local ChatGPT subscription bridge for ZCode Desktop 4.0.0 (based on
weixshaw/zcode-chatgpt-bridge v0.1.1, MIT). No ZCode modification: add an **OpenAI Responses**
provider at `http://127.0.0.1:19781/v1` with the local key from the console.
Install: `npm install --omit=dev --ignore-scripts && node scripts/install-win.mjs`.
Console languages: Russian (default) / English / 中文. Credentials are DPAPI-protected.
Tests: 41/41. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).