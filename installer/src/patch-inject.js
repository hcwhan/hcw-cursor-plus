/**
 * Renderer Hook Injection — AST-based
 *
 * 从 patcher/src/inject.js 移植，与原版逻辑完全一致。
 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import * as acorn from 'acorn';
import { guardAgentHostTopology } from './agent-host-topology.js';
import { updateChecksums } from './checksum.js';
import { loadRoutes } from './routes.js';
import { BASE_REDIRECT } from './defaults.js';

const HOOK_MARKER = '__byokWrapTransport';
const HOOK_SOURCE_MARKER = 'CURSOR-BYOK-HOOK-START';
const HOOK_CALL_SITE = `typeof globalThis.${HOOK_MARKER}==="function"?globalThis.${HOOK_MARKER}(`;

/** 只读判断：是否带 renderer hook 标记（不判断修订号、不参与 install 跳过）。 */
export function hasInjectMarker(code) {
  return code.slice(0, 120000).includes(`/* ${HOOK_SOURCE_MARKER} */`)
    && code.includes(HOOK_CALL_SITE);
}

// ConnectRPC 客户端模块的 esbuild 注册键。锚点只取文件名部分,
// 既能命中纯文件名注册键,也能命中完整路径的后缀。
const ANCHORS = [
  'callback-client.js',
  'promise-client.js',
];
const SCAN_WINDOW = 2000;

// ---- string scanning (与原版一致) ----

function skipString(source, i) {
  const quote = source[i];
  i++;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === quote) return i + 1;
    if (quote === '`' && ch === '$' && source[i + 1] === '{') {
      i += 2;
      let depth = 1;
      while (i < source.length && depth > 0) {
        const c = source[i];
        if (c === '{') depth++;
        else if (c === '}') depth--;
        else if (c === '"' || c === "'" || c === '`') { i = skipString(source, i); continue; }
        i++;
      }
      continue;
    }
    i++;
  }
  return i;
}

function extractFunction(source, startOffset) {
  let i = startOffset;
  const len = source.length;
  while (i < len && source[i] !== '(') i++;
  if (i >= len) return null;
  let parenDepth = 0;
  while (i < len) {
    const ch = source[i];
    if (ch === '(') parenDepth++;
    else if (ch === ')') { parenDepth--; if (parenDepth === 0) { i++; break; } }
    else if (ch === '"' || ch === "'" || ch === '`') { i = skipString(source, i); continue; }
    i++;
  }
  while (i < len && source[i] !== '{') i++;
  if (i >= len) return null;
  let braceDepth = 0;
  while (i < len) {
    const ch = source[i];
    if (ch === '{') braceDepth++;
    else if (ch === '}') { braceDepth--; if (braceDepth === 0) return { start: startOffset, end: i + 1 }; }
    else if (ch === '"' || ch === "'" || ch === '`') { i = skipString(source, i); continue; }
    else if (ch === '/' && i + 1 < len) {
      if (source[i + 1] === '/') { while (i < len && source[i] !== '\n') i++; continue; }
      if (source[i + 1] === '*') { i += 2; while (i + 1 < len && !(source[i] === '*' && source[i + 1] === '/')) i++; i += 2; continue; }
    }
    i++;
  }
  return null;
}

function findFunctionStarts(source, from, windowSize) {
  const results = [];
  const end = Math.min(from + windowSize, source.length);
  let i = from;
  while (i < end) {
    const idx = source.indexOf('function ', i);
    if (idx === -1 || idx >= end) break;
    if (idx > 0 && /[\w$]/.test(source[idx - 1])) { i = idx + 9; continue; }
    results.push(idx);
    i = idx + 9;
  }
  return results;
}

function countOccurrences(source, needle) {
  let count = 0;
  let index = 0;
  while ((index = source.indexOf(needle, index)) !== -1) {
    count++;
    index += needle.length;
  }
  return count;
}

// ---- hook payload ----
//
// 注入到 workbench renderer 的 IIFE,职责:
//   1. wrap ConnectRPC transport (__byokWrapTransport) — 观察 + 发往 collector
//   2. REST 端点重定向到本地 BYOK server
//   3. __byokRefreshModels —— 主动触发模型列表刷新 (借用 captureAiServiceRef
//      在 workbench.js 里泄漏到 globalThis 的 aiService 引用)
//   4. setInterval 轮询本地 server /byok/refresh-signal,counter 变化时调
//      __byokRefreshModels(),实现 toggle BYOK Mode 后自动刷新模型选择器
//   5. (glass 窗口) renderer 层 ConnectRPC 路由 —— 命中 SSE rpc-routes 规则的 unary / server-streaming
//      RPC 直接以 Connect 协议 (binary) 发往本地 BYOK server, 不经 Cursor transport。
//      原因: Agent Window 实测整窗 ConnectRPC 未经扩展宿主 HTTP/1.1 路由 (Issue #34 / PR #38),
//      transport 包装层是所有 provider 实现都必经之处; IDE 窗口仍走原链路 (已验证可用), 不改动。
//      仅网络不可达时回落 Cursor transport; 服务端业务错误照常抛出。
//   6. glass 侧边栏 BYOK 按钮: 按当前显示状态发送目标值 (POST /byok/mode, 幂等),
//      旧版 server 返回 404 时回落 /byok/toggle —— 一次点击被重复处理时不再「关了又开」。
//   7. __byokAgentHostTopology —— 远端窗口 (Remote-SSH / WSL / Dev Container) 且 BYOK 开时,
//      把 Cursor 的 agent host 拓扑决定改为 legacy: 远端的 cursor-agent-host 够不到本机 BYOK server
//      (PR #33)。拓扑在窗口启动时只决定一次, 早于扩展激活与 SSE 连接, 因此 BYOK 状态取自
//      localStorage 里上次 rpc-routes 推送记下的值, 缺失时用安装时 routes.json 的状态。
//      本地窗口与 BYOK 关闭时返回 Cursor 原值, 不改变官方拓扑。

/**
 * @param {string} label  注入目标: 'desktop' | 'glass' (glass 启用 renderer 层 RPC 路由)
 */
