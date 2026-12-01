---
description: 查看本机 ChatGPT 桥接服务与账号连接状态
---
执行 status（按平台选择）：

Windows（Git Bash）：`node "$LOCALAPPDATA/ZCode ChatGPT Bridge/app/bin/bridge.mjs" status`
Windows（PowerShell）：`node "$env:LOCALAPPDATA\ZCode ChatGPT Bridge\app\bin\bridge.mjs" status`
macOS：`node "$HOME/Library/Application Support/ZCode ChatGPT Bridge/app/bin/bridge.mjs" status`

用中文简要报告服务状态、当前账号、后台请求同意状态（consentBackground）与完整推理次数。不要读取或输出凭据文件。连接成功不等于推理已验证。用量可在 https://chatgpt.com/settings/usage 管理。
