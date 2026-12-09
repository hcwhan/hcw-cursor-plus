<p align="center">
  <a href="README.md">English</a> | 中文
</p>

<p align="center">
  <img src="cursor-plus.png" width="120" alt="cursor-plus" />
</p>

<h1 align="center">cursor-plus</h1>

<p align="center">
  <strong>使用自己的 API Key 驱动 Cursor 的 Agent / Chat / Composer</strong>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@hcwhan/cursor-plus"><img src="https://img.shields.io/npm/v/@hcwhan/cursor-plus" alt="npm" /></a>
  <a href="https://linux.do/t/topic/1926833"><img src="https://img.shields.io/badge/LinuxDO-Discussion-blue" alt="LinuxDO" /></a>
</p>

---

## cursor-plus 是什么？

cursor-plus 让你使用**自己的 LLM API Key**（Anthropic / OpenAI / Google Gemini 或任何兼容服务商）驱动 [Cursor IDE](https://cursor.com)，无需官方订阅。它在 Cursor 扩展宿主内运行本地 BYOK 服务器，拦截 ConnectRPC/REST 通信并路由到你配置的服务商。

---

## 快速开始

```bash
# 安装
npx @hcwhan/cursor-plus install

# 重启 Cursor，打开侧边栏 cursor-plus 面板配置服务商

# 卸载
npx @hcwhan/cursor-plus uninstall

# 检查安装状态
npx @hcwhan/cursor-plus status
```

---

## 功能特性

- **BYOK 模式开关** — 侧边栏一键切换 BYOK 和官方 Cursor
- **多服务商** — Anthropic、OpenAI（Chat + Responses API）、Google Gemini 或任何兼容端点
- **完整 Agent 模式** — 工具调用、多轮对话、自动摘要、检查点持久化
- **模型配置 UI** — 可视化服务商/模型管理，支持思考档位、上下文限制、变体显示
- **错误横幅** — LLM 错误通过原生重试横幅展示，自动区分可重试/不可重试
- **逐窗口日志** — 每个窗口独立日志流，LogOutputChannel 彩色输出
- **热重载** — 配置修改无需重启 Cursor 即可生效
- **22 个 Agent 工具** — Shell、Read、Grep、Glob、StrReplace、Write、Task、MCP 等

---

## 工作原理

```
Cursor IDE
  │
  ├─ inject-patch (renderer)
  │   └─ intercept ConnectRPC + REST → route to BYOK server
  │
  ├─ always-local-patch (extension host)
  │   └─ rewrite http/https.request + hot-reload from routes.json
  │
  └─ cursor-plus Extension (BYOK Server @ 127.0.0.1:39831)
      ├─ Fastify + ConnectRPC (27 services)
      ├─ LLM: Anthropic / OpenAI / Gemini SDK
      ├─ Agent: multi-round tool-calling orchestrator
      └─ Config: ~/.cursor-plus/providers.json + routes.json
```

所有补丁创建备份文件，可通过 `uninstall` 完全还原。

---

## 配置

配置文件位于 `~/.cursor-plus/`：

| 文件 | 用途 |
|---|---|
| `providers.json` | 服务商端点、密钥、模型定义 |
| `routes.json` | BYOK 开关 + 重定向白名单 |
| `cursor.db` | 对话持久化（SQLite） |

### 服务商示例

```json
{
  "providers": [
    {
      "id": "my-anthropic",
      "name": "Anthropic",
      "type": "anthropic",
      "baseUrl": "https://api.anthropic.com",
      "auth": { "kind": "apiKey", "value": "sk-ant-..." },
      "models": [
        {
          "id": "claude-sonnet-4",
          "apiModel": "claude-sonnet-4-20250514",
          "displayName": "Claude Sonnet 4",
          "thinking": true,
          "thinkingLevel": "medium",
          "contextTokenLimit": 200000,
          "defaultOn": true
        }
      ]
    }
  ]
}
```

---

## 平台支持

| 平台 | 状态 |
|---|---|
| macOS (ARM / Intel) | ✅ |
| Linux | ✅ |
| Windows | ✅ |

需要 **Cursor IDE** + **Node.js >= 18**。
当前版本适配 **Cursor 3.31.15**。

---

## 故障排除

| 问题 | 解决 |
|---|---|
| 安装后无法登录 | 在侧边栏面板切 OFF，然后正常登录 |
| 模型未找到 | 在侧边栏面板添加模型，或编辑 `~/.cursor-plus/providers.json` |
| LLM 401/403/404 | 检查 `providers.json` 中的密钥和 base URL |

---

## 问题与反馈

- [提交 Issue](https://github.com/hcwhan/hcw-cursor-plus/issues)
- [LinuxDO 讨论](https://linux.do/t/topic/1926833)

---

<p align="center">
  <a href="https://linux.do/t/topic/1926833">LinuxDO</a> · <a href="https://www.npmjs.com/package/@hcwhan/cursor-plus">npm</a>
</p>