export function buildHookPayload(label) {
  const routes = loadRoutes();
  const BYOK_HOST = routes.server.host;
  const BYOK_PORT = routes.server.port;
  const COLLECTOR_HOST = routes.collector.host;
  const COLLECTOR_PORT = routes.collector.port;
  // REST redirect 初始列表仅含 BASE_REDIRECT (stripe profile stub),
  // 保证 Cursor 启动时 /auth/poll 等登录关键端点不被拦截。
  // 完整 BYOK 列表由 server 就绪后通过 SSE event:routes 推送。
  const restRedirects = BASE_REDIRECT.filter(r => r.startsWith('REST:')).map(r => r.slice(5));
  const restListJson = JSON.stringify(restRedirects);
  // 安装时的 BYOK 状态 (含 ConnectRPC 规则即为开): 仅作 localStorage 尚无记录时的拓扑决策兜底
  const installByokOn = routes.redirect.some(r => !r.startsWith('REST:'));

  // 主体: collector observation + transport wrap + REST 重定向
  // unary/stream 包装中, 在调原始 transport 之前向 headers 注入 x-client-wid,
  // 后续 server 端直接从请求头读取, 无需 clientKey 映射。
  const main = `(function(){if(globalThis.__byokReady)return;globalThis.__byokReady=true;var _q=globalThis.__byokQueue=[];var _collectorUrl="http://${COLLECTOR_HOST}:${COLLECTOR_PORT}";var _byokUrl="http://${BYOK_HOST}:${BYOK_PORT}";var _sending=false;var _down=false;var _restPaths=${restListJson};var _restSet=new Set(_restPaths);var _isGlassWindow=${label === 'glass' ? 'true' : 'false'};var _rpcRules=new Set();var _byokModeKey="__byokModeLastKnown";var _byokTopology=null;function __byokModeOn(){try{var v=localStorage.getItem(_byokModeKey);if(v==="1")return true;if(v==="0")return false}catch(x){}return ${installByokOn ? 'true' : 'false'}}globalThis.__byokAgentHostTopology=function(enabled){if(!enabled)return enabled;var ra="";try{var cfg=globalThis.vscode&&globalThis.vscode.context&&globalThis.vscode.context.configuration();ra=cfg&&cfg.remoteAuthority||""}catch(x){}if(!ra)return enabled;var on=__byokModeOn();_byokTopology={remote:ra,byokOn:on};console.log("[BYOK] remote window ("+ra+"), BYOK "+(on?"ON: agent host topology \\u2192 legacy (remote agent host cannot reach the local BYOK server)":"OFF: agent host topology unchanged"));return on?false:enabled};function __byokRpcRouted(svc,mtd){return _isGlassWindow&&_rpcRules.size>0&&(_rpcRules.has(svc)||_rpcRules.has(svc+"/"+mtd))}var __byokCodes={canceled:1,unknown:2,invalid_argument:3,deadline_exceeded:4,not_found:5,already_exists:6,permission_denied:7,resource_exhausted:8,failed_precondition:9,aborted:10,out_of_range:11,unimplemented:12,internal:13,unavailable:14,data_loss:15,unauthenticated:16};function __byokConnectError(code,msg){var c=typeof code==="number"?code:(__byokCodes[code]||2);var err=new Error("[BYOK local] "+(code||"unknown")+": "+(msg||""));err.name="ConnectError";err.code=c;err.rawMessage=msg||"";err.metadata=new Headers();err.details=[];return err}function __byokHttpCode(st){return st===400?3:st===401?16:st===403?7:st===404?12:st===408?4:(st===429||st===502||st===503||st===504)?14:2}function __byokToMsg(type,a){return a&&typeof a.toBinary==="function"?a:new type(a||{})}async function __byokLocalFetch(e,r,i,o,s,body,streaming){var h=new Headers(s instanceof Headers?s:(s||{}));h.delete("content-length");h.delete("content-encoding");h.set("content-type",streaming?"application/connect+proto":"application/proto");h.set("connect-protocol-version","1");if(o)h.set("connect-timeout-ms",String(o));var sig=i;if(o&&typeof AbortSignal!=="undefined"&&AbortSignal.timeout){var ts=AbortSignal.timeout(o);sig=i&&AbortSignal.any?AbortSignal.any([i,ts]):(i||ts)}try{return await fetch(_byokUrl+"/"+e.typeName+"/"+r.name,{method:"POST",headers:h,body:body,signal:sig})}catch(x){if(sig&&sig.aborted)throw x;var ne=new Error("BYOK local RPC unreachable: "+(x&&x.message||x));ne.__byokNetwork=true;throw ne}}async function __byokLocalError(resp){var txt="";try{txt=await resp.text()}catch(x){}var j=null;try{j=JSON.parse(txt)}catch(x){}return __byokConnectError(j&&j.code||__byokHttpCode(resp.status),j&&j.message||txt||resp.statusText)}function __byokTrailers(hdrs){var t=new Headers();hdrs.forEach(function(v,k){if(k.indexOf("trailer-")===0)t.set(k.slice(8),v)});return t}async function __byokLocalUnary(e,r,i,o,s,a){var resp=await __byokLocalFetch(e,r,i,o,s,__byokToMsg(r.I,a).toBinary(),false);if(!resp.ok)throw await __byokLocalError(resp);var buf=new Uint8Array(await resp.arrayBuffer());return{stream:false,service:e,method:r,header:resp.headers,message:r.O.fromBinary(buf),trailer:__byokTrailers(resp.headers)}}async function __byokLocalServerStream(e,r,i,o,s,a){var first=null;for await(var m of a){first=m;break}var bin=__byokToMsg(r.I,first).toBinary();var env=new Uint8Array(5+bin.length);new DataView(env.buffer).setUint32(1,bin.length);env.set(bin,5);var resp=await __byokLocalFetch(e,r,i,o,s,env,true);if(!resp.ok)throw await __byokLocalError(resp);var trailer=new Headers();async function* iter(){var reader=resp.body.getReader();var buf=new Uint8Array(0);for(;;){while(buf.length>=5){var len=new DataView(buf.buffer,buf.byteOffset,buf.byteLength).getUint32(1);if(buf.length<5+len)break;var flags=buf[0];var data=buf.slice(5,5+len);buf=buf.slice(5+len);if(flags&2){var end={};try{end=JSON.parse(new TextDecoder().decode(data)||"{}")}catch(x){}if(end.metadata)for(var k in end.metadata)(end.metadata[k]||[]).forEach(function(v){trailer.append(k,v)});if(end.error)throw __byokConnectError(end.error.code,end.error.message);return}yield r.O.fromBinary(data)}var rd=await reader.read();if(rd.done){if(buf.length)throw __byokConnectError("data_loss","truncated BYOK stream");return}var nb=new Uint8Array(buf.length+rd.value.length);nb.set(buf);nb.set(rd.value,buf.length);buf=nb}}return{stream:true,service:e,method:r,header:resp.headers,message:iter(),trailer:trailer}}function __byokLog(e){if(_down)return;e._t=Date.now();_q.push(e);if(!_sending)_flush()}function _flush(){if(_down||!_q.length){_sending=false;return}_sending=true;var batch=_q.splice(0,50);fetch(_collectorUrl+"/hook",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(batch)}).then(function(){}).catch(function(){_down=true;_q.length=0;console.warn("[BYOK] Collector not reachable at "+_collectorUrl+", logging disabled for this session")}).finally(function(){if(!_down)setTimeout(_flush,100);else _sending=false})}function __byokMsgToJson(e){if(!e)return null;try{if(typeof e.toJson==="function")return e.toJson()}catch(x){}try{if(typeof e.toJsonString==="function")return JSON.parse(e.toJsonString())}catch(x){}return e}function __byokHeadersToObj(e){if(!e)return{};try{if(e instanceof Headers)return Object.fromEntries(e)}catch(x){}return typeof e==="object"?e:{}}function __byokCloneBody(r){if(!r.body)return Promise.resolve(null);try{return r.clone().text()}catch(e){return Promise.resolve(null)}}function __byokInjectWid(hdrs){var wid=typeof window!=="undefined"&&window.vscodeWindowId;if(typeof wid!=="number")return hdrs;var widStr=String(wid);try{if(hdrs&&typeof hdrs.set==="function"){hdrs.set("x-client-wid",widStr);return hdrs}if(hdrs&&typeof hdrs==="object"&&!Array.isArray(hdrs)){hdrs["x-client-wid"]=widStr;return hdrs}if(Array.isArray(hdrs)){hdrs.push(["x-client-wid",widStr]);return hdrs}}catch(e){}var h=new Headers();h.set("x-client-wid",widStr);return h}globalThis.__byokWrapTransport=function(t,n){return{unary:async function(e,r,i,o,s,a,c){s=__byokInjectWid(s);var u=Math.random().toString(36).slice(2,10),l=Date.now();__byokLog({type:"unary_req",id:u,svc:e.typeName,mtd:r.name,hdr:__byokHeadersToObj(s),msg:__byokMsgToJson(a)});if(__byokRpcRouted(e.typeName,r.name)){try{var ld=await __byokLocalUnary(e,r,i,o,s,a);__byokLog({type:"unary_res",id:u,dur:Date.now()-l,svc:e.typeName,mtd:r.name,local:true,msg:__byokMsgToJson(ld.message)});return ld}catch(lx){if(!(lx&&lx.__byokNetwork)){__byokLog({type:"unary_err",id:u,dur:Date.now()-l,svc:e.typeName,mtd:r.name,local:true,err:lx&&lx.message||String(lx),code:lx&&lx.code});throw lx}console.warn("[BYOK] "+lx.message+" \u2014 falling back to Cursor transport")}}try{var d=await t.unary(e,r,i,o,s,a,c);__byokLog({type:"unary_res",id:u,dur:Date.now()-l,svc:e.typeName,mtd:r.name,msg:__byokMsgToJson(d.message)});return d}catch(d){__byokLog({type:"unary_err",id:u,dur:Date.now()-l,svc:e.typeName,mtd:r.name,err:d?.message||String(d),code:d?.code});throw d}},stream:async function(e,r,i,o,s,a,c){s=__byokInjectWid(s);var u=Math.random().toString(36).slice(2,10),l=Date.now();__byokLog({type:"stream_req",id:u,svc:e.typeName,mtd:r.name,hdr:__byokHeadersToObj(s)});if(r.kind===1&&__byokRpcRouted(e.typeName,r.name)){try{var ls=await __byokLocalServerStream(e,r,i,o,s,a);__byokLog({type:"stream_res",id:u,dur:Date.now()-l,svc:e.typeName,mtd:r.name,local:true});return ls}catch(lx){__byokLog({type:"stream_err",id:u,dur:Date.now()-l,svc:e.typeName,mtd:r.name,local:true,err:lx&&lx.message||String(lx),code:lx&&lx.code});if(lx&&lx.__byokNetwork)throw __byokConnectError("unavailable",lx.message);throw lx}}var f=(async function*(){var t=0;for await(var n of a){__byokLog({type:"stream_in",id:u,svc:e.typeName,mtd:r.name,idx:t++,msg:__byokMsgToJson(n)});yield n}})();try{var d=await t.stream(e,r,i,o,s,f,c),h=d.message;d.message=(async function*(){var t=0;for await(var n of h){__byokLog({type:"stream_out",id:u,svc:e.typeName,mtd:r.name,idx:t++,msg:__byokMsgToJson(n)});yield n}__byokLog({type:"stream_end",id:u,dur:Date.now()-l,svc:e.typeName,mtd:r.name,chunks:t})})();return d}catch(d){__byokLog({type:"stream_err",id:u,dur:Date.now()-l,svc:e.typeName,mtd:r.name,err:d?.message||String(d),code:d?.code});throw d}}}};if(_restPaths.length>0){var _origFetch=globalThis.fetch;globalThis.fetch=function(){var args=Array.prototype.slice.call(arguments);var urlArg=args[0];var u=typeof urlArg==="string"?urlArg:(urlArg instanceof Request?urlArg.url:"");var init=args[1]||{};for(var i=0;i<_restPaths.length;i++){if(u.indexOf(_restPaths[i])!==-1){var id=Math.random().toString(36).slice(2,10);var ts=Date.now();var reqMethod=init.method||(urlArg instanceof Request?urlArg.method:"GET")||"GET";var reqHeaders=__byokHeadersToObj(urlArg instanceof Request?urlArg.headers:init.headers);var reqBody=urlArg instanceof Request&&urlArg.body?urlArg.body:(init.body||null);var path=_restPaths[i];var newUrl=_byokUrl+(u.match(/^https?:\\/\\/[^/]*/)?u.replace(/^https?:\\/\\/[^/]*/,""):"/");__byokLog({type:"rest_redirect",id:id,path:path,originalUrl:u,redirectUrl:newUrl,method:reqMethod,reqHeaders:reqHeaders,reqBody:reqBody});var newInit=Object.assign({},init);newInit.headers=__byokInjectWid(newInit.headers);var newArgs=[newUrl,newInit];for(var j=2;j<args.length;j++)newArgs.push(args[j]);return _origFetch.apply(globalThis,newArgs).then(function(resp){var r=resp.clone();__byokLog({type:"rest_response",id:id,path:path,status:r.status,resHeaders:__byokHeadersToObj(r.headers)});__byokCloneBody(r).then(function(text){if(text){__byokLog({type:"rest_body",id:id,path:path,body:text})}}).catch(function(){});return resp}).catch(function(err){__byokLog({type:"rest_error",id:id,path:path,error:err?.message||String(err)});throw err})}}if(u.indexOf(_byokUrl)===0){var nInit=Object.assign({},init);nInit.headers=__byokInjectWid(nInit.headers);var nArgs=[urlArg,nInit];for(var k=2;k<args.length;k++)nArgs.push(args[k]);return _origFetch.apply(globalThis,nArgs)}return _origFetch.apply(globalThis,arguments)}}`;

  // 模型列表刷新机制
  // __byokAiSvc 由 captureAiServiceRef 在 workbench.js 字符串重写时泄漏到 globalThis,
  // 启动期 chat panel 挂载/登录监听首次执行 refreshDefaultModels 时即赋值。
  // 兜底: aiService 引用未捕获时尝试 DOM 点击 [title="Refresh model list"] 按钮。
  //
  // 通知通道: EventSource 订阅 /byok/events, server 在 bumpRefreshSignal 时推送 "event: refresh",
  // 替代了早期的 3s 轮询 /byok/refresh-signal 方案。EventSource 会自动重连。
  // Model Picker "Refresh Models" 按钮注入
  //
  // 监听 .ui-model-picker__menu 出现 → 在 "Add Models" 同级位置注入 "Refresh Models" 选项。
  // 使用 ui-model-picker__user-action-item 类复用原生样式。
  // 点击触发 __byokRefreshModels() 刷新模型列表。
  // Editor Window / Agent Window 均生效。
  // 在模型选择器搜索框右侧注入 Refresh 按钮。
  // 搜索框结构: div.ui-palette-input-wrapper[cmdk-input-wrapper] > icon + input
  // 在 wrapper 末尾追加 button，flex 布局自动排右。
  // 使用 __icon-button 原生样式 (16px, transparent bg, cursor:pointer)。
  const pickerRefresh = `(function(){if(!document.body)return;var _prObs=new MutationObserver(function(){var inp=document.querySelector('input[placeholder="Search models"]');if(!inp)return;var wrap=inp.closest(".ui-input-group");if(!wrap||wrap.querySelector("#byok-refresh-btn"))return;var btn=document.createElement("button");btn.type="button";btn.id="byok-refresh-btn";var _rDonor=document.querySelector("button.ui-icon-button");btn.className=_rDonor?_rDonor.className:"ui-icon-button";btn.dataset.variant="default";btn.dataset.size="sm";btn.setAttribute("aria-label","Refresh Models");btn.style.cssText="margin-right:4px;flex-shrink:0;cursor:pointer;";btn.textContent="\\u21BB";btn.addEventListener("click",function(ev){ev.stopPropagation();globalThis.__byokRefreshModels&&globalThis.__byokRefreshModels();console.log("[BYOK] manual refresh from picker")});wrap.appendChild(btn)});_prObs.observe(document.body,{childList:true,subtree:true})})();`;

  // Glass sidebar BYOK 状态指示器
  //
  // Agent Window (glass mode) 没有 VS Code 状态栏。
  // 通过 MutationObserver 等待 glass sidebar footer 渲染后注入。
  //
  // 3.7 (desktop bundle 内的 glass panel):
  //   glass-sidebar-footer-bar > ... + glass-sidebar-footer-actions-right
  //   注入到 actions-right 开头 (insertBefore firstChild)
  //   样式: ui-icon-button size=lg, 原始 flex 布局自动适配
  //
  // 3.8+ (独立 glass bundle):
  //   glass-sidebar-footer-bar > dropdown + ◇按钮
  //   actions-right 不再存在, 注入到 footer-bar 末尾倒数第二位 (◇按钮之前)
  //   样式: 去边框, 缩小, 继承前景色
  const glassStatus = `(function(){var _bEl=null,_bTip=null,_bSrv=false,_bMode=false;function _bCreate(){var e=document.createElement("button");e.type="button";e.className="ui-icon-button";e.dataset.variant="default";e.dataset.size="lg";e.id="byok-glass-status";var donor=document.querySelector("button.ui-icon-button");if(donor){e.className=donor.className}else{e.className="ui-icon-button"}e.style.cssText="width:auto;min-width:auto;font-size:10px;gap:2px;white-space:nowrap;";e.addEventListener("click",function(){var target=_bMode?0:1;fetch(_byokUrl+"/byok/mode",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({byokMode:target,source:"glass"})}).then(function(r){return r.status===404?fetch(_byokUrl+"/byok/toggle",{method:"POST"}):r}).then(function(r){return r.json()}).then(function(d){console.log("[BYOK] mode \\u2192",d.byokMode?"ON":"OFF",d.changed===false?"(unchanged)":"")}).catch(function(e){console.warn("[BYOK] mode change failed:",e&&e.message||e)})});e.addEventListener("mouseenter",function(){_bShowTip()});e.addEventListener("mouseleave",function(){_bHideTip()});return e}function _bShowTip(){if(_bTip||!_bEl)return;var t=document.createElement("div");t.className="ui-tooltip";t.setAttribute("role","tooltip");t.style.cssText="position:fixed;z-index:99999;pointer-events:none;box-sizing:border-box;width:max-content;max-width:320px;background:var(--cursor-bg-elevated);color:var(--cursor-text-primary);border:var(--ui-tooltip-border-width,1px) solid var(--cursor-stroke-primary);border-radius:var(--ui-tooltip-border-radius,var(--cursor-radius-lg));box-shadow:var(--ui-tooltip-box-shadow,var(--cursor-box-shadow-popup));padding:var(--ui-tooltip-padding-y,var(--cursor-spacing-1-5)) var(--ui-tooltip-padding-x,var(--cursor-spacing-2-5));font-size:var(--ui-tooltip-font-size,var(--cursor-font-size-base));line-height:var(--ui-tooltip-line-height,var(--cursor-line-height-base));letter-spacing:var(--ui-tooltip-letter-spacing,var(--cursor-letter-spacing-base));white-space:pre-line;";t.textContent=(_bSrv?"Server online":"Server offline")+" \\u00B7 "+(_bMode?"BYOK ON":"BYOK OFF");document.body.appendChild(t);var r=_bEl.getBoundingClientRect();var tw=t.offsetWidth,th=t.offsetHeight;t.style.left=Math.round(r.left+r.width/2-tw/2)+"px";t.style.top=Math.round(r.top-th-6)+"px";_bTip=t}function _bHideTip(){if(_bTip){_bTip.remove();_bTip=null}}function _bRender(){if(!_bEl)return;var icon=_bSrv?"\\u2713":"\\u2717";var glyph=_bMode?"\\u25C9":"\\u25CB";_bEl.textContent=icon+" BYOK "+glyph}function _bInject(){if(_bEl&&document.contains(_bEl))return;var footer=document.querySelector('[data-component="glass-sidebar-footer"]');if(footer){var gear=footer.querySelector("button.ui-icon-button");if(gear&&gear.parentElement){_bEl=_bCreate();_bRender();gear.parentElement.insertBefore(_bEl,gear);return}}var trigger=document.querySelector(".glass-sidebar-footer-account-trigger");var endIcon=trigger&&trigger.querySelector(".ui-sidebar-menu-button-end");if(trigger&&endIcon){_bEl=_bCreate();_bRender();trigger.insertBefore(_bEl,endIcon);return}var actOld=document.querySelector(".glass-sidebar-footer-actions-right");if(actOld){_bEl=_bCreate();_bRender();actOld.insertBefore(_bEl,actOld.firstChild)}}if(document.body){var _bObs=new MutationObserver(function(){_bInject()});_bObs.observe(document.body,{childList:true,subtree:true});_bInject()}globalThis.__byokGlassStatus=function(srv,mode){if(srv!==void 0)_bSrv=srv;if(mode!==void 0)_bMode=mode;_bRender()}})();`;

  const refreshLogic = `globalThis.__byokRefreshModels=function(){if(globalThis.__byokAiSvc&&typeof globalThis.__byokAiSvc.refreshDefaultModels==="function"){try{var p=globalThis.__byokAiSvc.refreshDefaultModels();console.log("[BYOK] refreshDefaultModels() invoked via captured aiService ref");if(p&&typeof p.then==="function")p.catch(function(e){console.warn("[BYOK] refreshDefaultModels failed:",e&&e.message||e)});return"service"}catch(e){console.warn("[BYOK] refreshDefaultModels threw:",e&&e.message||e)}}var btn=document.querySelector('[title="Refresh model list"]');if(btn&&typeof btn.click==="function"){btn.click();console.log("[BYOK] refresh triggered via DOM click fallback");return"click"}console.warn("[BYOK] no refresh mechanism available (aiService not captured, picker not visible)");return"none"};try{var _byokEs=new EventSource(_byokUrl+"/byok/events");_byokEs.addEventListener("open",function(){globalThis.__byokGlassStatus&&globalThis.__byokGlassStatus(true,_restPaths.length>2)});_byokEs.addEventListener("refresh",function(){console.log("[BYOK] refresh event received");globalThis.__byokRefreshModels&&globalThis.__byokRefreshModels()});_byokEs.addEventListener("routes",function(ev){try{var newPaths=JSON.parse(ev.data);_restPaths=newPaths;_restSet=new Set(newPaths);console.log("[BYOK] REST redirects hot-reloaded: "+newPaths.length+" paths");globalThis.__byokGlassStatus&&globalThis.__byokGlassStatus(void 0,newPaths.length>2)}catch(e){console.warn("[BYOK] routes event parse failed:",e&&e.message||e)}});_byokEs.addEventListener("rpc-routes",function(ev){try{var rules=JSON.parse(ev.data);_rpcRules=new Set(rules);try{localStorage.setItem(_byokModeKey,rules.length>0?"1":"0")}catch(x){}if(_byokTopology&&!_byokTopology.byokOn&&rules.length>0)console.warn("[BYOK] remote window ("+_byokTopology.remote+"): BYOK turned on after startup but the remote agent host is still active \\u2014 Reload Window to route Agent requests through BYOK");globalThis.__byokGlassStatus&&globalThis.__byokGlassStatus(void 0,rules.length>0);console.log("[BYOK] ConnectRPC routes hot-reloaded: "+rules.length+" rules"+(_isGlassWindow?" (glass: renderer-level routing)":""))}catch(e){console.warn("[BYOK] rpc-routes event parse failed:",e&&e.message||e)}});_byokEs.addEventListener("error",function(){globalThis.__byokGlassStatus&&globalThis.__byokGlassStatus(false,void 0)})}catch(e){console.warn("[BYOK] EventSource init failed:",e&&e.message||e)}`;

  const payload = main + refreshLogic + pickerRefresh + glassStatus + `console.log("[BYOK] Hook loaded, collector="+_collectorUrl+", byok="+_byokUrl+", REST redirects="+_restPaths.length)})()`;
  // 写盘前先解析 payload，避免拼接错误把 renderer bundle 写成不可用状态。
  acorn.parse(payload, { ecmaVersion: 'latest', sourceType: 'script' });
  return payload;
}

