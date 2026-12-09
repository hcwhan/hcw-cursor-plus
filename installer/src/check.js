/**
 * cursor-plus check — dry-run verify all AST patch targets are matchable
 */
import { existsSync, readFileSync } from 'fs';
import { findCursorPathsDetailed, formatDiagnostic } from './detect.js';
import { checkAlwaysLocalPatch } from './patch-always-local.js';
import { checkAgentHostPatch } from './patch-agent-host.js';
import {
  inspectGlassExtensionAllowlist,
  inspectHookPayload,
  inspectKatexMathSvgSanitizer,
  inspectMaxModeToggle,
  isInjectCurrent,
  isInjectPatched,
} from './patch-inject.js';
import { isAgentHostTopologyGuarded, locateTopologyRhs } from './agent-host-topology.js';

const ok = s => `\x1b[32m✓ ${s}\x1b[0m`;
const fail = s => `\x1b[31m✗ ${s}\x1b[0m`;
const info = s => `\x1b[34m[>]\x1b[0m ${s}`;

export async function check() {
  const { paths, diagnostic } = findCursorPathsDetailed();
  if (!paths) {
    console.log(fail('Cursor installation not found'));
    console.log();
    console.log(formatDiagnostic(diagnostic));
    return;
  }

  console.log(info(`Cursor: ${paths.appRoot}`));
  console.log();

  let allOk = true;

  // 1. Renderer hook anchor (inject patch) — desktop + glass
  for (const [file, label] of [[paths.workbenchJs, 'desktop'], [paths.glassJs, 'glass']]) {
    if (!existsSync(file)) {
      console.log(fail(`${label} workbench not found: ${file}`));
      allOk = false;
      continue;
    }
    const wb = readFileSync(file, 'utf-8');
    // 远端窗口 agent host 拓扑守卫: 干跑定位判定点, 与 hook 注入同批写入
    if (isAgentHostTopologyGuarded(wb)) {
      console.log(ok(`Agent host topology (${label}): guarded`));
    }
    else {
      try {
        console.log(ok(`Agent host topology (${label}): matchable (RHS "${locateTopologyRhs(wb, label).rhs}")`));
      }
      catch (error) {
        console.log(fail(`Agent host topology (${label}): ${error.message}`));
        allOk = false;
      }
    }
    // 与 patch-inject.js 的 ANCHORS 保持一致: 只取文件名部分.
    if (isInjectCurrent(wb)) {
      console.log(ok(`Renderer hook (${label}): payload + active transport call site`));
    }
    else if (isInjectPatched(wb)) {
      console.log(fail(`Renderer hook (${label}) is outdated (installed by an older cursor-plus) — run "cursor-plus update"`));
      allOk = false;
      continue;
    }
    else if (wb.includes('__byokWrapTransport') || wb.includes('CURSOR-BYOK-HOOK-START')) {
      console.log(fail(`Renderer hook (${label}) is partial (payload/call-site mismatch)`));
      allOk = false;
      continue;
    }
    else {
      const anchors = [
        'callback-client.js',
        'promise-client.js',
      ];
      const found = anchors.find(a => wb.includes(a));
      if (found) {
        console.log(ok(`Inject anchor (${label}): "${found}"`));
      } else {
        console.log(fail(`Inject anchor (${label}) not found`));
        allOk = false;
      }
    }

    if (isInjectPatched(wb)) {
      const payload = inspectHookPayload(wb);
      if (payload.ok) {
        console.log(ok(`Renderer hook payload (${label}): parses`));
      }
      else {
        console.log(fail(`Renderer hook payload (${label}): ${payload.error}`));
        allOk = false;
      }
    }

    const hookInstalled = isInjectPatched(wb);
    const maxMode = inspectMaxModeToggle(wb);
    if (maxMode.ok && (!hookInstalled || maxMode.patched)) {
      console.log(ok(`MaxMode toggle (${label}): ${maxMode.patched ? 'patched' : 'matchable'}`));
    }
    else {
      console.log(fail(`MaxMode toggle (${label}): ${maxMode.ok ? 'not patched' : 'target not found'}`));
      allOk = false;
    }

    const katex = inspectKatexMathSvgSanitizer(wb);
    if (katex.ok && (!hookInstalled || katex.patched)) {
      console.log(ok(`KaTeX SVG allowlist (${label}): ${katex.patched ? 'patched' : 'matchable'}`));
    }
    else {
      console.log(fail(`KaTeX SVG allowlist (${label}): ${katex.ok ? 'not patched' : 'target not found'}`));
      allOk = false;
    }

    const glassAllowlist = inspectGlassExtensionAllowlist(wb);
    if (glassAllowlist.ok && (!hookInstalled || glassAllowlist.patched)) {
      console.log(ok(`Glass extension allowlist (${label}): ${glassAllowlist.patched ? 'patched' : 'matchable'}`));
    }
    else {
      console.log(fail(`Glass extension allowlist (${label}): ${glassAllowlist.ok ? 'not patched' : 'target not found'}`));
      allOk = false;
    }
  }

  // 2. Signature bypass pattern
  if (existsSync(paths.extensionHostJs)) {
    const eh = readFileSync(paths.extensionHostJs, 'utf-8');
    const hasSigPattern = /if\(!\w\.valid\)/.test(eh);
    const alreadyBypassed = eh.includes('if(!1)') && !hasSigPattern;
    if (hasSigPattern || alreadyBypassed) {
      console.log(ok(`Sig bypass: ${alreadyBypassed ? 'already applied' : 'pattern found'}`));
    } else {
      console.log(fail('Sig bypass pattern not found'));
      allOk = false;
    }
  }
  else {
    console.log(fail('extensionHostProcess.js not found'));
    allOk = false;
  }

  // 3. Legacy Agent process: executable HTTP/1.1 router + wait
  const alwaysLocalOk = checkAlwaysLocalPatch(paths, s => console.log(info(s)));
  if (!alwaysLocalOk) allOk = false;

  // 4. Independent Agent Host process: semantic network target + no WebSocket
  console.log(info('[check] Verifying cursor-agent-host transport coverage...'));
  const agentHostOk = checkAgentHostPatch(paths, s => console.log(info(s)));
  if (!agentHostOk) allOk = false;

  // 5. cursor-always-local main.js
  if (existsSync(paths.alwaysLocalMain)) {
    console.log(ok('cursor-always-local main.js found'));
  } else {
    console.log(fail('cursor-always-local main.js not found'));
    allOk = false;
  }

  console.log();
  if (allOk) {
    console.log(ok('All patch targets matchable'));
  } else {
    console.log(fail('Some targets not matchable — install may fail'));
  }
}
