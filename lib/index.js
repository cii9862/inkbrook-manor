/* 墨溪别院 · inkbrook-manor —— dsh web profile 的 host 插件
 *
 * 职责（P13 整改 · 路线 A「住进 dsh 家里」）：
 *   1. /manor 静态路由：托管 three.js 江南庄园导航页（可切换视图之一，不抢原生主页）
 *   2. /plugins/inkbrook-manor/api/*：试炼存档 + 真实数据快照（会话/技能/产出，读盘聚合）
 *   3. tapIndex：往原生 web UI 的 index.html 注入「庄园」悬浮入口按钮
 *   4. webserver/entry-url：启动日志里加一行庄园入口
 *
 * 设计约束（与 agent-teams 同款写法）：
 *   - 零外部依赖（只用 node 内置模块 + ctx 通用 API），免构建、免 pnpm
 *   - 认证：/manor 与 api 全部 anonymous（dsh web 默认绑 loopback，风险可控；
 *     原生 UI 会话照常走它自己的 token 认证，互不影响）
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createBridgeHost } from './bridge_host.js';

export const name = 'inkbrook-manor';

/* 声明硬依赖：让 cordis 等 webServer 服务激活后再激活本插件。
 * （首版没声明导致本插件先于 webServer 激活，ctx.get 返回 undefined，路由全没挂上。） */
export const inject = ['webServer'];

/** Web-server service key candidates, newest first（与 agent-teams 一致的兼容写法）. */
const WEB_SERVER_KEYS = ['webServer', 'httpServer'];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

/* ---------- 试炼存档 ---------- */
function trialsFile(config) {
  return path.join(dshHome(), (config && config.trialsFile) || 'inkbrook-trials.json');
}
function loadTrials(config) {
  try {
    return JSON.parse(fs.readFileSync(trialsFile(config), 'utf8'));
  } catch {
    return { trials: {}, updatedAt: null };
  }
}
function saveTrials(config, data) {
  data.updatedAt = Date.now();
  fs.writeFileSync(trialsFile(config), JSON.stringify(data, null, 2), 'utf8');
  return data;
}

/* ---------- 工作区桥（agent 默认工作地点 → dsh 原生工作区） ----------
 * 心智模型：小白不懂「会话属于工作区」，只懂「agent 在哪个目录下干活」。
 * bridge 给 agent 记默认目录；本插件负责列出/注册 dsh 原生工作区，
 * 让新会话的 cwd 自动归区、原生左侧栏能看见。 */
/* 读 dsh 原生工作区注册表（ctx.workspaceRegistry，宿主侧可选服务；缺席时返回 null） */
function listWorkspaces(ctx) {
  let reg = null;
  try { reg = ctx.get('workspaceRegistry'); } catch { /* 服务未注册 */ }
  if (!reg || typeof reg.list !== 'function') return null;
  try {
    return reg.list().map((w) => ({
      id: w.id,
      title: w.title,
      path: w.path,
      sessions: Array.isArray(w.sessionIds) ? w.sessionIds.length : 0,
      createdAt: w.createdAt || null,
    }));
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
}

/* ---------- 真实数据快照（读盘聚合，不依赖未确认的 host 服务） ---------- */
function dirStat(dir, depth = 0) {
  let files = 0, newest = 0;
  let stack = [dir];
  const seen = new Set();
  while (stack.length && seen.size < 2000) {
    const d = stack.pop();
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (seen.has(p)) continue;
      seen.add(p);
      try {
        const st = fs.statSync(p);
        if (st.mtimeMs > newest) newest = st.mtimeMs;
        if (e.isDirectory()) { if (depth < 6) stack.push(p); }
        else files++;
      } catch { /* ignore */ }
    }
  }
  return { files, newest };
}

