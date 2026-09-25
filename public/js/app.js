'use strict';

/* ===================== 全局状态 ===================== */
const state = {
  userId: localStorage.getItem('ashare_uid') || '',
  tab: 'market',
  allStocks: [], // 全市场标的
  marketFilter: '', // 行情页搜索关键词
  marketView: 'hot', // hot=热门排行 / fav=我的收藏
  favorites: new Set(), // 收藏股 symbol 集合
  rankOrder: [], // 热门排行顺序（symbol 数组，从热到冷）
  rankMap: {}, // symbol -> 排名序号
  rankReady: false,
  visibleSymbols: new Set(), // 当前视口内可见的股票（按需拉行情）
  quotesMap: {}, // symbol -> quote
  selected: null, // 交易/详情选中的 symbol
  detailSymbol: null, // 当前是否处于详情视图
  detailName: '',
  config: { initialCash: 1000, feeRate: 0 },
  source: '—',
  polling: false,
};

if (!state.userId) {
  const up = new URLSearchParams(location.search).get('uid');
  state.userId = up && up.trim() ? up.trim() : 'u_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  localStorage.setItem('ashare_uid', state.userId);
}

/* ===================== 工具函数 ===================== */
const $ = (sel) => document.querySelector(sel);
const view = $('#view');

function api(path, opts = {}) {
  // 用户标识通过 URL 参数传递（部分网关会剥离自定义请求头）
  const sep = path.includes('?') ? '&' : '?';
  const url = path + sep + 'uid=' + encodeURIComponent(state.userId);
  return fetch(url, Object.assign({}, opts)).then((r) => r.json());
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

/* ===================== 渲染：行情（全市场 + 只给可见行拉行情） ===================== */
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

let visibleRefreshTimer = null;
function scheduleVisibleRefresh() {
  clearTimeout(visibleRefreshTimer);
  visibleRefreshTimer = setTimeout(() => {
    if (!state.polling) refreshVisibleQuotes();
  }, 250);
}

function marketDisplayList() {
  const q = (state.marketFilter || '').trim().toLowerCase();
  let base = state.allStocks;
  if (state.marketView === 'fav') base = base.filter((s) => state.favorites.has(s.symbol));
  let list = q
    ? base.filter((s) => s.name.toLowerCase().includes(q) || s.code.includes(q) || s.symbol.includes(q))
    : base.slice();
  // 热门排行：按成交额从高到低；未就绪时保持原顺序
  if (state.rankReady) {
    list.sort((a, b) => (state.rankMap[a.symbol] ?? 1e9) - (state.rankMap[b.symbol] ?? 1e9));
  }
  return list;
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
  const total = state.allStocks.length;
  if (!total) {
    view.innerHTML = '<div class="empty">加载行情中…</div>';
    return;
  }
  const list = marketDisplayList();
  const favCount = state.favorites.size;
  view.innerHTML = `
    <div class="market-head">
      <div class="seg">
        <button class="seg-btn ${state.marketView === 'hot' ? 'active' : ''}" data-view="hot">热门</button>
        <button class="seg-btn ${state.marketView === 'fav' ? 'active' : ''}" data-view="fav">收藏${favCount ? ' ' + favCount : ''}</button>
      </div>
      <input id="marketSearch" class="market-search" placeholder="搜索代码或名称（共 ${total} 只 A 股）" value="${state.marketFilter || ''}" />
    </div>
    <div class="section-title"><span>${state.marketView === 'hot' ? '热门排行 · 成交额' : '我的收藏'}</span><span>点击查看走势</span></div>
    <div class="market-list">${list.length ? list.map(marketRowHtml).join('') : '<div class="empty">' + (state.marketView === 'fav' ? '还没有收藏，点击 ☆ 添加' : '未找到匹配的股票') + '</div>'}</div>`;
  const ms = $('#marketSearch');
  if (ms) ms.oninput = (e) => {
    state.marketFilter = e.target.value;
    rerenderMarketList();
  };
  view.querySelectorAll('.seg-btn').forEach((b) => {
    b.onclick = () => {
      state.marketView = b.dataset.view;
      renderMarket();
      window.scrollTo(0, 0);
    };
  });
  observeRows();
  refreshVisibleQuotes();
}

function rerenderMarketList() {
  const list = marketDisplayList();
  const ml = view.querySelector('.market-list');
  if (!ml) return;
  ml.innerHTML = list.length ? list.map(marketRowHtml).join('') : '<div class="empty">未找到匹配的股票</div>';
  observeRows();
  window.scrollTo(0, 0);
  refreshVisibleQuotes();
}

function observeRows() {
  rowObserver.disconnect();
  state.visibleSymbols = new Set();
  view.querySelectorAll('.stock-row').forEach((el) => rowObserver.observe(el));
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
  for (const grp of chunk(syms, 40)) {
    try {
      const r = await api('/api/quotes?codes=' + grp.join(','));
      if (r.ok) {
        state.source = r.source;
        for (const q of r.quotes) {
          state.quotesMap[q.symbol] = q;
          updateRowQuote(q.symbol, q);
        }
        const ds = $('#dataSource');
        if (ds) ds.textContent = '行情源：' + (r.source || '—');
      }
    } catch (_) {
      /* 网络抖动忽略 */
    }
  }
}

/* ===================== 收藏股 + 热门排行 ===================== */
async function loadFavorites() {
  try {
    const r = await api('/api/favorites');
    if (r.ok) state.favorites = new Set(r.favorites || []);
  } catch (_) {}
}

async function loadRank() {
  try {
    const r = await api('/api/rank');
    if (r.ok && r.ready && r.order && r.order.length) {
      state.rankOrder = r.order;
      state.rankMap = {};
      r.order.forEach((sym, i) => (state.rankMap[sym] = i));
      if (!state.rankReady) {
        state.rankReady = true;
        if (state.tab === 'market') renderMarket();
      }
      return;
    }
  } catch (_) {}
  // 未就绪则稍后重试（后台正在构建）
  if (!state.rankReady) setTimeout(loadRank, 3000);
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
    // 更新所有可见的星标
    document.querySelectorAll('.star[data-symbol="' + symbol + '"]').forEach((el) => {
      el.classList.toggle('on', on);
      el.textContent = on ? '★' : '☆';
    });
    // 若当前在收藏视图且取消收藏，移除该行
    if (state.marketView === 'fav' && !on) {
      const row = view.querySelector('.stock-row[data-symbol="' + symbol + '"]');
      if (row) row.remove();
    }
    // 收藏分段计数刷新
    const favBtn = view.querySelector('.seg-btn[data-view="fav"]');
    if (favBtn) favBtn.textContent = '收藏' + (state.favorites.size ? ' ' + state.favorites.size : '');
    toast(on ? '已收藏 ' + symbol : '已取消收藏');
  } catch (_) {
    toast('网络异常');
  }
}

