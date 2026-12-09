# cursor-plus install 执行流程

本文说明 `npx @hcwhan/cursor-plus install` 在目标机器上执行的每一步操作。适用范围为 `installer/src/cursor-version.json` 声明的 Cursor 版本（当前为 3.31.15）。

## 1. 入口

1. npm 包 `@hcwhan/cursor-plus` 的 `files` 字段只发布 `dist/` 与 `vsix/`：
   - `dist/cli.cjs`：由 `installer/src/cli.js` 经 esbuild 打包成 CJS 的单文件入口。
   - `dist/models-catalog.json`：构建时从 `installer/assets/` 复制的 models.dev 快照。
   - `vsix/cursor-plus-<版本>.vsix`：扩展安装包。
2. `npx` 下载包并执行 `cursor-plus install`，对应 `installer/src/install.js` 的 `install()`。
3. 运行前提是 Node.js >= 18（`engines` 字段）；运行时依赖 `acorn`（esbuild 外置，由 npm 依赖提供），`acorn-walk` 与 `fflate` 打进 bundle。

## 2. 定位 Cursor 与版本闸门

1. 环境变量 `CURSOR_PLUS_CURSOR_ROOT` 优先级最高，直接指向 Cursor 的 `resources/app` 目录。
2. 未设置时按平台枚举候选目录。Linux 依次尝试：
   1. `/opt/Cursor/resources/app`
   2. `/opt/cursor/resources/app`
   3. `/usr/share/cursor/resources/app`
   4. `/usr/lib/cursor/resources/app`
   5. `~/.local/share/cursor/resources/app`
3. 候选目录先校验 `product.json` 存在，再校验 `out/vs/workbench/workbench.desktop.main.js` 存在。
4. 读取 `package.json` 的 `version`，与 `installer/src/cursor-version.json` 精确比较；不一致时打印：
   `当前 Cursor 版本为 X，cursor-plus 仅支持 Y。请安装 Cursor Y 后重试。`
   退出码 1，不写任何文件。
5. 读取 `product.json` 的 `commit`；缺失或为空时直接报错退出，不创建、不还原快照。
6. `status` 只报告版本和 commit，不阻止执行。

## 3. 配置目录与 sudo

1. `~/.cursor-plus/` 不存在则创建。
2. root 且存在 `SUDO_USER` 时，配置目录解析到 `SUDO_USER` 的 home；`state.vscdb` 的 byokMode 检测也使用同一个 home。
3. 启动时打印 `appRoot`、`~/.cursor-plus` 与快照目录的实际路径。

## 4. 只读校验 config.json

1. `config.json` 不存在时按 `{ "localMode": false }` 处理。
2. 存在时必须是合法 JSON 对象，`localMode` 必须是布尔值。
3. 损坏时在写任何程序文件前中止。

## 5. 释放 `~/.cursor-plus/` 默认配置

1. `routes.json`：每次 install 强制覆盖，内容为默认路由、检测出的 `byokMode` 与对应的重定向白名单。
   - 读取 Cursor 的 `state.vscdb`。
   - 未登录或 onboarding 未完成 → `byokMode: 0`。
   - 已登录且引导完成 → `byokMode: 1`。
   - `state.vscdb` 不存在 → `0`；`sqlite3` 缺失或查询失败 → 兜底 `1`。
2. `providers.json`、`web-tools.json`：仅在文件不存在时写入，用户配置不会被覆盖。
3. `config.json`：仅在文件不存在时写入 `{ "localMode": false }`。
4. `models-catalog.json`：从包内 `dist/models-catalog.json` 强制复制。

## 6. 程序文件快照

### 6.1 位置

```text
~/.cursor-plus/install-backup/<version> - <product.json.commit>/
```

示例（目录名字面包含空格）：

```text
~/.cursor-plus/install-backup/3.31.15 - 3eb8c13390837371c7c2f2013dc57fdbc802c750/
```

### 6.2 备份内容

备份根下保持相对路径：

1. `out/vs/workbench/`
2. `extensions/cursor-always-local/`
3. `extensions/cursor-agent-host/`
4. `out/main.js`
5. `product.json`
6. `manifest.json`

