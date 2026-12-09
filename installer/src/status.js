/**
 * cursor-plus status — 只报告事实，不做补丁幂等判断。
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { findCursorPathsDetailed, formatDiagnostic, SUPPORTED_CURSOR_VERSION } from './detect.js';
import { isExtensionInstalled } from './extension-embed.js';
import { inspectBackup, readCursorCommit } from './folder-backup.js';
import { hasInjectMarker } from './patch-inject.js';
import { hasRouterMarker } from './node-http11-router.js';
import { CURSOR_PLUS_DIR } from './routes.js';
import {
  CONFIG_FILE_NAME,
  MODELS_CATALOG_FILE_NAME,
  PROVIDERS_FILE_NAME,
  ROUTES_FILE_NAME,
  WEB_TOOLS_FILE_NAME,
} from './defaults.js';
import { readLocalModeConfig } from './patch-local-mode.js';

const ok = s => `\x1b[32m✓ ${s}\x1b[0m`;
const fail = s => `\x1b[31m✗ ${s}\x1b[0m`;
const na = s => `\x1b[2m- ${s}\x1b[0m`;

function reportMarker(label, source, checker) {
  if (!source) {
    console.log(na(`${label}: not found`));
    return false;
  }
  const present = checker(source);
  console.log(present
    ? ok(`${label}: patch marker present`)
    : fail(`${label}: patch marker missing`));
  return present;
}

export async function status() {
  const { paths, diagnostic } = findCursorPathsDetailed();
  if (!paths) {
    console.log(fail('Cursor installation not found'));
    console.log('');
    console.log(formatDiagnostic(diagnostic));
    process.exitCode = 1;
    return;
  }

  let healthy = true;
  console.log(`Cursor: ${paths.appRoot}`);
  console.log(`Config: ${CURSOR_PLUS_DIR}\n`);

  const versionOk = paths.cursorVersion === SUPPORTED_CURSOR_VERSION;
  console.log(versionOk
    ? ok(`Cursor version: ${paths.cursorVersion} (supported)`)
    : fail(`Cursor version: ${paths.cursorVersion} (supported: ${SUPPORTED_CURSOR_VERSION})`));
  healthy = healthy && versionOk;

  try {
    console.log(ok(`Cursor commit: ${readCursorCommit(paths)}`));
  }
  catch (error) {
    console.log(fail(`Cursor commit: ${error.message}`));
    healthy = false;
  }

  try {
    const backup = inspectBackup(paths);
    const backupLine = `Backup: ${backup.root} (${backup.state}${backup.reason ? `: ${backup.reason}` : ''})`;
    const backupOk = backup.state === 'ready';
    console.log(backupOk ? ok(backupLine) : fail(backupLine));
    healthy = healthy && backupOk;
  }
  catch (error) {
    console.log(fail(`Backup: ${error.message}`));
    healthy = false;
  }

  const extensionOk = isExtensionInstalled(paths);
  console.log(extensionOk ? ok('Extension installed') : fail('Extension not installed'));
  healthy = healthy && extensionOk;

  const sources = {};
  for (const [key, filePath] of Object.entries({
    desktop: paths.workbenchJs,
    glass: paths.glassJs,
    alwaysLocal: paths.alwaysLocalMain,
    agentHost: paths.agentHostMain,
    main: paths.mainJs,
  })) {
    sources[key] = existsSync(filePath) ? readFileSync(filePath, 'utf-8') : null;
  }
  healthy = reportMarker('Renderer hook (desktop)', sources.desktop, hasInjectMarker) && healthy;
  healthy = reportMarker('Renderer hook (glass)', sources.glass, hasInjectMarker) && healthy;
  healthy = reportMarker('Always-local router', sources.alwaysLocal, hasRouterMarker) && healthy;
  healthy = reportMarker('Agent Host router', sources.agentHost, hasRouterMarker) && healthy;
  if (sources.main) {
    const flagOk = sources.main.includes('localMode:!1') || sources.main.includes('localMode:!0');
    console.log(flagOk
      ? ok('local-mode flag: present')
      : fail('local-mode flag: missing'));
    healthy = healthy && flagOk;
  }
  else {
    console.log(na('local-mode flag: out/main.js not found'));
    healthy = false;
  }

  console.log('');
  const configFiles = [
    ROUTES_FILE_NAME,
    PROVIDERS_FILE_NAME,
    WEB_TOOLS_FILE_NAME,
    MODELS_CATALOG_FILE_NAME,
    CONFIG_FILE_NAME,
  ];
  for (const fileName of configFiles) {
    const filePath = join(CURSOR_PLUS_DIR, fileName);
    const fileOk = existsSync(filePath);
    console.log(fileOk ? ok(`${fileName}: ${filePath}`) : fail(`${fileName} missing at ${filePath}`));
    healthy = healthy && fileOk;
  }
  try {
    const config = readLocalModeConfig();
    console.log(ok(`config.localMode: ${config.localMode}`));
  }
  catch (error) {
    console.log(fail(`config.localMode: ${error.message}`));
    healthy = false;
  }

  console.log('');
  console.log(healthy ? ok('Status: healthy') : fail('Status: unhealthy'));
  if (!healthy) process.exitCode = 1;
}
