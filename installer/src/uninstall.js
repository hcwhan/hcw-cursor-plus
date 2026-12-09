/**
 * cursor-plus uninstall — 还原程序文件并删除扩展。
 *
 * 顺序：
 *   1. 版本 / commit 闸门
 *   2. 只读校验 config.json
 *   3. 校验快照
 *   4. 删除扩展
 *   5. 还原快照
 *   6. 按 config.json 归一化 local-mode
 *   7. 保留快照目录
 */
import { findCursorPathsDetailed, formatDiagnostic, assertSupportedCursor } from './detect.js';
import { removeExtension } from './extension-embed.js';
import {
  inspectBackup,
  restoreBackup,
  readCursorCommit,
  getBackupRoot,
} from './folder-backup.js';
import { applyLocalMode, readLocalModeConfig } from './patch-local-mode.js';

const ok = msg => console.log(`\x1b[32m[OK]\x1b[0m ${msg}`);
const info = msg => console.log(`\x1b[34m[>]\x1b[0m ${msg}`);
const warn = msg => console.log(`\x1b[33m[!]\x1b[0m ${msg}`);
const fail = msg => console.log(`\x1b[31m[X]\x1b[0m ${msg}`);

function printManualCleanup(paths, backupRoot) {
  warn('未修改程序文件。可手动清理以下路径：');
  console.log(`  ${backupRoot}`);
  console.log(`  ${paths.cursorPlusDir}`);
}

export async function uninstall() {
  info('cursor-plus BYOK Uninstaller');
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
  info(`Cursor: ${paths.appRoot}`);
  info(`Version: ${paths.cursorVersion} (${commit})`);

  const config = readLocalModeConfig();
  const backup = inspectBackup(paths);
  if (backup.state !== 'ready') {
    warn(`快照不可用: ${backup.state}${backup.reason ? ` (${backup.reason})` : ''}`);
    printManualCleanup(paths, backup.root || getBackupRoot(paths));
    process.exitCode = 1;
    return;
  }

  info(`Backup: ${backup.root}`);
  removeExtension(paths, info);
  restoreBackup(paths, backup, info);
  applyLocalMode(paths, config.localMode, info);

  console.log('');
  ok('Uninstallation complete');
  info(`快照已保留: ${backup.root}`);
  warn('Restart Cursor for changes to take effect.');
}