// ---- AST fingerprinting + patch ----

export function findTarget(code, log) {
  const anchorCandidates = ANCHORS
    .map(anchor => ({ anchor, count: countOccurrences(code, anchor) }))
    .filter(candidate => candidate.count > 0);
  if (anchorCandidates.length === 0) throw new Error('ConnectRPC client module anchor not found');
  const uniqueAnchors = anchorCandidates.filter(candidate => candidate.count === 1);
  if (uniqueAnchors.length === 0) {
    throw new Error(`ConnectRPC client module anchor is not unique: ${anchorCandidates.map(candidate => `${candidate.anchor}=${candidate.count}`).join(', ')}`);
  }
  const chosenAnchor = uniqueAnchors[0];
  const anchorOffset = code.indexOf(chosenAnchor.anchor);
  log?.(`  Anchor: "${chosenAnchor.anchor}" at ${anchorOffset}`);

  const funcStarts = findFunctionStarts(code, anchorOffset, SCAN_WINDOW);
  const dispatchers = [];

  for (const fStart of funcStarts) {
    const bounds = extractFunction(code, fStart);
    if (!bounds) continue;
    const body = code.slice(bounds.start, bounds.end);
    if (body.includes('.Unary') && body.includes('.ServerStreaming') && body.includes('.BiDiStreaming')) {
      let ast;
      try { ast = acorn.parse(body, { ecmaVersion: 2022, sourceType: 'script' }); } catch { continue; }
      const decl = ast.body[0];
      if (decl?.type === 'FunctionDeclaration' && decl.id?.name) {
        dispatchers.push({ name: decl.id.name, bounds });
      }
    }
  }
  if (dispatchers.length === 0) throw new Error('Dispatcher function not found');
  if (dispatchers.length > 1) {
    throw new Error(`Dispatcher function is not unique: ${dispatchers.map(dispatcher => dispatcher.name).join(', ')}`);
  }
  const { name: dispatcherName, bounds: dispatcherBounds } = dispatchers[0];
  log?.(`  Dispatcher: ${dispatcherName}`);

  const wrappers = [];
  const postStarts = findFunctionStarts(code, dispatcherBounds.end, SCAN_WINDOW);
  for (const fStart of postStarts) {
    const bounds = extractFunction(code, fStart);
    if (!bounds) continue;
    const body = code.slice(bounds.start, bounds.end);
    if (!body.includes(dispatcherName)) continue;
    let ast;
    try { ast = acorn.parse(body, { ecmaVersion: 2022, sourceType: 'script' }); } catch { continue; }
    const decl = ast.body[0];
    if (!decl || decl.type !== 'FunctionDeclaration') continue;
    if (decl.params?.length !== 2) continue;
    if (decl.params.some(p => p.type !== 'Identifier')) continue;
    const p0 = decl.params[0].name, p1 = decl.params[1].name;
    const stmts = decl.body?.body;
    if (!stmts || stmts.length !== 1 || stmts[0].type !== 'ReturnStatement') continue;
    const ret = stmts[0].argument;
    if (!ret || ret.type !== 'CallExpression') continue;
    if (ret.callee?.type !== 'Identifier' || ret.callee.name !== dispatcherName) continue;
    if (ret.arguments?.length !== 2) continue;
    if (ret.arguments[0].name !== p0 || ret.arguments[1].name !== p1) continue;

    wrappers.push({ name: decl.id.name, bounds, source: body, paramService: p0, paramTransport: p1, innerFn: dispatcherName });
  }
  if (wrappers.length === 0) {
    throw new Error(`No delegate wrapper found for "${dispatcherName}"`);
  }
  if (wrappers.length > 1) {
    throw new Error(`Delegate wrapper is not unique: ${wrappers.map(wrapper => wrapper.name).join(', ')}`);
  }
  return wrappers[0];
}

