// ============================================================
//  SURVWAR 快递手机 · 兑换服务 + 桥接（零依赖单文件）
//  跑在 Silly Development 上，24 小时不休眠
//
//  它做两件事：
//   1) 兑换 HTTP 接口：/ /redeem /codes /status /diag /cmd
//   2) 桥接：轮询 MC 服日志 → 抓到 [SURVWAR_CLAIM]|玩家|码
//            → 调主站 /shop/api/claim 校验 → 成功后回面板下发 give/tell
//
//  环境变量（在面板 Startup 里填，绝对不要写进代码，仓库是公开的）：
//   PANEL_EMAIL     面板登录邮箱
//   PANEL_PASSWORD  面板登录密码
//   SERVER_ID       实例 ID（默认已填 PUBG 那台）
//   PANEL_BASE      面板地址（默认 https://www.powerupstack.com）
//   CLAIM_URL       主站校验接口（默认 survwar.dockhosting.cloud 那条）
//   CLAIM_KEY       x-api-key（默认 survwar-claim-2026）
//   BRIDGE          1 开桥接，0 只当兑换服务（默认 1）
//   DRY             1 只打印不发奖（默认 0）
// ============================================================

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

// ---------------- 端口 ----------------
function pickPort() {
  for (const k of ['SERVER_PORT', 'PORT', 'SILLY_PORT', 'APP_PORT']) {
    const n = Number(String(process.env[k] || '').trim());
    if (Number.isInteger(n) && n > 0 && n < 65536) return n;
  }
  return 3000;
}
const PORT = pickPort();
const HOST = '0.0.0.0';

// ---------------- 配置 ----------------
const CREDS_FILE = path.join(process.env.DATA_DIR || '.', 'creds.json');
function loadCreds() {
  try { return JSON.parse(fs.readFileSync(CREDS_FILE, 'utf8')); } catch { return {}; }
}
const FILE_CREDS = loadCreds();

const CFG = {
  panelBase: (process.env.PANEL_BASE || 'https://www.powerupstack.com').replace(/\/+$/, ''),
  serverId: process.env.SERVER_ID || '01a10aa2-19ab-7d70-917e-7827452c1e2a',
  email: process.env.PANEL_EMAIL || FILE_CREDS.email || '',
  password: process.env.PANEL_PASSWORD || FILE_CREDS.password || '',
  claimUrl: process.env.CLAIM_URL || 'https://survwar.dockhosting.cloud/shop/api/claim',
  claimKey: process.env.CLAIM_KEY || 'survwar-claim-2026',
  bridgeOn: String(process.env.BRIDGE ?? '1') !== '0',
  dry: String(process.env.DRY ?? '0') === '1',
  pollMs: Number(process.env.POLL_MS || 5000),
  adminKey: process.env.ADMIN_KEY || 'survwar-admin-2026',
  dataDir: process.env.DATA_DIR || '.'
};

const CODES_FILE = path.join(CFG.dataDir, 'codes.json');
const USED_FILE = path.join(CFG.dataDir, 'used.json');
const SEEN_FILE = path.join(CFG.dataDir, 'seen.json');

// ---------------- 数据层 ----------------
function loadJSON(f, fb) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fb; } }
function saveJSON(f, d) { try { fs.writeFileSync(f, JSON.stringify(d, null, 2)); } catch (e) { console.log('[警告] 写文件失败：' + e.message); } }

let codes = loadJSON(CODES_FILE, { test123: { reward: '100 积分', once: true } });
let used = loadJSON(USED_FILE, {});
const seen = new Set(loadJSON(SEEN_FILE, []));

// ---------------- 带 cookie 的简易客户端 ----------------
function makeJar() {
  const jar = {};
  return {
    apply() { return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '); },
    absorb(res) {
      let raw = [];
      if (typeof res.headers.getSetCookie === 'function') {
        try { raw = res.headers.getSetCookie(); } catch { raw = []; }
      }
      if (!raw.length) {
        const one = res.headers.get('set-cookie');
        if (one) raw = [one];
      }
      for (const c of raw) {
        const m = String(c).match(/^([^=]+)=([^;]*)/);
        if (m) jar[m[1].trim()] = m[2];
      }
      return jar;
    },
    get() { return { ...jar }; }
  };
}

async function req(url, opts = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), opts.timeout || 12000);
  try { return await fetch(url, { ...opts, signal: ctrl.signal }); }
  finally { clearTimeout(t); }
}

