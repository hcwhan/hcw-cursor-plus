
# cursor-plus install 执行流程

本文说明 `npx @hcwhan/cursor-plus install` 在目标机器上执行的每一步操作。适用范围为 `AGENTS.md` 声明的 Cursor 3.31.15。

## 1. 入口

1. npm 包 `@hcwhan/cursor-plus` 的 `files` 字段只发布 `dist/` 与 `vsix/`：
   - `dist/cli.cjs`：由 `installer/src/cli.js` 经 esbuild 打包成 CJS 的单文件入口，同时作为 `cursor-plus` 命令的 bin。
   - `dist/models-catalog.json`：构建时从 `installer/assets/` 复制的 models.dev 快照。
   - `vsix/cursor-plus-<版本>.vsix`：扩展安装包。
2. `npx` 下载包并执行 `cursor-plus install`，对应 `cli.js` 命令表中的 `install`，即 `installer/src/install.js` 的 `install()`。
3. 运行前提是 Node.js >= 18（`engines` 字段）；运行时依赖 `acorn`（esbuild 外置，由 npm 依赖提供），`acorn-walk` 与 `fflate` 打进 bundle。

## 2. 定位 Cursor 安装目录（`installer/src/detect.js`）

1. 环境变量 `CURSOR_PLUS_CURSOR_ROOT` 优先级最高，直接指向 Cursor 的 `resources/app` 目录，并绕过自动检测。
2. 未设置时按平台枚举候选目录。Linux 依次尝试：
   1. `/opt/Cursor/resources/app`
   2. `/opt/cursor/resources/app`
   3. `/usr/share/cursor/resources/app`
   4. `/usr/lib/cursor/resources/app`
   5. `~/.local/share/cursor/resources/app`
3. 候选目录先校验 `product.json` 存在，再校验 `out/vs/workbench/workbench.desktop.main.js` 存在；两者齐备才算命中。
4. 读取 `package.json` 的 `version`，得到 Cursor 版本号，后续按版本决定启用哪些补丁；major > 3 或 3.8 及以上视为带 glass bundle。
5. 全部候选都未命中时打印诊断信息（尝试过的路径与提示）并抛错退出。

## 3. 安装前预检（`installer/src/install.js`）

在改动任何文件之前先计算当前状态：

1. 扩展是否已安装：`extensions/cursor-plus/package.json` 是否存在。
2. renderer hook 状态：`workbench.desktop.main.js` 与 `workbench.glass.main.js` 是否带当前修订号 `__byokHookRev4`。
3. 各进程补丁状态：always-local、agent-host、proxy-39 是否完整。
4. 是否存在任何 `backup-byok-*` 备份。

按状态提前返回，避免重复安装或覆盖半成品：

1. hook 已注入但修订号不是当前版本：提示执行 `cursor-plus update`（先 uninstall 还原原始文件再重装），直接返回。
2. 扩展、hook、always-local、agent-host、proxy-39 全部就绪：输出 `Already fully installed` 返回。
3. 存在备份但扩展未安装（上一次安装中断）：提示先 `uninstall`，返回。

## 4. 释放默认配置到 `~/.cursor-plus/`（`installer/src/release-defaults.js`）

1. 创建 `~/.cursor-plus/`。
2. 调用外部命令 `sqlite3` 读取 Cursor 的 `state.vscdb`，推断 `byokMode`：
   1. 查 `cursorAuth/accessToken`，不存在或长度不足 10：视为未登录，`byokMode: 0`。
   2. 查 onboarding 标记，未完成：`byokMode: 0`。
   3. 已登录且引导完成：`byokMode: 1`。
   4. `state.vscdb` 不存在：`byokMode: 0`；`sqlite3` 缺失或查询失败：兜底 `byokMode: 1`。
3. 写入四个配置文件：
   1. `routes.json`：每次 install 强制覆盖，内容为默认路由、检测出的 `byokMode` 与对应的重定向白名单。关闭时只保留两组 Stripe profile stub，开启时追加 BYOK 白名单。
   2. `providers.json`：仅在文件不存在时写入空的 `providers: []`，用户配置不会被覆盖。
   3. `web-tools.json`：仅在文件不存在时写入默认搜索/抓取配置。
   4. `models-catalog.json`：从包内 `dist/models-catalog.json` 强制复制。

## 5. 安装扩展（`installer/src/extension-embed.js`）

