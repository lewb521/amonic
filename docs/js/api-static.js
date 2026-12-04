/* ============================================================
 * GitHub Pages 静态版 API 层
 * 无后端：账户 / 收藏 / 交易全部存 localStorage，行情直连腾讯公开接口。
 * 每个用户在同一浏览器共用一份账户（uid 仅作兼容占位）。
 * ============================================================ */
'use strict';

const INITIAL_CASH = 1000;
const FEE_RATE = 0;
const STORE_KEY = 'ashare_sim_account_v1';
const FAV_KEY = 'ashare_sim_favs_v1';
const ACC_KEY = 'ashare_scheme'; // 与前端配色共用命名空间
const RANK_KEY = 'ashare_sim_rank_v1';

const decodeGBK = (buf) => {
  try { return new TextDecoder('gbk').decode(buf); }
  catch (_) { return new TextDecoder('utf-8').decode(buf); }
};

/* ---------- 标的池（与服务端同一份全市场列表） ---------- */
let ALL_STOCKS = [];
let STOCK_BY_SYMBOL = new Map();
const stockDataPromise = fetch('data/stocks_full.json').then((r) => r.json()).then((list) => {
  ALL_STOCKS = list;
  STOCK_BY_SYMBOL = new Map(list.map((s) => [s.symbol, s]));
  return list;
}).catch(() => []);

/* ---------- localStorage 账户 ---------- */
function loadAcc() {
  try {
    const a = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    if (a && Array.isArray(a.positions) && Array.isArray(a.trades)) return a;
  } catch (_) {}
  return { cash: INITIAL_CASH, positions: [], trades: [], totalVolume: 0, updatedAt: Date.now() };
}
function saveAcc(a) {
  a.updatedAt = Date.now();
  localStorage.setItem(STORE_KEY, JSON.stringify(a));
}
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

function favorites() {
  try { return new Set(JSON.parse(localStorage.getItem(FAV_KEY) || '[]')); }
  catch (_) { return new Set(); }
}
function saveFavorites(set) { localStorage.setItem(FAV_KEY, JSON.stringify([...set])); }

/* ---------- 行情解析（腾讯 GBK） ---------- */
async function fetchTencent(codes) {
  const list = [...new Set(codes.filter(Boolean))];
  if (!list.length) return [];
  const out = [];
  for (let i = 0; i < list.length; i += 40) {
    const group = list.slice(i, i + 40);
    try {
      const res = await fetch('https://qt.gtimg.cn/q=' + group.join(','), { cache: 'no-store' });
      const text = decodeGBK(await res.arrayBuffer());
      const re = /v_([a-z]{2}\d{6})="([^"]*)"/g;
      let m;
      while ((m = re.exec(text))) {
        const f = m[2].split('~');
        if (f.length < 35) continue;
        const price = parseFloat(f[3]);
        if (!isFinite(price) || price <= 0) continue; // 过滤停牌/无效
        const prevClose = parseFloat(f[4]);
        const change = parseFloat(f[31]);
        const changePct = parseFloat(f[32]);
        out.push({
          symbol: m[1],
          code: f[2],
          name: f[1] || m[1],
          price,
          prevClose: isFinite(prevClose) ? prevClose : price,
          open: parseFloat(f[5]) || price,
          high: parseFloat(f[33]) || price,
          low: parseFloat(f[34]) || price,
          change: isFinite(change) ? change : price - prevClose,
          changePct: isFinite(changePct) ? changePct : 0,
          amount: parseFloat(f[37]) || 0, // 万元
          volume: parseFloat(f[36]) || 0,
        });
      }
    } catch (_) { /* 单组失败不影响其它 */ }
  }
  return out;
}

/* 行情缓存 2.5s，避免轮询打爆公共接口 */
const qCache = new Map(); // symbol -> { at, q }
const Q_TTL = 2500;
function getCachedQuotes(codes) {
  const now = Date.now();
  const hit = [], miss = [];
  for (const c of codes) {
    const e = qCache.get(c);
    if (e && now - e.at < Q_TTL) hit.push(e.q); else miss.push(c);
  }
  return { hit, miss };
}