function buildSnapshot(config) {
  const home = dshHome();
  const out = { home, ts: Date.now() };

  /* 会话：DSH_HOME/sessions（dsh 原生会话日志落点） */
  const sessDir = path.join(home, 'sessions');
  const sess = dirStat(sessDir);
  let sessionCount = 0, sessionToolHits = 0, latestSessionText = 0;
  try {
    const names = fs.readdirSync(sessDir);
    sessionCount = names.filter((n) => !n.startsWith('.')).length;
    /* 最近 3 个会话文件里粗数工具调用痕迹（宽松匹配，格式版本敏感时静默降级） */
    const recent = names
      .filter((n) => /\.(jsonl|json)$/i.test(n))
      .map((n) => ({ n, m: fs.statSync(path.join(sessDir, n)).mtimeMs }))
      .sort((a, b) => b.m - a.m)
      .slice(0, 3);
    for (const r of recent) {
      try {
        const s = fs.readFileSync(path.join(sessDir, r.n), 'utf8');
        sessionToolHits += (s.match(/"(tool_use|tool_call|toolName|tool)"/g) || []).length;
        latestSessionText += s.length;
      } catch { /* ignore */ }
    }
  } catch { /* sessions 目录不存在 */ }
  out.sessions = {
    count: sessionCount,
    newest: sess.newest || 0,
    toolSignal: sessionToolHits,
    bytes: sess.files,
  };

  /* 技能：常见落点（DSH_HOME/skills、DSH_HOME/storages/skills、工作区 .dsh/skills） */
  const skillCandidates = [
    path.join(home, 'skills'),
    path.join(home, 'storages', 'skills'),
    path.join(home, 'upstream-skills'),
  ];
  const skills = [];
  for (const c of skillCandidates) {
    let n = 0;
    try {
      n = fs.readdirSync(c).filter((x) => {
        const p = path.join(c, x);
        try { return fs.statSync(p).isDirectory() && fs.existsSync(path.join(p, 'SKILL.md')); } catch { return false; }
      }).length;
    } catch { /* not there */ }
    skills.push({ dir: c, installed: n });
  }
  out.skills = skills;
  out.skillsTotal = skills.reduce((a, b) => Math.max(a, b.installed), 0);

  /* 终端可跑性等动态项由前端在原生 UI 中自行核验；此处只给盘面事实 */
  return out;
}

/* ---------- 小工具 ---------- */
function readJsonBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}
function writeJson(req, res, code, body) {
  const text = JSON.stringify(body);
  const etag = `"${Buffer.from(text).length.toString(16)}"`;
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { etag, 'cache-control': 'no-store' });
    res.end();
    return;
  }
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', etag, 'cache-control': 'no-store' });
  res.end(text);
}

/* ---------- 原生 UI 注入（庄园悬浮入口） ---------- */
function entryButtonHtml() {
  const css = [
    '#inkbrook-manor-entry{position:fixed;right:18px;bottom:76px;z-index:2147483000;',
    'width:46px;height:46px;border-radius:50%;background:linear-gradient(145deg,#2F4A3C,#1E3328);',
    'border:1px solid #C9B37E;box-shadow:0 4px 14px rgba(0,0,0,.35);cursor:pointer;',
    'display:flex;align-items:center;justify-content:center;font-size:22px;line-height:1;',
    'transition:transform .15s ease}',
    '#inkbrook-manor-entry:hover{transform:scale(1.08)}',
    '#inkbrook-manor-entry::after{content:"庄园";position:absolute;right:52px;top:50%;transform:translateY(-50%);',
    'background:#1E3328;color:#F2EADC;font-size:12px;padding:3px 10px;border-radius:6px;white-space:nowrap;',
    'opacity:0;pointer-events:none;transition:opacity .15s;border:1px solid #C9B37E}',
    '#inkbrook-manor-entry:hover::after{opacity:1}',
  ].join('');
  return `<style>${css}</style><div id="inkbrook-manor-entry" title="进入墨溪别院（庄园导航 + 新手课堂）">🏮</div>` +
    `<script>(function(){var el=document.getElementById('inkbrook-manor-entry');if(el)el.addEventListener('click',function(){window.open('/manor/','_blank');});})();<\/script>`;
}

