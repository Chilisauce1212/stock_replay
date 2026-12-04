require('dotenv').config({ quiet: true });

const { S3Client, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, CopyObjectCommand, DeleteObjectsCommand } = require('@aws-sdk/client-s3');
const { NodeHttpHandler } = require('@smithy/node-http-handler');
const { HttpsProxyAgent } = require('https-proxy-agent');

const R2_BUCKET = process.env.R2_BUCKET || 'favorites';
const R2_ENDPOINT = process.env.R2_ENDPOINT || (process.env.R2_ACCOUNT_ID
  ? `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`
  : '');
// FORCE_LOCAL=true（npm run daily-update -- --local 会设置）时当作没配 R2：所有脚本只读写本地文件。
const FORCE_LOCAL = process.env.FORCE_LOCAL === 'true';
// 覆盖 R2 对象前先复制一份到 backups/<时间>/<原路径>，误写时可以找回；daily-update 会删掉 30 天前的备份。
const BACKUP_PREFIX = 'backups/';
// R2 专用代理 R2_PROXY（2026-11-23 加，软路由 .env 设为 OpenClash 的 http://192.168.101.1:7890）：软路由直连 R2 下载 5 MB 要 34–197 秒、
// 上传 72 秒，走代理 7–16 秒、4 秒。只影响 R2，抓新闻、通达信、问财不走它。没设 R2_PROXY 时沿用 HTTPS_PROXY 等通用变量
const R2_PROXY = process.env.R2_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || '';
const makeClient = (proxy, attempts = 4) => new S3Client({
  endpoint: R2_ENDPOINT,
  region: 'auto',
  maxAttempts: attempts, // 超时、断线、5xx 由 SDK 重试，默认共 4 次（走代理时 2 次，失败后先换节点、再直连，见下面）
  // 超时（2026-11-16）：经代理的请求偶尔挂住不返回，news-calendar --upload 卡了半小时。
  // 2026-11-23 发现：只设 requestTimeout 时 SDK 只打一行 WARN、不断开（软路由一次下载挂了 781 秒），
  // 必须加 throwOnRequestTimeout 才会报错、由 SDK 重试（默认共 3 次）。requestTimeout 是连接多久没有数据算卡住，30 秒足够
  requestHandler: new NodeHttpHandler({
    connectionTimeout: 15_000,
    requestTimeout: 30_000,
    throwOnRequestTimeout: true,
    ...(proxy ? { httpsAgent: new HttpsProxyAgent(proxy) } : {}),
  }),
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
});
// 走代理时 SDK 只重试 2 次（约 1 分钟），后面由下面的兜底接手，免得一个卡住的节点耗掉 2 分钟
const r2Client = !FORCE_LOCAL && R2_ENDPOINT && process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY ? makeClient(R2_PROXY, R2_PROXY ? 2 : 4) : null;

// 走代理的兜底（2026-11-23 连不上改直连；2026-11-26 当晚 21:22–21:35 代理节点连上了但不回数据，R2 请求全超时，三步失败）：
//   1. 代理连不上 / 超时 → 用 mihomo 控制接口（R2_PROXY_API，如 http://192.168.101.1:9090，口令 R2_PROXY_API_SECRET）
//      拿 R2 地址给 R2 所在策略组（从当前连接的链路找，找不到用 R2_PROXY_GROUP，默认「♻️ 自动选择 - HK」）的每个节点测速，
//      把组临时固定到最快的另一个节点，再走代理试一次；固定记录在系统临时目录的 stock-replay-r2-proxy-node.json，跑完由 run-coordinator 调 releaseProxyNode 交还自动选择
//   2. 换节点后还不行（或没配控制接口）→ 本进程之后都直连
//   R2 自己报的错（有 HTTP 状态码）照常抛出
const PROXY_API = process.env.R2_PROXY_API || '';
const PROXY_GROUP = process.env.R2_PROXY_GROUP || '♻️ 自动选择 - HK';
// 放系统临时目录（容器里各进程共用），不放 reports/，免得被共享状态同步到别的机器
const NODE_MARK = require('path').join(require('os').tmpdir(), 'stock-replay-r2-proxy-node.json');
const SWITCH_GAP_MS = 3 * 60e3;
let lastSwitchAt = 0;