### 6.3 manifest

记录 `schemaVersion`、`cursorVersion`、`cursorCommit`、`installerVersion`、`appRoot`、`createdAt`、`phase`、每个备份项的文件数/字节数，以及关键文件的 sha256：

1. `workbench.desktop.main.js`
2. `workbench.glass.main.js`
3. `extensionHostProcess.js`
4. `out/main.js`
5. `product.json`
6. `cursor-always-local/dist/main.js`
7. agent-host `dist/` 下的 JavaScript 文件

### 6.4 创建与校验

1. 先写 `phase=creating`，复制完成后重写 `phase=complete`。
2. install 时：
   - 快照不存在：dry-run 通过后创建。
   - `phase=creating`：删除残缺快照并重建。
   - `phase=complete`：校验版本、commit、文件数、字节数和关键文件 sha256。
   - manifest 缺失、无法解析或校验失败：中止，不用当前文件重建。
3. 快照只创建一次，重复 install 不覆盖。

### 6.5 还原

1. 删除 `out/vs/workbench`、`extensions/cursor-always-local`、`extensions/cursor-agent-host`。
2. 从快照复制这三个目录。
3. 覆盖复制 `out/main.js`、`product.json`。
4. 先校验关键文件 sha256；不一致时中止。
5. 任何一步失败：保留快照、非零退出；重跑 install 可继续。

## 7. 安装前 dry-run

1. 有完整快照时，以快照文件为输入；没有快照时，以当前文件为输入。
2. 在内存中依次执行：
   - `transformInjectWorkbench`（desktop + glass，含 KaTeX SVG、glass allowlist、max-mode）
   - `transformAlwaysLocal`
   - `transformAgentHost`
   - `transformLocalMode`
3. 任一锚点失败：中止，不还原、不创建快照、不写盘。
4. dry-run 通过后才释放配置、还原/创建快照并写盘。

## 8. 安装扩展

1. vsix 先解压到 `extensions/.cursor-plus-tmp-<pid>`。
2. 解压成功后删除旧的 `extensions/cursor-plus/`，把临时目录改名为 `cursor-plus`。
3. 解压失败时删除临时目录，旧扩展保持不变。
4. 不再清理 `extensions/cursor2plus/`。

## 9. 写入补丁

1. `patchInject`：修改 `workbench.desktop.main.js` 与 `workbench.glass.main.js`。
   - 包装 ConnectRPC transport。
   - 改写 `X.aiService.refreshDefaultModels(` 调用点。
   - 注入 agent host 拓扑守卫与 hook payload。
   - 隐藏 MAX Mode 开关。
   - 扩展 KaTeX 数学 SVG 白名单。
   - 扩展 glass 扩展白名单。
2. `patchAlwaysLocal`：修改 `cursor-always-local/dist/main.js` 与 `extensionHostProcess.js`。
   - 注入共享 HTTP/1.1 router。
   - 禁用 Agent WebSocket。
   - 在 activate 开头等待 BYOK server。
   - 写入扩展签名绕过 `if(!1)`。
3. `patchAgentHost`：修改 `cursor-agent-host/dist/main.js` 与内容命中的 chunk。
   - 注入 HTTP/1.1 router 与 activate 等待。
   - 禁用 WebSocket。
   - 注入 turn 路由守卫。
4. 每个 patch 模块导出 `transformXxx` 纯函数；check 与 dry-run 只调用 transform，`patchXxx` 负责写盘和更新 checksum。
5. `updateChecksums` 不再为 `product.json` 创建 tag 备份；`product.json` 由整组快照负责还原。

## 10. local-mode

1. `~/.cursor-plus/config.json` 的 `localMode` 是唯一状态源。
2. 目标文件：
   - `out/main.js`
   - `workbench.desktop.main.js`
   - `workbench.glass.main.js`
   - `extensionHostProcess.js`
3. 安装/卸载末尾按 config 归一化：
   - 已是目标态 → 跳过。
   - 恰好 1 处反向标记 → 翻转 `localMode:!1` / `localMode:!0`。
   - 两种标记都没有，或同向多处 → 报错。
