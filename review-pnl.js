// daily-review 盈亏计算：按逐笔成交（通达信）模拟涨停买入后的卖出点。
const { Worker, healthyHosts } = require('./tdx_tick');

const TICK_CACHE_LIMIT = 60;
const MAX_STREAK_DAYS = 15;
const tickCache = new Map();

// 只连接探测可用的通达信服务器，并复用同一个连接（盈亏任务由服务端串行执行）
let sharedWorkerPromise = null;
async function getWorker() {
  if (!sharedWorkerPromise) {
    sharedWorkerPromise = healthyHosts()
      .then(hosts => new Worker(hosts, 0, 0.05))
      .catch(error => {
        sharedWorkerPromise = null;
        throw error;
      });
  }
  return sharedWorkerPromise;
}

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const TOL = 0.005;

function limitRatio(code, name = '') {
  if (/ST/i.test(name)) return 0.05;
  if (/^(300|301|688)/.test(code)) return 0.2;
  if (/^[489]/.test(code)) return 0.3;
  return 0.1;
}

function observedLimitRatio(day, previousClose, fallback) {
  if (!Number.isFinite(previousClose) || previousClose <= 0) return fallback;
  const high = Math.max(...day.trades.map(trade => trade.price));
  const candidates = [0.05, 0.1, 0.2, 0.3]
    .map(ratio => ({ ratio, limitPrice: round2(previousClose * (1 + ratio)) }))
    .sort((left, right) => Math.abs(left.limitPrice - high) - Math.abs(right.limitPrice - high));
  const closest = candidates[0];
  return Math.abs(closest.limitPrice - high) <= 0.01 ? closest.ratio : fallback;
}

async function fetchTrades(code, date, worker) {
  const key = `${code}|${date}`;
  if (tickCache.has(key)) return tickCache.get(key);
  const rows = await (worker || await getWorker()).run(code, parseInt(date.replace(/-/g, ''), 10));
  if (!rows.length) throw new Error(`${date} 没有逐笔成交数据`);
  const csvRows = rows.map(r => ({ date, ...r }));
  if (tickCache.size >= TICK_CACHE_LIMIT) tickCache.delete(tickCache.keys().next().value);
  tickCache.set(key, csvRows);
  return csvRows;
}

// 只保留真实成交（集合竞价撮合的 09:25 成交量 > 0 也在内）
async function loadDay(code, date, worker) {
  const rows = await fetchTrades(code, date, worker);
  const trades = rows.filter(r => r.vol > 0 && r.time <= '15:00');
  if (!trades.length) throw new Error(`${date} 没有有效成交`);
  const auction = trades.find(r => r.time === '09:25');
  const amount = trades.reduce((sum, r) => sum + r.price * r.vol, 0);
  return {
    date,
    trades,
    open: (auction || trades[0]).price,
    close: trades[trades.length - 1].price,
    high: Math.max(...trades.map(trade => trade.price)),
    amount,
  };
}

function halfAmountTrade(day) {
  let acc = 0;
  for (const t of day.trades) {
    acc += t.price * t.vol;
    if (acc >= day.amount / 2) return t;
  }
  return day.trades[day.trades.length - 1];
}

/**
 * 以信号日涨停价为成本计算卖出点。
 * tradingDates: 升序交易日列表，需包含信号日及其前一日。
 */
// 「收涨停」按封死口径（问财「涨停」为是）：查涨停名单 / 同花顺涨停池；都查不到时才退回「收盘价 ≥ 涨停价」
let defaultSealedChecker = null;
function sealedChecker() {
  if (!defaultSealedChecker) defaultSealedChecker = require('./limit-up-list').createSealedChecker();
  return defaultSealedChecker;
}