/**
 * 通过 AST 校验 + 字符串替换, 把所有 `X.aiService.refreshDefaultModels(` 调用点
 * 改写为 `(globalThis.__byokAiSvc=X.aiService).refreshDefaultModels(`
 *
 * 目的: Cursor 启动后 (chat panel 挂载、登录监听器触发等) 任意一次该方法被调用时,
 *       aiService 实例引用就被泄漏到 globalThis.__byokAiSvc 上。之后扩展端
 *       通过信号机制让 renderer hook 直接 globalThis.__byokAiSvc.refreshDefaultModels()
 *       即可主动刷新模型列表, 无需 DOM 点击 / 无需用户操作。
 *
 * 跨版本稳定性:
 *   - 不依赖任何混淆变量名
 *   - 仅依赖 protobuf 属性名 `aiService` 和 `refreshDefaultModels` (与 .proto 同步, 极稳定)
 *   - 每个候选位置用 acorn parseExpressionAt 单独验证 AST 形态
 *   - 接受形态: `Identifier.aiService.refreshDefaultModels(...)` 或 `this.aiService.refreshDefaultModels(...)`
 *   - 拒绝形态: 嵌套 MemberExpression (e.g. `obj.foo.aiService.refreshDefaultModels()`) 或位于 string/comment 中的字面文本
 */
