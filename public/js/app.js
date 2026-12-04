'use strict';

/* ===================== 全局状态 =====================
 * 架构要点：
 *  1. 行情列表走服务端分页（/api/market），前端只累加渲染已加载的行，
 *     不再一次生成 5572 行 / 4 万 DOM 节点。
 *  2. 轮询只做「局部更新」：行情行改文字、持仓/我的页按 data-v 绑定改值，
 *     不再每 3 秒整体 innerHTML 重建，避免打断滚动与点击。
 *  3. 页面隐藏时暂停轮询；事件统一委托到 #view，避免重复绑定。 */
const state = {
  userId: localStorage.getItem('ashare_uid') || '',
  scheme: localStorage.getItem('ashare_scheme') || 'red-up', // red-up=红涨绿跌(A股) / green-up=绿涨红跌
  tab: 'market',
  config: { initialCash: 1000, feeRate: 0 },
  source: '—',
  // 行情分页
  marketView: 'hot',            // hot=热门排行 / fav=我的收藏
  marketQuery: '',
  marketItems: [],              // 已加载的股票（跨页累加）
  marketPage: 0,
  marketTotal: 0,
  marketHasMore: true,
  marketLoading: false,
  marketError: false,
  rankReady: false,
  favorites: new Set(),
  visibleSymbols: new Set(),    // 视口内可见行，仅这些行拉行情
  quotesMap: {},                // symbol -> quote
  // 详情
  detailSymbol: null,
  detailFrom: 'market',         // 详情来源页，返回时回到原页
  detailName: '',
  selected: null,
  // 账户
  snapshot: null,
  holdSig: '',
  meSig: '',
  polling: false,
};

const PAGE_SIZE = 30;
const POLL_MS = 5000;
let marketSeq = 0;

if (!state.userId) {
  const up = new URLSearchParams(location.search).get('uid');
  state.userId = up && up.trim() ? up.trim() : 'u_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  localStorage.setItem('ashare_uid', state.userId);
}
// 尽早应用配色方案，避免首屏闪现默认配色
document.body.dataset.scheme = state.scheme;

/* ===================== 工具函数 ===================== */
const $ = (sel) => document.querySelector(sel);
const view = $('#view');

function api(path, opts = {}) {
  // 用户标识通过 URL 参数传递（部分网关会剥离自定义请求头）
  const sep = path.includes('?') ? '&' : '?';
  return fetch(path + sep + 'uid=' + encodeURIComponent(state.userId), Object.assign({}, opts)).then((r) => r.json());
}
function fmtMoney(n) {
  return Number(n || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function fmtPct(p) {
  const v = Number(p || 0);
  return (v > 0 ? '+' : '') + v.toFixed(2) + '%';
}
function dirClass(p) {
  const v = Number(p || 0);
  return v > 0 ? 'up' : v < 0 ? 'down' : 'flat';
}
function pillClass(p) {
  const v = Number(p || 0);
  return v > 0 ? 'up-bg' : v < 0 ? 'down-bg' : 'flat-bg';
}
function arrow(p) {
  const v = Number(p || 0);
  return v > 0 ? '▲' : v < 0 ? '▼' : '—';
}
function fmtVol(v) {
  v = Number(v || 0);
  if (v >= 1e8) return (v / 1e8).toFixed(2) + '亿';
  if (v >= 1e4) return (v / 1e4).toFixed(1) + '万';
  return String(Math.round(v));
}
function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}
function fmtBy(kind, v) {
  const n = Number(v || 0);
  switch (kind) {
    case 'cny': return '¥' + fmtMoney(n);
    case 'money': return fmtMoney(n);
    case 'signedMoney': return (n > 0 ? '+' : '') + fmtMoney(n);
    case 'signedCny': return (n >= 0 ? '+' : '-') + '¥' + fmtMoney(Math.abs(n));
    case 'pct': return fmtPct(n);
    case 'int': return String(Math.round(n));
    default: return String(v);
  }
}

/* 局部更新：模板里用 data-v 声明取值路径，轮询时只改文字与涨跌色，不重建 DOM。 */
function resolvePath(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}
function bindDynamic(model) {
  view.querySelectorAll('[data-v]').forEach((el) => {
    const v = resolvePath(model, el.dataset.v);
    if (v === undefined) return;
    el.textContent = fmtBy(el.dataset.fmt, v);
    if (el.dataset.cls) el.className = (el.dataset.base || '') + ' ' + dirClass(v);
  });
}
function accountModel(snap) {
  const pos = {};
  for (const p of snap.positions) pos[p.symbol] = p;
  return Object.assign({}, snap, { pos });
}

let toastTimer = null;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 1800);
}

/* ===================== 弹窗 ===================== */
function showModal(title, bodyHtml, onOk, okText = '确认') {
  $('#modalTitle').textContent = title;
  $('#modalBody').innerHTML = bodyHtml;
  const okBtn = $('#modalOk');
  okBtn.textContent = okText;
  $('#modal').classList.remove('hidden');
  okBtn.onclick = () => {
    $('#modal').classList.add('hidden');
    if (onOk) onOk();
  };
}
$('#modalCancel').onclick = () => $('#modal').classList.add('hidden');

