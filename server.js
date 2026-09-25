'use strict';

/*
 * A股模拟仓 — 零依赖后端服务（仅使用 Node.js 内置模块，无需 npm install）
 * ------------------------------------------------------------------
 * 运行：  node server.js      # 然后浏览器打开 http://localhost:3000
 * 端口：  PORT 环境变量可改（默认 3000）
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const { ALL_STOCKS, searchStocks } = require('./src/stocks');
const { getQuotes, getKline } = require('./src/quoteProvider');
const account = require('./src/account');

/* ===================== 热门排行（按成交额） =====================
 * 全市场 5500+ 只一次性拉取成交额排序代价较高，故后台构建并缓存，
 * 行情页首次加载即触发构建，之后每 5 分钟刷新一次。 */
const rankCache = { order: [], ready: false, building: false, builtAt: 0 };
const RANK_TTL = 5 * 60 * 1000;
async function buildRank(force) {
  if (rankCache.building) return;
  if (!force && rankCache.ready && Date.now() - rankCache.builtAt < RANK_TTL) return;
  rankCache.building = true;
  try {
    const symbols = ALL_STOCKS.map((s) => s.symbol);
    const { quotes } = await getQuotes(symbols);
    const amountMap = new Map(quotes.map((q) => [q.symbol, q.amount || 0]));
    rankCache.order = symbols.slice().sort((a, b) => (amountMap.get(b) || 0) - (amountMap.get(a) || 0));
    rankCache.ready = true;
    rankCache.builtAt = Date.now();
  } catch (e) {
    console.error('[rank] 热门榜构建失败：', e.message);
  } finally {
    rankCache.building = false;
  }
}

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

/* ===================== 基础响应 ===================== */
function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}
function ok(res, data) {
  sendJSON(res, 200, Object.assign({ ok: true }, data));
}
function fail(res, code, msg) {
  sendJSON(res, code, { ok: false, msg });
}

/* 解析用户标识：请求头 x-user-id 优先，其次查询参数 uid */
function getUserId(req, query) {
  const h = req.headers['x-user-id'];
  if (h && String(h).trim()) return String(h).trim();
  const q = query.get('uid');
  if (q && String(q).trim()) return String(q).trim();
  return null;
}