/* ---------- K线（腾讯 JSON，UTF-8，CORS 开放） ---------- */
async function fetchKline(symbol, days) {
  const n = Math.min(Math.max(parseInt(days, 10) || 40, 5), 180);
  if (!/^(sh|sz)\d{6}$/.test(symbol)) return { ok: false, kline: [], source: 'none' };
  const key = symbol + '_' + n;
  const cached = klineCache.get(key);
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return { ok: true, kline: cached.k, source: cached.source };
  try {
    const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${symbol},day,,,${n},qfq`;
    const r = await fetch(url, { cache: 'no-store' });
    const j = await r.json();
    const node = j.data && j.data[symbol];
    const raw = (node && (node.qfqday || node.day)) || [];
    const k = raw.slice(-n).map((d) => ({ date: d[0], close: parseFloat(d[2]) })).filter((d) => isFinite(d.close));
    if (k.length) {
      klineCache.set(key, { at: Date.now(), k, source: '腾讯财经' });
      return { ok: true, kline: k, source: '腾讯财经' };
    }
  } catch (_) {}
  return { ok: false, kline: [], source: 'none' };
}
const klineCache = new Map();

/* ---------- 热门榜：本地按成交额排序（首次拉取候选池并缓存） ---------- */
async function buildRank() {
  await stockDataPromise;
  // 1) 优先用随仓库发布的全市场成交额种子（覆盖 5572 只，含新上市股如宇树科技）
  try {
    const r = await fetch('data/rank_seed.json', { cache: 'no-store' });
    if (r.ok) {
      const seed = await r.json();
      if (seed.order && seed.order.length) {
        // 种子给出顺序，实时刷新其成交额以贴近当前行情（只拉前 600 只，避免打爆公共接口）
        const top = seed.order.slice(0, 600);
        const qs = await fetchTencent(top);
        const amt = new Map(qs.map((q) => [q.symbol, q.amount || 0]));
        const refined = top.slice().sort((a, b) => (amt.get(b) || 0) - (amt.get(a) || 0));
        const order = refined.concat(seed.order.slice(600));
        localStorage.setItem(RANK_KEY, JSON.stringify({ at: Date.now(), order }));
        return order;
      }
    }
  } catch (_) { /* 种子不可达则回退 */ }
  const cached = JSON.parse(localStorage.getItem(RANK_KEY) || 'null');
  if (cached && cached.order && cached.order.length) return cached.order;
  // 兜底：代码序活跃段
  const candidates = ALL_STOCKS.filter((s) =>
    /^sh60|^sh68|^sz00|^sz30/.test(s.symbol)
  ).slice(0, 1200).map((s) => s.symbol);
  const qs = await fetchTencent(candidates);
  const amt = new Map(qs.map((q) => [q.symbol, q.amount || 0]));
  const order = candidates.slice().sort((a, b) => (amt.get(b) || 0) - (amt.get(a) || 0));
  localStorage.setItem(RANK_KEY, JSON.stringify({ at: Date.now(), order }));
  return order;
}
let rankPromise = null;
function getRank() {
  if (!rankPromise) rankPromise = buildRank().catch(() => []);
  return rankPromise;
}

/* ---------- 账户快照（对齐服务端 snapshot 结构） ---------- */
function snapshot() {
  const acc = loadAcc();
  const syms = acc.positions.map((p) => p.symbol);
  const cached = getCachedQuotes(syms);
  const qmap = new Map(cached.hit.map((q) => [q.symbol, q]));
  const positions = acc.positions.map((p) => {
    const q = qmap.get(p.symbol);
    const price = q ? q.price : p.avgCost;
    const mv = round2(price * p.qty);
    const cv = round2(p.avgCost * p.qty);
    const profit = round2(mv - cv);
    return {
      symbol: p.symbol, name: p.name || (STOCK_BY_SYMBOL.get(p.symbol) || {}).name || p.symbol,
      qty: p.qty, avgCost: p.avgCost, price, marketValue: mv,
      profit, profitPct: cv ? round2((profit / cv) * 100) : 0,
      changePct: q ? q.changePct : 0,
    };
  });
  const marketValue = round2(positions.reduce((s, p) => s + p.marketValue, 0));
  const costValue = round2(positions.reduce((s, p) => s + p.avgCost * p.qty, 0));
  const equity = round2(acc.cash + marketValue);
  const totalProfit = round2(equity - INITIAL_CASH);
  return {
    userId: 'local', cash: acc.cash, initialCash: INITIAL_CASH,
    marketValue, costValue, equity, totalProfit,
    returnRate: round2((totalProfit / INITIAL_CASH) * 100),
    totalVolume: acc.totalVolume,
    positions, trades: acc.trades.slice(-50).reverse(), tradeCount: acc.trades.length,
    updatedAt: acc.updatedAt,
  };
}

/* ---------- 路由：与服务端 API 同签名，前端 api() 无需改动 ---------- */
async function staticApi(path, opts = {}) {
  const [rawPath, qs] = path.split('?');
  const query = new URLSearchParams(qs || '');
  const method = (opts.method || 'GET').toUpperCase();
  let body = {};
  if (opts.body) { try { body = JSON.parse(opts.body); } catch (_) {} }

  switch (rawPath) {
    case '/api/config':
      return { ok: true, initialCash: INITIAL_CASH, feeRate: FEE_RATE, dataSource: '腾讯财经（静态版直连）' };

    case '/api/quotes': {
      const codes = (query.get('codes') || '').split(',').filter(Boolean);
      if (!codes.length) return { ok: true, quotes: [], source: 'none' };
      const { hit, miss } = getCachedQuotes(codes);
      let quotes = hit.slice();
      if (miss.length) {
        const fresh = await fetchTencent(miss);
        for (const q of fresh) qCache.set(q.symbol, { at: Date.now(), q });
        quotes = quotes.concat(fresh);
      }
      // 按请求顺序返回，并用标的池补名称
      const bySym = new Map(quotes.map((q) => [q.symbol, q]));
      const ordered = codes.map((c) => bySym.get(c)).filter(Boolean).map((q) => {
        const s = STOCK_BY_SYMBOL.get(q.symbol);
        return s && s.name && !q.name ? Object.assign({}, q, { name: s.name }) : q;
      });
      return { ok: true, quotes: ordered, source: '腾讯财经' };
    }

    case '/api/kline': {
      const r = await fetchKline(query.get('symbol'), query.get('days') || 40);
      return r;
    }

    case '/api/account':
      return { ok: true, snapshot: snapshot() };

    case '/api/trade': {
      const sym = String(body.symbol || '');
      const side = body.side === 'sell' ? 'sell' : 'buy';
      const qty = Math.floor(Number(body.qty) || 0);
      if (!/^(sh|sz)\d{6}$/.test(sym)) return { ok: false, msg: '代码无效' };
      if (qty <= 0) return { ok: false, msg: '数量无效' };
      // 以实时价成交
      const q = (await fetchTencent([sym]))[0];
      if (!q) return { ok: false, msg: '行情获取失败，请稍后重试' };
      const acc = loadAcc();
      const price = q.price;
      const name = body.name || q.name || sym;
      if (side === 'buy') {
        const cost = round2(price * qty);
        const fee = round2(cost * FEE_RATE);
        if (cost + fee > acc.cash) return { ok: false, msg: '资金不足' };
        const pos = acc.positions.find((p) => p.symbol === sym);
        if (pos) {
          const totalQty = pos.qty + qty;
          pos.avgCost = round2((pos.avgCost * pos.qty + cost + fee) / totalQty);
          pos.qty = totalQty;
          pos.name = name;
        } else {
          acc.positions.push({ symbol: sym, name, qty, avgCost: round2((cost + fee) / qty) });
        }
        acc.cash = round2(acc.cash - cost - fee);
        acc.totalVolume = round2(acc.totalVolume + cost);
      } else {
        const pos = acc.positions.find((p) => p.symbol === sym);
        if (!pos || pos.qty < qty) return { ok: false, msg: '持仓不足' };
        const amount = round2(price * qty);
        const fee = round2(amount * FEE_RATE);
        acc.cash = round2(acc.cash + amount - fee);
        acc.totalVolume = round2(acc.totalVolume + amount);
        pos.qty -= qty;
        if (pos.qty <= 0) acc.positions = acc.positions.filter((p) => p.symbol !== sym);
      }
      acc.trades.push({
        symbol: sym, name, side, qty, price, amount: round2(price * qty), time: new Date().toISOString(),
      });
      if (acc.trades.length > 200) acc.trades = acc.trades.slice(-200);
      saveAcc(acc);
      return { ok: true, snapshot: snapshot() };
    }

    case '/api/reset': {
      saveAcc({ cash: INITIAL_CASH, positions: [], trades: [], totalVolume: 0, updatedAt: Date.now() });
      return { ok: true, snapshot: snapshot() };
    }

    case '/api/favorites': {
      const favs = favorites();
      if (method === 'POST') {
        const sym = String(body.symbol || '');
        if (favs.has(sym)) favs.delete(sym); else favs.add(sym);
        saveFavorites(favs);
        return { ok: true, favorites: [...favs], favorited: favs.has(sym) };
      }
      return { ok: true, favorites: [...favs] };
    }

    case '/api/rank': {
      const order = await getRank();
      return { ok: true, ready: order.length > 0, order, total: order.length };
    }

    case '/api/search': {
      await stockDataPromise;
      const q = String(query.get('q') || '').trim().toLowerCase();
      const list = q ? ALL_STOCKS.filter((s) =>
        s.name.toLowerCase().includes(q) || s.code.includes(q) || s.symbol.includes(q)
      ).slice(0, 50) : [];
      return { ok: true, stocks: list };
    }

    case '/api/market': {
      const view = query.get('view') === 'fav' ? 'fav' : 'hot';
      const q = String(query.get('q') || '').trim().toLowerCase();
      const page = Math.max(1, parseInt(query.get('page') || '1', 10) || 1);
      const size = Math.min(Math.max(parseInt(query.get('size') || '30', 10) || 30, 1), 60);
      await stockDataPromise;
      let base;
      if (view === 'fav') {
        base = [...favorites()].map((s) => STOCK_BY_SYMBOL.get(s)).filter(Boolean);
      } else {
        const order = await getRank();
        base = order.length
          ? order.map((s) => STOCK_BY_SYMBOL.get(s)).filter(Boolean)
          : ALL_STOCKS;
      }
      const match = (s) => s.name.toLowerCase().includes(q) || s.code.includes(q) || s.symbol.includes(q);
      let matched = q ? base.filter(match) : base;
      // 候选池（热门榜前 1200）未命中时回退全市场 5572 只，
      // 否则新上市 / 冷门股（如宇树科技 688836）在行情页搜索会显示"没有匹配"。
      if (q && view === 'hot' && !matched.length) matched = ALL_STOCKS.filter(match);
      const total = q ? Math.min(matched.length, 300) : matched.length;
      const start = (page - 1) * size;
      const items = matched.slice(start, Math.min(start + size, total));
      return {
        ok: true, items, total, page, size, view,
        hasMore: start + items.length < total,
        rankReady: !!(await getRank()).length,
      };
    }

    default:
      return { ok: false, msg: '未知接口 ' + rawPath };
  }
}

window.__staticApi = staticApi;
