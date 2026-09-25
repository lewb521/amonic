'use strict';

const fs = require('fs');
const path = require('path');

/**
 * 账户与模拟交易逻辑
 * ------------------------------------------------------------------
 * - 每个用户初始资金 1000 元（INITIAL_CASH）。
 * - 买入：按实时价扣减可用资金，更新持仓均价；资金不足则拒绝。
 * - 卖出：按实时价回笼资金，减少持仓；持仓不足则拒绝。
 * - 交易总额：每笔买/卖成交额绝对值累加（含模拟仓，重置后清零）。
 * - 总收益利率：(总资产 - 初始资金) / 初始资金 × 100%，随行情实时计算。
 * - 重置：持仓全清、交易总额与收益归零、可用资金恢复为 1000 元。
 *
 * 说明：为让 1000 元小额模拟也能成交，本模拟仓允许以「任意整数股」交易，
 * 不强制 A 股 100 股/手的整手限制（可在生产规则中开启）。
 */

const INITIAL_CASH = 1000;
const FEE_RATE = 0; // 模拟仓默认无手续费；如需可设为 0.0003 等
const DATA_FILE = path.join(__dirname, '..', 'data', 'accounts.json');

/** @type {Map<string, object>} */
const accounts = new Map();
let loaded = false;

function load() {
  if (loaded) return;
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const [uid, acc] of Object.entries(raw)) accounts.set(uid, acc);
      }
    }
  } catch (e) {
    console.error('[account] 读取账户数据失败，使用空账户:', e.message);
  }
  loaded = true;
}

let saveTimer = null;
function persist() {
  // 轻量防抖写入，避免高频交易频繁落盘
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const obj = {};
      for (const [uid, acc] of accounts) obj[uid] = acc;
      fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
      fs.writeFileSync(DATA_FILE, JSON.stringify(obj, null, 2), 'utf8');
    } catch (e) {
      console.error('[account] 写入账户数据失败:', e.message);
    }
  }, 400);
}

