'use strict';

// R2 本地镜像（2026-11-30）：把网站要读的数据从 R2 同步到本机 .r2-mirror/，网站设了 R2_LOCAL_MIRROR=1 后直接读本地，
// 不再每次读都向 R2 发 HEAD（见 r2-storage.js）。只在「一直开着、硬盘够大」的机器上跑（家里的笔记本），别的机器不用。
//
// 只同步、不上传：这里从不写 R2。R2 被任何机器改了（每日更新、网页上的操作、阿里云兜底），下一轮比对 ETag 就拉下来。
//
//   node r2-mirror.js            一直运行：每 R2_MIRROR_INTERVAL_SEC 秒（默认 60）比对一次
//   node r2-mirror.js --once     只同步一次就退出
//   node r2-mirror.js --status   看镜像状态
//   在 .r2-mirror/ 下放一个名为 .sync-now 的空文件：运行中的进程 1 秒内立刻同步一次（每日更新跑完可以用它，不用等下一轮）
//
// 目录：.r2-mirror/<R2 的路径>      数据文件，和 R2 上同名
//       .r2-mirror/.index.json      每个文件的 ETag、大小、修改时间
//       .r2-mirror/.status.json     最近一次成功同步的时间；网站据此判断镜像是否新鲜，超过 R2_MIRROR_STALE_MIN 分钟（默认 10）没成功就改回直接读 R2
//       .r2-mirror/.history/<时间>/  被新版本替换、或 R2 上已删除的旧文件，留 30 天
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { GetObjectCommand, ListObjectsV2Command } = require('@aws-sdk/client-s3');
const { r2Client, R2_BUCKET, MIRROR_DIR, MIRROR_PREFIXES, mirrorFile } = require('./r2-storage');

const INTERVAL_MS = (Number(process.env.R2_MIRROR_INTERVAL_SEC) || 60) * 1000;
const HISTORY_DAYS = 30;
const CONCURRENCY = 4;
const INDEX_FILE = path.join(MIRROR_DIR, '.index.json');
const STATUS_FILE = path.join(MIRROR_DIR, '.status.json');
const TRIGGER_FILE = path.join(MIRROR_DIR, '.sync-now');
const HISTORY_DIR = path.join(MIRROR_DIR, '.history');

const stamp = (date = new Date()) => new Date(date.getTime() + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ');
const log = message => console.log(`[${stamp()}] ${message}`);
const cleanEtag = etag => String(etag || '').replace(/"/g, '');
const md5File = file => crypto.createHash('md5').update(fs.readFileSync(file)).digest('hex');
const megabytes = bytes => `${(bytes / 1048576).toFixed(1)} MB`;
const safeKey = key => !key.split('/').some(part => part === '..' || part === '') && !/[\\:*?"<>|]/.test(key);

function readJsonFile(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJsonFile(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value));
  fs.renameSync(`${file}.tmp`, file);
}

async function listPrefix(prefix) {
  const objects = [];
  let token;
  do {
    const response = await r2Client.send(new ListObjectsV2Command({ Bucket: R2_BUCKET, Prefix: prefix, ContinuationToken: token }));
    for (const item of response.Contents || []) {
      if (item.Key && !item.Key.endsWith('/')) objects.push({ key: item.Key, etag: cleanEtag(item.ETag), size: item.Size, modified: new Date(item.LastModified).toISOString() });
    }
    token = response.IsTruncated ? response.NextContinuationToken : undefined;
  } while (token);
  return objects;
}

// 下载到临时文件；单次上传的对象 ETag 就是内容的 MD5，对不上说明传坏了，重试
async function download(object) {
  const target = mirrorFile(object.key);
  const temp = `${target}.downloading`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await r2Client.send(new GetObjectCommand({ Bucket: R2_BUCKET, Key: object.key }));
      fs.writeFileSync(temp, Buffer.from(await response.Body.transformToByteArray()));
      if (!object.etag.includes('-') && md5File(temp) !== object.etag) throw new Error('下载的内容和 ETag 对不上');
      return temp;
    } catch (error) {
      fs.rmSync(temp, { force: true });
      if (attempt >= 3) throw error;
      await new Promise(resolve => setTimeout(resolve, attempt * 3000));
    }
  }
}

