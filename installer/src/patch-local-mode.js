/**
 * Local Mode Patch — 由 ~/.cursor-plus/config.json 的 localMode 字段驱动。
 *
 * 只翻转 Cursor buildFlags.localMode:
 *   localMode:!1 (off) ↔ localMode:!0 (on)
 *
 * 目标文件：
 *   - out/main.js
 *   - out/vs/workbench/workbench.desktop.main.js
 *   - out/vs/workbench/workbench.glass.main.js
 *   - out/vs/workbench/api/node/extensionHostProcess.js
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { CONFIG_FILE_NAME, DEFAULT_CONFIG } from './defaults.js';
import { CURSOR_PLUS_DIR } from './routes.js';
import { updateChecksums } from './checksum.js';

const TARGET_FILES = [
  'out/main.js',
  'out/vs/workbench/workbench.desktop.main.js',
  'out/vs/workbench/workbench.glass.main.js',
  'out/vs/workbench/api/node/extensionHostProcess.js',
];

const OFF_FLAG = 'localMode:!1';
const ON_FLAG = 'localMode:!0';

function countOccurrences(source, needle) {
  let count = 0;
  let index = 0;
  while ((index = source.indexOf(needle, index)) !== -1) {
    count++;
    index += needle.length;
  }
  return count;
}

/**
 * 单文件三态归一化：
 *   - 已是目标态 → changed=false
 *   - 恰好 1 处反向标记且无目标标记 → 翻转
 *   - 两种标记都没有 → 报错
 *   - 同向多处或两种同时存在 → 报错
 */
export function transformLocalMode(source, enabled) {
  const targetFlag = enabled ? ON_FLAG : OFF_FLAG;
  const reverseFlag = enabled ? OFF_FLAG : ON_FLAG;
  const targetCount = countOccurrences(source, targetFlag);
  const reverseCount = countOccurrences(source, reverseFlag);

  if (targetCount === 1 && reverseCount === 0) {
    return { source, changed: false };
  }
  if (targetCount === 0 && reverseCount === 1) {
    return { source: source.replace(reverseFlag, targetFlag), changed: true };
  }
  if (targetCount === 0 && reverseCount === 0) {
    throw new Error(`localMode flag not found (${OFF_FLAG} / ${ON_FLAG})`);
  }
  throw new Error(`localMode flag ambiguous (target=${targetCount}, reverse=${reverseCount})`);
}

export function readLocalModeConfig() {
  const configPath = join(CURSOR_PLUS_DIR, CONFIG_FILE_NAME);
  if (!existsSync(configPath)) {
    return { ...DEFAULT_CONFIG };
  }
  let config;
  try {
    config = JSON.parse(readFileSync(configPath, 'utf-8'));
  }
  catch (error) {
    throw new Error(`无法解析 ${configPath}: ${error.message}`);
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(`${configPath} 必须是 JSON 对象`);
  }
  if (config.localMode !== undefined && typeof config.localMode !== 'boolean') {
    throw new Error(`${configPath} 的 localMode 必须是布尔值`);
  }
  return { ...DEFAULT_CONFIG, ...config };
}

function writeLocalModeConfig(enabled) {
  mkdirSync(CURSOR_PLUS_DIR, { recursive: true });
  const configPath = join(CURSOR_PLUS_DIR, CONFIG_FILE_NAME);
  let config = {};
  if (existsSync(configPath)) {
    try {
      config = JSON.parse(readFileSync(configPath, 'utf-8'));
    }
    catch (error) {
      throw new Error(`无法解析 ${configPath}: ${error.message}`);
    }
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new Error(`${configPath} 必须是 JSON 对象`);
    }
    if (config.localMode !== undefined && typeof config.localMode !== 'boolean') {
      throw new Error(`${configPath} 的 localMode 必须是布尔值`);
    }
  }
  const next = { ...config, localMode: enabled };
  writeFileSync(configPath, JSON.stringify(next, null, 2) + '\n', 'utf-8');
}

export function applyLocalMode(paths, enabled, log) {
  const modified = [];
  for (const relativePath of TARGET_FILES) {
    const filePath = join(paths.appRoot, relativePath);
    if (!existsSync(filePath)) {
      throw new Error(`local-mode target not found: ${filePath}`);
    }
    const source = readFileSync(filePath, 'utf-8');
    const result = transformLocalMode(source, enabled);
    if (!result.changed) {
      log?.(`  [local-mode] ${relativePath}: already ${enabled ? 'on' : 'off'}`);
      continue;
    }
    writeFileSync(filePath, result.source);
    modified.push(filePath);
    log?.(`  [local-mode] ${relativePath}: ${enabled ? 'off → on' : 'on → off'}`);
  }
  if (modified.length > 0) {
    updateChecksums(paths, modified, log);
  }
}

export function setLocalMode(paths, enabled, log) {
  writeLocalModeConfig(enabled);
  applyLocalMode(paths, enabled, log);
  log?.(`[local-mode] ${enabled ? 'enabled' : 'disabled'}`);
}