function newAccount(userId) {
  return {
    userId,
    cash: INITIAL_CASH,
    positions: {}, // symbol -> { symbol, name, qty, avgCost }
    trades: [], // { time, symbol, name, side, qty, price, amount }
    favorites: [], // 收藏股 symbol 列表（与模拟账户独立，重置不清空）
    totalVolume: 0, // 累计交易总额
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function getAccount(userId) {
  load();
  if (!accounts.has(userId)) accounts.set(userId, newAccount(userId));
  return accounts.get(userId);
}

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/**
 * 买入。
 * @returns {{ok:boolean, msg?:string, account?:object}}
 */
function buy(userId, symbol, name, qty, price) {
  qty = Math.floor(Number(qty));
  price = Number(price);
  if (!symbol || !isFinite(price) || price <= 0) return { ok: false, msg: '行情价格无效' };
  if (!Number.isInteger(qty) || qty <= 0) return { ok: false, msg: '买入数量须为正整数' };

  const acc = getAccount(userId);
  const fee = round2(price * qty * FEE_RATE);
  const cost = round2(price * qty + fee);
  if (cost > acc.cash + 1e-9) return { ok: false, msg: '可用资金不足' };

  acc.cash = round2(acc.cash - cost);
  const pos = acc.positions[symbol] || { symbol, name: name || symbol, qty: 0, avgCost: 0 };
  const totalQty = pos.qty + qty;
  pos.avgCost = round2((pos.avgCost * pos.qty + price * qty) / totalQty);
  pos.qty = totalQty;
  pos.name = name || pos.name;
  acc.positions[symbol] = pos;

  acc.trades.push({
    time: Date.now(),
    symbol,
    name: pos.name,
    side: 'buy',
    qty,
    price: round2(price),
    amount: cost,
  });
  acc.totalVolume = round2(acc.totalVolume + cost);
  acc.updatedAt = Date.now();
  persist();
  return { ok: true, account: acc };
}

/**
 * 卖出。
 * @returns {{ok:boolean, msg?:string, account?:object}}
 */
function sell(userId, symbol, qty, price) {
  qty = Math.floor(Number(qty));
  price = Number(price);
  if (!symbol || !isFinite(price) || price <= 0) return { ok: false, msg: '行情价格无效' };
  if (!Number.isInteger(qty) || qty <= 0) return { ok: false, msg: '卖出数量须为正整数' };

  const acc = getAccount(userId);
  const pos = acc.positions[symbol];
  if (!pos || pos.qty < qty) return { ok: false, msg: '可卖持仓不足' };

  const fee = round2(price * qty * FEE_RATE);
  const proceeds = round2(price * qty - fee);
  acc.cash = round2(acc.cash + proceeds);
  pos.qty -= qty;
  if (pos.qty <= 0) delete acc.positions[symbol];

  acc.trades.push({
    time: Date.now(),
    symbol,
    name: pos.name,
    side: 'sell',
    qty,
    price: round2(price),
    amount: proceeds,
  });
  acc.totalVolume = round2(acc.totalVolume + price * qty);
  acc.updatedAt = Date.now();
  persist();
  return { ok: true, account: acc };
}

/** 重置账户：持仓清零、交易总额与收益归零、资金恢复初始（收藏股保留）。 */
function reset(userId) {
  const old = accounts.get(userId);
  const fresh = newAccount(userId);
  if (old && Array.isArray(old.favorites)) fresh.favorites = old.favorites.slice();
  accounts.set(userId, fresh);
  persist();
  return fresh;
}

/* ===================== 收藏股（按用户） ===================== */
function getFavorites(userId) {
  const acc = getAccount(userId);
  return Array.isArray(acc.favorites) ? acc.favorites.slice() : [];
}

/** 切换收藏状态；返回切换后的收藏集合与是否收藏。 */
function toggleFavorite(userId, symbol) {
  if (!/^(sh|sz)\d{6}$/.test(symbol || '')) return { ok: false, msg: '股票代码无效' };
  const acc = getAccount(userId);
  if (!Array.isArray(acc.favorites)) acc.favorites = [];
  const i = acc.favorites.indexOf(symbol);
  let favorited;
  if (i >= 0) {
    acc.favorites.splice(i, 1);
    favorited = false;
  } else {
    acc.favorites.push(symbol);
    favorited = true;
  }
  acc.updatedAt = Date.now();
  persist();
  return { ok: true, favorited, favorites: acc.favorites.slice() };
}

/**
 * 计算账户快照（含实时市值、盈亏、总收益利率）。
 * @param {object} acc 账户
 * @param {object} quoteMap symbol -> quote
 */
function snapshot(acc, quoteMap = {}) {
  let marketValue = 0;
  let costValue = 0;
  const positions = Object.values(acc.positions).map((p) => {
    const q = quoteMap[p.symbol];
    const price = q ? q.price : p.avgCost;
    const mv = round2(price * p.qty);
    const cv = round2(p.avgCost * p.qty);
    const profit = round2(mv - cv);
    const profitPct = cv ? round2((profit / cv) * 100) : 0;
    marketValue += mv;
    costValue += cv;
    return {
      symbol: p.symbol,
      name: p.name,
      qty: p.qty,
      avgCost: p.avgCost,
      price,
      marketValue: mv,
      profit,
      profitPct,
      changePct: q ? q.changePct : 0,
    };
  });

  const equity = round2(acc.cash + marketValue); // 总资产
  const totalProfit = round2(equity - INITIAL_CASH);
  const returnRate = round2((totalProfit / INITIAL_CASH) * 100); // 总收益利率

  return {
    userId: acc.userId,
    cash: acc.cash,
    initialCash: INITIAL_CASH,
    marketValue: round2(marketValue),
    costValue: round2(costValue),
    equity,
    totalProfit,
    returnRate, // 总收益利率(%)
    totalVolume: acc.totalVolume, // 交易总额
    positions,
    trades: acc.trades.slice(-50).reverse(), // 最近 50 笔
    tradeCount: acc.trades.length,
    updatedAt: acc.updatedAt,
  };
}

module.exports = {
  INITIAL_CASH,
  FEE_RATE,
  getAccount,
  buy,
  sell,
  reset,
  snapshot,
  getFavorites,
  toggleFavorite,
};
