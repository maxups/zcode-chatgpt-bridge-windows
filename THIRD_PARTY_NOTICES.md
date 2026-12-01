# Third-party components and services

| Component | Version | License | Source | Purpose |
| --- | --- | --- | --- | --- |
| jose | 6.1.3 | MIT | https://github.com/panva/jose | Verify signed OpenID Connect ID tokens against OpenAI JWKS |
| undici | 7.30.1 | MIT | https://github.com/nodejs/undici | HTTPS requests and optional HTTP proxy support |

Exact packages and integrity hashes are pinned in `package-lock.json`. The macOS release ZIP includes these runtime packages and their upstream license files. They are not vendored into the Git repository.

The companion service requires Node.js 22 or newer and macOS utilities (`launchctl`, `open`). The command plugin requires an existing companion installation and Node.js on the Agent PATH.

OpenAI authentication and Responses API endpoints, ChatGPT plan eligibility/limits, and ZCode are third-party services/products governed by their respective terms. No ZCode application bundle, proprietary code, Codex OAuth registration, or user credentials are redistributed. The plugin uses the public ZCode manifest/command format. This project is independent of OpenAI and Z.ai.