async function calcReviewPnl({ code, name, date, tradingDates, worker, isSealed = sealedChecker() }) {
  // date 为首板日，买入发生在其后一个交易日，成本为该日涨停价
  const signalIdx = tradingDates.indexOf(date);
  if (signalIdx < 0) throw new Error('找不到首板日');
  const idx = signalIdx + 1;
  if (idx + 1 >= tradingDates.length) throw new Error('没有后续交易日');
  const buyDate = tradingDates[idx];

  const days = {};
  const getDay = async (d) => (days[d] = days[d] || await loadDay(code, d, worker));

  const fallbackRatio = limitRatio(code, name);
  const signalDay = await getDay(date);
  const previousSignalDay = signalIdx > 0 ? await getDay(tradingDates[signalIdx - 1]) : null;
  const ratio = observedLimitRatio(signalDay, previousSignalDay && previousSignalDay.close, fallbackRatio);
  const limitOf = (prevClose) => round2(prevClose * (1 + ratio));
  const previousBuyDay = await getDay(tradingDates[idx - 1]);
  const buyDay = await getDay(buyDate);
  const cost = limitOf(previousBuyDay.close);
  const closedLimitUp = async (day, limitPrice) => {
    const sealed = await isSealed(code, day.date);
    return sealed === null ? day.close >= limitPrice - TOL : sealed;
  };
  const signalLimitUp = await closedLimitUp(buyDay, cost);

  let sell;
  let nextDate = tradingDates[idx + 1];
  let next = await getDay(nextDate);

  if (!signalLimitUp) {
    // 炸板（买入当天没封死）：次日挂成本价卖（2026-12-31 用户定，和实盘的卖出保护一致；版本 3 是次日集合竞价直接卖）
    const last = next.trades[next.trades.length - 1];
    const hit = next.trades.find(t => t.price >= cost - TOL);
    if (next.open >= cost - TOL) {
      // 挂的是限价卖单，开盘价不低于成本就在集合竞价按开盘价成交
      sell = { date: nextDate, tick: next.trades.find(t => t.time === '09:25') || next.trades[0], price: next.open, reason: '当天未收涨停，次日挂成本价，集合竞价高于成本按开盘价成交' };
    } else if (hit) {
      sell = { date: nextDate, tick: hit, price: cost, reason: '当天未收涨停，次日挂成本价，盘中回到成本线成交' };
    } else {
      sell = { date: nextDate, tick: last, price: next.close, reason: '当天未收涨停，次日挂成本价没成交，按收盘价卖出' };
    }
  } else if (next.open < cost - TOL) {
    const hit = next.trades.find(t => t.price >= cost - TOL);
    sell = hit
      ? { date: nextDate, tick: hit, price: cost, reason: '次日低开后回到成本线，按成本卖出' }
      : { date: nextDate, tick: next.trades[next.trades.length - 1], price: next.close, reason: '次日低开未回成本线，按收盘价卖出' };
  } else {
    let prevClose = buyDay.close;
    for (let k = idx + 1; k < tradingDates.length && k <= idx + MAX_STREAK_DAYS; k++) {
      const day = await getDay(tradingDates[k]);
      if (!await closedLimitUp(day, limitOf(prevClose))) {
        if (k === idx + 1) {
          const half = halfAmountTrade(day);
          sell = { date: day.date, tick: half, price: half.price, reason: '次日高开且未收涨停，按成交额过半时的价格卖出' };
        } else {
          sell = { date: day.date, tick: day.trades[day.trades.length - 1], price: day.close, reason: '连板后断板，按断板日收盘价卖出' };
        }
        break;
      }
      prevClose = day.close;
      sell = { date: day.date, tick: day.trades[day.trades.length - 1], price: day.close, reason: '截至最新数据仍未断板，按最新收盘价计' };
    }
  }

  const pnlPct = round2((sell.price - cost) / cost * 100);
  return {
    buyDate,
    buyPrice: cost,
    sell,
    pnlPct,
    days: Object.values(days)
      .sort((a, b) => a.date.localeCompare(b.date))
      .map(d => ({ date: d.date, open: d.open, close: d.close, amount: Math.round(d.amount * 100) })),
  };
}

// 盈亏规则变更时递增，已缓存且版本不同的结果会被视为过期并重算
const RULES_VERSION = 4; // 3：收涨停改为封死口径；4：买入当天没封死的，次日挂成本价、没成交按收盘价卖（原来次日集合竞价卖）

// 「截至最新数据仍未断板」是临时结果，之后有了新 K 线要重算，不能当最终结果缓存（2026-12-12 发现大东方 11-06 一直停在 11-10 的收盘价）
const isProvisionalPnl = pnl => String(pnl?.sellReason || '').startsWith('截至最新数据仍未断板');

module.exports = { calcReviewPnl, RULES_VERSION, isProvisionalPnl };