// 旧文件挪进 .history/<时间>/，不直接删
function archive(key, runStamp) {
  const file = mirrorFile(key);
  if (!fs.existsSync(file)) return;
  const target = path.join(HISTORY_DIR, runStamp, ...key.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.renameSync(file, target);
}

function pruneHistory() {
  if (!fs.existsSync(HISTORY_DIR)) return;
  const cutoff = stamp(new Date(Date.now() - HISTORY_DAYS * 86400_000)).replace(/[- :]/g, '');
  for (const name of fs.readdirSync(HISTORY_DIR)) {
    if (name.replace(/-/g, '') < cutoff) fs.rmSync(path.join(HISTORY_DIR, name), { recursive: true, force: true });
  }
}

async function syncOnce() {
  if (!r2Client) throw new Error('R2 未配置（.env 里要有 R2 的地址和密钥）');
  const started = Date.now();
  const index = readJsonFile(INDEX_FILE, {});
  const runStamp = stamp().replace(/[- :]/g, '').replace(/^(\d{8})(\d{6})$/, '$1-$2');
  const changes = { downloaded: [], adopted: [], removed: [], bytes: 0 };
  const jobs = [];

  for (const prefix of MIRROR_PREFIXES) {
    const remote = (await listPrefix(prefix)).filter(object => safeKey(object.key));
    const remoteKeys = new Set(remote.map(object => object.key));
    for (const object of remote) {
      const known = index[object.key];
      const file = mirrorFile(object.key);
      if (known && known.etag === object.etag && fs.existsSync(file)) continue;
      // 本机刚写过这个文件（网站或脚本写 R2 时顺手放进镜像的），内容和 R2 一样就不用再下载
      if (fs.existsSync(file) && !object.etag.includes('-') && md5File(file) === object.etag) {
        index[object.key] = { etag: object.etag, size: object.size, modified: object.modified };
        changes.adopted.push(object.key);
        continue;
      }
      jobs.push(object);
    }
    // R2 上已经没有的文件：挪进历史。一次要删掉这个目录一半以上的文件时不动手（多半是列目录出了问题），只报警
    const gone = Object.keys(index).filter(key => key.startsWith(prefix) && !remoteKeys.has(key));
    const had = Object.keys(index).filter(key => key.startsWith(prefix)).length;
    if (gone.length && gone.length * 2 > had && had > 2) {
      log(`!!! ${prefix} 在 R2 上少了 ${gone.length}/${had} 个文件，可能是列目录不完整，这一轮不删本地的`);
    } else {
      for (const key of gone) {
        archive(key, runStamp);
        delete index[key];
        changes.removed.push(key);
      }
    }
  }

  let cursor = 0;
  const failures = [];
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, async () => {
    while (cursor < jobs.length) {
      const object = jobs[cursor++];
      try {
        const temp = await download(object);
        archive(object.key, runStamp);
        fs.renameSync(temp, mirrorFile(object.key));
        index[object.key] = { etag: object.etag, size: object.size, modified: object.modified };
        changes.downloaded.push(object.key);
        changes.bytes += object.size;
      } catch (error) {
        failures.push(`${object.key}（${error.name || ''} ${String(error.message).slice(0, 60)}）`);
      }
    }
  }));

  writeJsonFile(INDEX_FILE, index);
  if (failures.length) throw new Error(`${failures.length} 个文件没下载成功：${failures.slice(0, 3).join('；')}`);

  const keys = Object.keys(index);
  const previous = readJsonFile(STATUS_FILE, {});
  const changed = changes.downloaded.length + changes.removed.length > 0;
  writeJsonFile(STATUS_FILE, {
    lastOkAt: new Date().toISOString(),
    lastRunMs: Date.now() - started,
    objects: keys.length,
    bytes: keys.reduce((sum, key) => sum + (index[key].size || 0), 0),
    lastChangeAt: changed ? new Date().toISOString() : previous.lastChangeAt || null,
    lastError: null,
  });
  if (changed || changes.adopted.length) {
    const parts = [];
    if (changes.downloaded.length) parts.push(`下载 ${changes.downloaded.length} 个（${megabytes(changes.bytes)}）：${changes.downloaded.slice(0, 5).join('、')}${changes.downloaded.length > 5 ? ' 等' : ''}`);
    if (changes.adopted.length) parts.push(`本机已有 ${changes.adopted.length} 个`);
    if (changes.removed.length) parts.push(`R2 已删除 ${changes.removed.length} 个：${changes.removed.slice(0, 5).join('、')}`);
    log(`${parts.join('；')}，用时 ${((Date.now() - started) / 1000).toFixed(1)} 秒`);
  }
  return changes;
}

function printStatus() {
  const status = readJsonFile(STATUS_FILE, null);
  if (!status) return console.log('还没有同步过（.r2-mirror/.status.json 不存在）');
  const age = status.lastOkAt ? Math.round((Date.now() - Date.parse(status.lastOkAt)) / 1000) : null;
  console.log(`镜像目录：${MIRROR_DIR}`);
  console.log(`文件 ${status.objects} 个，共 ${megabytes(status.bytes || 0)}`);
  console.log(`最近一次成功同步：${status.lastOkAt ? `${stamp(new Date(status.lastOkAt))}（${age} 秒前）` : '无'}`);
  console.log(`最近一次有变化：${status.lastChangeAt ? stamp(new Date(status.lastChangeAt)) : '无'}`);
  if (status.lastError) console.log(`最近的错误：${status.lastError}`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--status')) return printStatus();
  fs.mkdirSync(MIRROR_DIR, { recursive: true });
  if (args.includes('--once')) {
    const changes = await syncOnce();
    log(`同步完成：下载 ${changes.downloaded.length} 个，删除 ${changes.removed.length} 个`);
    return printStatus();
  }
  log(`R2 镜像启动：每 ${INTERVAL_MS / 1000} 秒比对一次，目录 ${MIRROR_DIR}，同步 ${MIRROR_PREFIXES.join(' ')}`);
  let lastPrune = 0;
  let failing = false;
  for (;;) {
    fs.rmSync(TRIGGER_FILE, { force: true });
    try {
      await syncOnce();
      if (failing) log('R2 镜像恢复正常');
      failing = false;
    } catch (error) {
      // 失败时不更新 lastOkAt：超过新鲜期后网站自己改回直接读 R2
      const status = readJsonFile(STATUS_FILE, {});
      writeJsonFile(STATUS_FILE, { ...status, lastError: `${stamp()} ${String(error.message).slice(0, 200)}` });
      if (!failing) log(`!!! 同步失败：${String(error.message).slice(0, 200)}（之后每轮重试，恢复时再报）`);
      failing = true;
    }
    if (Date.now() - lastPrune > 86400_000) {
      pruneHistory();
      lastPrune = Date.now();
    }
    const until = Date.now() + INTERVAL_MS;
    while (Date.now() < until && !fs.existsSync(TRIGGER_FILE)) await new Promise(resolve => setTimeout(resolve, 1000));
  }
}

main().catch(error => {
  console.error(`!!! r2-mirror 出错：${error.message}`);
  process.exit(1);
});