/* ===================== 折线图（SVG，无依赖） ===================== */
function lineChartSVG(values, w, h) {
  if (!values || values.length < 2) return '';
  const pad = 12;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const stepX = (w - pad * 2) / (values.length - 1);
  const Y = (v) => h - pad - ((v - min) / span) * (h - pad * 2);
  const X = (i) => pad + i * stepX;
  const pts = values.map((v, i) => [X(i), Y(v)]);
  const line = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ');
  const last = pts[pts.length - 1];
  const area =
    `M${pts[0][0].toFixed(1)} ${(h - pad).toFixed(1)} ` +
    pts.map((p) => 'L' + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ') +
    ` L${last[0].toFixed(1)} ${(h - pad).toFixed(1)} Z`;
  const rising = values[values.length - 1] >= values[0];
  const color = rising ? 'var(--up)' : 'var(--down)';
  const gid = 'cg' + Math.random().toString(36).slice(2, 7);
  return `<svg class="chart" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg">
    <defs><linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${color}" stop-opacity="0.22"/>
      <stop offset="100%" stop-color="${color}" stop-opacity="0"/>
    </linearGradient></defs>
    <path d="${area}" fill="url(#${gid})" stroke="none"/>
    <path d="${line}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
    <circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="3" fill="${color}"/>
  </svg>`;
}

/* ===================== 行情：两个观察器 ===================== */
// 行观察器：只给「已渲染」的行拉行情
const rowObserver = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      const sym = e.target.dataset.symbol;
      if (e.isIntersecting) state.visibleSymbols.add(sym);
      else state.visibleSymbols.delete(sym);
    }
    scheduleVisibleRefresh();
  },
  { root: null, rootMargin: '160px' }
);
// 哨兵观察器：滚动到底自动加载下一页
const moreObserver = new IntersectionObserver(
  (entries) => {
    if (entries.some((e) => e.isIntersecting) && state.tab === 'market' && !state.detailSymbol) {
      if (state.marketHasMore && !state.marketLoading) loadMarketPage(false);
    }
  },
  { root: null, rootMargin: '300px' }
);

let visibleRefreshTimer = null;
function scheduleVisibleRefresh() {
  clearTimeout(visibleRefreshTimer);
  visibleRefreshTimer = setTimeout(() => {
    if (!state.polling) refreshVisibleQuotes();
  }, 200);
}

function marketRowHtml(s) {
  const q = state.quotesMap[s.symbol];
  const price = q ? q.price : null;
  const pct = q ? q.changePct : 0;
  const cls = dirClass(pct);
  const mkt = s.symbol.startsWith('sh') ? '沪' : '深';
  const fav = state.favorites.has(s.symbol);
  return `
    <div class="stock-row" data-symbol="${s.symbol}">
      <button class="star ${fav ? 'on' : ''}" data-symbol="${s.symbol}" aria-label="收藏">${fav ? '★' : '☆'}</button>
      <div>
        <div class="stock-name">${s.name}</div>
        <div class="stock-code">${s.code} · ${mkt}</div>
      </div>
      <div class="stock-right">
        <div class="price ${cls}">${price != null ? fmtMoney(price) : '—'}</div>
        <div class="pct-pill ${pillClass(pct)}">${arrow(pct)} ${fmtPct(pct)}</div>
      </div>
    </div>`;
}

function renderMarket() {
  view.innerHTML = `
    <div class="market-head">
      <div class="seg">
        <button class="seg-btn ${state.marketView === 'hot' ? 'active' : ''}" data-view="hot">热门</button>
        <button class="seg-btn ${state.marketView === 'fav' ? 'active' : ''}" data-view="fav" id="favBtn">收藏${state.favorites.size ? ' ' + state.favorites.size : ''}</button>
      </div>
      <input id="marketSearch" class="market-search" placeholder="搜索代码或名称（全市场 A 股）" value="${state.marketQuery || ''}" />
    </div>
    <div class="section-title"><span id="marketTitle">热门排行 · 成交额</span><span id="marketCount">加载中…</span></div>
    <div class="market-list"></div>
    <div class="load-more" id="loadMore">加载中…</div>`;

  const ms = $('#marketSearch');
  ms.oninput = (e) => {
    state.marketQuery = e.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => loadMarketPage(true), 220); // 防抖，避免每键全量重排
  };
  moreObserver.observe($('#loadMore'));
  loadMarketPage(true);
}
let searchTimer = null;

