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
const zlib = require('zlib');
const crypto = require('crypto');
const { URL } = require('url');

const { ALL_STOCKS, searchStocks } = require('./src/stocks');
const { getQuotes, getKline } = require('./src/quoteProvider');
const account = require('./src/account');

/* ===================== 热门排行（按成交额） =====================
 * 全市场 5500+ 只成交额排序代价较高，故后台并发构建并缓存完整有序列表，
 * 列表接口直接按页切片，前端不再需要下载全量标的池与排行数组。
 * 降频到 10 分钟，也降低对上游行情源的访问压力。 */
const STOCK_BY_SYMBOL = new Map(ALL_STOCKS.map((s) => [s.symbol, s]));
const rankCache = { order: [], list: [], ready: false, building: false, builtAt: 0 };
const RANK_TTL = 10 * 60 * 1000;
async function buildRank(force) {
  if (rankCache.building) return;
  if (!force && rankCache.ready && Date.now() - rankCache.builtAt < RANK_TTL) return;
  rankCache.building = true;
  try {
    const symbols = ALL_STOCKS.map((s) => s.symbol);
    const { quotes } = await getQuotes(symbols);
    const amountMap = new Map(quotes.map((q) => [q.symbol, q.amount || 0]));
    const order = symbols.slice().sort((a, b) => (amountMap.get(b) || 0) - (amountMap.get(a) || 0));
    rankCache.order = order;
    rankCache.list = order.map((s) => STOCK_BY_SYMBOL.get(s)).filter(Boolean);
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
/* 大 JSON（全市场标的池约 400KB）启用 gzip，移动端首屏传输量降到约 1/4。
 * res.__acceptGzip 由请求入口按每个响应单独设置，天然并发安全。 */
function sendJSON(res, code, obj) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  };
  let body = Buffer.from(JSON.stringify(obj));
  if (res.__acceptGzip && body.length > 1024) {
    body = zlib.gzipSync(body, { level: 6 });
    headers['Content-Encoding'] = 'gzip';
    headers['Vary'] = 'Accept-Encoding';
  }
  res.writeHead(code, headers);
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
/* 字体 4.7MB 原先每次请求都要 readFile 全量读盘并重复传输；
 * 这里做内存缓存 + ETag/304 + 长 Cache-Control，二次访问零传输。 */
const STATIC_CACHE = new Map();
const COMPRESSIBLE = new Set(['.html', '.css', '.js', '.json', '.svg']);

function serveStatic(res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  // 防目录穿越
  const safe = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(PUBLIC_DIR, safe);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  const ext = path.extname(filePath).toLowerCase();
  const immutable = ext === '.woff2' || ext === '.woff' || ext === '.ttf';
  const cacheControl = immutable ? 'public, max-age=31536000, immutable' : 'public, max-age=60';

  const cached = STATIC_CACHE.get(filePath);
  if (cached) {
    if (res.__ifNoneMatch === cached.etag) {
      res.writeHead(304, { ETag: cached.etag, 'Cache-Control': cacheControl });
      return res.end();
    }
    const headers = Object.assign({ 'Content-Type': cached.mime, ETag: cached.etag, 'Cache-Control': cacheControl }, res.__acceptGzip && cached.gz ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {});
    res.writeHead(200, headers);
    return res.end(res.__acceptGzip && cached.gz ? cached.gz : cached.buf);
  }

  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    const mime = MIME[ext] || 'application/octet-stream';
    const etag = '"' + crypto.createHash('md5').update(buf).digest('hex').slice(0, 16) + '"';
    let gz = null;
    if (COMPRESSIBLE.has(ext) && buf.length > 1024 && res.__acceptGzip) gz = zlib.gzipSync(buf, { level: 6 });
    // 单个文件上限 8MB 才进内存缓存
    if (buf.length < 8 * 1024 * 1024) STATIC_CACHE.set(filePath, { buf, gz, etag, mime });

    if (res.__ifNoneMatch === etag) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': cacheControl });
      return res.end();
    }
    const headers = Object.assign({ 'Content-Type': mime, ETag: etag, 'Cache-Control': cacheControl }, gz ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {});
    res.writeHead(200, headers);
    res.end(gz || buf);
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

  // 全市场标的池（兼容旧客户端；新前端走 /api/market 分页，不再下载全量）
  if (pathname === '/api/stocks' && req.method === 'GET') {
    return ok(res, { stocks: ALL_STOCKS, count: ALL_STOCKS.length });
  }

  /* 行情列表分页接口：服务端排序 + 过滤 + 切片，单页仅几十条。
   * 前端因此无需下载 5572 只标的池（约 400KB）与排行数组，也无需在浏览器里
   * 对全市场做 slice/sort，首屏 DOM 从上万节点降到几十行。 */
  if (pathname === '/api/market' && req.method === 'GET') {
    const view = query.get('view') === 'fav' ? 'fav' : 'hot';
    const q = String(query.get('q') || '').trim().toLowerCase();
    const page = Math.max(1, parseInt(query.get('page') || '1', 10) || 1);
    const size = Math.min(Math.max(parseInt(query.get('size') || '30', 10) || 30, 1), 60);
    const uid = getUserId(req, query);

    let base;
    if (view === 'fav') {
      const favs = uid ? account.getFavorites(uid) : [];
      base = favs.map((s) => STOCK_BY_SYMBOL.get(s)).filter(Boolean);
    } else if (rankCache.ready && rankCache.list.length) {
      base = rankCache.list;
    } else {
      base = ALL_STOCKS; // 热门榜未就绪时按代码序兜底
    }

    const matched = q
      ? base.filter((s) => s.name.toLowerCase().includes(q) || s.code.includes(q) || s.symbol.includes(q))
      : base;
    // 搜索结果设上限，避免翻页把全市场拉完（真正的全市场检索用 /api/search）
    const SEARCH_CAP = 300;
    const total = q ? Math.min(matched.length, SEARCH_CAP) : matched.length;
    const start = (page - 1) * size;
    const items = matched.slice(start, Math.min(start + size, total));
    return ok(res, {
      items, total, page, size, view,
      hasMore: start + items.length < total,
      rankReady: rankCache.ready,
    });
  }

  // 热门排行状态（轻量：只回就绪标记，不再回传 5572 个 symbol 的数组）
  if (pathname === '/api/rank' && req.method === 'GET') {
    if (!rankCache.ready) buildRank();
    return ok(res, { ready: rankCache.ready, total: rankCache.order.length, builtAt: rankCache.builtAt });
  }

  // 搜索（限制条数，避免一次返回全市场）
  if (pathname === '/api/search' && req.method === 'GET') {
    const q = query.get('q') || '';
    return ok(res, { stocks: searchStocks(q).slice(0, 20) });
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
  // 按请求记录编码协商信息，供 JSON / 静态资源响应函数读取
  res.__acceptGzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
  res.__ifNoneMatch = req.headers['if-none-match'];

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
  // 延迟几秒再构建热门榜：避免启动瞬间冲击上游行情接口，也不拖慢首屏
  setTimeout(() => {
    buildRank(true).then(() => {
      console.log(`[ashare-sim] 热门榜已构建：${rankCache.order.length} 只（成交额排序）`);
    });
  }, 3000);
});
