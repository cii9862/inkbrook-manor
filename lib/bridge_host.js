/* 墨溪别院 B 方案 · bridge 宿主
 *
 * 职责：
 *   1. 在 dsh webServer 进程内拉起内置 bridge 子进程（随机高位端口、loopback）
 *   2. 把 /plugins/inkbrook-manor/bridge/api/* 流式反向代理到子进程
 *   3. Key 配置落在 DSH_HOME/inkbrook-manor/state/key.txt，永不入库
 *   4. 子进程崩溃自动重启一次；插件卸载时 killTree
 *
 * 设计约束：零 npm 依赖，只用 node 内置模块。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_SCRIPT = path.join(__dirname, 'bridge', 'server.mjs');

function maskKey(k) {
  if (!k) return '';
  const s = String(k);
  return s.length <= 8 ? '****' : s.slice(0, 4) + '****' + s.slice(-4);
}

export function createBridgeHost(ctx, config = {}) {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const baseDir = path.join(home, 'inkbrook-manor');
  const stateDir = path.join(baseDir, 'state');
  const keyFile = path.join(stateDir, 'key.txt');
  const portFile = path.join(stateDir, 'bridge.port');
  try { fs.mkdirSync(stateDir, { recursive: true }); } catch {}

  let child = null;
  let port = 0;
  let restarts = 0;
  let stopping = false;
  let lastError = null;

  function readKey() {
    try { return fs.readFileSync(keyFile, 'utf8').trim(); } catch { return ''; }
  }
  function writeKey(k) {
    if (typeof k !== 'string' || k.trim().length <= 20) return false;
    fs.writeFileSync(keyFile, k.trim(), { encoding: 'utf8', mode: 0o600 });
    try { if (process.platform !== 'win32') fs.chmodSync(keyFile, 0o600); } catch {}
    return true;
  }

  function killTree(c) {
    if (!c || !c.pid) return;
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(c.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } else {
        try { process.kill(-c.pid, 'SIGTERM'); } catch { c.kill('SIGTERM'); }
      }
    } catch {}
  }

  function detectDsh() {
    const bin = process.platform === 'win32' ? 'dsh.cmd' : 'dsh';
    const vendorBin = path.join(__dirname, '..', 'vendor', bin);
    const use = fs.existsSync(vendorBin) ? vendorBin : bin;
    let r = null;
    try { r = spawnSync(use, ['--version'], { encoding: 'utf8', timeout: 4000, windowsHide: true, shell: process.platform === 'win32' }); } catch {}
    return { found: !!(r && !r.error && r.status === 0), bin: use, version: (r && (r.stdout || r.stderr || '').trim().slice(0, 60)) || '' };
  }

  function start() {
    if (stopping) return;
    try { fs.unlinkSync(portFile); } catch {}
    const env = {
      ...process.env,
      INKBROOK_STATE_DIR: stateDir,
      INKBROOK_KEY_FILE: keyFile,
      INKBROOK_BRIDGE_PORT: '0',
      INKBROOK_BRIDGE_HOST: '127.0.0.1',
      INKBROOK_PLUGIN_URL: (() => { try { return ctx.get('webServer')?.getOrigin?.() || process.env.INKBROOK_PLUGIN_URL || ''; } catch { return ''; } })(),
    };
    if (!env.INKBROOK_PLUGIN_URL) delete env.INKBROOK_PLUGIN_URL;
    /* 以界面填写的 Key 为准：清掉从 dsh 宿主继承的 Key，避免覆盖用户在庄园里换的钥匙。
     * bridge 的 apiKey() 会把 KEY_FILE 里的 Key 注入到它自己 spawn 的 dsh 子进程 env。 */
    delete env.DEEPSEEK_API_KEY;
    try {
      child = spawn(process.execPath, [BRIDGE_SCRIPT], { env, cwd: stateDir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      child.stdout.on('data', (b) => ctx.logger?.info?.('[bridge] ' + String(b).trim().slice(0, 200)));
      child.stderr.on('data', (b) => { lastError = String(b).trim().slice(0, 300); ctx.logger?.warn?.('[bridge:err] ' + lastError); });
      child.on('exit', (code) => {
        if (child && child.pid && stopping === false && restarts < 1) {
          restarts++;
          ctx.logger?.warn?.(`inkbrook-manor: bridge exited(${code}), restarting once`);
          port = 0;
          setTimeout(start, 600);
        } else if (!stopping) {
          lastError = lastError || `bridge exited with code ${code}`;
          port = 0;
        }
      });
      child.on('error', (e) => { lastError = String(e && e.message || e); port = 0; });
    } catch (e) {
      lastError = String(e && e.message || e);
    }
    probe();
  }

  /* 轮询端口文件 + 健康检查（不阻塞 apply） */
  let probing = false;
  function probe() {
    if (probing || port || stopping) return;
    probing = true;
    let tries = 0;
    const timer = setInterval(() => {
      tries++;
      if (port || stopping || tries > 100) { clearInterval(timer); probing = false; return; }
      let p = 0;
      try { p = Number(fs.readFileSync(portFile, 'utf8').trim()) || 0; } catch { return; }
      if (!p) return;
      const req = http.get({ host: '127.0.0.1', port: p, path: '/api/health', timeout: 1500 }, (r) => {
        r.resume();
        if (r.statusCode === 200) { port = p; clearInterval(timer); probing = false; }
      });
      req.on('error', () => {});
      req.on('timeout', () => req.destroy());
    }, 120);
  }

  function status() {
    if (!port) probe();
    return {
      bridgeRunning: !!port,
      keyConfigured: !!readKey(),
      keyMasked: maskKey(readKey()),
      dsh: detectDsh(),
      stateDir,
      port,
      error: port ? null : (lastError || 'bridge 尚未就绪'),
    };
  }

  /* 流式反向代理：请求体 pipe 过去，响应头原样回写，响应体 pipe 回来（NDJSON / 二进制都走这条） */
  function proxy(req, res, subPath) {
    if (!port) {
      probe();
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'bridge 未就绪', detail: lastError || '正在启动' }));
      return;
    }
    let target = null;
    try {
      target = http.request({
        host: '127.0.0.1', port, method: req.method || 'GET', path: subPath || '/',
        headers: { ...req.headers, host: `127.0.0.1:${port}` },
        timeout: 0, // 长任务/流式不能在这里超时，交给 bridge 自己的保险丝
      }, (up) => {
        const headers = { ...up.headers };
        delete headers['transfer-encoding'];
        delete headers['connection'];
        headers['cache-control'] = 'no-store, no-transform';
        try { res.writeHead(up.statusCode || 502, headers); } catch { return; }
        up.pipe(res);
        up.on('error', () => { try { res.end(); } catch {} });
      });
      target.on('error', (e) => {
        lastError = String(e && e.message || e);
        try {
          if (!res.headersSent) {
            res.writeHead(502, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
            res.end(JSON.stringify({ ok: false, error: 'bridge 代理失败', detail: lastError }));
          } else res.end();
        } catch {}
      });
      req.pipe(target);
    } catch (e) {
      try { res.writeHead(500).end(String(e && e.message || e)); } catch {}
    }
  }

  function stop() {
    stopping = true;
    killTree(child);
    child = null;
    port = 0;
  }

  start();
  probe();

  return { start, stop, status, proxy, readKey, writeKey, detectDsh, stateDir, keyFile, paths: { baseDir, stateDir, keyFile, portFile } };
}
