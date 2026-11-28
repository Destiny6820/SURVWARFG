// SURVWAR 快递手机 · 兑换服务（零依赖版，只用 Node 内置模块）
// 不需要 npm install，不需要 express / cors
// 启动：node index.js   端口读环境变量 PORT，默认 3000

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const PORT = Number(process.env.PORT || 3000);
const ADMIN_KEY = process.env.ADMIN_KEY || 'survwar-admin-2026';
const DATA_DIR = process.env.DATA_DIR || '.';
const CODES_FILE = path.join(DATA_DIR, 'codes.json');
const USED_FILE = path.join(DATA_DIR, 'used.json');

// ---------- 数据层 ----------
function loadJSON(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function saveJSON(file, data) {
  try {
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
  } catch (e) {
    console.log('[警告] 写文件失败：' + e.message);
  }
}

// 兑换码表：{ "码": { reward: "奖励描述", once: true } }
let codes = loadJSON(CODES_FILE, {
  test123: { reward: '100 积分', once: true }
});
// 使用记录：{ "码": ["玩家1", "玩家2"] }
let used = loadJSON(USED_FILE, {});

function reply(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*'
  });
    res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 1024 * 1024) {
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve(null); // 标记解析失败
      }
    });
    req.on('error', () => resolve(null));
  });
}

// ---------- 路由 ----------
const server = http.createServer(async (req, res) => {
  // CORS 预检
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, x-api-key'
    });
    return res.end();
  }

  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname.replace(/\/+$/, '') || '/';

  // 健康检查（面板保活 / 你自己点开看活着没）
  if (req.method === 'GET' && p === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('SURVWAR 兑换服务在线 ✅ 码数=' + Object.keys(codes).length);
  }

  // 换取件码发奖
  if (req.method === 'POST' && p === '/redeem') {
    const body = await readBody(req);
    if (!body) return reply(res, 400, { ok: false, msg: '请求不是合法 JSON' });

    const code = String(body.code || '').trim();
    const player = String(body.player || '').trim();
    if (!code || !player) return reply(res, 200, { ok: false, msg: '缺少参数：code / player' });

    const item = codes[code];
    if (!item) return reply(res, 200, { ok: false, msg: '取件码不存在' });

    const list = used[code] || [];
    if (list.includes(player.toLowerCase())) {
      return reply(res, 200, { ok: false, msg: '这个玩家已经用过该码' });
    }
    if (item.once && list.length > 0) {
      return reply(res, 200, { ok: false, msg: '该取件码已被领取' });
    }

    list.push(player.toLowerCase());
    used[code] = list;
    saveJSON(USED_FILE, used);

    console.log(`[兑换成功] 玩家=${player} 码=${code} 奖励=${item.reward}`);
    return reply(res, 200, {
      ok: true,
      msg: '兑换成功：' + item.reward,
      reward: item.reward,
      player
    });
  }

  // 新增 / 批量新增取件码（给后台用）
  if (req.method === 'POST' && p === '/codes') {
    if (req.headers['x-api-key'] !== ADMIN_KEY) {
      return reply(res, 401, { ok: false, msg: '密钥不对' });
    }
    const body = await readBody(req);
    if (!body) return reply(res, 400, { ok: false, msg: '请求不是合法 JSON' });

    const items = Array.isArray(body.items) ? body.items : [body];
    let added = 0;
    for (const it of items) {
      const code = String(it.code || '').trim();
      if (!code) continue;
      codes[code] = {
        reward: String(it.reward || '100 积分'),
        once: it.once !== false
      };
      added++;
    }
    saveJSON(CODES_FILE, codes);
    return reply(res, 200, { ok: true, msg: '已新增 ' + added + ' 个码', total: Object.keys(codes).length });
  }

  // 查看某个码的使用情况
  if (req.method === 'GET' && p === '/status') {
    const code = url.searchParams.get('code');
    if (code) {
      return reply(res, 200, { ok: true, code, exists: !!codes[code], used: used[code] || [] });
    }
    return reply(res, 200, { ok: true, codes: Object.keys(codes).length, usedTotal: Object.values(used).reduce((a, b) => a + b.length, 0) });
  }

  reply(res, 404, { ok: false, msg: '接口不存在：' + p });
});

server.listen(PORT, () => {
  console.log(`✅ 兑换服务启动，端口 ${PORT}`);
  console.log(`   测试：POST http://127.0.0.1:${PORT}/redeem  {"code":"test123","player":"Steve"}`);
});