function updateMarketMeta() {
  const title = $('#marketTitle');
  const count = $('#marketCount');
  const more = $('#loadMore');
  if (title) title.textContent = state.marketQuery
    ? '搜索结果'
    : state.marketView === 'fav' ? '我的收藏' : (state.rankReady ? '热门排行 · 成交额' : '全部 A 股 · 按代码');
  if (count) count.textContent = '共 ' + state.marketTotal + ' 只 · 已显示 ' + state.marketItems.length;
  if (more) {
    more.classList.toggle('retry', !!state.marketError && !state.marketLoading);
    more.textContent = state.marketError
      ? (state.marketLoading ? '加载失败，正在重试…' : '加载失败，点此重试')
      : state.marketLoading ? '加载中…'
      : state.marketHasMore ? '下滑加载更多' : (state.marketItems.length ? '已显示全部' : '没有匹配的股票');
  }
}

/* 只追加新行，绝不重建已渲染的行（保住滚动位置与已有行情） */
function appendMarketRows(items, reset) {
  const ml = view.querySelector('.market-list');
  if (!ml) return;
  if (reset) {
    rowObserver.disconnect();
    state.visibleSymbols = new Set();
    ml.innerHTML = '';
  }
  if (items.length) ml.insertAdjacentHTML('beforeend', items.map(marketRowHtml).join(''));
  const rows = ml.querySelectorAll('.stock-row');
  for (let i = Math.max(0, rows.length - items.length); i < rows.length; i++) rowObserver.observe(rows[i]);
}

async function loadMarketPage(reset, attempt = 0) {
  const seq = ++marketSeq;
  if (reset) {
    state.marketHasMore = true;
    state.marketPage = 0;
    state.marketItems = [];
  } else if (!state.marketHasMore || state.marketLoading) return;
  state.marketError = false;
  state.marketLoading = true;
  updateMarketMeta();
  const page = reset ? 1 : state.marketPage + 1;
  try {
    const r = await api(
      '/api/market?view=' + state.marketView +
      '&q=' + encodeURIComponent(state.marketQuery) +
      '&page=' + page + '&size=' + PAGE_SIZE
    );
    if (seq !== marketSeq) return; // 已被更新的请求取代
    if (!r.ok) throw new Error('bad response');
    state.marketItems.push(...r.items);
    state.marketPage = r.page;
    state.marketTotal = r.total;
    state.marketHasMore = r.hasMore;
    state.rankReady = r.rankReady;
    appendMarketRows(r.items, reset);
    refreshVisibleQuotes();
  } catch (_) {
    if (seq !== marketSeq) return;
    state.marketError = true;
    state.marketLoading = false;
    // 网络抖动自动退避重试 2 次；仍失败则留出「点此重试」入口，避免永久空白
    if (attempt < 2) {
      updateMarketMeta();
      setTimeout(() => { if (seq === marketSeq) loadMarketPage(reset, attempt + 1); }, 700 * (attempt + 1));
    } else {
      toast('行情列表加载失败，点底部重试');
      updateMarketMeta();
    }
    return;
  } finally {
    if (seq === marketSeq && !state.marketError) {
      state.marketLoading = false;
      updateMarketMeta();
    }
  }
}

function updateRowQuote(symbol, q) {
  const el = view.querySelector('.stock-row[data-symbol="' + symbol + '"]');
  if (!el) return;
  const cls = dirClass(q.changePct);
  const priceEl = el.querySelector('.price');
  const pillEl = el.querySelector('.pct-pill');
  if (priceEl) {
    priceEl.textContent = fmtMoney(q.price);
    priceEl.className = 'price ' + cls;
  }
  if (pillEl) {
    pillEl.textContent = arrow(q.changePct) + ' ' + fmtPct(q.changePct);
    pillEl.className = 'pct-pill ' + pillClass(q.changePct);
  }
}

async function refreshVisibleQuotes() {
  const syms = Array.from(state.visibleSymbols);
  if (!syms.length) return;
  const groups = chunk(syms, 40);
  const results = await Promise.all(
    groups.map((g) => api('/api/quotes?codes=' + g.join(',')).catch(() => null))
  );
  for (const r of results) {
    if (!r || !r.ok) continue;
    for (const q of r.quotes) {
      state.quotesMap[q.symbol] = q;
      updateRowQuote(q.symbol, q);
    }
    if (r.source) {
      state.source = r.source;
      const ds = $('#dataSource');
      if (ds) ds.textContent = '行情源：' + r.source;
    }
  }
}

/* ===================== 收藏股 + 热门排行就绪 ===================== */
async function loadFavorites() {
  try {
    const r = await api('/api/favorites');
    if (r.ok) state.favorites = new Set(r.favorites || []);
  } catch (_) {}
}

async function loadRank() {
  try {
    const r = await api('/api/rank');
    if (r.ok && r.ready) {
      if (!state.rankReady && state.tab === 'market' && !state.marketQuery && state.marketView === 'hot') {
        state.rankReady = true;
        loadMarketPage(true); // 热门榜刚就绪，重载为成交额排序
      }
      return;
    }
  } catch (_) {}
  setTimeout(loadRank, 3000);
}

