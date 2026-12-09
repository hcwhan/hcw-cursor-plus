
# AGENTS.md

## Cursor 版本支持范围

本仓库只保证支持一个明确的 Cursor 版本。当前支持版本记录在 `installer/src/cursor-version.json`，install、uninstall、check 会精确匹配，不匹配直接退出。

升级 Cursor 版本时，先更新 `installer/src/cursor-version.json`，再同步修改 installer 的 patch 锚点，以及 `README.md` 中的兼容版本说明。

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
6. 当前支持版本 3.31.15 的下载 commit sha 为 `3eb8c13390837371c7c2f2013dc57fdbc802c753`。下载 sha 只用于拼接安装包地址；安装器快照目录使用 `<appRoot>/product.json` 的 `commit` 字段，两者可能不同。安装包按系统存放在 `packages/linux/`、`packages/windows/`、`packages/macos/`；该目录已被 `.gitignore` 忽略，不随仓库分发，需要时按上述模板自行下载。

## 兼容代码策略

1. 只为当前指定版本保留必要逻辑。
2. 为其他 Cursor 版本保留的兼容分支、备选锚点、回退路径不需要保留，遇到时可以直接删除。
3. 不为未指定的 Cursor 版本新增兼容代码。
4. 删除兼容代码后，当前版本的 install、uninstall、check 必须保持可用。

## 幂等性策略

1. install 以“原始文件快照 + 每次先还原再重打”实现收敛，不依赖补丁自身的已安装判断。
2. 程序文件快照保存在 `~/.cursor-plus/install-backup/<Cursor 版本> - <product.json commit>/`，只在快照不存在时创建；存在时先校验 manifest，再整组还原。
3. 补丁函数每次都对还原后的原始文件无条件执行；重复 install 不得叠加 hook、router 或 wait 标记。
4. 扩展目录每次解压到临时目录后替换；`~/.cursor-plus` 中 `routes.json`、`models-catalog.json` 每次重写，`providers.json`、`web-tools.json`、`config.json` 存在即保留。
5. 快照创建先写 `phase=creating`，复制完成后改为 `phase=complete`；`phase=creating` 时下次 install 删除重建；manifest 缺失或校验失败时中止，不用当前文件重建。
6. local-mode 以 `~/.cursor-plus/config.json` 为唯一状态源；install、uninstall、`local-mode`、`local-mode-off` 都按该值归一化 4 个目标文件。
7. 重复执行 install 后，程序文件逐字节一致、快照不新增、用户配置不变。
8. 升级 Cursor 前必须先执行 uninstall；新版本不受支持时 install 直接退出。

## Patch 修改约定

1. 以当前 Cursor 版本的实际 bundle 定位锚点，不根据历史版本推断。
2. 补丁注入不要求自身幂等；install 先还原快照，再重新生成，保证不叠加。
3. patch 模块拆出 `transformXxx` 纯函数；check 和 install dry-run 只调用 transform，不写盘。
4. 修改 `installer/src` 下的 patch 后，先构建 installer，再执行：
   - `node installer/dist/cli.cjs check`
   - 在临时目录对当前版本执行完整 install 两次，确认第二次程序文件内容一致、快照不新增，再执行 uninstall 验证还原。
5. 锚点不匹配时明确报错，不静默假设兼容。

## 目录说明

1. `installer/`：安装器、patch 逻辑和 VSIX 打包。
2. `extension/`：Cursor 扩展源码和 BYOK server。
3. `README.md`：中文用户文档（默认），兼容版本说明需要与本文件同步。
4. `packages/`：按系统（`linux/`、`windows/`、`macos/`）存放当前支持版本的官方安装包（deb、AppImage、rpm、exe、dmg）；该目录已被 `.gitignore` 忽略，内容需要自行下载。
5. `~/.cursor-plus/`：用户配置目录；`config.json` 保存 local-mode 状态，`install-backup/` 保存程序文件快照。
