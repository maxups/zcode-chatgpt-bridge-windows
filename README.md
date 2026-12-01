# ZCode ChatGPT Bridge

**Windows 11 build (ru/en/zh): [README-WINDOWS.md](README-WINDOWS.md)**

[GitHub 源码](https://github.com/weixshaw/zcode-chatgpt-bridge) · [下载 macOS 安装包](https://github.com/weixshaw/zcode-chatgpt-bridge/releases) · [English plugin guide](marketplace/plugins/chatgpt-bridge/README.md)

macOS 本地 ChatGPT 订阅桥接服务，附标准 ZCode 命令插件。通过 ZCode 自定义 **OpenAI Responses** 供应商使用，不修改 ZCode.app，也不读取 Codex 或其他应用的授权文件。

## 快速开始

1. 安装 Node.js **22 或更新版本**。Apple Silicon 与 Intel 均可使用本项目的 JavaScript 源码。
2. 解压发行包，双击 **安装.command**。服务安装到当前用户目录，注册 macOS LaunchAgent，并自动打开控制台。
3. 在控制台点 **Continue with ChatGPT**，在 OpenAI 官方页面完成授权，允许应用使用 ChatGPT 套餐。返回控制台后刷新模型目录。
4. 在控制台点击 **应用到 ZCode**，将本地连接和账号模型目录加入 ZCode。应用前自动备份配置，不更改原默认模型或其他供应商。此功能已适配 ZCode 3.15.3 的 schemaVersion 1 配置；未来版本格式不匹配会明确报错。
5. 在 ZCode **新建会话**，选择“ChatGPT 订阅（本地桥接）”下的模型验证。若需要手动配置：设置 → 模型供应商 → 添加供应商，接口格式选 **OpenAI Responses**，基础 URL、API Key 从控制台复制，并添加账号目录中的模型 ID。默认基础地址是 `http://127.0.0.1:19781/v1`。不要选 Chat Completions 或 Anthropic。
6. 检测到标准位置的 ZCode.app 时，安装器会自动安装并启用管理插件；若自动安装未成功，在 ZCode 设置 → 插件 → 添加插件市场，选择安装器输出的 `app/marketplace` 目录，安装并启用 `chatgpt-bridge`。

首次从源码使用时先运行 `npm ci --ignore-scripts`；发行包已包含运行依赖。无需 OpenAI API Key，模型调用依赖用户实际获得的 ChatGPT 套餐授权。目录可见不代表本次推理一定通过，账号权限和用量以服务端结果为准。

## 插件命令

| 命令 | 用途 |
| --- | --- |
| `/chatgpt-connect` | 打开账号与连接控制台 |
| `/chatgpt-status` | 查看本地服务和账号状态 |
| `/chatgpt-models` | 刷新当前账号模型目录 |
| `/chatgpt-doctor` | 检查服务、授权、模型发现 |

插件通过 ZCode 官方的 command 组件提供管理入口。它不注册原生供应商 OAuth 页面；模型接入由独立本地服务和 ZCode 自定义供应商完成。插件命令执行仍由当前会话所选模型负责；不需要使用命令插件也可以直接使用桥接模型。

## 启动、代理与卸载

```sh
npm start
node bin/bridge.mjs open
node bin/bridge.mjs login
node bin/bridge.mjs doctor
node bin/bridge.mjs models
node bin/bridge.mjs logout
node scripts/uninstall.mjs
```

手动前台运行与 LaunchAgent 不应同时占用同一端口。正常安装后使用“打开控制台.command”即可。

若需要 HTTP 代理，可在安装前设置 `ZCODE_BRIDGE_PROXY=http://127.0.0.1:7890` 再运行安装器。也支持 `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` 环境变量；安装器会将这些变量保存到当前用户的 LaunchAgent。桥接网络与 ZCode 的代理设置互相独立。代理 URL 不应包含账号密码。

双击“卸载.command”或运行上述卸载脚本，可停止并移除后台服务、程序文件，保留账号注册与凭据。需要结束授权时先在控制台退出账号，或在 [ChatGPT 设置](https://chatgpt.com/settings/usage)中断开应用，再删除 data 目录。ZCode 设置中已添加的供应商和插件需要在设置页移除。卸载不改动其他供应商、工作区或 ZCode 安装包。

## 数据与安全边界

- 默认程序目录：`~/Library/Application Support/ZCode ChatGPT Bridge/app`。
- 数据目录：同级 `data/`，目录权限 `0700`，配置文件权限 `0600`。OAuth access/refresh/ID token 独立按账号注册保存。未使用系统钥匙串；具有当前用户权限的程序可以读取这些文件。
- 使用独立动态 OAuth 注册，校验 PKCE、state、ID-token 签名、issuer、audience、nonce 和套餐 scope。支持保存多个账号，切换后清空本地历史和模型缓存。
- 服务仅绑定 `127.0.0.1`；模型接口与管理接口使用不同密钥；校验 Host、Origin，不允许跨站调用。管理凭据只在本地控制台会话存储中使用；OpenAI token 不进入前端。
- 提示词和回复只用于转发及内存历史，不写磁盘日志。程序日志只包含启动信息或错误类别。代码、文件和提示词会按 ZCode 的实际请求发送给 OpenAI。
- 内存续接缓存默认最多 64 MB、6 小时。重启、账号切换或缓存淘汰后，旧 `previous_response_id` 返回明确的 `history_expired`；客户端应新建会话或重发完整历史。没有持久化聊天记录。
- “应用到 ZCode”仅更新本插件的供应商规则和对应模型窗口，写入前在 `data/backups/` 保存权限为 `0600` 的原配置备份。备份可能含原有供应商的密钥，与授权数据同样需要保护。不会把 OpenAI OAuth token 写入 ZCode 配置，只写本地访问密钥。
- 适用于本机工作区。SSH/容器工作区中的 `127.0.0.1` 指向远端执行环境，需要在该环境独立部署与授权。本项目的一键安装器仅针对 macOS。

## 协议范围

提供 `POST /v1/responses` 与 `GET /v1/models`。客户端即使请求非流式回复，上游仍按订阅要求使用流式推理；收到 `response.completed` 后才返回聚合结果。

支持文本、图片和文件输入（取决于模型），本地 function/custom 工具调用、工具结果续接、namespace 与加密 reasoning 历史。工具始终由 ZCode 执行，桥接不执行模型工具。普通工具声明会按官方订阅要求包装到 namespace 中。

订阅请求强制 `store:false` / `stream:true`，移除官方不支持的参数（包括 `temperature`、`max_output_tokens`、`previous_response_id` 等）；最后一次请求状态可看到移除的参数名。system 输入转换为 developer 消息。对不支持的服务端工具（如原生 computer、image generation、hosted MCP、tool_search 等）明确报错，不静默移除。没有 Chat Completions、Anthropic、WebSocket、音视频、Files 上传或 compact 端点。

ZCode 的网页浏览、终端和 MCP 若表现为本地 function 工具，可按常规工具调用；这与 OpenAI 的原生 hosted tools 是不同通道。具体 ZCode 工具协议仍需要真实账号联调确认。

## 开发与验证

```sh
npm ci --ignore-scripts
npm run check
npm test
npm audit --registry=https://registry.npmjs.org --omit=dev
node scripts/live-check.mjs
npm run pack:release
```

自动测试使用本地模拟上游，覆盖 OAuth 安全校验、独立账号、凭据轮换、流式回复、工具往返、历史续接、错误与取消。测试通过不代表真实账号授权或 ZCode 编程任务已通过。实际验证状态见发行包的 `VERIFICATION.md`。

`live-check.mjs` 需要先完成账号授权，会真实调用所选账号模型三次（默认目录中的第一个模型），验证文本回复、工具调用及结果续接，并消耗相应套餐额度。它只发送公开的集成测试指令。

源码结构：`src/auth.mjs` 授权与凭据刷新；`src/adapter.mjs` 协议和历史；`src/server.mjs` 本地接口；`src/upstream.mjs` 官方模型目录与调用；`public/` 中文控制台；`marketplace/` 标准 ZCode 插件市场；`scripts/` 安装、卸载和打包。

## 官方依据

按 2026-10-16 获取的公开文档实现。ChatGPT 套餐共享仍属于预览能力，实际账号可用性需要授权和推理验证。

- [ZCode 插件规范](https://zcode.z.ai/cn/docs/plugin)
- [ZCode 自定义模型供应商](https://zcode.z.ai/cn/docs/configuration)
- [OpenAI 开源工具授权与动态注册](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)
- [账号、退出与凭据刷新](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions)
- [账号模型目录和 Responses 推理](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)
- [订阅通道限制](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)

## License

MIT。此项目为独立第三方集成，与 Z.ai、ZCode 和 OpenAI 无官方隶属关系。
