/**
 * 程序文件快照：创建、校验、还原。
 *
 * 快照只创建一次，之后每次 install 都先还原再打补丁。
 * 快照位于 ~/.cursor-plus/install-backup/<version> - <commit>/。
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { createHash } from 'crypto';
import { join, resolve, sep } from 'path';
import { CURSOR_PLUS_DIR } from './routes.js';

const INSTALL_BACKUP_DIR_NAME = 'install-backup';
const MANIFEST_FILE_NAME = 'manifest.json';
const SCHEMA_VERSION = 1;

const DIR_ITEMS = [
  {
    path: 'out/vs/workbench',
    keyFiles: [
      'workbench.desktop.main.js',
      'workbench.glass.main.js',
      'api/node/extensionHostProcess.js',
    ],
  },
  {
    path: 'extensions/cursor-always-local',
    keyFiles: ['dist/main.js'],
  },
  {
    path: 'extensions/cursor-agent-host',
    keyFiles: [],
  },
];

const FILE_ITEMS = [
  { path: 'out/main.js' },
  { path: 'product.json' },
];

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function walkFiles(rootDir, relativeDir = '') {
  const files = [];
  for (const entry of readdirSync(join(rootDir, relativeDir), { withFileTypes: true })) {
    const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...walkFiles(rootDir, relativePath));
    }
    else if (entry.isFile()) {
      files.push(relativePath);
    }
  }
  return files;
}

function countTree(rootDir) {
  let fileCount = 0;
  let bytes = 0;
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const entryPath = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      const nested = countTree(entryPath);
      fileCount += nested.fileCount;
      bytes += nested.bytes;
    }
    else if (entry.isFile()) {
      fileCount++;
      bytes += statSync(entryPath).size;
    }
    else if (entry.isSymbolicLink()) {
      fileCount++;
      try {
        bytes += statSync(entryPath).size;
      }
      catch {}
    }
  }
  return { fileCount, bytes };
}

function copyTree(sourceDir, targetDir) {
  mkdirSync(targetDir, { recursive: true });
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const sourcePath = join(sourceDir, entry.name);
    const targetPath = join(targetDir, entry.name);
    if (entry.isDirectory()) {
      copyTree(sourcePath, targetPath);
    }
    else if (entry.isSymbolicLink()) {
      rmSync(targetPath, { recursive: true, force: true });
      symlinkSync(readlinkSync(sourcePath), targetPath);
    }
    else if (entry.isFile()) {
      copyFileSync(sourcePath, targetPath);
    }
  }
}

function listAgentHostKeyFiles(appRoot) {
  const distDir = join(appRoot, 'extensions', 'cursor-agent-host', 'dist');
  if (!existsSync(distDir)) return [];
  return walkFiles(distDir)
    .filter(relativePath => relativePath.endsWith('.js') && !relativePath.endsWith('.unminify.js'))
    .map(relativePath => `dist/${relativePath}`)
    .sort();
}

export function readCursorCommit(paths) {
  let product;
  try {
    product = JSON.parse(readFileSync(paths.productJson, 'utf-8'));
  }
  catch (error) {
    throw new Error(`无法读取 product.json: ${error.message}`);
  }
  const commit = typeof product.commit === 'string' ? product.commit.trim() : '';
  if (!commit) {
    throw new Error('product.json 缺少 commit，无法定位备份目录');
  }
  if (!/^[0-9a-f]{7,40}$/i.test(commit)) {
    throw new Error(`product.json commit 格式非法: ${commit}`);
  }
  return commit;
}

export function getBackupRoot(paths) {
  const commit = readCursorCommit(paths);
  const version = String(paths.cursorVersion || '');
  if (!/^[0-9A-Za-z][0-9A-Za-z._-]*$/.test(version)
    || version.includes('..')
    || version.endsWith('.')) {
    throw new Error(`Cursor 版本号格式非法: ${version || '(empty)'}`);
  }
  const base = resolve(CURSOR_PLUS_DIR, INSTALL_BACKUP_DIR_NAME);
  const root = resolve(base, `${version} - ${commit}`);
  if (root === base || !root.startsWith(base + sep)) {
    throw new Error(`备份目录越界: ${root}`);
  }
  return root;
}

export function getManifestPath(backupRoot) {
  return join(backupRoot, MANIFEST_FILE_NAME);
}

function buildDirItem(appRoot, backupRoot, item) {
  const sourceDir = join(appRoot, item.path);
  if (!existsSync(sourceDir)) {
    throw new Error(`备份源目录不存在: ${sourceDir}`);
  }
  const targetDir = join(backupRoot, item.path);
  copyTree(sourceDir, targetDir);
  const counts = countTree(targetDir);
  const keyFiles = item.keyFiles.length > 0 ? item.keyFiles : listAgentHostKeyFiles(appRoot);
  const files = keyFiles.map(relativePath => ({
    path: relativePath,
    sha256: sha256File(join(targetDir, relativePath)),
  }));
  return { path: item.path, type: 'dir', ...counts, files };
}

function buildFileItem(appRoot, backupRoot, item) {
  const sourcePath = join(appRoot, item.path);
  if (!existsSync(sourcePath)) {
    throw new Error(`备份源文件不存在: ${sourcePath}`);
  }
  const targetPath = join(backupRoot, item.path);
  mkdirSync(join(targetPath, '..'), { recursive: true });
  copyFileSync(sourcePath, targetPath);
  return {
    path: item.path,
    type: 'file',
    fileCount: 1,
    bytes: statSync(targetPath).size,
    sha256: sha256File(targetPath),
  };
}

function buildItems(paths, backupRoot) {
  const items = [];
  for (const item of DIR_ITEMS) {
    items.push(buildDirItem(paths.appRoot, backupRoot, item));
  }
  for (const item of FILE_ITEMS) {
    items.push(buildFileItem(paths.appRoot, backupRoot, item));
  }
  return items;
}

function writeManifest(backupRoot, manifest) {
  writeFileSync(getManifestPath(backupRoot), JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
}

function readManifest(backupRoot) {
  const manifestPath = getManifestPath(backupRoot);
  if (!existsSync(manifestPath)) return null;
  try {
    return JSON.parse(readFileSync(manifestPath, 'utf-8'));
  }
  catch {
    return null;
  }
}

function verifyDirItem(backupRoot, expected, item) {
  const targetDir = join(backupRoot, expected.path);
  if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
    return `目录缺失: ${expected.path}`;
  }
  const counts = countTree(targetDir);
  if (item.fileCount !== counts.fileCount || item.bytes !== counts.bytes) {
    return `目录统计不一致: ${expected.path}`;
  }
  if (!Array.isArray(item.files)) {
    return `目录哈希缺失: ${expected.path}`;
  }
  const recorded = new Map(item.files.map(file => [file.path, file.sha256]));
  for (const relativePath of expected.keyFiles.length > 0 ? expected.keyFiles : listAgentHostKeyFiles(backupRoot)) {
    const recordedHash = recorded.get(relativePath);
    if (!recordedHash) {
      return `关键文件未记录哈希: ${expected.path}/${relativePath}`;
    }
    const targetPath = join(targetDir, relativePath);
    if (!existsSync(targetPath) || sha256File(targetPath) !== recordedHash) {
      return `关键文件哈希不一致: ${expected.path}/${relativePath}`;
    }
  }
  return null;
}

function verifyFileItem(backupRoot, expected, item) {
  const targetPath = join(backupRoot, expected.path);
  if (!existsSync(targetPath) || !statSync(targetPath).isFile()) {
    return `文件缺失: ${expected.path}`;
  }
  if (item.bytes !== statSync(targetPath).size || sha256File(targetPath) !== item.sha256) {
    return `文件哈希不一致: ${expected.path}`;
  }
  return null;
}

/**
 * @returns {{ state: 'absent'|'creating'|'ready'|'invalid', root: string, manifest?: object, reason?: string }}
 */
