'use strict';

// 分时图数据（2026-12-01 用户要求：复盘页双击日 K 看当天分时）。
// 通达信逐笔成交（tdx_tick.js）按分钟汇总：每分钟的开高低收（price＝最后一笔成交价，highFirst＝最高价是否先于最低价出现，
// 页面按这个顺序画分钟内的走势，否则开盘一分钟内拉到涨停的票看不到开盘那段）、成交量（手）、成交额、当天累计均价。
// profile＝各价位的成交量（手）[价格, 主动买, 主动卖, 中性]，按价格从低到高；买卖方向是通达信逐笔自带的（0 买 1 卖，其余算中性，
// 集合竞价撮合是中性），页面画成分时图右侧的成交分布。
// 价格是当时的真实成交价（不复权），和前复权的日 K 数值可能不同；涨跌幅由页面按日 K 的涨幅折算昨收来画。
// 已收盘的日子取到后存到 reports/intraday-cache/<代码>/<日期>.json（历史数据不会变），当天的不存。
// 自己用一条通达信连接，请求排队串行，不和盈亏计算（review-pnl.js）抢同一条连接。

const fs = require('fs');
const path = require('path');
const { Worker, healthyHosts } = require('./tdx_tick');

const CACHE_DIR = path.join(__dirname, 'reports', 'intraday-cache');
const MEMORY_LIMIT = 200;
const CACHE_VERSION = 5; // 2：每分钟加 open/high/low/highFirst；3：加 profile（各价位成交量）；4：每分钟加 levels（这一分钟各价位成交量）；5：加 ticks（分笔明细 [分钟, 价, 手, 方向 0 买 1 卖 2 中性]，分时回放逐笔播放用）
const memory = new Map();

let workerPromise = null;
function getWorker() {
  if (!workerPromise) {
    workerPromise = healthyHosts()
      .then(hosts => {
        const worker = new Worker(hosts, 1, 0.05);
        // 个别服务器对某些日期会一直不回（实测过），默认 8 秒才换下一台；看图等不了那么久
        worker.requestTimeoutMs = 2500;
        return worker;
      })
      .catch(error => {
        workerPromise = null;
        throw error;
      });
  }
  return workerPromise;
}

let queue = Promise.resolve();
function serial(task) {
  const result = queue.then(task, task);
  queue = result.catch(() => {});
  return result;
}

function beijingToday() {
  return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
}

// 09:25 集合竞价撮合并进 09:30；11:30 之后到 13:00 之前、15:00 之后（盘后定价）的不要
function minuteOf(time) {
  if (time < '09:30') return time >= '09:25' ? '09:30' : null;
  if (time > '15:00') return null;
  if (time > '11:30' && time < '13:00') return null;
  return time;
}

function aggregate(ticks) {
  const minutes = [];
  let current = null;
  let totalVolume = 0;
  let totalAmount = 0;
  let open = NaN;
  let high = -Infinity;
  let low = Infinity;
  const levels = new Map();
  const kept = [];
  for (const tick of ticks) {
    if (!(tick.vol > 0) || !(tick.price > 0)) continue;
    const time = minuteOf(tick.time);
    if (!time) continue;
    if (!current || current.time !== time) {
      current = { time, open: tick.price, high: tick.price, low: tick.price, highFirst: false, price: tick.price, volume: 0, amount: 0, average: 0, levels: [] };
      minutes.push(current);
    }
    if (!Number.isFinite(open)) open = tick.price;
    high = Math.max(high, tick.price);
    low = Math.min(low, tick.price);
    if (tick.price > current.high) {
      current.high = tick.price;
      current.highFirst = false; // 新高出现在已有低点之后
    }
    if (tick.price < current.low) {
      current.low = tick.price;
      current.highFirst = true;
    }
    current.price = tick.price;
    current.volume += tick.vol;
    current.amount += tick.price * tick.vol * 100;
    totalVolume += tick.vol;
    const cents = Math.round(tick.price * 100);
    if (!levels.has(cents)) levels.set(cents, [cents / 100, 0, 0, 0]);
    const side = tick.buyorsell === 0 ? 1 : tick.buyorsell === 1 ? 2 : 3;
    kept.push([time, tick.price, tick.vol, side - 1]);
    levels.get(cents)[side] += tick.vol;
    // 这一分钟自己的各价位成交量，格式同 profile
    let level = current.levels.find(item => item[0] === cents / 100);
    if (!level) current.levels.push(level = [cents / 100, 0, 0, 0]);
    level[side] += tick.vol;
    totalAmount += tick.price * tick.vol * 100;
    current.average = totalAmount / (totalVolume * 100);
  }
  if (!minutes.length) return null;
  for (const minute of minutes) {
    minute.amount = Math.round(minute.amount);
    minute.average = Number(minute.average.toFixed(4));
  }
  return {
    open, high, low,
    close: minutes[minutes.length - 1].price,
    volume: totalVolume,
    amount: Math.round(totalAmount),
    minutes,
    profile: [...levels.values()].sort((left, right) => left[0] - right[0]),
    ticks: kept,
  };
}

function remember(key, value) {
  if (memory.size >= MEMORY_LIMIT) memory.delete(memory.keys().next().value);
  memory.set(key, value);
}

// code 6 位代码，date YYYY-MM-DD。没有成交（停牌、非交易日、太早的日期）抛错。
async function getIntraday(code, date) {
  const key = `${code}|${date}`;
  if (memory.has(key)) return memory.get(key);
  const file = path.join(CACHE_DIR, code, `${date}.json`);
  try {
    const cached = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (cached.version === CACHE_VERSION) {
      remember(key, cached);
      return cached;
    }
  } catch {
    // 没有缓存或缓存坏了，重新取
  }
  const ticks = await serial(async () => (await getWorker()).run(code, Number(date.replace(/-/g, ''))));
  const day = aggregate(ticks);
  if (!day) throw new Error(`${date} 没有逐笔成交数据`);
  const result = { version: CACHE_VERSION, code, date, ...day };
  if (date < beijingToday()) {
    remember(key, result);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temporary = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify(result), 'utf8');
      fs.renameSync(temporary, file);
    } catch (error) {
      console.warn(`分时缓存写入失败 ${code} ${date}: ${error.message}`);
    }
  }
  return result;
}

// 网站启动时先探测通达信服务器、建好连接（约 5 秒），第一次打开分时图就不用等
function warmUp() {
  serial(async () => {
    const worker = await getWorker();
    if (!worker.conn) await worker._connect();
  }).catch(error => console.warn(`分时图预热失败: ${error.message}`));
}

module.exports = { getIntraday, aggregate, warmUp };