async function toggleFav(symbol) {
  try {
    const r = await api('/api/favorites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol }),
    });
    if (!r.ok) return toast('操作失败');
    state.favorites = new Set(r.favorites || []);
    const on = r.favorited;
    document.querySelectorAll('.star[data-symbol="' + symbol + '"]').forEach((el) => {
      el.classList.toggle('on', on);
      el.textContent = on ? '★' : '☆';
    });
    const favBtn = $('#favBtn');
    if (favBtn) favBtn.textContent = '收藏' + (state.favorites.size ? ' ' + state.favorites.size : '');
    // 收藏视图下取消收藏：只重载列表，不动搜索框
    if (state.marketView === 'fav') loadMarketPage(true);
    toast(on ? '已收藏 ' + symbol : '已取消收藏');
  } catch (_) {
    toast('网络异常');
  }
}

/* ===================== 交易（检索入口） ===================== */
function renderTrade() {
  view.innerHTML = `
    <div class="section-title"><span>交易</span><span>输入代码或名称</span></div>
    <div class="search">
      <input id="codeInput" placeholder="代码(600519) 或名称(茅台)" />
      <span id="codeGo" class="clear" style="color:var(--accent)">查询</span>
    </div>
    <div class="empty">查询后查看行情、近期走势与买卖</div>`;
}

async function resolveSymbol(input) {
  const v = String(input || '').trim();
  if (!v) return;
  if (/^\d{6}$/.test(v)) {
    openDetail((v[0] === '6' || v[0] === '9') ? 'sh' + v : 'sz' + v, 'trade');
    return;
  }
  const r = await api('/api/search?q=' + encodeURIComponent(v));
  if (r.ok && r.stocks && r.stocks.length) openDetail(r.stocks[0].symbol, 'trade');
  else toast('未找到该股票');
}

/* ===================== 详情（走势 + 持仓信息 + 买卖） ===================== */
async function openDetail(symbol, from) {
  state.detailSymbol = symbol;
  state.selected = symbol;
  state.detailFrom = from || state.tab || 'market';
  moreObserver.disconnect();
  view.innerHTML = `<div class="detail"><div class="back">‹ 返回</div><div class="empty">加载中…</div></div>`;
  const name = (state.quotesMap[symbol] && state.quotesMap[symbol].name) || symbol.replace(/^(sh|sz)/, '');
  const [qr, kr, ar] = await Promise.all([
    api('/api/quotes?codes=' + symbol),
    api('/api/kline?symbol=' + symbol + '&days=40'),
    api('/api/account'), // 当前持仓：用于可卖数量与持仓信息条
  ]);
  // 期间用户可能已返回，丢弃过期响应
  if (state.detailSymbol !== symbol) return;
  const q = qr.ok ? qr.quotes[0] : null;
  if (q) state.quotesMap[symbol] = q;
  const snap = ar.ok ? ar.snapshot : null;
  if (snap) state.snapshot = snap;
  const held = snap ? snap.positions.find((p) => p.symbol === symbol) : null;
  renderDetail(symbol, name, q, kr.ok ? kr : null, held, snap);
}

function backFromDetail() {
  state.detailSymbol = null;
  switchTab(state.detailFrom || 'market');
}