export function inspectBackup(paths) {
  const root = getBackupRoot(paths);
  if (!existsSync(root)) {
    return { state: 'absent', root };
  }
  const manifest = readManifest(root);
  if (!manifest) {
    return { state: 'invalid', root, reason: 'manifest.json 缺失或无法解析' };
  }
  if (manifest.phase === 'creating') {
    return { state: 'creating', root, manifest };
  }
  if (manifest.phase !== 'complete') {
    return { state: 'invalid', root, manifest, reason: `manifest.phase 非法: ${manifest.phase}` };
  }
  if (manifest.schemaVersion !== SCHEMA_VERSION) {
    return { state: 'invalid', root, manifest, reason: `manifest.schemaVersion 不支持: ${manifest.schemaVersion}` };
  }
  if (manifest.cursorVersion !== paths.cursorVersion || manifest.cursorCommit !== readCursorCommit(paths)) {
    return { state: 'invalid', root, manifest, reason: 'manifest 的版本或 commit 与当前 Cursor 不一致' };
  }
  if (!Array.isArray(manifest.items)) {
    return { state: 'invalid', root, manifest, reason: 'manifest.items 缺失' };
  }
  const itemsByPath = new Map(manifest.items.map(item => [item.path, item]));
  for (const expected of [...DIR_ITEMS, ...FILE_ITEMS]) {
    const item = itemsByPath.get(expected.path);
    if (!item) {
      return { state: 'invalid', root, manifest, reason: `manifest 缺少备份项: ${expected.path}` };
    }
    const isFileItem = FILE_ITEMS.some(fileItem => fileItem.path === expected.path);
    const reason = isFileItem
      ? verifyFileItem(root, expected, item)
      : verifyDirItem(root, expected, item);
    if (reason) {
      return { state: 'invalid', root, manifest, reason };
    }
  }
  return { state: 'ready', root, manifest };
}

