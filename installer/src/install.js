/**
 * cursor-plus install — 完整安装流程
 *
 * 顺序：
 *   0. 定位 Cursor + 版本/commit 闸门
 *   1. 只读校验 config.json
 *   2. 检查或准备程序文件快照
 *   3. 内存 dry-run 全部补丁
 *   4. 释放 ~/.cursor-plus 默认配置
 *   5. 还原或创建快照
 *   6. 解压安装 cursor-plus 扩展
 *   7. 写入 renderer / always-local / agent-host 补丁
 *   8. 按 config.json 归一化 local-mode
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { findCursorPathsDetailed, formatDiagnostic, assertSupportedCursor } from './detect.js';
import { releaseDefaults } from './release-defaults.js';
import { installExtension } from './extension-embed.js';
import {
  inspectBackup,
  createBackup,
  restoreBackup,
  removeBackup,
  backupSourcePaths,
  readCursorCommit,
} from './folder-backup.js';
import { patchInject, transformInjectWorkbench } from './patch-inject.js';
import { patchAlwaysLocal, transformAlwaysLocal } from './patch-always-local.js';
import { patchAgentHost, transformAgentHost } from './patch-agent-host.js';
import { applyLocalMode, readLocalModeConfig, transformLocalMode } from './patch-local-mode.js';
import { CURSOR_PLUS_DIR } from './routes.js';

const ok = msg => console.log(`\x1b[32m[OK]\x1b[0m ${msg}`);
const info = msg => console.log(`\x1b[34m[>]\x1b[0m ${msg}`);
const warn = msg => console.log(`\x1b[33m[!]\x1b[0m ${msg}`);
const fail = msg => console.log(`\x1b[31m[X]\x1b[0m ${msg}`);

const LOCAL_MODE_FILES = [
  'out/main.js',
  'out/vs/workbench/workbench.desktop.main.js',
  'out/vs/workbench/workbench.glass.main.js',
  'out/vs/workbench/api/node/extensionHostProcess.js',
];

function readSource(filePath) {
  return readFileSync(filePath, 'utf-8');
}

function checkSignatureAnchor(extensionHostSource) {
  if (/if\(!\w\.valid\)/.test(extensionHostSource)) return;
  if (extensionHostSource.includes('if(!1)')) return;
  throw new Error('Signature validation pattern not found');
}

function dryRun(sourcePaths, localModeEnabled, log) {
  log('[dry-run] 验证补丁锚点...');
  transformInjectWorkbench(readSource(sourcePaths.workbenchJs), 'desktop', log);
  transformInjectWorkbench(readSource(sourcePaths.glassJs), 'glass', log);
  transformAlwaysLocal(readSource(sourcePaths.alwaysLocalMain), log);
  checkSignatureAnchor(readSource(sourcePaths.extensionHostJs));
  transformAgentHost(sourcePaths, log);
  for (const relativePath of LOCAL_MODE_FILES) {
    transformLocalMode(readSource(join(sourcePaths.appRoot, relativePath)), localModeEnabled);
  }
  log('[dry-run] 通过');
}

function resolveBackup(paths, log) {
  const backup = inspectBackup(paths);
  if (backup.state === 'invalid') {
    throw new Error(`程序文件快照校验失败: ${backup.reason} (${backup.root})`);
  }
  if (backup.state === 'creating') {
    log(`删除未完成的快照: ${backup.root}`);
    removeBackup(backup);
    return { state: 'absent', root: backup.root };
  }
  return backup;
}

export async function install() {
  info('cursor-plus BYOK Installer');
  console.log('');

  const { paths, diagnostic } = findCursorPathsDetailed();
  if (!paths) {
    fail('Cursor installation not found');
    console.log('');
    console.log(formatDiagnostic(diagnostic));
    console.log('');
    throw new Error('Cursor installation not found');
  }

  assertSupportedCursor(paths);
  const commit = readCursorCommit(paths);
  readLocalModeConfig();

  info(`Cursor: ${paths.appRoot}`);
  info(`Version: ${paths.cursorVersion} (${commit})`);
  info(`Config: ${CURSOR_PLUS_DIR}`);

  const backup = resolveBackup(paths, info);
  info(`Backup: ${backup.root}`);

  const config = readLocalModeConfig();
  const sourcePaths = backup.state === 'ready' ? backupSourcePaths(paths, backup.root) : paths;
  dryRun(sourcePaths, config.localMode, info);

  releaseDefaults(info);

  if (backup.state === 'ready') {
    restoreBackup(paths, backup, info);
  }
  else {
    createBackup(paths, info);
  }

  installExtension(paths, info);

  patchInject(paths, info);
  patchAlwaysLocal(paths, info);
  patchAgentHost(paths, info);
  applyLocalMode(paths, config.localMode, info);

  console.log('');
  ok('Installation complete!');
  warn('Restart Cursor for changes to take effect.');
  info('Uninstall: npx @hcwhan/cursor-plus uninstall');
}