function renderDetail(symbol, name, q, kres, held, snap) {
  const displayName = (q && q.name) || name;
  const fav = state.favorites.has(symbol);
  const price = q ? q.price : 0;
  const pct = q ? q.changePct : 0;
  const cls = dirClass(pct);
  const closes = kres && kres.kline ? kres.kline.map((k) => k.close) : [];
  const chart = lineChartSVG(closes, 440, 170);
  const ksrc = kres ? kres.source : '—';
  const high = q ? q.high : 0, low = q ? q.low : 0, prev = q ? q.prevClose : 0;
  const amp = prev ? ((high - low) / prev) * 100 : 0;
  const latestVol = kres && kres.kline && kres.kline.length ? kres.kline[kres.kline.length - 1].volume : 0;
  const cash = snap ? snap.cash : 0;

  view.innerHTML = `
    <div class="detail">
      <div class="back" id="btnBack">‹ 返回${state.detailFrom === 'hold' ? '持仓' : state.detailFrom === 'trade' ? '交易' : '行情'}</div>
      <div class="detail-head">
        <div>
          <div class="d-name">${displayName}</div>
          <div class="d-code">${symbol.replace(/^(sh|sz)/, '')} · 实时</div>
        </div>
        <div class="detail-head-right">
          <button class="star lg ${fav ? 'on' : ''}" data-symbol="${symbol}" aria-label="收藏">${fav ? '★' : '☆'}</button>
          <div>
            <div class="d-price ${cls}">${price != null ? fmtMoney(price) : '—'}</div>
            <div class="d-change ${cls}">${arrow(pct)} ${fmtPct(pct)}</div>
          </div>
        </div>
      </div>

      <div class="chart-wrap">
        ${chart || '<div class="empty">暂无走势数据</div>'}
        <div class="d-range">近 ${closes.length} 个交易日 · 数据源：${ksrc}</div>
      </div>

      <div class="stat-grid">
        <div class="d-stat"><div class="label">今开</div><div class="value">${q ? fmtMoney(q.open) : '—'}</div></div>
        <div class="d-stat"><div class="label">昨收</div><div class="value">${q ? fmtMoney(prev) : '—'}</div></div>
        <div class="d-stat"><div class="label">最高</div><div class="value up">${q ? fmtMoney(high) : '—'}</div></div>
        <div class="d-stat"><div class="label">最低</div><div class="value down">${q ? fmtMoney(low) : '—'}</div></div>
        <div class="d-stat"><div class="label">振幅</div><div class="value">${amp ? amp.toFixed(2) + '%' : '—'}</div></div>
        <div class="d-stat"><div class="label">成交量</div><div class="value">${latestVol ? fmtVol(latestVol) : '—'}</div></div>
      </div>

      <div class="holding-bar ${held ? '' : 'hidden'}" id="holdingBar">
        <div class="hb-item"><div class="label">当前持仓</div><div class="value" id="hbQty">${held ? held.qty + ' 股' : '—'}</div></div>
        <div class="hb-item"><div class="label">持仓成本</div><div class="value" id="hbCost">${held ? '¥' + fmtMoney(held.avgCost) : '—'}</div></div>
        <div class="hb-item"><div class="label">浮动盈亏</div><div class="value ${held ? dirClass(held.profit) : ''}" id="hbProfit">${held ? (held.profit >= 0 ? '+' : '') + fmtMoney(held.profit) : '—'}</div></div>
      </div>
      <div class="pos-hint">${held ? '可卖 ' + held.qty + ' 股' : '当前无持仓'} · 可用资金 ¥${fmtMoney(cash)}</div>

      <div class="field" style="margin-top:14px">
        <label>数量（股）</label>
        <input id="qty" class="qty-input" type="number" min="1" step="1" placeholder="请输入数量" inputmode="numeric" />
        <div class="quick-row">
          <button data-q="100">100</button>
          <button data-q="200">200</button>
          <button data-q="500">500</button>
          <button data-q="max">全仓买</button>
          <button data-q="allpos" id="btnQuickAllPos" class="${held ? '' : 'hidden'}">清仓${held ? ' ' + held.qty : ''}</button>
        </div>
      </div>
      <div class="estimate">
        <span class="label">预计金额</span>
        <span class="big" id="estimateVal">¥0.00</span>
      </div>
      <div class="trade-actions">
        <button class="btn btn-buy" id="btnBuy">买入</button>
        <button class="btn btn-sell ${held ? 'primary' : ''}" id="btnSell">卖出${held ? '（可卖 ' + held.qty + '）' : ''}</button>
      </div>
    </div>`;

  const qty = $('#qty');
  const updateEstimate = () => {
    const n = Math.max(0, parseInt(qty.value || '0', 10) || 0);
    $('#estimateVal').textContent = '¥' + fmtMoney(price * n);
  };
  qty.oninput = updateEstimate;
  // 详情价随轮询变化，重新计算预计金额
  state.detailPrice = price;
}

function refreshDetailQuote(q) {
  if (!q || !state.detailSymbol) return;
  state.detailPrice = q.price;
  const priceEl = $('.d-price');
  const changeEl = $('.d-change');
  if (priceEl) {
    const cls = dirClass(q.changePct);
    priceEl.textContent = fmtMoney(q.price);
    priceEl.className = 'd-price ' + cls;
    changeEl.textContent = arrow(q.changePct) + ' ' + fmtPct(q.changePct);
    changeEl.className = 'd-change ' + cls;
  }
  const est = $('#estimateVal');
  const qty = $('#qty');
  if (est && qty) est.textContent = '¥' + fmtMoney(q.price * (parseInt(qty.value || '0', 10) || 0));
}

/* 成交后局部刷新持仓信息条与快捷按钮，不整页重建 */
function updateHoldingBar(snap) {
  const sym = state.detailSymbol;
  const p = snap && sym ? snap.positions.find((x) => x.symbol === sym) : null;
  const bar = $('#holdingBar');
  const qb = $('#btnQuickAllPos');
  const hint = $('.pos-hint');
  const sellBtn = $('#btnSell');
  if (bar) bar.classList.toggle('hidden', !p);
  if (p) {
    $('#hbQty').textContent = p.qty + ' 股';
    $('#hbCost').textContent = '¥' + fmtMoney(p.avgCost);
    const pf = $('#hbProfit');
    pf.textContent = (p.profit >= 0 ? '+' : '') + fmtMoney(p.profit);
    pf.className = 'value ' + dirClass(p.profit);
  }
  if (qb) {
    qb.classList.toggle('hidden', !p);
    qb.textContent = '清仓' + (p ? ' ' + p.qty : '');
  }
  if (hint) hint.textContent = (p ? '可卖 ' + p.qty + ' 股' : '当前无持仓') + ' · 可用资金 ¥' + fmtMoney(snap ? snap.cash : 0);
  if (sellBtn) {
    sellBtn.textContent = '卖出' + (p ? '（可卖 ' + p.qty + '）' : '');
    sellBtn.classList.toggle('primary', !!p);
  }
}

