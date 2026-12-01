---
description: 诊断 ChatGPT 桥接服务、登录授权与模型目录
---
执行 doctor（按平台选择；Windows 凭据由 DPAPI 保护，不要读取 state.json）：

Windows（Git Bash）：`node "$LOCALAPPDATA/ZCode ChatGPT Bridge/app/bin/bridge.mjs" doctor`
Windows（PowerShell）：`node "$env:LOCALAPPDATA\ZCode ChatGPT Bridge\app\bin\bridge.mjs" doctor`
macOS：`node "$HOME/Library/Application Support/ZCode ChatGPT Bridge/app/bin/bridge.mjs" doctor`

区分本地服务、账号授权、模型目录和真实推理状态。doctor 不会发起付费推理，也不能证明工具调用已验证。需要完整推理验证时，由用户在 ZCode 选择桥接模型并发送任务。不要输出凭据、token、本地 API Key，也不要读取 state.json。
