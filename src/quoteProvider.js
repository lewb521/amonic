'use strict';

const https = require('https');
const { TTLCache, mapLimit } = require('./cache');

/**
 * 实时行情获取层
 * ------------------------------------------------------------------
 * 设计目标：连接同花顺（THS）实时行情，并对公开行情源做兜底，保证始终有真实行情。
 *
 * 数据源优先级（带熔断）：
 *   1. 同花顺 THS  — 若配置了可用的 THS / iFinD 行情网关（env THS_QUOTE_URL），优先使用。
 *                   公开 realhead 接口在部分网络环境会被网关拦截（返回 502），此时自动熔断并下沉。
 *   2. 腾讯财经 qt.gtimg.cn — 返回沪深京实时行情（GBK），含涨跌额/涨跌幅，稳定可用。
 *   3. 新浪财经 hq.sinajs.cn — 同上，作为最后兜底。
 *
 * 三个源均提供同一批 A 股实时数据；归一化后对外只暴露统一结构。
 */

const THS_QUOTE_URL = process.env.THS_QUOTE_URL || ''; // 例：可用的同花顺行情网关地址
const REQUEST_TIMEOUT = 5000;
const BREAKER_COOLDOWN = 60 * 1000; // 失败源熔断 60 秒
const QUOTE_TTL = 2500;             // 实时行情缓存 2.5s（与前端 3s 轮询配合，合并重复请求）
const KLINE_TTL = 10 * 60 * 1000;   // 日 K 缓存 10min（收盘后基本不变）
const FETCH_CONCURRENCY = 6;        // 批量行情并发上限，避免打爆上游

// 熔断状态：记录各源最近一次失败时间，避免反复请求已不可达的源
const breaker = {
  ths: { failedAt: 0 },
  tencent: { failedAt: 0 },
  sina: { failedAt: 0 },
};

/* 缓存：同一 symbol 在行情页 / 持仓页 / 详情页 / 热门榜间会被重复请求，
 * 命中缓存即不再打外部源。value 形如 { q, src }。 */
const quoteCache = new TTLCache(QUOTE_TTL, 8000);
const klineCache = new TTLCache(KLINE_TTL, 800);
let lastSource = '—';

function breakerOpen(key) {
  const b = breaker[key];
  return b && Date.now() - b.failedAt < BREAKER_COOLDOWN;
}
function tripBreaker(key) {
  if (breaker[key]) breaker[key].failedAt = Date.now();
}

function httpsGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      { headers: { 'User-Agent': 'Mozilla/5.0', ...headers }, timeout: REQUEST_TIMEOUT },
      (res) => {
        if (res.statusCode >= 400) {
          res.resume();
          return reject(new Error('HTTP ' + res.statusCode));
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks)));
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', reject);
  });
}

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// GBK 解码：使用 Node 内置 TextDecoder（完整 ICU 支持 gbk），无需 iconv-lite 依赖
const _gbkDecoder = new TextDecoder('gbk');
function gbk(buf) {
  return _gbkDecoder.decode(buf);
}

// ---- 腾讯财经 ----
function parseTencent(text) {
  const out = [];
  const re = /v_(\w+)="([^"]*)"/g;
  let m;
  while ((m = re.exec(text))) {
    const f = m[2].split('~');
    if (f.length < 35) continue;
    const price = parseFloat(f[3]);
    const prevClose = parseFloat(f[4]);
    const change = parseFloat(f[31]);
    const changePct = parseFloat(f[32]);
    if (!isFinite(price) || price <= 0) continue;
    // field35 = "现价/成交量(手)/成交额(元)"，用于热度排行
    const seg = (f[35] || '').split('/');
    const amount = parseFloat(seg[2]) || 0; // 成交额（元）
    const volume = parseInt(f[6], 10) || 0; // 成交量（手）
    out.push({
      symbol: m[1],
      name: f[1] || m[1],
      price,
      prevClose: isFinite(prevClose) ? prevClose : price,
      open: parseFloat(f[5]) || price,
      high: parseFloat(f[33]) || price,
      low: parseFloat(f[34]) || price,
      change: isFinite(change) ? change : price - prevClose,
      changePct: isFinite(changePct) ? changePct : 0,
      amount,
      volume,
      time: f[30] || '',
    });
  }
  return out;
}