async function doTrade(side) {
  const sym = state.detailSymbol;
  if (!sym) return toast('请先选择股票');
  const qty = parseInt($('#qty').value || '0', 10);
  if (!qty || qty <= 0) return toast('请输入有效数量');
  const name = (state.quotesMap[sym] && state.quotesMap[sym].name) || sym;
  const r = await api('/api/trade', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ symbol: sym, side, qty, name }),
  });
  if (!r.ok) return toast('❌ ' + (r.msg || '交易失败'));
  toast((side === 'buy' ? '买入 ' : '卖出 ') + name + ' ' + qty + ' 股');
  $('#qty').value = '';
  const est = $('#estimateVal');
  if (est) est.textContent = '¥0.00';
  if (r.snapshot) {
    state.snapshot = r.snapshot;
    updateHoldingBar(r.snapshot); // 买卖后即时反映可卖数量
    state.holdSig = '';           // 强制持仓页下次重建
    state.meSig = '';
  }
}

/* ===================== 持仓 ===================== */
function posSignature(snap) {
  return snap.positions.map((p) => p.symbol + ':' + p.qty).join('|') + '#' + snap.tradeCount;
}

function renderHold(snap) {
  const pos = snap.positions;
  let posHtml = pos.length ? '' : '<div class="empty">暂无持仓，去「行情」点击股票买入</div>';
  for (const p of pos) {
    const pc = dirClass(p.profit);
    posHtml += `
      <div class="pos-row clickable" data-symbol="${p.symbol}" title="点击查看走势与买卖">
        <div class="pos-top">
          <div><div class="pos-name">${p.name}</div><div class="pos-code">${p.symbol.replace(/^(sh|sz)/, '')} · 持仓 ${p.qty} 股</div></div>
          <div class="pct-pill ${pillClass(p.changePct)}">${arrow(p.changePct)} ${fmtPct(p.changePct)}</div>
        </div>
        <div class="pos-grid">
          <div class="pos-cell"><div class="label">现价</div><div class="value ${pc}" data-v="pos.${p.symbol}.price" data-fmt="money" data-cls="1" data-base="value">${fmtMoney(p.price)}</div></div>
          <div class="pos-cell"><div class="label">市值</div><div class="value" data-v="pos.${p.symbol}.marketValue" data-fmt="money">${fmtMoney(p.marketValue)}</div></div>
          <div class="pos-cell"><div class="label">盈亏</div><div class="value ${pc}" data-v="pos.${p.symbol}.profit" data-fmt="signedMoney" data-cls="1" data-base="value">${(p.profit >= 0 ? '+' : '') + fmtMoney(p.profit)}</div></div>
          <div class="pos-cell"><div class="label">持仓成本</div><div class="value" data-v="pos.${p.symbol}.avgCost" data-fmt="money">${fmtMoney(p.avgCost)}</div></div>
          <div class="pos-cell"><div class="label">收益率</div><div class="value ${pc}" data-v="pos.${p.symbol}.profitPct" data-fmt="pct" data-cls="1" data-base="value">${fmtPct(p.profitPct)}</div></div>
          <div class="pos-cell"><div class="label">数量</div><div class="value" data-v="pos.${p.symbol}.qty" data-fmt="int">${p.qty}</div></div>
        </div>
        <div class="pos-action">查看走势 / 买入 / 卖出 ›</div>
      </div>`;
  }
  view.innerHTML = `
    <div class="section-title"><span>我的持仓</span><span>点击持仓可查看走势并买卖</span></div>
    <div class="summary-grid">
      <div class="stat"><div class="label">总资产</div><div class="value" data-v="equity" data-fmt="cny">¥${fmtMoney(snap.equity)}</div></div>
      <div class="stat"><div class="label">可用资金</div><div class="value" data-v="cash" data-fmt="cny">¥${fmtMoney(snap.cash)}</div></div>
      <div class="stat"><div class="label">持仓市值</div><div class="value" data-v="marketValue" data-fmt="cny">¥${fmtMoney(snap.marketValue)}</div></div>
      <div class="stat"><div class="label">总收益利率</div><div class="value ${dirClass(snap.returnRate)}" data-v="returnRate" data-fmt="pct" data-cls="1" data-base="value">${fmtPct(snap.returnRate)}</div></div>
    </div>
    ${posHtml}`;
  state.holdSig = posSignature(snap);
}

