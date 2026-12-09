
# AGENTS.md

## Cursor 版本支持范围

本仓库只保证支持一个明确的 Cursor 版本。当前支持版本为 **Cursor 3.31.15**。

版本号以本文件为准。升级 Cursor 版本时，先更新本文件，再同步修改 installer 的 patch 锚点，以及 `README.md`、`README_CN.md` 中的兼容版本说明。

## 安装包下载链接推导

Cursor 的下载地址由 commit sha 与版本号共同决定，下载 API 只返回最新版，其他版本需要按固定模板拼接。

1. 查询最新版结构：`curl 'https://cursor.com/api/download?platform=linux-x64&releaseTrack=stable'`，响应中的 `version`、`commitSha`、`downloadUrl`、`debUrl`、`rpmUrl` 字段给出最新版信息和 URL 结构。`platform` 可取 `linux-x64`、`win32-x64`、`darwin-arm64`、`darwin-x64`。
2. 查询指定版本的 commit sha：克隆 AUR 的 `cursor-bin` 仓库（`git clone https://aur.archlinux.org/cursor-bin.git`），用 `git log --grep 'Update to version <版本>'` 找到对应提交，提交信息中带有该版本的 commit sha；该提交的 `.SRCINFO` 同时记录了 deb 的 sha512 校验值。
3. 按以下模板拼接下载地址，其中 `<sha>` 为 commit sha，`<版本>` 为版本号：

| 平台 | 地址模板 |
| --- | --- |
| Linux deb | `https://downloads.cursor.com/production/<sha>/linux/x64/deb/amd64/deb/cursor_<版本>_amd64.deb` |
| Linux AppImage | `https://downloads.cursor.com/production/<sha>/linux/x64/Cursor-<版本>-x86_64.AppImage` |
| Linux RPM | `https://downloads.cursor.com/production/<sha>/linux/x64/rpm/x86_64/cursor-<版本>.el8.x86_64.rpm` |
| Windows x64 | `https://downloads.cursor.com/production/<sha>/win32/x64/system-setup/CursorSetup-x64-<版本>.exe` |
| macOS arm64 | `https://downloads.cursor.com/production/<sha>/darwin/arm64/Cursor-darwin-arm64.dmg` |
| macOS x64 | `https://downloads.cursor.com/production/<sha>/darwin/x64/Cursor-darwin-x64.dmg` |
| macOS 通用 pkg | `https://downloads.cursor.com/production/<sha>/darwin/universal/Cursor-darwin-universal.pkg` |

4. 文件名前缀随版本变化：3.31.15 使用 `Cursor` 前缀，3.33.38 起改为 `GrokBuild` 前缀（如 `GrokBuildSetup-x64-3.33.38.exe`、`GrokBuild-darwin-arm64.dmg`），不同版本之间不能直接套用前缀。macOS 的 dmg 文件名不含版本号。
5. 拼接出的地址先用 `curl -sI <url>` 确认返回 200，并记录 `content-length`；下载完成后比对实际文件大小。deb 可再用 AUR `.SRCINFO` 中的 sha512 校验。
6. 当前支持版本 3.31.15 的 commit sha 为 `3eb8c13390837371c7c2f2013dc57fdbc802c753`。安装包按系统存放在 `packages/linux/`、`packages/windows/`、`packages/macos/`；该目录已被 `.gitignore` 忽略，不随仓库分发，需要时按上述模板自行下载。

## 兼容代码策略

1. 只为当前指定版本保留必要逻辑。
2. 为其他 Cursor 版本保留的兼容分支、备选锚点、回退路径不需要保留，遇到时可以直接删除。
3. 不为未指定的 Cursor 版本新增兼容代码。
4. 安装和升级路径必需的旧扩展目录清理逻辑不在删除范围内。
5. 删除兼容代码后，当前版本的 install、uninstall、check 必须保持可用。

## 幂等性策略

1. 不在入口或上层流程用“已安装”“已初始化”“版本相同”等粗粒度状态预检查直接跳过整个流程。
2. 每个最底层操作自行保证幂等：重复执行必须收敛到同一结果，不产生重复注入、重复备份、重复目录项或重复配置项。
3. 底层操作可以在自身目标已正确时跳过该操作，但上层编排必须继续执行后续操作。
4. 部分状态损坏或版本升级时，由底层操作就地修复，不要求用户先执行 uninstall 或 update。
5. 安装、卸载、补丁注入、配置释放、checksum 更新、旧目录清理都按此规则处理。
6. 验证时至少连续执行两次同一命令：第二次不得改变文件内容、配置和备份；构造部分缺失状态时应能自动修复。

## Patch 修改约定

1. 以当前 Cursor 版本的实际 bundle 定位锚点，不根据历史版本推断。
2. 修改 `installer/src` 下的 patch 后，先构建 installer，再执行：
   - `node installer/dist/cli.cjs check`
   - 在临时目录对当前版本执行完整 install，并确认 check、status 通过。
3. 锚点不匹配时，明确报错或记录跳过原因，不静默假设兼容。
4. patch 注入必须自身幂等，不依赖上层提前跳过；重复执行不得叠加 hook、router 或 wait 标记。

## 目录说明

1. `installer/`：安装器、patch 逻辑和 VSIX 打包。
2. `extension/`：Cursor 扩展源码和 BYOK server。
3. `README.md`、`README_CN.md`：用户文档，兼容版本说明需要与本文件同步。
4. `packages/`：按系统（`linux/`、`windows/`、`macos/`）存放当前支持版本的官方安装包（deb、AppImage、rpm、exe、dmg）；该目录已被 `.gitignore` 忽略，内容需要自行下载。