/* ===================== 渲染：交易（检索入口） ===================== */
function renderTrade() {
  view.innerHTML = `
    <div class="section-title"><span>交易</span><span>输入代码或名称</span></div>
    <div class="search">
      <input id="codeInput" placeholder="代码(600519) 或名称(茅台)" />
      <span id="codeGo" class="clear" style="color:var(--accent)">查询</span>
    </div>
    <div class="empty">查询后查看行情、近期走势与买卖</div>`;
  const codeInput = $('#codeInput');
  const go = () => resolveSymbol(codeInput.value);
  $('#codeGo').onclick = go;
  codeInput.onkeydown = (e) => { if (e.key === 'Enter') go(); };
}

async function resolveSymbol(input) {
  const v = String(input || '').trim();
  if (!v) return;
  if (/^\d{6}$/.test(v)) {
    openDetail((v[0] === '6' || v[0] === '9') ? 'sh' + v : 'sz' + v);
    return;
  }
  const r = await api('/api/search?q=' + encodeURIComponent(v));
  if (r.ok && r.stocks && r.stocks.length) openDetail(r.stocks[0].symbol);
  else toast('未找到该股票');
}

/* ===================== 渲染：详情（折线图 + 买卖） ===================== */
async function openDetail(symbol) {
  state.detailSymbol = symbol;
  state.selected = symbol;
  view.innerHTML = `<div class="detail"><div class="back">‹ 返回</div><div class="empty">加载中…</div></div>`;
  $('#view .back').onclick = backFromDetail;
  const name = (state.quotesMap[symbol] && state.quotesMap[symbol].name) || symbol.replace(/^(sh|sz)/, '');
  const [qr, kr] = await Promise.all([
    api('/api/quotes?codes=' + symbol),
    api('/api/kline?symbol=' + symbol + '&days=40'),
  ]);
  const q = qr.ok ? qr.quotes[0] : null;
  if (q) state.quotesMap[symbol] = q;
  renderDetail(symbol, name, q, kr.ok ? kr : null);
}

function backFromDetail() {
  state.detailSymbol = null;
  switchTab('market');
}

