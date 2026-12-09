/**
 * cursor-plus CLI — BYOK Installer
 *
 * Usage:
 *   npx @hcwhan/cursor-plus install     # Install extension + apply patches
 *   npx @hcwhan/cursor-plus uninstall   # Remove extension + restore patches
 *   npx @hcwhan/cursor-plus status      # Check installation status
 */

import { install } from './install.js';
import { uninstall } from './uninstall.js';
import { status } from './status.js';
import { check } from './check.js';
import { findCursorPathsDetailed, formatDiagnostic, assertSupportedCursor } from './detect.js';
import { setLocalMode } from './patch-local-mode.js';

const command = process.argv[2];

const commands = {
  install,
  uninstall,
  status,
  check,
  'local-mode': async () => {
    const info = msg => console.log(`\x1b[34m[>]\x1b[0m ${msg}`);
    const { paths, diagnostic } = findCursorPathsDetailed();
    if (!paths) { console.log(formatDiagnostic(diagnostic)); process.exit(1); }
    assertSupportedCursor(paths);
    info(`Cursor: ${paths.appRoot}`);
    setLocalMode(paths, true, info);
  },
  'local-mode-off': async () => {
    const info = msg => console.log(`\x1b[34m[>]\x1b[0m ${msg}`);
    const { paths, diagnostic } = findCursorPathsDetailed();
    if (!paths) { console.log(formatDiagnostic(diagnostic)); process.exit(1); }
    assertSupportedCursor(paths);
    info(`Cursor: ${paths.appRoot}`);
    setLocalMode(paths, false, info);
  },
  help: async () => {
    console.log(`
cursor-plus — BYOK Installer

Commands:
  install          Install cursor-plus extension and apply patches
  uninstall        Remove extension and restore all patches
  local-mode       Standalone tool: enable Cursor's built-in Local Agent mode
  local-mode-off   Standalone tool: disable Local Agent mode
  status           Check current installation status
  check            Dry-run: verify AST patch targets are matchable
  help             Show this help message
`);
  },
};

const fn = commands[command];
if (!fn) {
  console.error(`Unknown command: ${command || '(none)'}`);
  commands.help();
  process.exit(1);
}

fn().catch(err => {
  console.error(`\n\x1b[31m[ERROR]\x1b[0m ${err.message}`);
  process.exit(1);
});