function captureAiServiceRef(code, log) {
  const NEEDLE = '.aiService.refreshDefaultModels(';
  const replacements = [];
  let scanFrom = 0;
  let candidateCount = 0;

  while (true) {
    const dotIdx = code.indexOf(NEEDLE, scanFrom);
    if (dotIdx === -1) break;
    candidateCount++;
    scanFrom = dotIdx + NEEDLE.length;

    // 向前提取 X identifier 或 'this' 起点
    let i = dotIdx - 1;
    while (i >= 0 && /[a-zA-Z0-9_$]/.test(code[i])) i--;
    const xStart = i + 1;
    if (xStart === dotIdx) continue;
    const precedingChar = code[xStart - 1];
    if (precedingChar === '.' || precedingChar === '?') continue;

    // acorn 从 xStart parseExpressionAt 验证 AST 形态
    let ast;
    try {
      ast = acorn.parseExpressionAt(code, xStart, { ecmaVersion: 2022, sourceType: 'module' });
    } catch {
      continue;
    }
    // 多个调用经常以 SequenceExpression 串联 (如 `e.aiService.refreshDefaultModels(),e.aiService.performDefaultModelRequest()`)
    if (ast.type === 'SequenceExpression') ast = ast.expressions[0];

    if (ast?.type !== 'CallExpression') continue;
    const c = ast.callee;
    if (c?.type !== 'MemberExpression') continue;
    if (c.property?.type !== 'Identifier' || c.property.name !== 'refreshDefaultModels') continue;
    if (c.object?.type !== 'MemberExpression') continue;
    if (c.object.property?.type !== 'Identifier' || c.object.property.name !== 'aiService') continue;
    const inner = c.object.object;
    if (inner.type !== 'Identifier' && inner.type !== 'ThisExpression') continue;

    // 替换 X.aiService 为 (globalThis.__byokAiSvc=X.aiService)
    const xText = code.slice(inner.start, inner.end);
    replacements.push({
      start: inner.start,
      end: c.object.end,
      text: `(globalThis.__byokAiSvc=${xText}.aiService)`,
    });
  }

  // 倒序应用避免偏移失效
  replacements.sort((a, b) => b.start - a.start);
  if (candidateCount === 0 || replacements.length === 0) {
    throw new Error('aiService.refreshDefaultModels anchor not found');
  }
  let result = code;
  for (const r of replacements) {
    result = result.slice(0, r.start) + r.text + result.slice(r.end);
  }
  log?.(`  aiService ref capture: ${replacements.length}/${candidateCount} call sites (AST validated)`);
  return result;
}