async function readJSON(r) {
  const txt = await r.text();
  try { return JSON.parse(txt); } catch { return { _raw: txt.slice(0, 400) }; }
}

// ---------------- 面板会话 ----------------
let session = { jar: makeJar(), csrf: '', at: 0, ok: false };

// 面板接口可能有好几种写法，挨个试，第一个通的记下来（不硬编码猜死的路径）
const EP = { csrf: null, login: null, logs: null, command: null };
const CSRF_PATHS = ['/api/csrf', '/api/v1/csrf', '/sanctum/csrf-cookie'];
const LOGIN_PATHS = ['/api/v1/auth/login', '/api/auth/login', '/auth/login'];
const LOGS_PATHS = ['/api/v1/instances/{id}/logs', '/api/v1/servers/{id}/logs', '/api/v1/instances/{id}/log'];
const CMD_PATHS = ['/api/v1/instances/{id}/actions/command', '/api/v1/servers/{id}/actions/command', '/api/v1/instances/{id}/command'];

async function getCsrf(jar) {
  if (EP.csrf) {
    const r = await req(CFG.panelBase + EP.csrf, { headers: { Accept: 'application/json' } });
    jar.absorb(r);
    const j = await readJSON(r);
    return { ok: true, csrf: j.token || j.csrfToken || j.csrf || 'x', body: j, http: r.status };
  }
  const tries = [];
  for (const p of CSRF_PATHS) {
    try {
      const r = await req(CFG.panelBase + p, { headers: { Accept: 'application/json' } });
      jar.absorb(r);
      const j = await readJSON(r);
      const csrf = j.token || j.csrfToken || j.csrf || '';
      tries.push({ path: p, http: r.status, hasToken: !!csrf });
      if (r.ok && csrf) { EP.csrf = p; return { ok: true, csrf, tries }; }
    } catch (e) { tries.push({ path: p, err: e.message }); }
  }
  return { ok: false, tries };
}

async function panelLogin(force = false) {
  if (session.ok && !force && Date.now() - session.at < 20 * 60 * 1000) return { ok: true, step: 'cache' };
  const jar = makeJar();
  session = { jar, csrf: '', at: 0, ok: false };

  if (!CFG.email || !CFG.password) {
    return { ok: false, step: 'config', msg: '缺 PANEL_EMAIL / PANEL_PASSWORD 环境变量' };
  }

  try {
    const C = await getCsrf(jar);
    if (!C.ok) return { ok: false, step: 'csrf', msg: 'CSRF 接口都没拿到', tries: C.tries };
    const csrf = C.csrf;

    const bodies = [
      { email: CFG.email, password: CFG.password },
      { username: CFG.email, password: CFG.password },
      { email: CFG.email, password: CFG.password, remember: true }
    ];
    const paths = EP.login ? [EP.login] : LOGIN_PATHS;
    const attempts = [];

    for (const path of paths) {
      for (const body of bodies) {
        try {
          const r = await req(CFG.panelBase + path, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              'x-csrf-token': csrf,
              'x-xsrf-token': csrf,
              Origin: CFG.panelBase,
              Referer: CFG.panelBase + '/',
              Cookie: jar.apply()
            },
            body: JSON.stringify(body)
          });
          jar.absorb(r);
          const j = await readJSON(r);
          const keys = Object.keys(body).join('+');
          attempts.push({ path, keys, http: r.status, body: j });
          if (r.ok && !(j && j.error)) {
            EP.login = path;
            // 关键：登录成功后 CSRF 会轮换，不重新取就会一直 csrf_invalid
            let fresh = csrf;
            try {
              const cRes2 = await req(CFG.panelBase + (EP.csrf || '/api/csrf'), {
                headers: { Accept: 'application/json', Cookie: jar.apply() }
              });
              jar.absorb(cRes2);
              const cj2 = await readJSON(cRes2);
              fresh = cj2.token || cj2.csrfToken || cj2.csrf || csrf;
            } catch { /* 保持旧值 */ }
            session = { jar, csrf: fresh, at: Date.now(), ok: true };
            console.log(`[桥接] 面板登录成功（${path} / ${keys}）`);
            return { ok: true, step: 'login', path, keys };
          }
        } catch (e) {
          attempts.push({ path, keys: Object.keys(body).join('+'), err: e.message });
        }
      }
    }
    return { ok: false, step: 'login', msg: '登录全部尝试均失败', attempts };
  } catch (e) {
    return { ok: false, step: 'network', msg: '连不上面板：' + e.message };
  }
}