1. 删除遗留目录 `extensions/cursor2plus/`，避免 Cursor 同时加载两份扩展。
2. 删除已有的 `extensions/cursor-plus/` 后重建。
3. 取包内 `vsix/` 目录中的 `.vsix`，用 `fflate` 解压，只保留 `extension/` 前缀下的文件（约 18 个），写入 `extensions/cursor-plus/`。
4. 这一步只复制文件，不启动任何进程；扩展的 `activationEvents` 为 `*`，服务器在 Cursor 启动后由扩展激活。

## 6. 注入 renderer hook（`installer/src/patch-inject.js`）

目标文件：`out/vs/workbench/workbench.desktop.main.js` 与 `out/vs/workbench/workbench.glass.main.js`（文件不存在则跳过，对应 3.8 之前的版本）。

1. 状态检查：已带当前 hook 则跳过；带其他修订号的 hook 或残缺 hook 则抛错并提示执行 `update`。
2. AST 定位 ConnectRPC transport：先用锚点 `callback-client.js` / `promise-client.js` 找到模块注册位置，再找出包含 `.Unary`、`.ServerStreaming`、`.BiDiStreaming` 的 dispatcher 函数，最后匹配两参数、单条 return 且调用该 dispatcher 的 delegate wrapper。
3. 改写 wrapper，使 transport 先经过 `globalThis.__byokWrapTransport(transport, serviceName)`。
4. 把 `X.aiService.refreshDefaultModels(` 调用点改写为 `(globalThis.__byokAiSvc=X.aiService).refreshDefaultModels(`，让扩展可以主动刷新模型列表。
5. 注入 agent host 拓扑守卫：远端窗口（Remote-SSH / WSL / Dev Container）且 BYOK 开启时把拓扑改为 legacy，本地窗口与 BYOK 关闭时保持 Cursor 原值。
6. 在文件最前面插入 hook payload IIFE：
   1. 包装 ConnectRPC transport 并上报到本地 collector（默认 `127.0.0.1:14800`）。
   2. REST 端点重定向到本地 BYOK server（默认 `127.0.0.1:39831`）。
   3. 通过 `EventSource` 订阅 `routes`、`refresh`、`rpc-routes` 事件，实现规则热更新与模型列表刷新。
   4. glass 窗口下在 renderer 层直接把命中的 ConnectRPC 请求发往本地 server，并在侧边栏 footer 注入 BYOK 状态按钮。
7. 隐藏 MAX Mode 开关：在 MaxModeToggle 组件体开头注入 `models` 检查，BYOK 模型都不支持 MAX Mode 时组件返回 null。
8. 扩展 KaTeX 数学 SVG sanitizer 白名单（`svg` / `path` / `line` 标签与属性），保证根号与 stretchy delimiter 正常渲染。
9. glass 窗口扩展白名单（`Jes` / `Ges` 两个数组）追加 `hcwhan.cursor-plus`。
10. 生成 `workbench.*.js.backup-byok-inject-<时间戳>` 备份，写入文件，并更新 `product.json` 的 `checksums`（product.json 另存 `inject` 标签备份）。

## 7. always-local 与签名绕过（`installer/src/patch-always-local.js`）

目标文件：`extensions/cursor-always-local/dist/main.js` 与 `out/vs/workbench/api/node/extensionHostProcess.js`。

1. `main.js` 先剥离其他版本残留的路由块（`/* BYOK-HTTP11-ROUTER-Vn */ ... -END */`），避免多层 payload 叠加。
2. 注入共享的 HTTP/1.1 白名单 router（`node-http11-router.js`）：
   1. 保存 `http/https.request` 与 `get` 的原始引用后替换。
   2. 命中的主机：`api2/api3/api4/api5.cursor.sh`、`gcpp.cursor.sh`、`api.playground.cursor.sh`。
   3. 命中规则来自 `~/.cursor-plus/routes.json` 的 `redirect`：整服务名、`服务/方法` 路径、`REST:` 前缀路径三类。
   4. 命中后改写到 `routes.json` 的 `server.host:server.port`（默认 `127.0.0.1:39831`），并注入 `x-client-wid` 与 `x-byok-route-source` 头。
   5. 每次路由判定前比对 `routes.json` 的 mtime + size 实现热重载，另以 2 秒间隔 `watchFile` 兜底。
   6. 暴露 `globalThis.__byokRpcRouted(path)` 供同进程的 turn 路由守卫判断 BYOK 是否接管。
