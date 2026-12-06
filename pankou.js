'use strict';

// 盘口回放数据（2026-12-05 用户要求，付费数据服务，用户已订阅 paid 档）：
//   报价簿快照 pankou_detail_new：约 3 秒一帧，最新价、累计量、成交方向，以及盘口变化（每帧只记变了的档位，
//     要从第一帧逐帧累积才是当时的盘口；接入文档里只看单帧重建是不对的，实测过）；
//   委托队列 orderqueueone：买一 / 卖一价位的总量和前 50 笔挂单。
// 地址、客户端标识放在 .env（PANKOU_BASE_URL、PANKOU_USER_AGENT、PANKOU_TIER），不进仓库。
// 2026-12-05 实测：和通达信分笔的成交量逐笔一致（有成交的帧数 = 分笔笔数），至少能取到 2023 年；北交所 404。
// 解析结果按「代码 + 日期」存 reports/pankou-cache/<代码>/<日期>.json.gz，已收盘的日子不再重取。请求排队，间隔 ≥ 0.3 秒。

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const https = require('https');
const http = require('http');

const CACHE_DIR = path.join(__dirname, 'reports', 'pankou-cache');
const CACHE_VERSION = 3; // 2：成交方向改正（沿用上一帧的 0x10，2 买 1 卖）；3：保留价格为 0 的明细（集合竞价未匹配量）
const MIN_INTERVAL_MS = 300;
const WIDTHS = { 0x0d: 2, 0x0e: 2, 0x10: 1, 0x12: 2 };

function configured() {
  return Boolean(process.env.PANKOU_BASE_URL && process.env.PANKOU_USER_AGENT);
}

function marketCode(code) {
  if (/^(6|9)/.test(code)) return `SH${code}`;
  if (/^(4|8|92)/.test(code)) return `BJ${code}`;
  return `SZ${code}`;
}

// 请求排队，两次之间至少隔 MIN_INTERVAL_MS
let queue = Promise.resolve();
let lastRequestAt = 0;
function serial(task) {
  const run = async () => {
    const wait = lastRequestAt + MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    try {
      return await task();
    } finally {
      lastRequestAt = Date.now();
    }
  };
  const result = queue.then(run, run);
  queue = result.catch(() => {});
  return result;
}

// 返回 Buffer；没有这天的数据（404）返回 null。出错信息里不带地址
function fetchRaw(kind, date, code) {
  const base = process.env.PANKOU_BASE_URL.replace(/\/+$/, '');
  const tier = process.env.PANKOU_TIER || 'paid';
  const url = `${base}/${tier}/${kind}/1/${date.replaceAll('-', '')}/${marketCode(code)}.dat`;
  const lib = url.startsWith('https:') ? https : http;
  return serial(() => new Promise((resolve, reject) => {
    const request = lib.get(url, { headers: { 'User-Agent': process.env.PANKOU_USER_AGENT }, timeout: 20000 }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        if (response.statusCode === 404) resolve(null);
        else if (response.statusCode !== 200) reject(new Error(`盘口数据服务返回 HTTP ${response.statusCode}`));
        else resolve(Buffer.concat(chunks));
      });
    });
    request.on('timeout', () => request.destroy(new Error('超时')));
    request.on('error', error => reject(new Error(`盘口数据服务连不上（${error.code || error.message}）`)));
  }));
}

function inflate(raw) {
  // 22 字节头 + 3 字节，zlib 流从偏移 25 开始
  return zlib.inflateSync(raw.subarray(25));
}

