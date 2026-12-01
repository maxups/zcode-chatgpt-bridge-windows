---
description: Открыть консоль локального моста ChatGPT и подключить подписку
---
Отвечай на языке пользователя (по умолчанию русский; поддерживаются English и 中文).

Открой консоль моста командой для текущей платформы:
- Windows (Git Bash): `node "$LOCALAPPDATA/ZCode ChatGPT Bridge/app/bin/bridge.mjs" open`
- Windows (PowerShell): `node "$env:LOCALAPPDATA\ZCode ChatGPT Bridge\app\bin\bridge.mjs" open`
- macOS: `node "$HOME/Library/Application Support/ZCode ChatGPT Bridge/app/bin/bridge.mjs" open`

Вход выполняет пользователь на официальной странице OpenAI; не заполняй пароль и не читай/не выводи state.json, OAuth-токены, локальный API-ключ или managementKey.

Объясни пользователю: в консоли нужно отметить согласие на фоновые запросы (заголовки сессий и извлечение памяти) с использованием плана ChatGPT, затем нажать «Continue with ChatGPT» (официальная кнопка, оформление не менять). После входа консоль покажет аккаунт, план, ссылку «Посмотреть использование ChatGPT» (https://chatgpt.com/settings/usage) и каталог моделей.

Для подключения в ZCode: формат API — OpenAI Responses, базовый URL `http://127.0.0.1:19781/v1`, имя провайдера «ChatGPT — подписка», локальный ключ — из консоли; ID моделей — из каталога без изменений. Если сервис не установлен: Windows — `node scripts/install-win.mjs`, macOS — «安装.command». Не утверждай, что плагин заменил основную модель текущей сессии.