async function fetchTencent(codes) {
  // 串行逐批请求在全市场（140 批）时耗时可达数十秒；改为受控并发。
  const groups = chunk(codes, 40);
  const batches = await mapLimit(
    groups,
    FETCH_CONCURRENCY,
    async (group) => parseTencent(gbk(await httpsGet(`https://qt.gtimg.cn/q=${group.join(',')}`))),
    []
  );
  return batches.flat();
}

// ---- 新浪财经 ----
function parseSina(text) {
  const out = [];
  const re = /var hq_str_(\w+)="([^"]*)"/g;
  let m;
  while ((m = re.exec(text))) {
    const f = m[2].split(',');
    if (f.length < 6) continue;
    const name = f[0];
    const open = parseFloat(f[1]);
    const prevClose = parseFloat(f[2]);
    const price = parseFloat(f[3]);
    const high = parseFloat(f[4]);
    const low = parseFloat(f[5]);
    if (!isFinite(price) || price <= 0) continue;
    const change = isFinite(prevClose) ? price - prevClose : 0;
    const changePct = prevClose ? (change / prevClose) * 100 : 0;
    const volume = parseInt(f[8], 10) || 0; // 成交量（手）
    out.push({
      symbol: m[1],
      name: name || m[1],
      price,
      prevClose: isFinite(prevClose) ? prevClose : price,
      open: isFinite(open) ? open : price,
      high: isFinite(high) ? high : price,
      low: isFinite(low) ? low : price,
      change,
      changePct,
      amount: 0, // 新浪基础行情不含成交额
      volume,
      time: (f[f.length - 2] || '') + ' ' + (f[f.length - 1] || ''),
    });
  }
  return out;
}

async function fetchSina(codes) {
  const groups = chunk(codes, 40);
  const batches = await mapLimit(
    groups,
    FETCH_CONCURRENCY,
    async (group) =>
      parseSina(gbk(await httpsGet(`https://hq.sinajs.cn/list=${group.join(',')}`, { Referer: 'https://finance.sina.com.cn' }))),
    []
  );
  return batches.flat();
}

// ---- 同花顺 THS（可选网关）----
async function fetchTHS(codes) {
  if (!THS_QUOTE_URL) throw new Error('THS_QUOTE_URL 未配置');
  // 若用户配置了可用的同花顺 / iFinD 行情网关，按其约定格式转发；此处给出最小可用转发。
  const url = `${THS_QUOTE_URL}${THS_QUOTE_URL.includes('?') ? '&' : '?'}codes=${codes.join(',')}`;
  const buf = await httpsGet(url, { Referer: 'https://www.10jqka.com.cn' });
  const txt = buf.toString('utf8');
  try {
    const json = JSON.parse(txt);
    if (Array.isArray(json)) {
      return json.map((r) => ({
        symbol: r.symbol || r.code,
        name: r.name,
        price: parseFloat(r.price),
        prevClose: parseFloat(r.prevClose || r.preClose || r.price),
        open: parseFloat(r.open || r.price),
        high: parseFloat(r.high || r.price),
        low: parseFloat(r.low || r.price),
        change: parseFloat(r.change || 0),
        changePct: parseFloat(r.changePct || r.pct || 0),
        time: r.time || '',
      }));
    }
  } catch (_) {
    /* 非 JSON 时按 GBK 文本尝试 */
  }
  return parseTencent(gbk(buf));
}

/* ===================== 近期 K 线（折线图数据源） ===================== */
/**
 * 归一化：数组 [{ date, open, close, high, low, volume }]
 * 数据源：新浪财经 K线（UTF-8，稳定）优先；腾讯 ifzq 兜底。
 */