// 报价簿 → 帧列表 [时间 HHMMSS, 最新价(厘), 这一帧的成交量(手), 方向 0 买 1 卖 2 中性, 盘口变化 [[价(厘), 0 买设 1 卖设 2 删买 3 删卖, 手]]]
// 盘口变化里价格为 0 的是集合竞价未匹配量（见 parseBook 里的说明）
function parseBook(raw) {
  const data = inflate(raw);
  const total = data.readUInt32LE(0);
  let pos = 4;
  const frames = [];
  let price = 0;
  let volume = 0;
  let previousClose = 0;
  let direction = null;
  while (pos < data.length && frames.length < total) {
    const time = data[pos + 1] | (data[pos + 2] << 8) | (data[pos + 3] << 16);
    const count = data[pos + 4];
    const ids = data.subarray(pos + 5, pos + 5 + count);
    let p = pos + 5 + count;
    const values = {};
    for (const id of ids) {
      const width = WIDTHS[id] || 4;
      values[id] = width === 1 ? data[p] : width === 2 ? data.readUInt16LE(p) : data.readUInt32LE(p);
      p += width;
    }
    const deltas = [];
    const items = data[p];
    p += 1;
    for (let k = 0; k < items; k++) {
      const level = data.readUInt32LE(p);
      const flag = data[p + 4];
      const withQuantity = flag === 0 || flag === 1 || flag === 4 || flag === 5;
      const quantity = withQuantity ? data.readUInt32LE(p + 5) : 0;
      p += withQuantity ? 9 : 5;
      // 价格为 0 的不是档位，是集合竞价的未匹配量（0 设未匹配买、1 设未匹配卖、2 / 3 清零），也是增量，页面要逐帧沿用
      deltas.push([level, flag === 4 ? 0 : flag === 5 ? 1 : flag, quantity]);
    }
    if (values[1]) price = values[1];
    if (values[7]) previousClose = values[7];
    let traded = 0;
    if (values[2] !== undefined && values[2] > volume) {
      traded = values[2] - volume;
      volume = values[2];
    }
    // 字段只在变化时出现，方向要沿用上一帧的。2026-12-05 和通达信分笔逐笔对照：2 是主动买、1 是主动卖（约 96% 一致），
    // 和接入文档写的相反；其余值（4、255）当中性
    if (values[0x10] !== undefined) direction = values[0x10];
    const side = traded ? (direction === 2 ? 0 : direction === 1 ? 1 : 2) : 2;
    frames.push([time, price, traded, side, deltas]);
    pos = p;
  }
  if (frames.length !== total) throw new Error(`报价簿解析不完整（${frames.length}/${total} 帧）`);
  return { frames, previousClose, volume };
}

// 委托队列 → [时间 HHMMSS, [[0 买 1 卖, 价(厘), 总量(手), [前 50 笔的手数]]]]
function parseQueue(raw) {
  const data = inflate(raw);
  const total = data.readUInt32LE(0);
  let pos = 4;
  const records = [];
  while (pos < data.length && records.length < total) {
    const sides = data[pos];
    const time = data[pos + 1] | (data[pos + 2] << 8) | (data[pos + 3] << 16);
    pos += 4;
    const list = [];
    for (let s = 0; s < sides; s++) {
      const level = data.readUInt32LE(pos);
      const volume = data.readUInt32LE(pos + 4);
      const flags = data[pos + 8];
      pos += 9;
      const orders = [];
      for (let k = 0; k < (flags >> 2); k++) {
        orders.push(data.readUInt16LE(pos + 1));
        pos += 3;
      }
      list.push([flags & 2 ? 1 : 0, level, volume, orders]);
    }
    records.push([time, list]);
  }
  if (records.length !== total) throw new Error(`委托队列解析不完整（${records.length}/${total} 条）`);
  return records;
}

function beijingToday() {
  return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
}

// code 6 位，date YYYY-MM-DD。没配置或这天没有数据返回 null；返回 { frames, queue, previousClose, volume }
// withQueue=false 时只取报价簿（回测用，省一半下载），缓存里 queue 记为 null；以后要队列时再补取
async function getPankou(code, date, { withQueue = true } = {}) {
  if (!configured()) return null;
  const file = path.join(CACHE_DIR, code, `${date}.json.gz`);
  let result = null;
  try {
    const cached = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'));
    if (cached.version === CACHE_VERSION) result = cached;
  } catch {
    // 没有缓存或缓存坏了，重新取
  }
  if (result && (result.queue !== null || !withQueue)) return result;
  if (!result) {
    const rawBook = await fetchRaw('pankou_detail_new', date, code);
    if (!rawBook) return null;
    result = { version: CACHE_VERSION, code, date, ...parseBook(rawBook), queue: null };
  }
  if (withQueue) {
    const rawQueue = await fetchRaw('orderqueueone', date, code);
    result.queue = rawQueue ? parseQueue(rawQueue) : [];
  }
  // 当天还没收完的不存
  if (date < beijingToday()) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temporary = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, zlib.gzipSync(JSON.stringify(result)));
      fs.renameSync(temporary, file);
    } catch (error) {
      console.warn(`盘口缓存写入失败 ${code} ${date}: ${error.message}`);
    }
  }
  return result;
}

module.exports = { getPankou, configured, parseBook, parseQueue };
