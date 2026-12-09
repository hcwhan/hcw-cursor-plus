/**
 * Cursor Agent Host patch.
 *
 * Agent Host runs in a dedicated Extension Host role, so the legacy
 * cursor-always-local process router cannot affect its independent transport.
 * This patch installs the shared HTTP/1.1 router in dist/main.js, waits for the
 * local server, and disables the Agent WebSocket selector. Cursor's existing
 * `cursor.general.disableHttp2` policy remains untouched.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { basename, dirname, join } from 'path';
import * as acorn from 'acorn';
import { updateChecksums } from './checksum.js';
import { hasActivateWait, injectActivateWait } from './patch-always-local.js';
import { buildNodeHttp11RouterPayload, isNodeHttp11RouterPatched } from './node-http11-router.js';
import { assertTurnRouteShape, guardTurnRoute, mayContainTurnRoute } from './agent-turn-route-guard.js';
import {
  disableAgentWebSocket,
  hasAgentWebSocketStack,
} from './agent-websocket-guard.js';

export { disableAgentWebSocket, hasAgentWebSocketStack };
export const AGENT_HOST_ROUTER_MARKER = '__byokAgentHostUrlRewrite';

const ENTRY_FINGERPRINTS = [
  'cursorAgentHostEnabled',
  'registerAgentHostProvider',
  'Activating agent host extension',
];
const NETWORK_FINGERPRINTS = [
  'agent.v1.AgentService',
  'RunSSE',
  'BidiAppend',
  'AiConnectTransportHandler',
  'HTTP/1.1 transport created with network settings',
];

function parseBundle(source, label) {
  try {
    return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
  }
  catch (error) {
    throw new Error(`${label} JavaScript parse failed: ${error.message}`);
  }
}

function agentHostDist(paths) {
  return paths.agentHostDist || dirname(paths.agentHostMain);
}

export function hasAgentHost(paths) {
  return Boolean(paths.agentHostMain && existsSync(paths.agentHostMain));
}

function hasValidPackage(paths) {
  const packagePath = paths.agentHostPackageJson || join(dirname(agentHostDist(paths)), 'package.json');
  if (!existsSync(packagePath)) return false;
  try {
    const pkg = JSON.parse(readFileSync(packagePath, 'utf-8'));
    return pkg.name === 'cursor-agent-host' && pkg.publisher === 'anysphere' && pkg.main === './dist/main.js';
  }
  catch {
    return false;
  }
}

export function isAgentHostEntry(source) {
  return ENTRY_FINGERPRINTS.every(fingerprint => source.includes(fingerprint));
}

export function isAgentHostNetworkSource(source) {
  return NETWORK_FINGERPRINTS.every(fingerprint => source.includes(fingerprint));
}

function listDistJavaScript(paths) {
  const dist = agentHostDist(paths);
  if (!existsSync(dist)) return [];
  return readdirSync(dist, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.js') && !entry.name.endsWith('.unminify.js'))
    .map(entry => join(dist, entry.name));
}

export function findAgentHostNetworkTargets(paths) {
  const targets = [];
  for (const file of listDistJavaScript(paths)) {
    const source = readFileSync(file, 'utf-8');
    if (isAgentHostNetworkSource(source)) targets.push(file);
  }
  return targets;
}

function buildAgentHostRouter() {
  return buildNodeHttp11RouterPayload({
    guardMarker: AGENT_HOST_ROUTER_MARKER,
    processLabel: 'agent-host',
  });
}

export function transformAgentHost(paths, log) {
  if (!hasValidPackage(paths)) throw new Error('cursor-agent-host package fingerprint mismatch');

  const originalEntry = readFileSync(paths.agentHostMain, 'utf-8');
  if (!isAgentHostEntry(originalEntry)) throw new Error('cursor-agent-host entry fingerprint mismatch');

  const networkTargets = findAgentHostNetworkTargets(paths);
  if (networkTargets.length === 0) throw new Error('Agent Host network transport chunk not found by content fingerprint');

  const originalByFile = new Map();
  for (const file of new Set([paths.agentHostMain, ...networkTargets])) {
    originalByFile.set(file, readFileSync(file, 'utf-8'));
  }
  const patchedByFile = new Map(originalByFile);

  let entry = buildAgentHostRouter() + patchedByFile.get(paths.agentHostMain);
  log?.('  Agent Host HTTP/1.1 whitelist router injected');

  const waited = injectActivateWait(entry, 'agent-host', log);
  if (!waited.ok) throw new Error('cursor-agent-host activate function not found');
  entry = waited.source;
  if (!isNodeHttp11RouterPatched(entry, AGENT_HOST_ROUTER_MARKER)) {
    throw new Error('Agent Host HTTP/1.1 router verification failed');
  }
  if (!hasActivateWait(entry)) {
    throw new Error('Agent Host activate wait verification failed');
  }
  patchedByFile.set(paths.agentHostMain, entry);

  let websocketTargets = 0;
  for (const file of networkTargets) {
    const source = patchedByFile.get(file);
    if (!hasAgentWebSocketStack(source)) continue;
    websocketTargets++;
    const disabled = disableAgentWebSocket(source, basename(file));
    patchedByFile.set(file, disabled.source);
    log?.(`  Agent WebSocket disabled in content-matched chunk: ${basename(file)}`);
  }
  if (websocketTargets === 0) {
    throw new Error('Agent Host WebSocket selector not found');
  }

  // Turn 路由守卫: BYOK 接管 RunSSE 时把 managed-local eligible 改走 connect。
  // 守卫按内容扫描全部 dist 文件。
  const distFiles = listDistJavaScript(paths).map(file => ({ file, source: patchedByFile.get(file) ?? readFileSync(file, 'utf-8') }));
  assertTurnRouteShape(distFiles);
  let turnRouteTargets = 0;
  for (const { file, source } of distFiles) {
    if (!mayContainTurnRoute(source)) continue;
    if (!originalByFile.has(file)) originalByFile.set(file, readFileSync(file, 'utf-8'));
    const guarded = guardTurnRoute(source, basename(file));
    if (guarded.changed) turnRouteTargets++;
    if (guarded.changed) {
      patchedByFile.set(file, guarded.source);
      log?.(`  Agent Host turn route guarded (BYOK → connect): ${basename(file)}`);
    }
  }

  for (const [file, source] of patchedByFile) {
    if (source !== originalByFile.get(file)) parseBundle(source, basename(file));
  }

  return { originalByFile, patchedByFile, networkTargets, websocketTargets, turnRouteTargets };
}

export function patchAgentHost(paths, log) {
  if (!hasAgentHost(paths)) {
    throw new Error('cursor-agent-host not found');
  }

  log?.('[agent-host] Patching independent Agent Host transport...');
  const prepared = transformAgentHost(paths, log);
  const modified = [];

  for (const [file, source] of prepared.patchedByFile) {
    if (source === prepared.originalByFile.get(file)) continue;
    writeFileSync(file, source);
    modified.push(file);
  }

  updateChecksums(paths, modified, log);
  log?.(`[agent-host] Done (${modified.length} file(s), ${prepared.networkTargets.length} network chunk(s), ${prepared.websocketTargets} WebSocket chunk(s))`);
  return true;
}