function panelHeaders() {
  const c = session.jar.get();
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'x-csrf-token': session.csrf,
    Origin: CFG.panelBase,
    Referer: CFG.panelBase + '/',
    Cookie: session.jar.apply(),
    ...(c['XSRF-TOKEN'] ? { 'x-xsrf-token': c['XSRF-TOKEN'] } : {})
  };
}

async function fetchLogs() {
  const paths = EP.logs ? [EP.logs] : LOGS_PATHS;
  const tries = [];
  for (const raw of paths) {
    const p = raw.replace('{id}', CFG.serverId);
    try {
      const r = await req(CFG.panelBase + p, { headers: panelHeaders() });
      const j = await readJSON(r);
      if (r.status === 401 || r.status === 403) {
        session.ok = false;
        tries.push({ path: p, http: r.status, body: j });
        continue;
      }
      const text = j.text || (j.data && j.data.text) || j.logs || '';
      tries.push({ path: p, http: r.status, len: String(text || '').length });
      if (r.ok) {
        EP.logs = raw;
        return { ok: true, http: r.status, text: String(text || ''), body: text ? null : j, tries };
      }
    } catch (e) { tries.push({ path: p, err: e.message }); }
  }
  return { ok: false, http: tries[tries.length - 1] && tries[tries.length - 1].http, body: tries, tries };
}

async function sendCommand(command) {
  if (CFG.dry) { console.log('[DRY] 命令：' + command); return { ok: true, dry: true }; }
  if (!session.ok) {
    const lg = await panelLogin();
    if (!lg.ok) return { ok: false, step: 'login', body: lg };
  }
  const paths = EP.command ? [EP.command] : CMD_PATHS;
  const tries = [];
  for (const raw of paths) {
    const p = raw.replace('{id}', CFG.serverId);
    try {
      const r = await req(CFG.panelBase + p, { method: 'POST', headers: panelHeaders(), body: JSON.stringify({ command }) });
      const j = await readJSON(r);
      const hint = (r.status === 409 || (j && j.errorCode === 'instance_not_running'))
        ? '实例当前没运行（state=stopped），启动后再发命令'
        : undefined;
      tries.push({ path: p, http: r.status, body: j, hint });
      if (r.ok) {
        EP.command = raw;
        console.log(`[桥接] 命令 HTTP ${r.status}：${command}`);
        return { ok: true, http: r.status, path: p };
      }
    } catch (e) { tries.push({ path: p, err: e.message }); }
  }
  console.log(`[桥接] 命令全部失败：${command}`);
  return { ok: false, tries };
}

// ---------------- 主站校验 ----------------
async function claim(code, player) {
  const r = await req(CFG.claimUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': CFG.claimKey },
    body: JSON.stringify({ code, player })
  });
  const j = await readJSON(r);
  return { http: r.status, ...j };
}

