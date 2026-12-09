/**
 * cursor-plus status — check install state
 */
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { findCursorPathsDetailed, formatDiagnostic } from './detect.js';
import { isExtensionInstalled } from './extension-embed.js';
import { hasBackup } from './backup.js';
import { CURSOR_PLUS_DIR } from './routes.js';
import { PROVIDERS_FILE_NAME, ROUTES_FILE_NAME } from './defaults.js';
import { inspectAlwaysLocalPatch } from './patch-always-local.js';
import { getAgentHostBackupTargets, inspectAgentHostPatch } from './patch-agent-host.js';
import { isInjectCurrent, isInjectPatched } from './patch-inject.js';

const ok = s => `\x1b[32m✓ ${s}\x1b[0m`;
const fail = s => `\x1b[31m✗ ${s}\x1b[0m`;
const na = s => `\x1b[2m- ${s}\x1b[0m`;

export async function status() {
  const { paths, diagnostic } = findCursorPathsDetailed();
  if (!paths) {
    console.log(fail('Cursor installation not found'));
    console.log('');
    console.log(formatDiagnostic(diagnostic));
    return;
  }

  console.log(`Cursor: ${paths.appRoot}\n`);

  // Extension
  const extInstalled = isExtensionInstalled(paths);
  console.log(extInstalled ? ok('Extension installed') : fail('Extension not installed'));

  // Inject (desktop)
  if (existsSync(paths.workbenchJs)) {
    const wb = readFileSync(paths.workbenchJs, 'utf-8');
    const injected = isInjectPatched(wb);
    // 已注入但修订号过旧 = 旧版 cursor-plus 安装的 hook, 缺少新行为 (如 glass renderer 层路由), 需 update
    console.log(!injected ? fail('Renderer hook not injected (desktop)')
      : isInjectCurrent(wb) ? ok('Renderer hook injected (desktop)')
        : fail('Renderer hook outdated (desktop) — run "cursor-plus update"'));
  } else {
    console.log(fail('workbench.desktop.main.js not found'));
  }

  // Inject (glass / Agent Window)
  if (existsSync(paths.glassJs)) {
    const gl = readFileSync(paths.glassJs, 'utf-8');
    const injected = isInjectPatched(gl);
    // 已注入但修订号过旧 = 旧版 cursor-plus 安装的 hook, 缺少新行为 (如 glass renderer 层路由), 需 update
    console.log(!injected ? fail('Renderer hook not injected (glass)')
      : isInjectCurrent(gl) ? ok('Renderer hook injected (glass)')
        : fail('Renderer hook outdated (glass) — run "cursor-plus update"'));
  } else {
    console.log(fail('workbench.glass.main.js not found'));
  }

  // Legacy Agent transport (cursor-always-local)
  const alwaysLocal = inspectAlwaysLocalPatch(paths);
  if (alwaysLocal.present) {
    console.log(alwaysLocal.router ? ok('Legacy Agent HTTP/1.1 router active') : fail('Legacy Agent HTTP/1.1 router missing'));
    console.log(alwaysLocal.wait ? ok('Legacy Agent server wait active') : fail('Legacy Agent server wait missing'));
    if (alwaysLocal.websocketRequired) {
      console.log(alwaysLocal.websocketDisabled
        ? ok('Legacy Agent WebSocket bypass disabled')
        : fail('Legacy Agent WebSocket bypass is active'));
    }
  }
  else {
    console.log(na('cursor-always-local not found'));
  }

  // Independent Agent Host transport
  const agentHost = inspectAgentHostPatch(paths);
  if (!agentHost.present) {
    console.log(fail('cursor-agent-host not found'));
  }
  else {
    console.log(agentHost.router ? ok('Agent Host HTTP/1.1 router active') : fail('Agent Host HTTP/1.1 router missing'));
    console.log(agentHost.wait ? ok('Agent Host server wait active') : fail('Agent Host server wait missing'));
    console.log(agentHost.turnRoute
      ? ok('Agent Host turn route guarded (BYOK → connect, OFF unchanged)')
      : fail('Agent Host turn route unguarded (BYOK turns may reach managed-local)'));
    console.log(agentHost.networkTargets.length > 0
      ? ok(`Agent Host network target verified (${agentHost.networkTargets.map(file => file.split(/[\\/]/).pop()).join(', ')})`)
      : fail('Agent Host network target not found'));
    if (agentHost.websocketTargets.length > 0) {
      console.log(agentHost.websocketDisabled
        ? ok('Agent Host WebSocket bypass disabled')
        : fail('Agent Host WebSocket bypass is active'));
    }
    else {
      console.log(na('Agent Host WebSocket transport not present'));
    }
  }

  // Sig bypass
  if (existsSync(paths.extensionHostJs)) {
    const eh = readFileSync(paths.extensionHostJs, 'utf-8');
    const bypassed = eh.includes('if(!1)') && !/if\(!\w\.valid\)/.test(eh);
    console.log(bypassed ? ok('Signature bypass active') : fail('Signature bypass not active'));
  } else {
    console.log(na('extensionHostProcess.js not found'));
  }

  // ~/.cursor-plus 资源
  console.log('');
  const routesPath = join(CURSOR_PLUS_DIR, ROUTES_FILE_NAME);
  const providersPath = join(CURSOR_PLUS_DIR, PROVIDERS_FILE_NAME);
  console.log(existsSync(routesPath) ? ok(`routes.json: ${routesPath}`) : fail(`routes.json missing at ${routesPath}`));
  console.log(existsSync(providersPath) ? ok(`providers.json: ${providersPath}`) : fail(`providers.json missing at ${providersPath}`));

  // Backups
  console.log('');
  const backupFiles = [...new Set([
    paths.workbenchJs,
    paths.glassJs,
    paths.alwaysLocalMain,
    paths.extensionHostJs,
    paths.productJson,
    ...getAgentHostBackupTargets(paths),
  ])];
  const backupCount = backupFiles.filter(f => hasBackup(f)).length;
  console.log(`Backups: ${backupCount}/${backupFiles.length} files backed up`);
}
