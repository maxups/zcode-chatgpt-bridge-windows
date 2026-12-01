# ZCode ChatGPT Bridge — Windows 11 (ru / en / zh)

Windows-сборка локального моста подписки ChatGPT для ZCode Desktop 4.0.0.
Основано на [weixshaw/zcode-chatgpt-bridge](https://github.com/weixshaw/zcode-chatgpt-bridge) v0.1.1 (MIT).
Лицензия и уведомления сохранены: [LICENSE](LICENSE), [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Возможности
- ZCode подключается как обычный провайдер **OpenAI Responses**; ZCode не модифицируется.
- Локальный сервис только на `127.0.0.1:19781`, два раздельных ключа (управление и модель).
- Учётные данные (OAuth-токены, ключи) хранятся в `state.json` только в виде DPAPI-блоба (CurrentUser).
- Автозапуск: задача планировщика от текущего пользователя (Interactive, Limited) — без прав администратора.
- Русский по умолчанию; переключатель **Русский / English / 中文** в консоли, выбор сохраняется.
- Согласие на фоновые запросы; отзыв согласия останавливает уже идущие фоновые запросы.
- Без автоматической ротации аккаунтов и без переключения на платный API.

## Требования
- Windows 10/11 x64, Node.js **>= 22** (проверено на 24).
- Своя подписка ChatGPT; вход выполняет пользователь на официальной странице. Пароль нигде не сохраняется.

## Установка
```bat
git clone https://github.com/maxups/zcode-chatgpt-bridge-windows.git
cd zcode-chatgpt-bridge-windows
npm install --omit=dev --ignore-scripts
node scripts\install-win.mjs
```
Установщик:
1. копирует приложение в `%LOCALAPPDATA%\ZCode ChatGPT Bridge\app`;
2. делает резервную копию `data\state.json` в `backups\`;
3. создаёт/переиспользует задачу планировщика «ZCode ChatGPT Bridge»;
4. при ошибке откатывается (app/state/задача).

Опции: `--dry-run`, `--no-task`, `--task-name=<name>`, `--register-plugin`.

## Первый запуск
```bat
node "%LOCALAPPDATA%\ZCode ChatGPT Bridge\app\bin\bridge.mjs" open
```
1. Отметьте согласие на фоновые запросы (заголовки сессий и извлечение памяти).
2. Нажмите **Continue with ChatGPT** и завершите вход на официальной странице.
3. Консоль покажет аккаунт, план, ссылку «Посмотреть использование ChatGPT» и каталог моделей.
4. В ZCode добавьте провайдера: формат **OpenAI Responses**, базовый URL
   `http://127.0.0.1:19781/v1`, имя **«ChatGPT — подписка»**, локальный API-ключ из консоли,
   ID моделей — из каталога.

## Язык
Консоль: переключатель в шапке, выбор сохраняется в `state.locale` (ru по умолчанию).
Ошибки сервера/CLI и команды плагина `/chatgpt-connect|status|doctor|models` отвечают на выбранном языке;
названия моделей и технические ID не переводятся.

## Удаление
```bat
node "%LOCALAPPDATA%\ZCode ChatGPT Bridge\app\scripts\uninstall-win.mjs"
```
Данные и регистрация сохраняются; `--purge` удаляет `data` (после бэкапа),
`--restore-provider` восстанавливает последний бэкап `provider_config.json` (opt-in).
Существующие провайдеры ZCode не изменяются, если не запрошено восстановление.

## Безопасность
- `state.json` — DPAPI (CurrentUser); `chmod` на Windows не используется как защита.
- Loopback-only, проверки Host/Origin, CSP, SSRF-allowlist на официальные хосты.
- Client binding: `off | warn | enforce` (атрибуция процесса по TCP-таблице Windows; best-effort).
- `localApiKey` хранится в `provider_config.json` ZCode (особенность ZCode), это не OAuth-токен.

## Ограничения
- DPAPI привязан к пользователю Windows: перенос `state.json` на другого пользователя невозможен.
- Client binding не является криптографической аттестацией.
- Бейдж плана появляется после входа, выполненного этой версией (claim `chatgpt_plan_type`).
- Встроенного индикатора плана у composer ZCode нет; статус доступен в консоли и командах плагина.
- Использование — только со своей подпиской, без передачи аккаунтов/токенов и обхода лимитов.

## Тесты
```bat
npm test
```
41/41: базовые, Windows/DPAPI, consent/binding, совместимость ZCode 4.0.0, локализация.