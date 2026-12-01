---
description: Диагностика моста, авторизации ChatGPT и каталога моделей
---
Отвечай на языке пользователя (по умолчанию русский; поддерживаются English и 中文).

Выполни doctor (платформа):
- Windows (Git Bash): `node "$LOCALAPPDATA/ZCode ChatGPT Bridge/app/bin/bridge.mjs" doctor`
- Windows (PowerShell): `node "$env:LOCALAPPDATA\ZCode ChatGPT Bridge\app\bin\bridge.mjs" doctor`
- macOS: `node "$HOME/Library/Application Support/ZCode ChatGPT Bridge/app/bin/bridge.mjs" doctor`

Различай локальный сервис, авторизацию аккаунта, каталог моделей и реальный инференс. doctor не делает платных запросов и не доказывает работу инструментов; для полной проверки пользователь выбирает модель моста в ZCode и отправляет задачу. Не выводи учётные данные, токены, локальный API-ключ и не читай state.json (на Windows он защищён DPAPI).