export function createBackup(paths, log) {
  const root = getBackupRoot(paths);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  const baseManifest = {
    schemaVersion: SCHEMA_VERSION,
    cursorVersion: paths.cursorVersion,
    cursorCommit: readCursorCommit(paths),
    installerVersion: process.env.CURSOR_PLUS_VERSION || 'dev',
    appRoot: paths.appRoot,
    createdAt: new Date().toISOString(),
    phase: 'creating',
    items: [],
  };
  writeManifest(root, baseManifest);
  log?.(`  创建程序文件快照: ${root}`);
  const items = buildItems(paths, root);
  const manifest = { ...baseManifest, phase: 'complete', items };
  writeManifest(root, manifest);
  log?.(`  快照完成: ${items.length} 个备份项`);
  return { root, manifest };
}

export function restoreBackup(paths, backup, log) {
  if (backup.state !== 'ready') {
    throw new Error(`备份不可用: ${backup.reason || backup.state}`);
  }
  log?.(`  从快照还原: ${backup.root}`);
  for (const item of DIR_ITEMS) {
    const sourceDir = join(backup.root, item.path);
    const targetDir = join(paths.appRoot, item.path);
    rmSync(targetDir, { recursive: true, force: true });
    copyTree(sourceDir, targetDir);
  }
  for (const item of FILE_ITEMS) {
    copyFileSync(join(backup.root, item.path), join(paths.appRoot, item.path));
  }
  log?.('  程序文件已还原');
}

export function removeBackup(backup) {
  if (backup?.root) {
    rmSync(backup.root, { recursive: true, force: true });
  }
}

/** 构造指向快照内部文件的 paths，供 check / dry-run 只读使用。 */
export function backupSourcePaths(paths, backupRoot) {
  return {
    ...paths,
    appRoot: backupRoot,
    workbenchJs: join(backupRoot, 'out/vs/workbench/workbench.desktop.main.js'),
    glassJs: join(backupRoot, 'out/vs/workbench/workbench.glass.main.js'),
    mainJs: join(backupRoot, 'out/main.js'),
    alwaysLocalMain: join(backupRoot, 'extensions/cursor-always-local/dist/main.js'),
    extensionHostJs: join(backupRoot, 'out/vs/workbench/api/node/extensionHostProcess.js'),
    agentHostMain: join(backupRoot, 'extensions/cursor-agent-host/dist/main.js'),
    agentHostDist: join(backupRoot, 'extensions/cursor-agent-host/dist'),
    agentHostPackageJson: join(backupRoot, 'extensions/cursor-agent-host/package.json'),
    productJson: join(backupRoot, 'product.json'),
  };
}