/**
 * MAX Mode toggle 数据驱动隐藏 (AST 精确匹配)。
 *
 * 目标: MaxModeToggle 组件 (压缩后函数名不固定)。
 * 识别方式: 从 setMaxMode 调用点向上定位无参函数, 函数体同时包含
 *   maxModeToggleDisabled 与 { setMaxMode } = hook() 解构。
 *
 * 补丁: 把 hook() 返回值里的 models 加入解构, 并在 disabled 判定后追加
 *   ||!models.some(model => model.name !== "default" && model.supportsMaxMode)
 * 这样 BYOK 模型都不支持 Max Mode 时 toggle 仍返回完整对象, 只是 disabled=true,
 * 不会让调用方解引用 null, 也不会改变 hook 调用次数。
 *
 * hook() 返回 ModelPickerContext, models 是当前可选模型数组。
 * supportsMaxMode 是模型对象的公开属性。
 *
 * 效果: BYOK ON (所有模型 supportsMaxMode=false) → toggle disabled
 *        BYOK OFF (官方模型, 部分 supportsMaxMode=true) → 正常渲染
 */
const MAX_MODE_MODELS_NAME = '_byokMaxModeModels';
const MAX_MODE_GUARD_MARKER = `!${MAX_MODE_MODELS_NAME}.some(_m=>_m.name!=="default"&&_m.supportsMaxMode)`;

