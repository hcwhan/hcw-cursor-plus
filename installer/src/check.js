/**
 * cursor-plus check — 只读验证当前 bundle 是否可被补丁。
 *
 * 有完整快照时以快照文件为输入，没有快照时以当前文件为输入。
 * 不写盘、不更新 product.json。
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { findCursorPathsDetailed, formatDiagnostic, assertSupportedCursor } from './detect.js';
import {
  inspectBackup,
  backupSourcePaths,
  readCursorCommit,
} from './folder-backup.js';
import { hasInjectMarker, transformInjectWorkbench } from './patch-inject.js';
import { transformAlwaysLocal } from './patch-always-local.js';
import { transformAgentHost } from './patch-agent-host.js';
import { readLocalModeConfig, transformLocalMode } from './patch-local-mode.js';
import { hasRouterMarker } from './node-http11-router.js';

const ok = s => `\x1b[32m✓ ${s}\x1b[0m`;
const fail = s => `\x1b[31m✗ ${s}\x1b[0m`;
const info = s => `\x1b[34m[>]\x1b[0m ${s}`;

const LOCAL_MODE_FILES = [
  'out/main.js',
  'out/vs/workbench/workbench.desktop.main.js',
  'out/vs/workbench/workbench.glass.main.js',
  'out/vs/workbench/api/node/extensionHostProcess.js',
];

function readSource(filePath) {
  return readFileSync(filePath, 'utf-8');
}

export async function check() {
  const { paths, diagnostic } = findCursorPathsDetailed();
  if (!paths) {
    console.log(fail('Cursor installation not found'));
    console.log();
    console.log(formatDiagnostic(diagnostic));
    process.exitCode = 1;
    return;
  }

  try {
    assertSupportedCursor(paths);
    console.log(ok(`Cursor version: ${paths.cursorVersion}`));
    console.log(ok(`Cursor commit: ${readCursorCommit(paths)}`));
  }
  catch (error) {
    console.log(fail(error.message));
    process.exitCode = 1;
    return;
  }

  console.log(info(`Cursor: ${paths.appRoot}`));

  let sourcePaths = paths;
  try {
    const backup = inspectBackup(paths);
    if (backup.state === 'ready') {
      sourcePaths = backupSourcePaths(paths, backup.root);
      console.log(ok(`Backup input: ${backup.root}`));
    }
    else if (backup.state === 'invalid') {
      console.log(fail(`Backup invalid: ${backup.reason}`));
      process.exitCode = 1;
      return;
    }
    else {
      console.log(info(`Backup: ${backup.state}; verifying current files`));
      const patched = [sourcePaths.workbenchJs, sourcePaths.glassJs, sourcePaths.alwaysLocalMain, sourcePaths.agentHostMain]
        .filter(filePath => existsSync(filePath))
        .some(filePath => {
          const source = readSource(filePath);
          return hasInjectMarker(source) || hasRouterMarker(source);
        });
      if (patched) {
        console.log(fail(`当前文件已带补丁标记且没有快照，无法安全还原；请重装 Cursor ${paths.cursorVersion} 后重新 install，或使用干净 Cursor 副本`));
        process.exitCode = 1;
        return;
      }
    }
  }
  catch (error) {
    console.log(fail(error.message));
    process.exitCode = 1;
    return;
  }

  let allOk = true;
  const report = (label, action) => {
    try {
      action();
      console.log(ok(label));
    }
    catch (error) {
      console.log(fail(`${label}: ${error.message}`));
      allOk = false;
    }
  };

  report('Renderer hook (desktop)', () => transformInjectWorkbench(readSource(sourcePaths.workbenchJs), 'desktop', null));
  report('Renderer hook (glass)', () => transformInjectWorkbench(readSource(sourcePaths.glassJs), 'glass', null));
  report('Always-local router', () => transformAlwaysLocal(readSource(sourcePaths.alwaysLocalMain), null));
  report('Signature bypass', () => {
    const source = readSource(sourcePaths.extensionHostJs);
    if (!/if\(!\w\.valid\)/.test(source) && !source.includes('if(!1)')) {
      throw new Error('Signature validation pattern not found');
    }
  });
  report('Agent Host transport', () => transformAgentHost(sourcePaths, null));

  let localModeEnabled = false;
  try {
    localModeEnabled = readLocalModeConfig().localMode;
    console.log(ok(`config.localMode: ${localModeEnabled}`));
  }
  catch (error) {
    console.log(fail(`config.localMode: ${error.message}`));
    allOk = false;
  }
  for (const relativePath of LOCAL_MODE_FILES) {
    report(`local-mode: ${relativePath}`, () => {
      transformLocalMode(readSource(join(sourcePaths.appRoot, relativePath)), localModeEnabled);
    });
  }

  console.log();
  console.log(allOk ? ok('All patch targets matchable') : fail('Some targets not matchable — install may fail'));
  if (!allOk) process.exitCode = 1;
}