function renderDetail(symbol, name, q, kres) {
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

  view.innerHTML = `
    <div class="detail">
      <div class="back" id="btnBack">‹ 返回</div>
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

      <div class="field" style="margin-top:16px">
        <label>买入数量（股）</label>
        <input id="qty" class="qty-input" type="number" min="1" step="1" placeholder="请输入数量" inputmode="numeric" />
        <div class="quick-row">
          <button data-q="100">100</button>
          <button data-q="200">200</button>
          <button data-q="500">500</button>
          <button data-q="max">全仓</button>
        </div>
      </div>
      <div class="estimate">
        <span class="label">预计金额</span>
        <span class="big" id="estimateVal">¥0.00</span>
      </div>
      <div class="trade-actions">
        <button class="btn btn-buy" id="btnBuy">买入</button>
        <button class="btn btn-sell" id="btnSell">卖出</button>
      </div>
    </div>`;

  $('#btnBack').onclick = backFromDetail;
  const qty = $('#qty');
  const estVal = $('#estimateVal');
  const updateEstimate = () => {
    const n = Math.max(0, parseInt(qty.value || '0', 10) || 0);
    estVal.textContent = '¥' + fmtMoney(price * n);
  };
  qty.oninput = updateEstimate;
  view.querySelectorAll('.quick-row button').forEach((b) => {
    b.onclick = async () => {
      if (b.dataset.q === 'max') {
        const acc = await api('/api/account').then((r) => r.snapshot);
        qty.value = price > 0 ? Math.floor(acc.cash / price) : 0;
      } else qty.value = b.dataset.q;
      updateEstimate();
    };
  });
  $('#btnBuy').onclick = () => doTrade('buy');
  $('#btnSell').onclick = () => doTrade('sell');
}

// 详情视图下仅刷新价格（不打断输入）
function refreshDetailQuote(q) {
  if (!q || !state.detailSymbol) return;
  const priceEl = $('.d-price');
  const changeEl = $('.d-change');
  if (priceEl) {
    const cls = dirClass(q.changePct);
    priceEl.textContent = fmtMoney(q.price);
    priceEl.className = 'd-price ' + cls;
    changeEl.textContent = arrow(q.changePct) + ' ' + fmtPct(q.changePct);
    changeEl.className = 'd-change ' + cls;
  }
}

async function doTrade(side) {
  const sym = state.selected;
  if (!sym) return toast('请先选择股票');
  const qty = parseInt($('#qty').value || '0', 10);
  if (!qty || qty <= 0) return toast('请输入有效数量');
  const r = await api('/api/trade', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ symbol: sym, side, qty }),
  });
  if (!r.ok) return toast('❌ ' + (r.msg || '交易失败'));
  const name = (state.quotesMap[sym] && state.quotesMap[sym].name) || sym;
  toast((side === 'buy' ? '买入 ' : '卖出 ') + name + ' ' + qty + ' 股');
  $('#qty').value = '';
  const est = $('#estimateVal');
  if (est) est.textContent = '¥0.00';
  pollOnce();
}

/* ===================== 渲染：持仓 ===================== */
function renderHold(snap) {
  if (!snap) return;
  const pos = snap.positions;
  let posHtml = pos.length
    ? ''
    : '<div class="empty">暂无持仓，去「行情」点击股票买入</div>';
  for (const p of pos) {
    const pc = dirClass(p.profit);
    const cc = dirClass(p.changePct);
    posHtml += `
      <div class="pos-row">
        <div class="pos-top">
          <div><div class="pos-name">${p.name}</div><div class="pos-code">${p.symbol.replace(/^(sh|sz)/, '')} · 持仓 ${p.qty} 股</div></div>
          <div class="pct-pill ${pillClass(p.changePct)}">${arrow(p.changePct)} ${fmtPct(p.changePct)}</div>
        </div>
        <div class="pos-grid">
          <div class="pos-cell"><div class="label">现价</div><div class="value">${fmtMoney(p.price)}</div></div>
          <div class="pos-cell"><div class="label">市值</div><div class="value">${fmtMoney(p.marketValue)}</div></div>
          <div class="pos-cell"><div class="label">盈亏</div><div class="value ${pc}">${p.profit >= 0 ? '+' : ''}${fmtMoney(p.profit)}</div></div>
          <div class="pos-cell"><div class="label">持仓成本</div><div class="value">${fmtMoney(p.avgCost)}</div></div>
          <div class="pos-cell"><div class="label">收益率</div><div class="value ${pc}">${fmtPct(p.profitPct)}</div></div>
          <div class="pos-cell"><div class="label">数量</div><div class="value">${p.qty}</div></div>
        </div>
      </div>`;
  }
  view.innerHTML = `
    <div class="section-title"><span>我的持仓</span><span>共 ${pos.length} 只</span></div>
    <div class="summary-grid">
      <div class="stat"><div class="label">总资产</div><div class="value">¥${fmtMoney(snap.equity)}</div></div>
      <div class="stat"><div class="label">可用资金</div><div class="value">¥${fmtMoney(snap.cash)}</div></div>
      <div class="stat"><div class="label">持仓市值</div><div class="value">¥${fmtMoney(snap.marketValue)}</div></div>
      <div class="stat"><div class="label">总收益利率</div><div class="value ${dirClass(snap.returnRate)}">${fmtPct(snap.returnRate)}</div></div>
    </div>
    ${posHtml}`;
}

