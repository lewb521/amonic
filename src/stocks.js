'use strict';

/**
 * 全市场 A 股标的池。
 * - 默认使用 scripts/build_stocklist.py 生成的 data/stocks_full.json（约 5500+ 只，覆盖沪/深主板、创业板、科创板）。
 * - 若该文件缺失，则回退到下方精选的知名个股 STOCKS，保证开箱即用。
 * symbol 为行情源所用代码：沪市 sh + 6 位代码，深市 sz + 6 位代码。
 * 交易页始终支持输入任意 6 位代码实时拉取行情。
 */
let FULL_STOCKS = null;
try {
  const fp = require('path').join(__dirname, '..', 'data', 'stocks_full.json');
  if (require('fs').existsSync(fp)) {
    FULL_STOCKS = JSON.parse(require('fs').readFileSync(fp, 'utf8'));
  }
} catch (_) {
  FULL_STOCKS = null;
}

const STOCKS = [
  // 沪市主板 / 科创板
  { symbol: 'sh600519', code: '600519', name: '贵州茅台', industry: '白酒' },
  { symbol: 'sh601318', code: '601318', name: '中国平安', industry: '保险' },
  { symbol: 'sh600036', code: '600036', name: '招商银行', industry: '银行' },
  { symbol: 'sh601166', code: '601166', name: '兴业银行', industry: '银行' },
  { symbol: 'sh600276', code: '600276', name: '恒瑞医药', industry: '医药' },
  { symbol: 'sh601899', code: '601899', name: '紫金矿业', industry: '有色金属' },
  { symbol: 'sh600900', code: '600900', name: '长江电力', industry: '电力' },
  { symbol: 'sh601398', code: '601398', name: '工商银行', industry: '银行' },
  { symbol: 'sh600030', code: '600030', name: '中信证券', industry: '券商' },
  { symbol: 'sh601888', code: '601888', name: '中国中免', industry: '免税' },
  { symbol: 'sh600887', code: '600887', name: '伊利股份', industry: '食品饮料' },
  { symbol: 'sh601012', code: '601012', name: '隆基绿能', industry: '光伏' },
  { symbol: 'sh688981', code: '688981', name: '中芯国际', industry: '半导体' },
  { symbol: 'sh688256', code: '688256', name: '寒武纪', industry: 'AI芯片' },
  { symbol: 'sh600585', code: '600585', name: '海螺水泥', industry: '建材' },
  { symbol: 'sh601857', code: '601857', name: '中国石油', industry: '石油' },
  { symbol: 'sh600028', code: '600028', name: '中国石化', industry: '石化' },
  { symbol: 'sh601628', code: '601628', name: '中国人寿', industry: '保险' },
  { symbol: 'sh600309', code: '600309', name: '万华化学', industry: '化工' },
  { symbol: 'sh603288', code: '603288', name: '海天味业', industry: '调味' },
  { symbol: 'sh600009', code: '600009', name: '上海机场', industry: '机场' },
  // 深市主板 / 创业板
  { symbol: 'sz000001', code: '000001', name: '平安银行', industry: '银行' },
  { symbol: 'sz000858', code: '000858', name: '五粮液', industry: '白酒' },
  { symbol: 'sz300750', code: '300750', name: '宁德时代', industry: '锂电池' },
  { symbol: 'sz000333', code: '000333', name: '美的集团', industry: '家电' },
  { symbol: 'sz000651', code: '000651', name: '格力电器', industry: '家电' },
  { symbol: 'sz002594', code: '002594', name: '比亚迪', industry: '汽车' },
  { symbol: 'sz300059', code: '300059', name: '东方财富', industry: '券商' },
  { symbol: 'sz000725', code: '000725', name: '京东方A', industry: '面板' },
  { symbol: 'sz002415', code: '002415', name: '海康威视', industry: '安防' },
  { symbol: 'sz300760', code: '300760', name: '迈瑞医疗', industry: '医疗器械' },
  { symbol: 'sz000568', code: '000568', name: '泸州老窖', industry: '白酒' },
  { symbol: 'sz002475', code: '002475', name: '立讯精密', industry: '电子' },
  { symbol: 'sz300015', code: '300015', name: '爱尔眼科', industry: '医疗' },
  { symbol: 'sz002714', code: '002714', name: '牧原股份', industry: '养殖' },
  { symbol: 'sz000063', code: '000063', name: '中兴通讯', industry: '通信' },
  { symbol: 'sz002230', code: '002230', name: '科大讯飞', industry: '人工智能' },
  { symbol: 'sz300124', code: '300124', name: '汇川技术', industry: '工控' },
  { symbol: 'sz002241', code: '002241', name: '歌尔股份', industry: '电子' },
  { symbol: 'sz000792', code: '000792', name: '盐湖股份', industry: '化工' },
  { symbol: 'sz300142', code: '300142', name: '沃森生物', industry: '生物制药' },
  { symbol: 'sz000002', code: '000002', name: '万科A', industry: '地产' },
];

const BY_SYMBOL = new Map(STOCKS.map((s) => [s.symbol, s]));

/** 全部可交易标的（全市场优先，缺失时回退精选）。 */
const ALL_STOCKS = FULL_STOCKS && FULL_STOCKS.length ? FULL_STOCKS : STOCKS;

/** 按名称或代码模糊搜索全部标的。 */
function searchStocks(query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return ALL_STOCKS;
  return ALL_STOCKS.filter(
    (s) => s.name.toLowerCase().includes(q) || s.code.includes(q) || s.symbol.includes(q)
  );
}

/** 把任意 6 位代码转换为行情源 symbol（沪市 sh / 深市 sz）。 */
function toSymbol(code) {
  const c = String(code || '').replace(/[^0-9]/g, '');
  if (c.length !== 6) return null;
  const prefix = /^6|9/.test(c) ? 'sh' : 'sz';
  return prefix + c;
}

module.exports = { STOCKS, ALL_STOCKS, BY_SYMBOL, searchStocks, toSymbol };
