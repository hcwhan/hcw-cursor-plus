/**
 * 将 vsix 解压安装到 Cursor.app/extensions/cursor-plus/
 *
 * 使用 fflate (纯 JS, WASM 级性能) 解压，比 adm-zip 快 10x+。
 */
import { unzipSync } from 'fflate';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
const __pkgRoot = join(__dirname, '..');

export function installExtension(paths, log) {
  log?.('[extension] Installing to Cursor.app/extensions/cursor-plus/...');

  const vsixDir = join(__pkgRoot, 'vsix');
  const vsixFiles = existsSync(vsixDir) ? readdirSync(vsixDir).filter(f => f.endsWith('.vsix')) : [];

  if (vsixFiles.length === 0) {
    throw new Error('No .vsix file found in vsix/ directory. Run "npm run build" first.');
  }

  const vsixPath = join(vsixDir, vsixFiles[0]);
  const targetDir = paths.cursorPlusDir;
  const tempDir = join(paths.extensionsDir, `.cursor-plus-tmp-${process.pid}`);
  rmSync(tempDir, { recursive: true, force: true });

  let count = 0;
  try {
    mkdirSync(tempDir, { recursive: true });
    const zipData = new Uint8Array(readFileSync(vsixPath));
    const files = unzipSync(zipData);
    const prefix = 'extension/';
    for (const [name, data] of Object.entries(files)) {
      if (!name.startsWith(prefix) || name.endsWith('/'))
        continue;
      const relPath = name.slice(prefix.length);
      const destPath = join(tempDir, relPath);
      mkdirSync(dirname(destPath), { recursive: true });
      writeFileSync(destPath, data);
      count++;
    }
  }
  catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }

  rmSync(targetDir, { recursive: true, force: true });
  try {
    renameSync(tempDir, targetDir);
  }
  catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }

  log?.(`  Installed: ${targetDir} (${count} files)`);
  log?.(`  From: ${vsixFiles[0]}`);
}

export function removeExtension(paths, log) {
  if (existsSync(paths.cursorPlusDir)) {
    rmSync(paths.cursorPlusDir, { recursive: true, force: true });
    log?.('[extension] Removed cursor-plus from extensions/');
  } else {
    log?.('[extension] Not installed');
  }
}

export function isExtensionInstalled(paths) {
  return existsSync(join(paths.cursorPlusDir, 'package.json'));
}

function copyDirSync(src, dest) {
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src)) {
    const srcPath = join(src, entry);
    const destPath = join(dest, entry);
    if (statSync(srcPath).isDirectory()) {
      copyDirSync(srcPath, destPath);
    } else {
      copyFileSync(srcPath, destPath);
    }
  }
}