/* ===================== 渲染：我的 ===================== */
function renderMe(snap) {
  if (!snap) return;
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
      <div class="equity ${rc}">¥${fmtMoney(snap.equity)}</div>
      <div class="sub">可用资金 ¥${fmtMoney(snap.cash)} · 持仓市值 ¥${fmtMoney(snap.marketValue)}</div>
    </div>
    <div class="big-stats">
      <div class="big-stat return">
        <div class="label">总收益利率</div>
        <div class="value ${rc}">${arrow(snap.returnRate)} ${fmtPct(snap.returnRate)}</div>
      </div>
      <div class="big-stat vol">
        <div class="label">交易总额</div>
        <div class="value">¥${fmtMoney(snap.totalVolume)}</div>
      </div>
    </div>
    <div class="card">
      <div class="label">累计盈亏</div>
      <div class="value ${rc}">${snap.totalProfit >= 0 ? '+' : ''}¥${fmtMoney(snap.totalProfit)}</div>
    </div>
    <button class="reset-btn" id="btnReset">重置账户（清空持仓与统计）</button>
    <div class="section-title" style="margin-top:18px"><span>交易记录（最近 ${snap.trades.length} 笔）</span></div>
    <div class="card" style="padding:6px 14px">${history}</div>`;
  $('#btnReset').onclick = () => {
    showModal(
      '确认重置账户？',
      `<div class="row"><span class="k">当前总资产</span><span>¥${fmtMoney(snap.equity)}</span></div>
       <div class="row"><span class="k">持仓数量</span><span>${snap.positions.length} 只</span></div>
       <div class="row"><span class="k">交易总额</span><span>¥${fmtMoney(snap.totalVolume)}</span></div>
       <div style="margin-top:10px;color:var(--sub)">重置后持仓全部清零，总收益利率与交易总额归零，资金恢复为初始 ¥${fmtMoney(snap.initialCash)}。</div>`,
      async () => {
        const r = await api('/api/reset', { method: 'POST' });
        if (r.ok) { toast('已重置'); pollOnce(); } else toast('重置失败');
      },
      '确认重置'
    );
  };
}

/* ===================== 轮询 ===================== */
async function pollOnce() {
  if (state.polling) return;
  state.polling = true;
  try {
    if (state.detailSymbol) {
      const r = await api('/api/quotes?codes=' + state.detailSymbol);
      if (r.ok && r.quotes[0]) {
        state.quotesMap[state.detailSymbol] = r.quotes[0];
        refreshDetailQuote(r.quotes[0]);
        const src = r.source;
        if (src) $('#dataSource').textContent = '行情源：' + src;
      }
      return;
    }
    if (state.tab === 'market') {
      await refreshVisibleQuotes();
    } else if (state.tab === 'hold') {
      const r = await api('/api/account');
      if (r.ok) { if (r.source) $('#dataSource').textContent = '行情源：' + r.source; renderHold(r.snapshot); }
    } else if (state.tab === 'me') {
      const r = await api('/api/account');
      if (r.ok) { if (r.source) $('#dataSource').textContent = '行情源：' + r.source; renderMe(r.snapshot); }
    }
  } catch (_) {
    /* 网络抖动忽略 */
  } finally {
    state.polling = false;
  }
}

setInterval(pollOnce, 3000);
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
  if (tab === 'trade') pollOnce();
}
document.querySelectorAll('.tab').forEach((b) => { b.onclick = () => switchTab(b.dataset.tab); });

// 行情列表点击：星标收藏 / 行点击打开详情（事件委托）
view.addEventListener('click', (e) => {
  const star = e.target.closest('.star');
  if (star && star.dataset.symbol) {
    e.stopPropagation();
    toggleFav(star.dataset.symbol);
    return;
  }
  const row = e.target.closest('.stock-row');
  if (row && row.dataset.symbol) openDetail(row.dataset.symbol);
});

/* ===================== 启动 ===================== */
async function init() {
  const cfg = await api('/api/config');
  if (cfg.ok) state.config = cfg;
  const st = await api('/api/stocks');
  if (st.ok) state.allStocks = st.stocks;
  await loadFavorites(); // 收藏股（先于渲染，星标才正确）
  loadRank(); // 热门排行（后台构建，就绪后自动重排）
  // 详情页直达（可分享）：?detail=sh600519
  const detailParam = new URLSearchParams(location.search).get('detail');
  if (detailParam && /^(sh|sz)\d{6}$/.test(detailParam)) {
    openDetail(detailParam);
    return;
  }
  const deep = new URLSearchParams(location.search).get('tab');
  switchTab(['market', 'trade', 'hold', 'me'].includes(deep) ? deep : 'market');
  pollOnce();
}
init();