function patchMaxModeToggle(code, log) {
  const NEEDLE = 'setMaxMode';
  let scanFrom = 0;
  const candidates = new Map();

  while (true) {
    const anchorIdx = code.indexOf(NEEDLE, scanFrom);
    if (anchorIdx === -1) break;
    scanFrom = anchorIdx + NEEDLE.length;

    const funcStarts = findFunctionStarts(code, Math.max(0, anchorIdx - 4000), 4000);
    for (let i = funcStarts.length - 1; i >= 0; i--) {
      const bounds = extractFunction(code, funcStarts[i]);
      if (!bounds || anchorIdx < bounds.start || anchorIdx >= bounds.end) continue;
      const body = code.slice(bounds.start, bounds.end);
      if (!body.includes('maxModeToggleDisabled')) continue;

      let ast;
      try {
        ast = acorn.parse(body, { ecmaVersion: 2022, sourceType: 'script' });
      }
      catch {
        continue;
      }
      const fnDecl = ast.body[0];
      if (!fnDecl || fnDecl.type !== 'FunctionDeclaration' || !fnDecl.id?.name || fnDecl.params.length !== 0) continue;

      let contextHookName = null;
      let contextHookDeclarator = null;
      function walkForContextHook(node) {
        if (!node || typeof node !== 'object' || contextHookName) return;
        if (node.type === 'VariableDeclarator' && node.id?.type === 'ObjectPattern' && node.init?.type === 'CallExpression') {
          const hasSetMaxMode = node.id.properties?.some(p => p.key?.name === 'setMaxMode');
          if (hasSetMaxMode && node.init.callee?.type === 'Identifier') {
            contextHookName = node.init.callee.name;
            contextHookDeclarator = node;
          }
        }
        for (const key of Object.keys(node)) {
          if (contextHookName) return;
          const child = node[key];
          if (Array.isArray(child)) child.forEach(c => { if (c && c.type) walkForContextHook(c); });
          else if (child && child.type) walkForContextHook(child);
        }
      }
      walkForContextHook(fnDecl);
      if (!contextHookName || !contextHookDeclarator) continue;

      const disabledProperty = contextHookDeclarator.id.properties
        ?.find(p => p.key?.name === 'maxModeToggleDisabled');
      if (!disabledProperty || disabledProperty.value?.type !== 'Identifier') continue;
      const disabledName = disabledProperty.value.name;

      function referencesIdentifier(node, name) {
        if (!node || typeof node !== 'object') return false;
        if (node.type === 'Identifier' && node.name === name) return true;
        for (const key of Object.keys(node)) {
          if (key === 'type' || key === 'start' || key === 'end') continue;
          const child = node[key];
          if (Array.isArray(child)) {
            if (child.some(item => referencesIdentifier(item, name))) return true;
          }
          else if (child && typeof child === 'object' && referencesIdentifier(child, name)) {
            return true;
          }
        }
        return false;
      }

      let disabledDeclarator = null;
      for (const statement of fnDecl.body.body) {
        if (statement.type !== 'VariableDeclaration') continue;
        for (const declarator of statement.declarations) {
          if (declarator.init && referencesIdentifier(declarator.init, disabledName)) {
            disabledDeclarator = declarator;
            break;
          }
        }
        if (disabledDeclarator) break;
      }
      if (!disabledDeclarator) continue;

      if (contextHookDeclarator.id.properties.some(property => property.type === 'RestElement')) {
        throw new Error('MaxModeToggle context hook has a rest element; cannot append models');
      }

      const edits = [
        { start: contextHookDeclarator.id.end - 1, text: `,models:${MAX_MODE_MODELS_NAME}` },
        { start: disabledDeclarator.init.end, text: `||(${MAX_MODE_GUARD_MARKER})` },
      ].sort((a, b) => b.start - a.start);
      let patchedBody = body;
      for (const edit of edits) {
        patchedBody = patchedBody.slice(0, edit.start) + edit.text + patchedBody.slice(edit.start);
      }
      let parsedBody;
      try {
        parsedBody = acorn.parse(patchedBody, { ecmaVersion: 2022, sourceType: 'script' });
      }
      catch (error) {
        throw new Error(`MaxModeToggle patch produced invalid JavaScript: ${error.message}`);
      }
      if (!parsedBody.body[0] || parsedBody.body[0].type !== 'FunctionDeclaration') {
        throw new Error('MaxModeToggle patch verification failed');
      }
      const result = code.slice(0, bounds.start) + patchedBody + code.slice(bounds.end);
      log?.(`  [max-mode-toggle] disabled ${fnDecl.id.name}() when no model supports Max Mode (via ${contextHookName}())`);
      candidates.set(bounds.start, { result, name: fnDecl.id.name });
      break;
    }
  }

  if (candidates.size === 0) throw new Error('MaxModeToggle function not found');
  if (candidates.size > 1) {
    throw new Error(`MaxModeToggle function is not unique: ${[...candidates.values()].map(candidate => candidate.name).join(', ')}`);
  }
  return [...candidates.values()][0].result;
}

const EXTENSION_ID = 'hcwhan.cursor-plus';

const KATEX_REQUIRED_MATH_TAGS = ['math', 'mfrac', 'msqrt', 'mroot'];
const KATEX_REQUIRED_MATH_ATTRS = ['linethickness', 'stretchy', 'mathvariant'];
const KATEX_SVG_TAGS = ['svg', 'path', 'line'];
const KATEX_SVG_ATTRS = ['viewBox', 'viewbox', 'preserveAspectRatio', 'preserveaspectratio', 'd', 'x1', 'y1', 'x2', 'y2', 'stroke-width', 'strokeWidth'];

function arrayLiteralAt(source, bracketIndex) {
  try {
    const node = acorn.parseExpressionAt(source, bracketIndex, { ecmaVersion: 2022, sourceType: 'script' });
    if (node.type !== 'ArrayExpression') return null;
    const values = [];
    for (const element of node.elements) {
      if (!element || element.type !== 'Literal' || typeof element.value !== 'string') return null;
      values.push(element.value);
    }
    return { node, values };
  }
  catch {
    return null;
  }
}

function findKatexArray(source, needle, required) {
  let index = -1;
  const matches = [];
  const seenStarts = new Set();
  while ((index = source.indexOf(needle, index + 1)) !== -1) {
    const arrayStart = source.lastIndexOf('[', index);
    if (arrayStart === -1 || seenStarts.has(arrayStart)) continue;
    const array = arrayLiteralAt(source, arrayStart);
    if (!array) continue;
    let isMatch = true;
    for (const value of required) {
      if (!array.values.includes(value)) { isMatch = false; break; }
    }
    if (isMatch) {
      seenStarts.add(arrayStart);
      matches.push(array);
    }
  }
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    throw new Error(`KaTeX allowlist array is not unique for "${needle}" (${matches.length})`);
  }
  return matches[0];
}

function appendKatexArrayEdit(array, literals) {
  const missing = [];
  for (const literal of literals) {
    if (!array.values.includes(literal)) missing.push(literal);
  }
  if (missing.length === 0) return null;
  return {
    start: array.node.end - 1,
    text: `${array.node.elements.length > 0 ? ',' : ''}${missing.map(value => JSON.stringify(value)).join(',')}`,
    missing,
  };
}

