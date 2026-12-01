---
description: 从当前已授权 ChatGPT 账号刷新可选模型目录
---
执行 models（按平台选择）：

Windows（Git Bash）：`node "$LOCALAPPDATA/ZCode ChatGPT Bridge/app/bin/bridge.mjs" models`
Windows（PowerShell）：`node "$env:LOCALAPPDATA\ZCode ChatGPT Bridge\app\bin\bridge.mjs" models`
macOS：`node "$HOME/Library/Application Support/ZCode ChatGPT Bridge/app/bin/bridge.mjs" models`

使用返回的真实模型 ID，不推测可用模型或额度；如未登录，引导用户使用 /chatgpt-connect。不要读取凭据文件或输出任何密钥。