/* ---------- 主入口 ---------- */
export function apply(ctx, config = {}) {
  const rawWebServer = ctx.get(WEB_SERVER_KEYS[0]) ?? ctx.get(WEB_SERVER_KEYS[1]);
  if (rawWebServer === undefined) {
    ctx.logger?.warn?.('inkbrook-manor: no webServer service — routes not registered');
    return;
  }
  const webServer = rawWebServer;
  const routeBase = (config.route || '/manor').replace(/\/+$/, '');
  /* assets 目录随包安装后位于 lib/../assets/manor */
  const assetsDir = path.join(new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), '..', 'assets', 'manor');

  /* [B] 内置 bridge 宿主：子进程 + 同源反向代理，取代外部 8790 服务 */
  const bridge = createBridgeHost(ctx, config);
  const BRIDGE_MOUNT = '/plugins/inkbrook-manor/bridge';

  /* 1) 庄园静态路由 */
  ctx.effect(
    () =>
      webServer.register({
        kind: 'prefix',
        path: routeBase,
        auth: 'anonymous',
        handler: async (req, res) => {
          let pathname;
          try {
            pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
          } catch {
            res.writeHead(400).end();
            return;
          }
          let rel = pathname.slice(routeBase.length).replace(/^\/+/, '');
          if (!rel || rel === '') rel = 'index.html';
          const target = path.normalize(path.join(assetsDir, rel));
          if (!target.startsWith(path.normalize(assetsDir))) {
            res.writeHead(403).end('forbidden');
            return;
          }
          try {
            const data = fs.readFileSync(target);
            /* [v0.3-fix] 显式 Content-Length：dsh 包装层的 chunked+gzip 在浏览器侧偶发截尾
               （GLTFLoader 尾部丢 126 字节 → module 语法错误 → 3D 全挂）。带 Content-Length
               时压缩层不介入，浏览器按定长收全。 */
            const body = req.method === 'HEAD' ? undefined : data;
            res.writeHead(200, {
              'content-type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream',
              /* [v0.3-fix] no-transform：compression 中间件见此头即跳过压缩，
                 从根上杜绝 chunked+gzip 截尾毁掉 module/GLB 的 bug */
              'cache-control': 'no-cache, no-transform',
              'content-length': data.length,
            });
            res.end(body);
          } catch {
            res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('墨溪别院：找不到 ' + rel);
          }
        },
      }),
    'inkbrook-manor: manor route',
  );

  /* 2) 试炼存档 API */
  ctx.effect(
    () =>
      webServer.register({
        kind: 'exact',
        path: '/plugins/inkbrook-manor/api/trials',
        auth: 'anonymous',
        handler: async (req, res) => {
          if (req.method === 'GET') {
            writeJson(req, res, 200, { ok: true, ...loadTrials(config) });
            return;
          }
          if (req.method === 'POST') {
            let body;
            try { body = await readJsonBody(req); }
            catch { writeJson(req, res, 400, { ok: false, error: 'bad json' }); return; }
            const data = loadTrials(config);
            if (body.action === 'reset') {
              data.trials = {};
            } else if (body.action === 'set' && typeof body.id === 'string') {
              data.trials[body.id] = { done: body.done !== false, at: Date.now(), note: body.note || '' };
            } else {
              writeJson(req, res, 400, { ok: false, error: 'unsupported action' });
              return;
            }
            saveTrials(config, data);
            writeJson(req, res, 200, { ok: true, ...data });
            return;
          }
          res.writeHead(405, { allow: 'GET, POST', 'cache-control': 'no-store' });
          res.end();
        },
      }),
    'inkbrook-manor: trials api',
  );

  /* 3) 真实数据快照 API */
  ctx.effect(
    () =>
      webServer.register({
        kind: 'exact',
        path: '/plugins/inkbrook-manor/api/snapshot',
        auth: 'anonymous',
        handler: async (req, res) => {
          try {
            writeJson(req, res, 200, { ok: true, snapshot: buildSnapshot(config) });
          } catch (e) {
            writeJson(req, res, 500, { ok: false, error: String((e && e.message) || e) });
          }
        },
      }),
    'inkbrook-manor: snapshot api',
  );

  /* [B-2] bridge 状态与配置 API */
  ctx.effect(
    () =>
      webServer.register({
        kind: 'exact',
        path: '/plugins/inkbrook-manor/api/bridge_status',
        auth: 'anonymous',
        handler: async (req, res) => {
          if (req.method === 'GET') { writeJson(req, res, 200, { ok: true, ...bridge.status() }); return; }
          res.writeHead(405, { allow: 'GET' }).end();
        },
      }),
    'inkbrook-manor: bridge_status api',
  );
  ctx.effect(
    () =>
      webServer.register({
        kind: 'exact',
        path: '/plugins/inkbrook-manor/api/bridge_config',
        auth: 'anonymous',
        handler: async (req, res) => {
          if (req.method === 'GET') {
            const s = bridge.status();
            writeJson(req, res, 200, { ok: true, hasKey: s.keyConfigured, masked: s.keyMasked });
            return;
          }
          if (req.method === 'POST') {
            let body;
            try { body = await readJsonBody(req); }
            catch { writeJson(req, res, 400, { ok: false, error: 'bad json' }); return; }
            if (typeof body.apiKey === 'string' && body.apiKey.trim().length > 20) {
              try {
                bridge.writeKey(body.apiKey);
                writeJson(req, res, 200, { ok: true, hasKey: true });
              } catch (e) {
                writeJson(req, res, 500, { ok: false, error: String(e && e.message || e) });
              }
              return;
            }
            writeJson(req, res, 400, { ok: false, error: 'key 不像有效的（长度需 > 20）' });
            return;
          }
          res.writeHead(405, { allow: 'GET, POST' }).end();
        },
      }),
    'inkbrook-manor: bridge_config api',
  );

  /* [B-3] bridge 同源反向代理：/plugins/inkbrook-manor/bridge/api/* → 内置 bridge 的 /api/* */
  ctx.effect(
    () =>
      webServer.register({
        kind: 'prefix',
        path: BRIDGE_MOUNT,
        auth: 'anonymous',
        handler: async (req, res) => {
          let pathname, search;
          try { const u = new URL(req.url ?? '/', 'http://x'); pathname = u.pathname; search = u.search; }
          catch { res.writeHead(400).end(); return; }
          /* 查询串必须一并转发：/api/agent_ws?id=…、/api/skills/search?q=… 等端点依赖 ? 参数 */
          const sub = (pathname.slice(BRIDGE_MOUNT.length) || '/') + (search || '');
          bridge.proxy(req, res, sub);
        },
      }),
    'inkbrook-manor: bridge proxy',
  );

  /* 4) 工作区桥 API：GET 列出原生工作区；POST ensure 把 agent 工作地点注册成原生工作区 */
  ctx.effect(
    () =>
      webServer.register({
        kind: 'exact',
        path: '/plugins/inkbrook-manor/api/workspaces',
        auth: 'anonymous',
        handler: async (req, res) => {
          if (req.method === 'GET') {
            const ws = listWorkspaces(ctx);
            if (ws === null) writeJson(req, res, 200, { ok: false, reason: 'workspace-registry-unavailable' });
            else if (ws && ws.error) writeJson(req, res, 500, { ok: false, error: ws.error });
            else writeJson(req, res, 200, { ok: true, workspaces: ws });
            return;
          }
          if (req.method === 'POST') {
            let body;
            try { body = await readJsonBody(req); }
            catch { writeJson(req, res, 400, { ok: false, error: 'bad json' }); return; }
            /* ensure：把目录注册成原生工作区（幂等，已在册返回既有）；
               attach：把会话挂进该目录对应工作区的账本（bridge 起的会话不会自动归区，此处补挂） */
            if (body.action === 'ensure' || body.action === 'attach') {
              let reg = null;
              try { reg = ctx.get('workspaceRegistry'); } catch { /* absent */ }
              if (!reg) {
                writeJson(req, res, 200, { ok: false, reason: 'workspace-registry-unavailable' });
                return;
              }
              try {
                if (body.action === 'ensure') {
                  if (typeof body.path !== 'string' || !body.path) { writeJson(req, res, 400, { ok: false, error: 'need path' }); return; }
                  const ws = await reg.create(body.path, typeof body.title === 'string' && body.title ? body.title : undefined);
                  writeJson(req, res, 200, { ok: true, ws: { id: ws.id, title: ws.title, path: ws.path } });
                } else {
                  if (typeof body.path !== 'string' || !body.path || typeof body.sid !== 'string' || !body.sid) { writeJson(req, res, 400, { ok: false, error: 'need path & sid' }); return; }
                  /* resolveByPath 是 async（官方用法：await (await registry.resolveByPath(cwd))?.attachSession(sid)） */
                  const ws = await reg.resolveByPath(body.path);
                  if (!ws) { writeJson(req, res, 200, { ok: true, attached: false, reason: 'no-workspace-at-path' }); return; }
                  await ws.attachSession(body.sid);
                  writeJson(req, res, 200, { ok: true, attached: true, ws: { id: ws.id, title: ws.title } });
                }
              } catch (e) {
                writeJson(req, res, 200, { ok: false, error: String((e && e.message) || e) });
              }
              return;
            }
            writeJson(req, res, 400, { ok: false, error: 'need action=ensure|attach' });
          }
          res.writeHead(405, { allow: 'GET, POST', 'cache-control': 'no-store' });
          res.end();
        },
      }),
    'inkbrook-manor: workspaces api',
  );

  /* [B] 插件卸载/热重载时收掉 bridge 子进程 */
  ctx.effect(() => () => bridge.stop(), 'inkbrook-manor: bridge stop');

  /* 5) 原生 UI 注入庄园入口按钮 */
  ctx.effect(() => webServer.tapIndex((html) => html.replace('</body>', entryButtonHtml() + '</body>')), 'inkbrook-manor: index entry');

  /* 5) 启动日志的庄园入口行 */
  try {
    const origin = webServer.getOrigin();
    ctx.emit?.('webserver/entry-url', origin, [{ label: '墨溪别院（庄园）', url: origin + routeBase + '/', open: false }]);
    ctx.logger?.info?.(`inkbrook-manor: manor ready at ${origin}${routeBase}/`);
  } catch { /* webServer 未监听完成时忽略 */ }
}