/* ===================== 我的 ===================== */
function renderMe(snap) {
  const rc = dirClass(snap.returnRate);
  let history = snap.trades.length ? '' : '<div class="empty">暂无交易记录</div>';
  for (const t of snap.trades) {
    const sideCls = t.side === 'buy' ? 'side-buy' : 'side-sell';
    const sideTxt = t.side === 'buy' ? '买入' : '卖出';
    const d = new Date(t.time);
    const time = `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    history += `
      <div class="trade-item">
        <div><span class="${sideCls}">${sideTxt}</span> ${t.name} <span class="t-time">×${t.qty}</span></div>
        <div style="text-align:right"><div>¥${fmtMoney(t.amount)}</div><div class="t-time">${time}</div></div>
      </div>`;
  }
  view.innerHTML = `
    <div class="section-title"><span>个人主页</span></div>
    <div class="hero">
      <div class="label">总资产（初始 ¥${fmtMoney(snap.initialCash)}）</div>
      <div class="equity ${rc}" data-v="equity" data-fmt="cny" data-cls="1" data-base="equity">¥${fmtMoney(snap.equity)}</div>
      <div class="sub" id="meSub">可用资金 ¥${fmtMoney(snap.cash)} · 持仓市值 ¥${fmtMoney(snap.marketValue)}</div>
    </div>
    <div class="big-stats">
      <div class="big-stat return">
        <div class="label">总收益利率</div>
        <div class="value ${rc}" data-v="returnRate" data-fmt="pct" data-cls="1" data-base="value">${arrow(snap.returnRate)} ${fmtPct(snap.returnRate)}</div>
      </div>
      <div class="big-stat vol">
        <div class="label">交易总额</div>
        <div class="value" data-v="totalVolume" data-fmt="cny">¥${fmtMoney(snap.totalVolume)}</div>
      </div>
    </div>
    <div class="card">
      <div class="label">累计盈亏</div>
      <div class="value ${rc}" data-v="totalProfit" data-fmt="signedCny" data-cls="1" data-base="value">${snap.totalProfit >= 0 ? '+' : ''}¥${fmtMoney(snap.totalProfit)}</div>
    </div>
    <div class="card scheme-card">
      <div class="label">涨跌配色</div>
      <div class="scheme-opts">
        <button class="scheme-opt ${state.scheme === 'red-up' ? 'active' : ''}" data-scheme="red-up">
          <span class="scheme-dot red-up"></span>红涨绿跌 · A股
        </button>
        <button class="scheme-opt ${state.scheme === 'green-up' ? 'active' : ''}" data-scheme="green-up">
          <span class="scheme-dot green-up"></span>绿涨红跌 · 港股
        </button>
      </div>
    </div>
    <button class="reset-btn" id="btnReset">重置账户（清空持仓与统计）</button>
    <div class="section-title" style="margin-top:18px"><span>交易记录（最近 ${snap.trades.length} 笔）</span></div>
    <div class="card" style="padding:6px 14px">${history}</div>`;
  state.meSig = String(snap.tradeCount);
}

/* ===================== 轮询（局部更新，不重建 DOM） ===================== */
async function pollOnce() {
  if (state.polling) return;
  state.polling = true;
  try {
    if (state.detailSymbol) {
      const [r, ar] = await Promise.all([
        api('/api/quotes?codes=' + state.detailSymbol),
        api('/api/account'), // 持仓信息条里的浮动盈亏也随行情刷新
      ]);
      if (r.ok && r.quotes[0]) {
        state.quotesMap[state.detailSymbol] = r.quotes[0];
        refreshDetailQuote(r.quotes[0]);
        if (r.source) $('#dataSource').textContent = '行情源：' + r.source;
      }
      if (ar.ok) {
        state.snapshot = ar.snapshot;
        updateHoldingBar(ar.snapshot);
      }
      return;
    }
    if (state.tab === 'market') {
      await refreshVisibleQuotes();
    } else if (state.tab === 'hold' || state.tab === 'me') {
      const r = await api('/api/account');
      if (!r.ok) return;
      state.snapshot = r.snapshot;
      if (r.source) $('#dataSource').textContent = '行情源：' + r.source;
      const model = accountModel(r.snapshot);
      if (state.tab === 'hold') {
        if (state.holdSig !== posSignature(r.snapshot) || !view.querySelector('.summary-grid')) renderHold(r.snapshot);
        else bindDynamic(model);
      } else {
        if (state.meSig !== String(r.snapshot.tradeCount) || !view.querySelector('.hero')) renderMe(r.snapshot);
        else {
          bindDynamic(model);
          const sub = $('#meSub');
          if (sub) sub.textContent = '可用资金 ¥' + fmtMoney(r.snapshot.cash) + ' · 持仓市值 ¥' + fmtMoney(r.snapshot.marketValue);
        }
      }
    }
  } catch (_) {
    /* 网络抖动忽略 */
  } finally {
    state.polling = false;
  }
}

let pollTimer = null;
function startPolling() {
  clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    if (document.visibilityState === 'hidden') return; // 后台标签页不请求
    pollOnce();
  }, POLL_MS);
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') pollOnce();
});
setInterval(() => { $('#clock').textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false }); }, 1000);

/* ===================== Tab 切换 ===================== */
function switchTab(tab) {
  state.tab = tab;
  state.detailSymbol = null;
  history.replaceState(null, '', '?tab=' + tab);
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  if (tab === 'market') renderMarket();
  else if (tab === 'trade') renderTrade();
  else pollOnce();
}

/* ===================== 事件委托（一次绑定，覆盖所有动态内容） ===================== */
view.addEventListener('click', async (e) => {
  // 0. 列表加载失败：点底部重试
  const more = e.target.closest('#loadMore');
  if (more && state.marketError && !state.marketLoading) {
    loadMarketPage(state.marketPage === 0);
    return;
  }
  // 1. 星标收藏
  const star = e.target.closest('.star');
  if (star && star.dataset.symbol) {
    e.stopPropagation();
    toggleFav(star.dataset.symbol);
    return;
  }
  // 2. 详情返回
  if (e.target.closest('.back')) { backFromDetail(); return; }
  // 3. 快捷数量
  const qb = e.target.closest('.quick-row button');
  if (qb) {
    const qtyEl = $('#qty');
    if (!qtyEl) return;
    const k = qb.dataset.q;
    if (k === 'max') {
      const acc = state.snapshot || (await api('/api/account').then((r) => r.snapshot).catch(() => null));
      const price = state.detailPrice || 0;
      qtyEl.value = price > 0 && acc ? Math.floor(acc.cash / price) : 0;
    } else if (k === 'allpos') {
      const p = state.snapshot && state.snapshot.positions.find((x) => x.symbol === state.detailSymbol);
      qtyEl.value = p ? p.qty : 0;
    } else qtyEl.value = k;
    qtyEl.dispatchEvent(new Event('input'));
    return;
  }
  // 4. 买卖
  const buy = e.target.closest('#btnBuy');
  if (buy) { doTrade('buy'); return; }
  const sell = e.target.closest('#btnSell');
  if (sell) { doTrade('sell'); return; }
  // 5. 交易页查询
  if (e.target.closest('#codeGo')) { resolveSymbol($('#codeInput') && $('#codeInput').value); return; }
  // 5.5 涨跌配色切换（本地持久化，CSS 变量全局生效，无需重建页面）
  const opt = e.target.closest('.scheme-opt');
  if (opt && opt.dataset.scheme) {
    state.scheme = opt.dataset.scheme === 'green-up' ? 'green-up' : 'red-up';
    localStorage.setItem('ashare_scheme', state.scheme);
    document.body.dataset.scheme = state.scheme;
    view.querySelectorAll('.scheme-opt').forEach((b) => b.classList.toggle('active', b.dataset.scheme === state.scheme));
    toast(state.scheme === 'red-up' ? '已切换：红涨绿跌' : '已切换：绿涨红跌');
    return;
  }
  // 6. 行情分段切换
  const seg = e.target.closest('.seg-btn');
  if (seg && seg.dataset.view) {
    state.marketView = seg.dataset.view;
    view.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === state.marketView));
    window.scrollTo(0, 0);
    loadMarketPage(true);
    return;
  }
  // 7. 重置账户
  if (e.target.closest('#btnReset')) {
    const snap = state.snapshot;
    showModal(
      '确认重置账户？',
      `<div class="row"><span class="k">当前总资产</span><span>¥${fmtMoney(snap ? snap.equity : 0)}</span></div>
       <div class="row"><span class="k">持仓数量</span><span>${snap ? snap.positions.length : 0} 只</span></div>
       <div class="row"><span class="k">交易总额</span><span>¥${fmtMoney(snap ? snap.totalVolume : 0)}</span></div>
       <div style="margin-top:10px;color:var(--sub)">重置后持仓全部清零，总收益利率与交易总额归零，资金恢复为初始 ¥${fmtMoney(state.config.initialCash || 1000)}。</div>`,
      async () => {
        const r = await api('/api/reset', { method: 'POST' });
        if (r.ok) { state.holdSig = ''; state.meSig = ''; toast('已重置'); pollOnce(); }
        else toast('重置失败');
      },
      '确认重置'
    );
    return;
  }
  // 8. 持仓行 → 详情（可买卖）
  const pos = e.target.closest('.pos-row');
  if (pos && pos.dataset.symbol) { openDetail(pos.dataset.symbol, 'hold'); return; }
  // 9. 行情行 → 详情
  const row = e.target.closest('.stock-row');
  if (row && row.dataset.symbol) { openDetail(row.dataset.symbol, 'market'); return; }
});

view.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.id === 'codeInput') resolveSymbol(e.target.value);
});
document.querySelectorAll('.tab').forEach((b) => { b.onclick = () => switchTab(b.dataset.tab); });

/* ===================== 启动 ===================== */
async function init() {
  const cfg = await api('/api/config');
  if (cfg.ok) state.config = cfg;
  await loadFavorites(); // 收藏股（先于渲染，星标才正确）
  const params = new URLSearchParams(location.search);
  const detailParam = params.get('detail');
  if (detailParam && /^(sh|sz)\d{6}$/.test(detailParam)) {
    state.tab = 'market';
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'market'));
    openDetail(detailParam, 'market');
  } else {
    const deep = params.get('tab');
    switchTab(['market', 'trade', 'hold', 'me'].includes(deep) ? deep : 'market');
  }
  loadRank(); // 热门榜就绪后自动重载为成交额排序
  startPolling();
  pollOnce();
}
init();