/* 读取 JSON 请求体（带超时与大小限制，防止异常请求挂起） */
function readBody(req, limit = 1e6) {
  return new Promise((resolve) => {
    let data = '';
    let tooBig = false;
    req.on('data', (c) => {
      data += c;
      if (data.length > limit) {
        tooBig = true;
        req.destroy();
      }
    });
    req.on('end', () => {
      if (tooBig) return resolve({});
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (_) {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

/* ===================== 静态资源 ===================== */
function serveStatic(res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  // 防目录穿越
  const safe = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(PUBLIC_DIR, safe);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(buf);
  });
}

/* ===================== API ===================== */
async function handleApi(req, res, pathname, query) {
  // 配置
  if (pathname === '/api/config' && req.method === 'GET') {
    return ok(res, {
      initialCash: account.INITIAL_CASH,
      feeRate: account.FEE_RATE,
      dataSource: '同花顺实时行情（兼容公开行情源兜底）',
    });
  }

  // 全市场标的池（约 5500+ 只，含沪/深主板、创业板、科创板）
  if (pathname === '/api/stocks' && req.method === 'GET') {
    return ok(res, { stocks: ALL_STOCKS, count: ALL_STOCKS.length });
  }

  // 热门排行（按成交额，从热到冷）；后台构建，未就绪时前端回退按代码排序
  if (pathname === '/api/rank' && req.method === 'GET') {
    if (!rankCache.ready) buildRank();
    return ok(res, { order: rankCache.order, ready: rankCache.ready, total: rankCache.order.length });
  }

  // 搜索
  if (pathname === '/api/search' && req.method === 'GET') {
    const q = query.get('q') || '';
    return ok(res, { stocks: searchStocks(q) });
  }

  // 实时行情
  if (pathname === '/api/quotes' && req.method === 'GET') {
    const codes = String(query.get('codes') || '')
      .split(',')
      .map((c) => c.trim())
      .filter(Boolean);
    try {
      const { quotes, source } = await getQuotes(codes);
      const map = {};
      for (const q of quotes) map[q.symbol] = q;
      return ok(res, { quotes, map, source });
    } catch (e) {
      return fail(res, 502, '行情获取失败：' + e.message);
    }
  }

  // 近期 K 线（折线图数据源）
  if (pathname === '/api/kline' && req.method === 'GET') {
    const symbol = query.get('symbol') || '';
    const days = parseInt(query.get('days') || '40', 10);
    try {
      const { kline, source } = await getKline(symbol, days);
      return ok(res, { symbol, kline, source, days });
    } catch (e) {
      return fail(res, 502, 'K线获取失败：' + e.message);
    }
  }

  // 账户快照（含实时市值、收益、交易总额）
  if (pathname === '/api/account' && req.method === 'GET') {
    const uid = getUserId(req, query);
    if (!uid) return fail(res, 400, '缺少用户标识');
    const acc = account.getAccount(uid);
    const heldSymbols = Object.keys(acc.positions);
    let quoteMap = {};
    let source = '—';
    if (heldSymbols.length) {
      try {
        const r = await getQuotes(heldSymbols);
        for (const q of r.quotes) quoteMap[q.symbol] = q;
        source = r.source;
      } catch (_) {
        /* 行情不可用时按持仓成本估值 */
      }
    }
    return ok(res, { snapshot: account.snapshot(acc, quoteMap), source });
  }

  // 模拟交易（按实时价成交）
  if (pathname === '/api/trade' && req.method === 'POST') {
    const uid = getUserId(req, query);
    if (!uid) return fail(res, 400, '缺少用户标识');
    const body = await readBody(req);
    const { symbol, side, qty, name } = body || {};
    if (!['buy', 'sell'].includes(side)) return fail(res, 400, '交易方向无效');
    if (!symbol) return fail(res, 400, '缺少股票代码');

    let price = null;
    try {
      const { quotes } = await getQuotes([symbol]);
      const q = quotes.find((x) => x.symbol === symbol);
      if (!q) return fail(res, 400, '无法获取该股票实时行情');
      price = q.price;
    } catch (e) {
      return fail(res, 502, '行情获取失败：' + e.message);
    }

    const r =
      side === 'buy'
        ? account.buy(uid, symbol, name, qty, price)
        : account.sell(uid, symbol, qty, price);
    if (!r.ok) return fail(res, 400, r.msg);

    const after = await getQuotes(Object.keys(r.account.positions));
    const quoteMap = {};
    for (const q of after.quotes) quoteMap[q.symbol] = q;
    return ok(res, {
      snapshot: account.snapshot(r.account, quoteMap),
      executedPrice: price,
      side,
      symbol,
    });
  }

  // 重置账户：持仓清零、收益与交易总额归零
  if (pathname === '/api/reset' && req.method === 'POST') {
    const uid = getUserId(req, query);
    if (!uid) return fail(res, 400, '缺少用户标识');
    const fresh = account.reset(uid);
    return ok(res, { snapshot: account.snapshot(fresh, {}) });
  }

  // 收藏股（按用户持久化）
  if (pathname === '/api/favorites' && req.method === 'GET') {
    const uid = getUserId(req, query);
    if (!uid) return fail(res, 400, '缺少用户标识');
    return ok(res, { favorites: account.getFavorites(uid) });
  }
  if (pathname === '/api/favorites' && req.method === 'POST') {
    const uid = getUserId(req, query);
    if (!uid) return fail(res, 400, '缺少用户标识');
    const body = await readBody(req);
    const r = account.toggleFavorite(uid, body && body.symbol);
    if (!r.ok) return fail(res, 400, r.msg);
    return ok(res, { favorites: r.favorites, favorited: r.favorited });
  }

  return fail(res, 404, '接口不存在');
}

/* ===================== 服务器 ===================== */
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const pathname = decodeURIComponent(u.pathname);

  if (pathname.startsWith('/api/')) {
    try {
      await handleApi(req, res, pathname, u.searchParams);
    } catch (e) {
      fail(res, 500, '服务器内部错误：' + e.message);
    }
    return;
  }

  serveStatic(res, pathname);
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`[ashare-sim] 端口 ${PORT} 已被占用，请先关闭占用进程或设置 PORT 环境变量。`);
  } else {
    console.error('[ashare-sim] 服务启动失败：', e.message);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`[ashare-sim] A股模拟仓已启动: http://localhost:${PORT}`);
  console.log(
    `[ashare-sim] 初始资金 ${account.INITIAL_CASH} 元 · 数据源：同花顺实时行情（公开行情源兜底）`
  );
  console.log('[ashare-sim] 零依赖运行（仅 Node.js 内置模块），无需 npm install。');
  // 后台构建热门排行（按成交额），不阻塞启动
  buildRank(true).then(() => {
    console.log(`[ashare-sim] 热门榜已构建：${rankCache.order.length} 只（成交额排序）`);
  });
});