4. `local-mode` / `local-mode-off` 先写 config，再对 4 个文件执行同样的归一化。
5. 不再使用 tag 备份。

## 11. install 执行顺序

1. 定位 Cursor。
2. 版本闸门。
3. 读取 commit，缺失报错。
4. 只读校验 `config.json`。
5. 计算并检查快照。
6. 内存 dry-run。
7. 释放 `~/.cursor-plus` 默认配置。
8. 还原或创建快照。
9. 解压替换 `extensions/cursor-plus/`。
10. 写入 renderer / always-local / agent-host 补丁。
11. 按 config 归一化 local-mode。
12. 打印完成信息和快照路径，提示重启 Cursor。

## 12. uninstall 执行顺序

1. 定位 Cursor。
2. 版本闸门。
3. 读取 commit，缺失报错。
4. 只读校验 `config.json`。
5. 校验当前版本 + commit 的快照：
   - 缺失或校验失败：中止，不删除扩展，打印快照与扩展路径。
6. 删除 `extensions/cursor-plus/`。
7. 还原 5 个快照项。
8. 按 `config.json` 归一化 local-mode。
9. 保留快照目录，打印路径；彻底清理由用户手动删除。

## 13. status 与 check

### status

只报告事实：

1. Cursor 路径、版本、是否匹配支持版本。
2. `product.json.commit` 是否存在。
3. 当前快照路径、manifest 状态、版本、commit、items 统计。
4. `extensions/cursor-plus/` 是否存在。
5. 5 个配置文件是否存在，`config.json` 的 `localMode` 值。
6. 用只读标记判断 desktop、glass、always-local、agent-host 是否带补丁标记。
7. 退出码：全部健康为 0；版本、commit、快照、扩展、配置文件或补丁标记任一异常为 1。

### check

1. 先过版本闸门和 commit 检查。
2. 有完整快照时以快照文件为输入，否则以当前文件为输入。
3. 在内存中跑全部 transform，不写盘。
4. 当前文件已带补丁标记且没有快照时，提示重装受支持的 Cursor 后重新 install，或使用干净副本。
5. check 验证的是“当前 bundle 是否可被补丁”，不代表当前安装完整。

## 14. 运行前提与副作用

1. **退出 Cursor**：安装或卸载前先完全退出 Cursor，避免 Windows 文件锁和目录替换失败。
2. **写权限**：installer 直接修改 Cursor 安装目录，Linux 下 `/opt/Cursor` 通常需要 root 权限。
3. **`sqlite3` 可选**：缺失时 `byokMode` 兜底为 1。
4. **`routes.json` 每次 install 被覆盖**：手改的重定向白名单会被重置；`providers.json`、`web-tools.json`、`config.json` 保留用户内容。
5. **快照保留**：uninstall 不删除 `~/.cursor-plus/install-backup/`；不同版本/commit 的快照会累积。
6. **不启动服务**：install 阶段不启动 BYOK server，本地服务由扩展在 Cursor 启动后激活。
7. **不写入密钥**：`providers.json` 初始为空。
8. **不额外下载**：除 `npx` 拉取 npm 包本身外，install 不访问网络。
9. **默认端口**：BYOK server 为 `127.0.0.1:39831`，collector 为 `127.0.0.1:14800`。
10. **路径空格**：快照目录名包含空格，shell 示例必须加引号。

## 附：执行顺序与目标文件

| 顺序 | 步骤 | 主要目标 |
|---|---|---|
| 1 | 版本/commit 闸门 | `<appRoot>/package.json`、`<appRoot>/product.json` |
| 2 | 配置释放 | `~/.cursor-plus/*.json` |
| 3 | 快照 | `~/.cursor-plus/install-backup/<version> - <commit>/` |
| 4 | 扩展 | `extensions/cursor-plus/` |
| 5 | renderer hook | `workbench.desktop.main.js`、`workbench.glass.main.js` |
| 6 | always-local | `cursor-always-local/dist/main.js`、`extensionHostProcess.js` |
| 7 | Agent Host | `cursor-agent-host/dist/main.js` 及命中 chunk |
| 8 | local-mode | `config.json` + 4 个 bundle |
