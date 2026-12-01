# 验证记录

验证日期：2026-10-16（Asia/Shanghai）。真实账号及 ZCode 联调构建：0.1.0。公开整理版本：0.1.1（来源、版本元数据、中英文文档与 CI 更新；核心模型通道不变）。

## 已完成

- 本机 macOS Apple Silicon，Node.js 22.22.3，ZCode Desktop 3.15.3，内置 ZCode CLI 0.16.9。
- JavaScript 语法、JSON 与两个 `.command` 脚本的 shell 语法检查通过。
- 19 项 Node 自动测试通过，覆盖独立 OAuth 注册、state/PKCE、ID-token 签名/audience/nonce、套餐 scope、账号隔离、并发凭据刷新、退出撤销、本地访问控制、请求适配、工具调用、历史续接、流式错误与客户端取消，以及 ZCode 配置的备份、幂等和保留原默认值。
- `npm audit --registry=https://registry.npmjs.org --omit=dev`：0 个已知漏洞。
- 标准插件通过 ZCode 官方仓库的 `validate.py` 与 `build_dist.py`；本机 ZCode CLI `plugins validate` 返回 `ok:true`、无诊断。
- 本机 ZCode 用户插件市场已登记，`chatgpt-bridge` 0.1.0 已启用，四个管理命令可被 ZCode 发现。
- Mac LaunchAgent 已安装并运行；plist 校验通过；管理接口可访问。
- 中文控制台已在浏览器检查，包括未登录时刷新模型目录的提示。截图为测试环境界面，不包含真实账号或凭据。
- 用户已在 OpenAI 官方页面完成独立授权，真实账号模型目录返回 7 个模型。
- GPT-6.1-Sol 真实订阅验证通过：文本回复 `BRIDGE_OK`、`bridge_probe(value=17)` 工具调用、提交工具结果后通过 `previous_response_id` 续接并返回 `TOOL_OK_17`。三次推理均收到 `response.completed`。
- ZCode 连接已添加到独立的“ChatGPT 订阅（本地桥接）”供应商，包含账号目录中的 7 个模型；原配置已在桥接数据目录中备份，其他供应商和原默认模型保留。
- 真实 ZCode 引擎端到端验证通过：使用桥接供应商的 GPT-6.1-Sol，在临时目录写入并读取 `bridge-native-check.txt`，文件内容为 `ZCODE_BRIDGE_OK`，最终返回 `NATIVE_OK`。该轮有 3 次模型请求，文件内容已单独复核。未使用子智能体。

## 联调发现与修复

- 部分官方上游返回合法 SSE，但省略 Content-Type。桥接允许缺省头，仍逐帧验证 SSE；明确不兼容的 Content-Type 会拒绝。
- 部分完成事件采用 `output:[]` 的简略封包。桥接从完整的 `response.output_item.done` 事件还原最终内容和续接历史；已加回归测试。
- 订阅通道拒绝 `tool_choice.namespace`。强制工具选择通过收窄本轮可调用工具并使用 `required` 实现，已真实验证。

## 验证范围

- 真实验证的模型为 GPT-6.1-Sol；其他 6 个模型已从账号目录发现并配置，未逐个推理测试。
- 已验证本机 Mac/ZCode 版本。Intel Mac 的纯 JavaScript 兼容性有实现基础，尚无 Intel 实机结果。
- 凭据过期刷新、撤销失败、缓存淘汰等边界经过模拟测试；未通过主动过期或退出操作干扰用户当前真实授权。
- 未测试远程 SSH/容器、长达数小时的运行、全部图片/文件类型、所有 ZCode 工具以及未来 ZCode 版本。未提供 Chat Completions 或原生 Responses compact 接口。
- 原生 ZCode 验证的投影报告上下文窗口为 200000。账号目录的窗口值已写入专属模型配置，但不将目录标称值当作所有客户端路径均已生效的证明。

授权文件、密钥、原配置备份和测试运行目录均不包含在发行包中。
