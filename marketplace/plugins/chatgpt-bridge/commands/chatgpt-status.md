---
description: Показать состояние моста, аккаунта и подписки ChatGPT
---
Отвечай на языке пользователя (по умолчанию русский; поддерживаются English и 中文).

Выполни status (платформа):
- Windows (Git Bash): `node "$LOCALAPPDATA/ZCode ChatGPT Bridge/app/bin/bridge.mjs" status`
- Windows (PowerShell): `node "$env:LOCALAPPDATA\ZCode ChatGPT Bridge\app\bin\bridge.mjs" status`
- macOS: `node "$HOME/Library/Application Support/ZCode ChatGPT Bridge/app/bin/bridge.mjs" status`

Кратко сообщи: состояние сервиса, текущий аккаунт (email), план (`planType`, например `ChatGPT plus`), согласие на фоновые запросы (`consentBackground`), число завершённых запросов и ссылку на управление использованием (`usageUrl`, https://chatgpt.com/settings/usage). Не читай и не выводи state.json, токены и ключи. Успешное подключение не означает, что инференс уже проверен.