/**
 * KaTeX 的 \sqrt / stretchy delimiter / cancel 会生成 inline SVG。
 * Cursor 的 allowMath sanitizer 只放行 MathML 时,根号 SVG 会被过滤。
 *
 * 3.31.15 使用 DOMPurify 的数学白名单:
 *   - MathML 标签数组: 包含 msqrt/mroot 的 GQ([...]) (GQ 是 Object.freeze)
 *   - MathML 属性数组: 包含 linethickness/stretchy 的 GQ([...])
 *
 * 补丁直接向这两个数组追加 svg/path/line 和最小 SVG 属性集,
 * 不放行 href/on* / style / foreignObject。
 */
function patchKatexMathSvgSanitizer(code, log) {
  const tagArray = findKatexArray(code, '"msqrt"', KATEX_REQUIRED_MATH_TAGS);
  const attrArray = findKatexArray(code, '"linethickness"', KATEX_REQUIRED_MATH_ATTRS);
  if (!tagArray || !attrArray) {
    throw new Error('DOMPurify math allowlist not found');
  }

  const edits = [appendKatexArrayEdit(tagArray, KATEX_SVG_TAGS), appendKatexArrayEdit(attrArray, KATEX_SVG_ATTRS)].filter(Boolean);
  if (edits.length === 0) {
    log?.('  [katex-svg] already patched');
    return code;
  }

  edits.sort((a, b) => b.start - a.start);
  let result = code;
  const applied = [];
  for (const edit of edits) {
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.start);
    applied.push(...edit.missing);
  }
  log?.(`  [katex-svg] appended math SVG allowlist entries: ${applied.join(', ')}`);
  const verifyTags = findKatexArray(result, '"msqrt"', KATEX_REQUIRED_MATH_TAGS);
  const verifyAttrs = findKatexArray(result, '"linethickness"', KATEX_REQUIRED_MATH_ATTRS);
  if (!verifyTags || !verifyAttrs
    || !KATEX_SVG_TAGS.every(value => verifyTags.values.includes(value))
    || !KATEX_SVG_ATTRS.every(value => verifyAttrs.values.includes(value))) {
    throw new Error('KaTeX math SVG allowlist verification failed');
  }
  return result;
}

const GLASS_LOCAL_END = '"vscode.github-authentication"]';
const GLASS_REMOTE_END = '"anysphere.cursor-polyfills-remote"]';
const GLASS_LOCAL_PATCHED = `"vscode.github-authentication","${EXTENSION_ID}"]`;
const GLASS_REMOTE_PATCHED = `"anysphere.cursor-polyfills-remote","${EXTENSION_ID}"]`;

function patchGlassExtensionAllowlist(code, log) {
  // Agent Window 的白名单数组: sUr (本地) 以 vscode.github-authentication 结尾,
  // oUr (远端) 以 anysphere.cursor-polyfills-remote 结尾.
  let result = code;
  let patched = 0;
  const localCount = countOccurrences(result, GLASS_LOCAL_END);
  const remoteCount = countOccurrences(result, GLASS_REMOTE_END);
  if (localCount !== 1 || remoteCount !== 1) {
    throw new Error(`glass extension allowlist arrays not found or not unique (local=${localCount}, remote=${remoteCount})`);
  }

  if (result.includes(GLASS_LOCAL_END)) {
    result = result.replace(GLASS_LOCAL_END, `"vscode.github-authentication","${EXTENSION_ID}"]`);
    patched++;
  }

  if (result.includes(GLASS_REMOTE_END)) {
    result = result.replace(GLASS_REMOTE_END, `"anysphere.cursor-polyfills-remote","${EXTENSION_ID}"]`);
    patched++;
  }

  if (patched !== 2) {
    throw new Error(`glass extension allowlist arrays incomplete (${patched}/2)`);
  }
  log?.(`  [glass-allowlist] injected ${EXTENSION_ID} into ${patched} allowlist array(s)`);
  return result;
}

/**
 * 在内存中把原始 workbench bundle 改写成注入后的源码。
 * 供 install dry-run、check 和 patchInject 共用，不写盘、不更新 checksum。
 */
export function transformInjectWorkbench(code, label, log) {
  const target = findTarget(code, log);
  log?.(`  Target: function ${target.name}(${target.paramService}, ${target.paramTransport})`);

  const { name: fnName, paramService: ps, paramTransport: pt, innerFn } = target;
  const replacement = `function ${fnName}(${ps},${pt}){return ${innerFn}(${ps},(typeof globalThis.${HOOK_MARKER}==="function"?globalThis.${HOOK_MARKER}(${pt},${ps}.typeName):${pt}))}`;
  try {
    acorn.parse(replacement, { ecmaVersion: 2022, sourceType: 'script' });
  }
  catch (error) {
    throw new Error(`wrapper replacement is invalid: ${error.message}`);
  }

  // 1. 替换 dispatcher 包装
  let patched = code.slice(0, target.bounds.start) + replacement + code.slice(target.bounds.end);
  // 2. AST 验证 + 字符串替换, 在所有 X.aiService.refreshDefaultModels( 调用点泄漏 aiService 引用到 globalThis
  patched = captureAiServiceRef(patched, log);
  // 2b. 远端窗口 agent host 拓扑守卫 (形态异常则抛错)
  const topology = guardAgentHostTopology(patched, label);
  patched = topology.source;
  if (topology.changed) log?.(`  Agent host topology guarded (remote + BYOK → legacy), RHS "${topology.rhs}"`);
  // 3. 注入 hook payload (放最前面优先执行)
  const payload = buildHookPayload(label);
  patched = `/* CURSOR-BYOK-HOOK-START */${payload}/* CURSOR-BYOK-HOOK-END */;${patched}`;
  // 4. MAX Mode toggle: 数据驱动隐藏
  patched = patchMaxModeToggle(patched, log);
  // 5. KaTeX math SVG sanitizer: 放行根号 / stretchy delimiter 所需 inline SVG
  patched = patchKatexMathSvgSanitizer(patched, log);
  // 6. Glass Window (Agent Window) 扩展白名单放行
  patched = patchGlassExtensionAllowlist(patched, log);

  if (!hasInjectMarker(patched)) throw new Error(`Hook payload/call site verification failed for ${label}`);

  return patched;
}

function patchSingleWorkbench(filePath, label, paths, log) {
  const code = readFileSync(filePath, 'utf-8');
  const patched = transformInjectWorkbench(code, label, log);
  writeFileSync(filePath, patched);
  updateChecksums(paths, [filePath], log);
}

export function patchInject(paths, log) {
  const targets = [
    { path: paths.workbenchJs, label: 'desktop' },
    { path: paths.glassJs, label: 'glass' },
  ];

  for (const { path, label } of targets) {
    if (!existsSync(path)) {
      throw new Error(`${label} workbench not found: ${path}`);
    }
    log?.(`[inject] Patching ${label} workbench.js...`);
    patchSingleWorkbench(path, label, paths, log);
  }

  log?.('[inject] Done');
}