// ---------------- 桥接主循环 ----------------
const CLAIM_RE = /\[SURVWAR_CLAIM\]\|([^|\r\n]+)\|([A-Za-z0-9_-]+)/g;
const bridgeLog = [];
function blog(s) {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${s}`;
  console.log(line);
  bridgeLog.push(line);
  if (bridgeLog.length > 120) bridgeLog.shift();
}

function toGive(command, player) {
  let c = String(command || '').trim();
  if (!c) return `give "${player}" minecraft:diamond 1`;
  c = c.replace(/^give\s+@[srpa]\s/, `give "${player}" `).replace(/\s@[srpa]$/, ` "${player}"`);
  return c;
}

// 从日志还原「当前在线玩家」：最后一条 connected/spawned 与 disconnected 谁靠后
function onlineSet(logText) {
  const on = new Set();
  const re = /Player (connected|disconnected|Spawned):\s*([^,\r\n]+)/g;
  let m;
  while ((m = re.exec(logText)) !== null) {
    const name = m[2].trim().toLowerCase();
    if (m[1] === 'disconnected') on.delete(name); else on.add(name);
  }
  return on;
}

const OFFLINE_NOTICE = new Map();

async function processClaim(player, code, online) {
  const offKey = `${player}|${code}`;
  if (online && !online.has(player.toLowerCase())) {
    const last = OFFLINE_NOTICE.get(offKey) || 0;
    if (Date.now() - last > 60000) {
      OFFLINE_NOTICE.set(offKey, Date.now());
      blog(`⏸ 玩家 ${player} 不在线，暂不消耗取件码（上线后自动处理）`);
    }
    return false;
  }
  blog(`收到取件码：玩家=${player} 码=${code}`);
  let c;
  try { c = await claim(code, player); } catch (e) { blog(`校验请求失败（下轮重试）：${e.message}`); return false; }

  if (c.ok) {
    const cmd = toGive(c.reward && c.reward.command, player);
    blog(`✅ 校验通过 ${player} → ${c.msg || ''} | 命令：${cmd}`);
    await sendCommand(cmd);
    await sendCommand(`tell "${player}" §a[手机] 取件成功：${(c.reward && c.reward.name) || c.msg || ''}`);
  } else {
    blog(`❌ 校验不通过 ${player}：${c.msg || '未知原因'}`);
    await sendCommand(`tell "${player}" §c[手机] ${c.msg || '取件失败'}`);
  }
  return true;
}

let bridgeRunning = false;
let lastPollAt = 0;
async function tick() {
  if (bridgeRunning) return;
  bridgeRunning = true;
  try {
    if (!session.ok) {
      const r = await panelLogin();
      if (!r.ok) return blog('面板未就绪：' + (r.msg || r.step));
    }
    const L = await fetchLogs();
    lastPollAt = Date.now();
    if (!L.ok) {
      blog(`读日志失败 HTTP ${L.http} ${JSON.stringify(L.body || {}).slice(0, 120)}`);
      if (L.http === 401) session.ok = false;
      return;
    }
    CLAIM_RE.lastIndex = 0;
    const hits = [];
    let m;
    const tail = L.text.slice(-60000);
    while ((m = CLAIM_RE.exec(tail)) !== null) hits.push({ player: m[1].trim(), code: m[2] });

    const online = onlineSet(tail);
    for (const h of hits) {
      const key = `${h.player}|${h.code}`;
      if (seen.has(key)) continue;
      const done = await processClaim(h.player, h.code, online);
      if (done) { seen.add(key); saveJSON(SEEN_FILE, [...seen].slice(-2000)); }
    }
  } catch (e) {
    blog('轮询异常：' + e.message);
  } finally {
    bridgeRunning = false;
  }
}

function startBridge() {
  if (!CFG.bridgeOn) { console.log('[桥接] BRIDGE=0，桥接未启动'); return; }
  if (!CFG.email || !CFG.password) console.log('[桥接] 未配置面板账号，桥接待机（打开 /diag 看原因）');
  blog('桥接启动，轮询 ' + CFG.pollMs + 'ms');
  setInterval(tick, CFG.pollMs);
  setTimeout(tick, 300);
}

// ---------------- HTTP 服务 ----------------
function reply(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 1 << 20) { req.destroy(); return; } chunks.push(c); });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { resolve(null); }
    });
    req.on('error', () => resolve(null));
  });
}

function readBodyURL(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const obj = {};
      for (const kv of raw.split('&')) {
        if (!kv) continue;
        const i = kv.indexOf('=');
        obj[decodeURIComponent((i < 0 ? kv : kv.slice(0, i)).replace(/\+/g, ' '))] = decodeURIComponent((i < 0 ? '' : kv.slice(i + 1)).replace(/\+/g, ' '));
      }
      resolve(obj);
    });
    req.on('error', () => resolve({}));
  });
}

const SETUP_PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>SURVWAR 桥接设置</title></head>
<body style="margin:0;font-family:-apple-system,'PingFang SC',sans-serif;background:#f4f3ee;color:#1a1b1c;">
<div style="max-width:420px;margin:0 auto;padding:24px 18px;">
  <h2 style="font-size:18px;margin:0 0 6px;">桥接连接游戏面板</h1>
  <p style="font-size:13px;color:#6b7280;line-height:1.7;margin:0 0 18px;">填一次面板账号，桥接立刻开始工作。密码只写进这台服务器的私有文件，不进代码、不进仓库。</p>
  <form method="POST" action="/setup">
    <label style="display:block;font-size:13px;margin-bottom:6px;">面板邮箱</label>
    <input name="email" placeholder="面板登录邮箱" style="width:100%;box-sizing:border-box;padding:12px;font-size:15px;border:1px solid #dcdbd4;border-radius:10px;margin-bottom:14px;">
    <label style="display:block;font-size:13px;margin-bottom:6px;">面板密码</label>
    <input name="password" type="password" placeholder="输入面板密码" style="width:100%;box-sizing:border-box;padding:12px;font-size:15px;border:1px solid #dcdbd4;border-radius:10px;margin-bottom:18px;">
    <button type="submit" style="width:100%;padding:14px;font-size:16px;font-weight:600;border:0;border-radius:10px;background:#3a7d44;color:#fff;">保存并连接</button>
  </form>
</div></body></html>`;

function doRedeemLocal(codeIn, playerIn) {
  const code = String(codeIn || '').trim();
  const player = String(playerIn || '').trim();
  if (!code || !player) return { ok: false, msg: '缺少参数：code / player' };
  const item = codes[code];
  if (!item) return { ok: false, msg: '取件码不存在' };
  const list = used[code] || [];
  if (list.includes(player.toLowerCase())) return { ok: false, msg: '这个玩家已经用过该码' };
  if (item.once && list.length > 0) return { ok: false, msg: '该取件码已被领取' };
  list.push(player.toLowerCase()); used[code] = list; saveJSON(USED_FILE, used);
  console.log(`[兑换成功] 玩家=${player} 码=${code} 奖励=${item.reward}`);
  return { ok: true, msg: '兑换成功：' + item.reward, reward: item.reward, player };
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, x-api-key' });
    return res.end();
  }
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname.replace(/\/+$/, '') || '/';

  if (req.method === 'GET' && p === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end(`SURVWAR 兑换服务在线 ✅ 码数=${Object.keys(codes).length} 桥接=${CFG.bridgeOn ? '开' : '关'} 面板=${session.ok ? '已登录' : '未登录'}`);
  }

  // 一次性填密码页：手机上打开就能填，不用改面板环境变量
  if (p === '/setup') {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(SETUP_PAGE);
    }
    if (req.method === 'POST') {
      const body = await readBodyURL(req);
      const email = String(body.email || '').trim();
      const password = String(body.password || '').trim();
      if (!email || !password) {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('邮箱和密码都要填');
      }
      saveJSON(CREDS_FILE, { email, password });
      CFG.email = email;
      CFG.password = password;
      session.ok = false;
      blog('已通过网页写入面板账号，立即开始校验');
      const lg = await panelLogin(true);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<html><body style="font-family:sans-serif;padding:24px;">
        <h3>已保存</h3>
        <p>登录结果：${lg.ok ? '✅ 成功，桥接已开始工作' : '❌ 失败 → ' + (lg.msg || lg.step)}</p>
        <p><a href="/diag">点这里看自检详情</a></p></body></html>`);
    }
  }

  // 自检：每一步的真实结果
  if (req.method === 'GET' && p === '/diag') {
    const out = { config: { email: !!CFG.email, password: !!CFG.password, serverId: CFG.serverId, panelBase: CFG.panelBase, claimUrl: CFG.claimUrl, bridge: CFG.bridgeOn, dry: CFG.dry } };
    const lg = await panelLogin(true);
    out.login = lg;
    if (lg.ok) {
      const L = await fetchLogs();
      out.logs = { ok: L.ok, http: L.http, length: (L.text || '').length, tail: (L.text || '').slice(-300), err: L.body };
      out.command = await sendCommand('say SURVWAR桥接自检');
    } else {
      out.hint = '看 login.step：config=缺环境变量 / csrf=面板地址或接口不对 / login=邮箱或密码错 / network=连不上面板';
    }
    out.bridgeTail = bridgeLog.slice(-30);
    return reply(res, 200, out);
  }

  if (req.method === 'POST' && p === '/redeem') {
    const body = await readBody(req);
    if (!body) return reply(res, 400, { ok: false, msg: '请求不是合法 JSON' });
    return reply(res, 200, doRedeemLocal(body.code, body.player));
  }

  if (req.method === 'POST' && p === '/codes') {
    if (req.headers['x-api-key'] !== CFG.adminKey) return reply(res, 401, { ok: false, msg: '密钥不对' });
    const body = await readBody(req);
    if (!body) return reply(res, 400, { ok: false, msg: '请求不是合法 JSON' });
    const items = Array.isArray(body.items) ? body.items : [body];
    let added = 0;
    for (const it of items) {
      const code = String(it.code || '').trim();
      if (!code) continue;
      codes[code] = { reward: String(it.reward || '100 积分'), once: it.once !== false };
      added++;
    }
    saveJSON(CODES_FILE, codes);
    return reply(res, 200, { ok: true, msg: '已新增 ' + added + ' 个码', total: Object.keys(codes).length });
  }

  if (req.method === 'GET' && p === '/status') {
    const code = url.searchParams.get('code');
    if (code) return reply(res, 200, { ok: true, code, exists: !!codes[code], used: used[code] || [] });
    return reply(res, 200, { ok: true, codes: Object.keys(codes).length, usedTotal: Object.values(used).reduce((a, b) => a + b.length, 0), lastPollAt });
  }

  // 手动下发一条命令（调试用）
  if (req.method === 'POST' && p === '/cmd') {
    if (req.headers['x-api-key'] !== CFG.adminKey) return reply(res, 401, { ok: false, msg: '密钥不对' });
    const body = await readBody(req);
    if (!body || !body.command) return reply(res, 400, { ok: false, msg: '缺 command' });
    return reply(res, 200, await sendCommand(String(body.command)));
  }

  reply(res, 404, { ok: false, msg: '接口不存在：' + p });
});

const handler = server.listeners('request')[0];
const bound = [];
function tryListen(port, primary) {
  if (bound.includes(port)) return;
  const s = http.createServer(handler);
  s.on('error', (e) => { if (primary) console.log(`⚠️ 主端口 ${port} 未占用：${e.code || e.message}`); });
  s.listen(port, HOST, () => { bound.push(port); console.log(`✅ 已监听 ${HOST}:${port}${primary ? '（主端口）' : '（备用）'}`); });
}
tryListen(PORT, true);
[3000, 8080].forEach((x) => { if (x !== PORT) tryListen(x, false); });

setTimeout(() => {
  console.log('--------------------------------------------');
  console.log(`✅ 就绪，端口：${bound.join(', ') || '无'} | 自检页：/diag`);
  console.log(`   SERVER_PORT=${process.env.SERVER_PORT || '(空)'}`);
  console.log('--------------------------------------------');
}, 800);

startBridge();

process.on('uncaughtException', (e) => console.log('❌ 未捕获异常：' + (e && e.stack || e)));
process.on('unhandledRejection', (e) => console.log('❌ 未处理 Promise：' + e));
setInterval(() => {}, 1 << 30);