async function proxyApi(method, apiPath, body, timeout = 8000) {
  const response = await fetch(`${PROXY_API}${apiPath}`, {
    method,
    headers: { Authorization: `Bearer ${process.env.R2_PROXY_API_SECRET || ''}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`控制接口 ${method} ${apiPath} HTTP ${response.status} ${text.slice(0, 80)}`);
  return text ? JSON.parse(text) : null;
}

// R2 流量用的是哪个策略组：看当前到 R2 的连接链路（[节点, 组, 上级组…]），取第一个有多个节点可选的组
async function r2Group() {
  const host = new URL(R2_ENDPOINT).hostname.split('.').slice(-4).join('.');
  const { connections = [] } = await proxyApi('GET', '/connections');
  const chains = connections.find(item => (item.metadata?.host || '').endsWith(host))?.chains || [];
  for (const name of chains) {
    const group = await proxyApi('GET', `/proxies/${encodeURIComponent(name)}`).catch(() => null);
    if (['URLTest', 'Fallback', 'Selector', 'LoadBalance'].includes(group?.type) && (group.all || []).length > 1) return group;
  }
  return proxyApi('GET', `/proxies/${encodeURIComponent(PROXY_GROUP)}`);
}

// 换节点：成功返回 true。3 分钟内（本进程或别的进程）刚换过就不再换，直接返回 true 让调用方再试一次
async function switchProxyNode() {
  if (!PROXY_API) return false;
  const mark = (() => { try { return JSON.parse(require('fs').readFileSync(NODE_MARK, 'utf8')); } catch { return null; } })();
  if (Date.now() - Math.max(lastSwitchAt, Date.parse(mark?.at || 0) || 0) < SWITCH_GAP_MS) return lastSwitchAt > 0 || Boolean(mark);
  lastSwitchAt = Date.now();
  try {
    const group = await r2Group();
    const current = group.now;
    const tests = await Promise.all((group.all || []).map(async name => {
      const result = await proxyApi('GET', `/proxies/${encodeURIComponent(name)}/delay?timeout=6000&url=${encodeURIComponent(R2_ENDPOINT)}`, null, 9000).catch(() => null);
      return { name, delay: result?.delay || 0 };
    }));
    const best = tests.filter(item => item.delay > 0 && item.name !== current).sort((left, right) => left.delay - right.delay)[0];
    if (!best) {
      console.error(`!!! R2 代理：「${group.name}」里除 ${current} 外没有能连上 R2 的节点`);
      return false;
    }
    await proxyApi('PUT', `/proxies/${encodeURIComponent(group.name)}`, { name: best.name });
    require('fs').mkdirSync(require('path').dirname(NODE_MARK), { recursive: true });
    require('fs').writeFileSync(NODE_MARK, JSON.stringify({ group: group.name, node: best.name, from: current, at: new Date().toISOString(), fixedBefore: group.fixed || '' }));
    console.error(`!!! R2 代理节点 ${current} 卡住，「${group.name}」临时固定到 ${best.name}（R2 测速 ${best.delay} ms），跑完交还自动选择`);
    return true;
  } catch (error) {
    console.error(`!!! R2 代理换节点失败：${error.message}`);
    return false;
  }
}

// 交还自动选择（run-coordinator 跑完调用；没换过节点什么都不做）。原来就是手动固定的组不动
async function releaseProxyNode() {
  if (!PROXY_API) return;
  let mark;
  try { mark = JSON.parse(require('fs').readFileSync(NODE_MARK, 'utf8')); } catch { return; }
  try {
    if (!mark.fixedBefore) await proxyApi('DELETE', `/proxies/${encodeURIComponent(mark.group)}`);
    require('fs').unlinkSync(NODE_MARK);
    console.log(`R2 代理：「${mark.group}」已交还自动选择（之前临时固定在 ${mark.node}）`);
  } catch (error) {
    console.error(`!!! R2 代理：交还「${mark.group}」的自动选择失败：${error.message}，到 OpenClash 面板里手动取消固定`);
  }
}

if (r2Client && R2_PROXY) {
  const viaProxy = r2Client.send.bind(r2Client);
  let direct = null;
  const proxyDown = error => /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ECONNRESET|ETIMEDOUT|socket hang up|Proxy|407|requestTimeout|TimeoutError|did not establish/i.test(`${error.code || ''} ${error.name || ''} ${error.message || ''}`) && !error.$metadata?.httpStatusCode;
  const brief = error => (error.code || error.message || '').slice(0, 60);
  r2Client.send = async (command, ...rest) => {
    if (direct) return direct.send(command, ...rest);
    try {
      return await viaProxy(command, ...rest);
    } catch (error) {
      if (!proxyDown(error)) throw error;
      console.error(`!!! R2 代理 ${R2_PROXY} 连不上或没响应（${brief(error)}）`);
      if (await switchProxyNode()) {
        try {
          return await viaProxy(command, ...rest);
        } catch (retryError) {
          if (!proxyDown(retryError)) throw retryError;
          console.error(`!!! R2 换节点后还是不行（${brief(retryError)}）`);
        }
      }
      console.error('!!! R2 改为直连（本进程之后都直连）');
      direct = makeClient('');
      return direct.send(command, ...rest);
    }
  };
}

function assertConfigured() {
  if (!r2Client) throw new Error('R2 未配置，请设置 R2_ENDPOINT、R2_ACCESS_KEY_ID、R2_SECRET_ACCESS_KEY 和 R2_BUCKET');
}

// 读写的本地缓存（2026-11-23 加）：软路由到 R2 下载约 1 MB/s，一次每日更新里同一个回测文件（约 5 MB）要下载七八次。
// 读之前先 HEAD 取 ETag（0.4 秒），和 .r2-cache/ 里存的一样就直接用本地这份；自己写进去的内容也存一份。
// 缓存放在项目根目录 .r2-cache/（不在 reports/ 里，主备同步不会传它；git 也忽略）。删掉整个目录也没关系，只是下次重新下载
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const CACHE_DIR = path.join(__dirname, '.r2-cache');
const cacheFile = key => path.join(CACHE_DIR, encodeURIComponent(key));
const cleanEtag = etag => String(etag || '').replace(/"/g, '');
const md5Of = text => crypto.createHash('md5').update(text).digest('hex');
const bodyOf = value => `${JSON.stringify(value, null, 2)}\n`;

function readCache(key, etag) {
  try {
    const meta = JSON.parse(fs.readFileSync(`${cacheFile(key)}.meta`, 'utf8'));
    if (!etag || meta.etag !== etag) return null;
    return fs.readFileSync(cacheFile(key), 'utf8');
  } catch {
    return null;
  }
}

function writeCache(key, etag, text) {
  if (!etag) return;
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(`${cacheFile(key)}.tmp`, text, 'utf8');
    fs.renameSync(`${cacheFile(key)}.tmp`, cacheFile(key));
    fs.writeFileSync(`${cacheFile(key)}.meta`, JSON.stringify({ etag, savedAt: new Date().toISOString() }));
  } catch {
    // 缓存写不进去不影响读写本身
  }
}

// 本地镜像（2026-11-30 加，家里的笔记本用）：r2-mirror.js 一直在后台把下面这些目录从 R2 同步到 .r2-mirror/。
// 设了 R2_LOCAL_MIRROR=1 的进程读这些目录时直接读本地文件，连 HEAD 都不发；列目录也用本地的索引。
// 镜像超过 R2_MIRROR_STALE_MIN 分钟（默认 10）没有成功同步过（r2-mirror 没在跑、R2 连不上）就当它不存在，照原来的办法读 R2。
// 写入不变：照常直接写 R2，写成功后顺手把内容放进镜像，这样刚写完马上读也是新的。没设这个变量的机器完全不受影响
const MIRROR_ON = /^(1|true)$/i.test(process.env.R2_LOCAL_MIRROR || '') && !FORCE_LOCAL;
const MIRROR_DIR = process.env.R2_MIRROR_DIR || path.join(__dirname, '.r2-mirror');
const MIRROR_PREFIXES = ['daily-review/', 'test-cases/', 'news-calendar/', 'limit-up-cycle/', 'convertible-bonds/'];
const MIRROR_STALE_MS = (Number(process.env.R2_MIRROR_STALE_MIN) || 10) * 60e3;
const mirrored = key => MIRROR_PREFIXES.some(prefix => key.startsWith(prefix));
const mirrorFile = key => path.join(MIRROR_DIR, ...key.split('/'));
let mirrorState = { checkedAt: 0, fresh: false, index: {}, indexMtime: 0 };

// 镜像现在能不能用；能用时返回索引（R2 路径 → { etag, size, modified }）。状态和索引最多 2 秒读一次盘
function mirrorIndex() {
  if (!MIRROR_ON) return null;
  if (Date.now() - mirrorState.checkedAt > 2000) {
    mirrorState.checkedAt = Date.now();
    try {
      const status = JSON.parse(fs.readFileSync(path.join(MIRROR_DIR, '.status.json'), 'utf8'));
      mirrorState.fresh = Date.now() - Date.parse(status.lastOkAt || 0) < MIRROR_STALE_MS;
      const indexFile = path.join(MIRROR_DIR, '.index.json');
      const mtime = fs.statSync(indexFile).mtimeMs;
      if (mtime !== mirrorState.indexMtime) {
        mirrorState.index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
        mirrorState.indexMtime = mtime;
      }
    } catch {
      mirrorState.fresh = false;
    }
  }
  return mirrorState.fresh ? mirrorState.index : null;
}

function mirrorRead(key) {
  if (!mirrored(key)) return null;
  const index = mirrorIndex();
  if (!index || !index[key]) return null;
  try {
    return fs.readFileSync(mirrorFile(key), 'utf8');
  } catch {
    return null;
  }
}

// 写 R2 成功后把同样的内容放进镜像。索引由 r2-mirror 维护：它下一轮发现文件内容和 R2 的 ETag 一致，只更新索引、不重新下载
function mirrorPut(key, body) {
  if (!MIRROR_ON || !mirrored(key)) return;
  try {
    const file = mirrorFile(key);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.writing`, body, 'utf8');
    fs.renameSync(`${file}.writing`, file);
  } catch {
    // 镜像写不进去不影响写 R2 本身，r2-mirror 下一轮会补上
  }
}

const isMissing = error => error.name === 'NoSuchKey' || error.name === 'NotFound' || error.$metadata?.httpStatusCode === 404;

// 对象的 ETag 和自定义元数据；不存在返回 null
async function headObject(key) {
  try {
    const head = await r2Client.send(new HeadObjectCommand({ Bucket: R2_BUCKET, Key: key }));
    return { etag: cleanEtag(head.ETag), metadata: head.Metadata || {} };
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function readObjectText(key) {
  const local = mirrorRead(key);
  if (local !== null) return local;
  assertConfigured();
  const head = await headObject(key);
  if (!head) throw Object.assign(new Error(`R2 没有 ${key}`), { name: 'NoSuchKey' });
  const cached = readCache(key, head.etag);
  if (cached !== null) return cached;
  // SDK 的重试只管到拿到响应头；正文读到一半卡住（超时断开）不会重试，这里自己再重试，共 3 次
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await r2Client.send(new GetObjectCommand({ Bucket: R2_BUCKET, Key: key }));
      const text = Buffer.from(await response.Body.transformToByteArray()).toString('utf8');
      writeCache(key, cleanEtag(response.ETag), text);
      return text;
    } catch (error) {
      if (isMissing(error) || attempt >= 3) throw error;
      console.error(`R2 读 ${key} 失败（${error.name || error.code}: ${String(error.message).slice(0, 60)}），${attempt * 3} 秒后重试`);
      await new Promise(resolve => setTimeout(resolve, attempt * 3000));
    }
  }
}

async function readJson(key) {
  return JSON.parse(await readObjectText(key));
}

function backupStamp(date = new Date()) {
  return new Date(date.getTime() + 8 * 3600_000).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
}

// 写 JSON 到 R2。原对象存在时先备份；原对象和新值都是数组、且新数组更短时拒绝写入（防止拿不完整的本地文件覆盖），
// 确实要删记录时传 allowShrink（如每天整体替换的今日候选）。
// 2026-11-23 起：内容和 R2 上完全一样就不写（不备份、不上传）；数组条数写进对象元数据 count，检查「变短」只要 HEAD，
// 没有 count 的旧对象才下载下来数（经缓存）。返回 true 表示写了
async function writeJson(key, value, { allowShrink = false } = {}) {
  assertConfigured();
  if (key.startsWith(BACKUP_PREFIX)) throw new Error(`不能直接写备份目录: ${key}`);
  const body = bodyOf(value);
  const head = await headObject(key);
  if (head && head.etag === md5Of(body)) {
    writeCache(key, head.etag, body);
    mirrorPut(key, body);
    return false;
  }
  if (head) {
    if (!allowShrink && Array.isArray(value)) {
      const counted = head.metadata.count !== undefined ? Number(head.metadata.count) : NaN;
      const length = Number.isFinite(counted) ? counted : await readJson(key).then(existing => (Array.isArray(existing) ? existing.length : -1));
      if (value.length < length) {
        throw new Error(`R2 ${key} 现有 ${length} 条，新内容只有 ${value.length} 条，已拒绝写入（确认要删记录时用 allowShrink）`);
      }
    }
    await r2Client.send(new CopyObjectCommand({
      Bucket: R2_BUCKET,
      CopySource: `${R2_BUCKET}/${encodeURIComponent(key).replace(/%2F/g, '/')}`,
      Key: `${BACKUP_PREFIX}${backupStamp()}/${key}`,
    }));
  }
  const response = await r2Client.send(new PutObjectCommand({
    Bucket: R2_BUCKET,
    Key: key,
    Body: body,
    ContentType: 'application/json; charset=utf-8',
    ...(Array.isArray(value) && { Metadata: { count: String(value.length) } }),
  }));
  writeCache(key, cleanEtag(response.ETag), body);
  mirrorPut(key, body);
  return true;
}

// R2 上的对象和 writeJson(key, value) 要写的内容是否完全一样：只发 HEAD 取 ETag（单次上传的 ETag 是内容的 MD5），不下载正文。
// 2026-11-23 加：news-calendar --upload 以前把 35 个月（82 MB）全部下载下来比较，软路由上要 27 分钟
async function sameAsRemote(key, value) {
  assertConfigured();
  const head = await headObject(key);
  return Boolean(head && head.etag === md5Of(bodyOf(value)));
}

async function listObjects(prefix) {
  assertConfigured();
  const objects = [];
  let continuationToken;
  do {
    const response = await r2Client.send(new ListObjectsV2Command({ Bucket: R2_BUCKET, Prefix: prefix, ContinuationToken: continuationToken }));
    objects.push(...(response.Contents || []));
    continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
  } while (continuationToken);
  return objects;
}

// 删除 days 天前的备份，返回删除个数
async function pruneBackups(days = 30) {
  const cutoff = backupStamp(new Date(Date.now() - days * 86400_000));
  const stale = (await listObjects(BACKUP_PREFIX))
    .map(item => item.Key)
    .filter(key => key && key.slice(BACKUP_PREFIX.length, BACKUP_PREFIX.length + cutoff.length) < cutoff);
  for (let index = 0; index < stale.length; index += 1000) {
    await r2Client.send(new DeleteObjectsCommand({
      Bucket: R2_BUCKET,
      Delete: { Objects: stale.slice(index, index + 1000).map(Key => ({ Key })), Quiet: true },
    }));
  }
  return stale.length;
}

async function listJsonKeys(prefix) {
  const index = MIRROR_PREFIXES.some(item => prefix.startsWith(item)) ? mirrorIndex() : null;
  if (index) return Object.keys(index).filter(key => key.startsWith(prefix) && key.toLowerCase().endsWith('.json')).sort();
  assertConfigured();
  const keys = [];
  let continuationToken;
  do {
    const response = await r2Client.send(new ListObjectsV2Command({
      Bucket: R2_BUCKET,
      Prefix: prefix,
      ContinuationToken: continuationToken,
    }));
    for (const item of response.Contents || []) {
      if (item.Key && item.Key.toLowerCase().endsWith('.json')) keys.push(item.Key);
    }
    continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
  } while (continuationToken);
  return keys;
}

module.exports = {
  releaseProxyNode, sameAsRemote, MIRROR_DIR, MIRROR_PREFIXES, mirrorFile,
  R2_BUCKET, FORCE_LOCAL, BACKUP_PREFIX, r2Client, isMissing, readJson, writeJson, listJsonKeys, pruneBackups };