3. 禁用 Agent WebSocket 通道（选择器命中时改写为不可用）。
4. 让扩展的 `activate` 以 async 形式运行（同步函数加上 `async` 前缀），并在函数体开头轮询 `http://127.0.0.1:39831/health`，最多等待 30 秒，确保 transport 启动前 BYOK server 已就绪。
5. `extensionHostProcess.js`：内置扩展签名校验表达式写入为 `if(!1)`，从而放行内置扩展。
6. 备份标签 `always-local`，写入后更新 `product.json` 校验和。

## 8. Agent Host / Singleton / KaTeX 补丁

1. `installer/src/patch-agent-host.js`（Cursor 3.13+，`extensions/cursor-agent-host/` 存在时）：
   1. 校验 `package.json` 指纹：`name: cursor-agent-host`、`publisher: anysphere`、`main: ./dist/main.js`。
   2. 校验入口指纹：`cursorAgentHostEnabled`、`registerAgentHostProvider`、`Activating agent host extension`。
   3. 按内容指纹（`agent.v1.AgentService`、`RunSSE`、`BidiAppend`、`AiConnectTransportHandler`、`HTTP/1.1 transport created with network settings`）扫描 `dist/*.js`，定位网络 transport chunk。
   4. 在入口注入同样的 HTTP/1.1 router 与 activate 等待，在命中的 chunk 中禁用 WebSocket。
   5. 对含 turn 路由（managed-local eligible 分支）的文件注入守卫，BYOK 接管时改走 connect。
   6. 每个被修改的文件用 acorn 重新 parse 校验，备份标签 `agent-host`，写入后更新校验和。
2. `installer/src/patch-proxy-39.js`（Cursor 3.9+，`alwaysLocalSingletonMain.js` 存在时）：
   1. 在 singleton 进程注入基于 `createRequire` 的 router 调用，`routes.json` 由 `watchFile` 热重载。
   2. Cursor < 3.11.25 额外注入 `syncBuiltinESMExports`，让 inlined ESM namespace import 看到被替换的 `request`。
   3. 备份标签 `proxy-39`，写入后更新校验和。
3. `installer/src/patch-katex.js`（仅 Cursor 3.6–3.8）：在 `workbench.html` 中追加 `markdown-math/notebook-out/katex.min.css` 的 `<link>`，备份标签 `katex`，更新校验和。3.9 及以上由 Cursor 自带完整 KaTeX 规则，跳过。

## 9. 收尾

1. 打印 `Installation complete!`。
2. 提示重启 Cursor 使改动生效，并给出卸载命令。

## 10. 运行前提与副作用

1. **写权限**：installer 直接修改 Cursor 安装目录，Linux 下 `/opt/Cursor` 通常需要 root 权限；权限不足时写入会报错。
2. **`sqlite3` 可选**：缺失时 `byokMode` 兜底为 1，安装继续。
3. **`routes.json` 每次 install 被覆盖**：手改的重定向白名单会被重置为默认值；`providers.json`、`web-tools.json` 保留用户内容。
4. **备份与还原**：每个被修改的文件生成 `<文件名>.backup-byok-<tag>-<时间戳>`；`uninstall` 按 katex → proxy-39 → agent-host → always-local → inject 的逆序还原，并删除 `extensions/cursor-plus/`。
5. **不启动服务**：install 阶段不启动 BYOK server，本地服务由扩展在 Cursor 启动后激活。
6. **不写入密钥**：`providers.json` 初始为空，API Key 由用户在设置面板或手动编辑写入。
7. **不额外下载**：除 `npx` 拉取 npm 包本身外，install 不访问网络，VSIX 与模型目录都随包发布。
8. **默认端口**：BYOK server 为 `127.0.0.1:39831`，collector 为 `127.0.0.1:14800`，可在 `~/.cursor-plus/routes.json` 中修改。

## 附：执行顺序与备份标签

| 顺序 | 步骤 | 主要目标文件 | 备份标签 |
|---|---|---|---|
| 1 | 释放默认配置 | `~/.cursor-plus/*.json` | 无 |
| 2 | 安装扩展 | `extensions/cursor-plus/` | 无 |
| 3 | renderer hook | `workbench.desktop.main.js`、`workbench.glass.main.js`、`product.json` | `inject` |
| 4 | always-local + 签名绕过 | `cursor-always-local/dist/main.js`、`extensionHostProcess.js`、`product.json` | `always-local` |
| 5 | Agent Host | `cursor-agent-host/dist/main.js` 及内容命中的 chunk、`product.json` | `agent-host` |
| 6 | Singleton router | `alwaysLocalSingletonMain.js`、`product.json` | `proxy-39` |
| 7 | KaTeX link | `workbench.html`、`product.json` | `katex` |