async function fetchSinaKline(symbol, days) {
  const url =
    `https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData` +
    `?symbol=${symbol}&scale=240&ma=5&datalen=${days}`;
  const buf = await httpsGet(url, { Referer: 'https://finance.sina.com.cn' });
  const txt = buf.toString('utf8').trim();
  if (!txt) return [];
  const arr = JSON.parse(txt);
  if (!Array.isArray(arr)) return [];
  return arr
    .map((r) => ({
      date: r.day,
      open: parseFloat(r.open),
      close: parseFloat(r.close),
      high: parseFloat(r.high),
      low: parseFloat(r.low),
      volume: parseFloat(r.volume) || 0,
    }))
    .filter((p) => isFinite(p.close));
}

async function fetchTencentKline(symbol, days) {
  const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${symbol},day,,,${days},qfq`;
  const buf = await httpsGet(url, { Referer: 'https://gu.qq.com/' });
  const json = JSON.parse(buf.toString('utf8'));
  const node = json.data && json.data[symbol];
  const rows = (node && (node.qfqday || node.day)) || [];
  return rows
    .map((r) => ({
      date: r[0],
      open: parseFloat(r[1]),
      close: parseFloat(r[2]),
      high: parseFloat(r[3]),
      low: parseFloat(r[4]),
      volume: parseFloat(r[5]) || 0,
    }))
    .filter((p) => isFinite(p.close));
}

async function getKline(symbol, days = 40) {
  const n = Math.min(Math.max(parseInt(days, 10) || 40, 5), 180);
  if (!/^(sh|sz)\d{6}$/.test(symbol)) return { kline: [], source: 'none' };
  const key = symbol + ':' + n;
  const hit = klineCache.get(key);
  if (hit) return { kline: hit.kline, source: hit.source, cached: true };
  const sources = [
    { label: '新浪财经', fn: () => fetchSinaKline(symbol, n) },
    { label: '腾讯财经', fn: () => fetchTencentKline(symbol, n) },
  ];
  for (const s of sources) {
    try {
      const k = await s.fn();
      if (k.length) {
        klineCache.set(key, { kline: k, source: s.label });
        return { kline: k, source: s.label };
      }
    } catch (_) {
      /* 尝试下一源 */
    }
  }
  return { kline: [], source: 'none' };
}

/**
 * 获取一批代码的实时行情（缓存 + 熔断 + 多源兜底）。
 * 只向上游请求缓存未命中的代码，命中部分直接复用，显著降低重复调用。
 * @returns {Promise<{quotes: object[], source: string, cached: boolean}>}
 */
async function getQuotes(codes) {
  const unique = [...new Set(codes.filter(Boolean))];
  if (unique.length === 0) return { quotes: [], source: 'none', cached: true };

  const { hits, misses } = quoteCache.getMany(unique);
  if (!misses.length) {
    return { quotes: hits.map((h) => h.q), source: lastSource, cached: true };
  }

  const plan = [];
  if (THS_QUOTE_URL && !breakerOpen('ths')) plan.push({ key: 'ths', fn: fetchTHS, label: '同花顺' });
  if (!breakerOpen('tencent')) plan.push({ key: 'tencent', fn: fetchTencent, label: '腾讯财经' });
  if (!breakerOpen('sina')) plan.push({ key: 'sina', fn: fetchSina, label: '新浪财经' });

  let fresh = [];
  let source = 'none';
  for (const step of plan) {
    try {
      const quotes = await step.fn(misses);
      if (quotes && quotes.length) {
        fresh = quotes;
        source = step.label;
        break;
      }
    } catch (e) {
      tripBreaker(step.key);
    }
  }

  if (fresh.length) {
    lastSource = source;
    for (const q of fresh) quoteCache.set(q.symbol, { q, src: source });
  }
  return {
    quotes: [...hits.map((h) => h.q), ...fresh],
    source: fresh.length ? source : lastSource,
    cached: false,
  };
}

module.exports = { getQuotes, getKline };
