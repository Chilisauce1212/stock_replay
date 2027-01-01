# npm 命令说明

项目中的 npm 命令定义在 [package.json](package.json) 的 `scripts` 字段中。

> 使用本项目命令前，请先将 VS Code 集成终端和 Copilot 终端的默认 Shell 都切换为 Git Bash。下面的命令均按 Git Bash 环境编写。
> Windows PowerShell 当前可能禁止执行 `npm.ps1`。如果直接执行 `npm` 报脚本策略错误，请调整 PowerShell 执行策略后再使用 `npm`。

## 1. 安装依赖

```text
npm install
```

根据 [package.json](package.json) 和 `package-lock.json` 安装项目依赖，包括 Express、Axios、AWS SDK、Playwright、dotenv 和 XLSX。

首次使用 Playwright 浏览器自动化功能时，还需要安装浏览器：

```text
npx playwright install chromium
```

如果网络需要使用本机 7890 端口代理，可以在 Git Bash 中执行：

```text
export HTTP_PROXY=http://127.0.0.1:7890
export HTTPS_PROXY=http://127.0.0.1:7890
export ALL_PROXY=http://127.0.0.1:7890
npx playwright install chromium
```

如果使用 PowerShell，可以执行：

```text
$env:HTTP_PROXY='http://127.0.0.1:7890'
$env:HTTPS_PROXY='http://127.0.0.1:7890'
$env:ALL_PROXY='http://127.0.0.1:7890'
npm exec -- playwright install chromium
```

## 2. 启动网站服务

```text
npm start
```

对应命令为：

```text
node server.js
```

启动 Express 服务，默认地址为：

```text
http://localhost:3000
```

如果 Render 或其他平台提供了 `PORT` 环境变量，服务器会自动使用该端口。

`npm start` 默认从 R2 读取 `daily-review/` 和 `test-cases/` 数据，适合 Render 部署。需要使用项目本地 JSON 时，在 `.env` 中显式设置：

```dotenv
USE_LOCAL_JSON=true
```

修改后需要重启服务才能生效。也可以只在本次启动时临时开启：

```text
# Git Bash
USE_LOCAL_JSON=true npm start

# PowerShell（npm.ps1 被执行策略拦截时改用 npm.cmd）
$env:USE_LOCAL_JSON='true'; npm.cmd start

# cmd
set USE_LOCAL_JSON=true && npm start
```

本地模式下，`test-cases/`、`daily-review/` 的文件列表和内容都从项目目录读取，盈亏缓存也从本地 `daily-review/` 读取。收藏夹仍按 `.env` 中的 R2 配置读写；要让收藏夹也只使用本地 `favorites.json`，需要移除或清空 `R2_*` 配置后再启动。

`npm run start` 与 `npm start` 等价。R2 环境变量配置见 [R2_SETUP.md](R2_SETUP.md)。本地 JSON 模式只在 `USE_LOCAL_JSON=true` 时启用。

## 0. 每日全自动更新（推荐）

```text
npm run daily-update                # 默认读写 R2，本地 daily-review/ 同步一份
npm run daily-update -- --local     # 强制只用本地文件，不读写 R2
npm run daily-update -- --yes       # 新闻判断要调用大模型超过 100 只时不询问
```

从交易日 T(X) 15:00 到 T(X+1) 15:00 之前运行（含周末、节假日），都更新到 T(X)。依次做：

1. 今日候选（第 7 节，含**自由流通市值**，见第 22 节）；
2. T(X) 所在年份的一进二回测（第 3 节，含后续全部步骤）；1 月份同时处理上一年的文件，12 月末的票要到 1 月才算得出盈亏；
3. 连板情绪周期（第 23 节）；
4. 新闻事件归题材（第 26 节，T(X) 当天的首板调用一次，关思考，约几分钱；缺的新闻先补）；
5. 新闻日历（第 24 节）；
6. 删除 R2 上 30 天前的覆盖备份（`backups/`）。

涨停原因佐证（第 25 节）2026-11-06 起不再每天跑：题材改为只按新闻归，不参考涨停原因。

**新闻窗口和涨停原因（2026-11-06 起）**：2026 年起的首板，新闻判断和归题材都用首板日及前四个交易日（共 5 个交易日，含其间的周末、节假日）的新闻，**不给模型涨停原因**；「【异动解读】××涨停：A+B+C」「××涨停分析」这类等于涨停原因的标题也不给模型（页面照常显示，不算重要新闻）。新闻判断用 [prompts/news-classification-v2.md](prompts/news-classification-v2.md)。更早的首板保持 3 个交易日和旧 prompt，旧结果仍然有效。2026 全年已按新口径重判（关思考、不抓原文，4,039 只约 23 元），之后每天新增的按每日流程开思考判断。

**跑完要检查**：汇总全 ✓ 也要往上翻 `!!!` 和「后续步骤有 N 项失败」——自由流通市值失败只记在今日候选 / 回测这一步的日志里。没补全就跑 `npm run free-float -- --today --upload`（今日候选）和 `npm run free-float -- --upload`（回测新追加的），直到「还剩 0 条没查」。

不用先 `npm start`：新闻判断需要网站服务时，没开会自动临时启动一个，跑完关掉。某一步失败不影响后面的步骤，最后列出哪些失败；修好后重跑同一命令，已完成的会跳过。

**R2 写入保护**（所有脚本通过 `r2-storage.js` 写 R2 时都生效）：

- 覆盖前先把原对象复制到 `backups/<北京时间>/<原路径>`，误写时可以从备份找回；`npm run download:r2` 不下载备份；
- 原对象和新内容都是数组、新数组更短时拒绝写入，防止拿不完整的本地文件覆盖 R2。今日候选每天整体替换，不受这条限制；`npm run upload -- --force` 确认要删记录时才用。

## 3. 运行回测数据生成脚本

```text
npm run turnover -- YYYYMMDD YYYYMMDD [--only-cases] [--yes]
```

示例：

```text
npm run turnover -- 20250104 20251231
```

对应命令为：

```text
node turnover_json.js 20250104 20251231
```

功能：

- 起止日期是二板日（买入日）范围，生成 `一进二回测_<起始>_<结束>.json`：首板日收盘涨停、前一日未涨停、主板、非 ST，二板日 10:30 前（含 10:30 那一分钟）在涨停价有成交、且不是一字板；
- 判断交给 `yijiner-cases.js`（见第 20 节），用全市场涨停名单和通达信逐笔成交，不再用问财。原来的问句「T 日 10 点 30 前达到过 T 日涨停价」被问财解析成「10:30 那一分钟的最高价」，早盘触板后又开板的票会被漏掉（2026-10 发现，三年样本已按新规则重建）；
- 已有同名数据时从最后一个首板日之后继续；
- 配置 R2 时先读 R2 `test-cases/` 的已有记录，追加后写回 R2；未配置 R2 时只用本地 `test-cases/`；
- 追加完成后（或数据已覆盖日期范围、无需追加时），把新记录合并进 `daily-review/` 下的同名文件，供每日复盘页面读取：原有记录和 `pnl` 字段不动，只追加没有的记录。配了 R2 时更新 R2 的 `daily-review/`，本地 `daily-review/` 已有该文件时一并更新；没配 R2 时只写本地。
- 同时补齐每日复盘页面「连板股票」用的 `daily-review/连板股票.json`：对这些回测日运行 `chain-stocks.js`，全市场涨停名单覆盖的日期直接从名单生成（当天收盘封死涨停、连板数 ≥ 2、主板、非 ST；和问财「涨停」同口径，收盘在涨停价但没封死的不算），名单没有的更早日期才用问财；生成后更新 R2。也可以单独运行 `npm run chain-stocks -- 2026-10-29`（不带参数则处理 daily-review 里全部回测日，已有日期跳过，加 `--overwrite` 并指定日期才重新生成，不指定日期会报错，避免覆盖问财历史）。

- 接着自动跑后续步骤（[review-pipeline.js](review-pipeline.js)），某一步失败只记下来、继续后面的：
  1. 小于 30 元版本（第 4 节，只处理这一年）；
  2. 预计算盈亏（`pnl.js`）：配了 R2 时先以 R2 为准更新本地文件，算完把 `pnl` 字段合并上传；二板日的次日还没到的票会显示「没有后续交易日」，下次再算；
  3. 新闻判断：没判断过的记录，加最近 3 个首板日的（新闻、涨停原因变了会重新调用，没变走缓存不花钱）→ 涨停原因（涨停池，`first-board-reason.js --max-queries 0`）→ 新闻和 K 线（`news-theme-table.js`，写 `reports/每日更新新闻.*`）→ 大模型（`news-llm.js`，超过 100 只先询问）；
  4. 写入每日复盘（第 21 节 `review-judge.js`，配了 R2 时 `--upload`）。
  5. 自由流通市值（第 22 节 `free-float.js`，问财，每次最多问 20 次，配了 R2 时 `--upload`）。
- `--only-cases` 只追加回测和同步，不跑后续步骤；`--yes` 大模型超过 100 只时不询问。

参数必须是 `YYYYMMDD` 格式。

## 4. 根据历史股价生成低价回测版本

```text
npm run filter-under30
```

该命令读取 `test-cases/` 中的三个原始一进二回测文件，通过历史 K 线查询获取每条记录目标日的收盘价，筛选收盘价小于 30 元的股票，生成：

```text
test-cases/一进二回测_小于30元_20240104_20241231.json
test-cases/一进二回测_小于30元_20250104_20251231.json
test-cases/一进二回测_小于30元_20260106_20261231.json
```

不带参数处理 `test-cases/` 下全部年份；`npm run filter-under30 -- 2026` 只处理匹配的文件。首板日收盘价缓存在 `reports/under30-close.json`，查过的不再请求，每天只查新增的记录（查不到收盘价的，如已退市，和原来一样保留）。配置 R2 后，生成的文件会同时写入 R2 的 `test-cases/` 目录。

## 5. 生成四连板及以上数据

```text
npm run extract-price-cases
```

该命令会读取三个原始一进二回测文件，查询目标日及后续交易日的历史行情，生成：

```text
daily-review/四连板及以上.json
```

同时在 `test-cases/` 下重新生成大于 30 元、小于 3 元、三连板及以上和五连板及以上文件；四连板及以上会保留已算好的盈亏、新闻判断和自由流通市值。行情查询失败或找不到目标日期的记录不会进入连板筛选结果。

2026-11-25 起每日更新会自动更新四连板及以上：`node extract-price-cases.js --recent-days 40` 只重查首板日在最近 40 天内的样本（更早的连板数不会再变，原样保留），只写 `daily-review/四连板及以上.json`，不动 `test-cases/` 下的其他文件；接着 `pnl.js 四连板及以上`、`review-judge.js 四连板及以上`、`free-float.js --upload` 补缺，最后上传 R2。一次移出超过 10 条会当成行情接口异常，不上传。上面不带参数的全量命令照旧可用。

## 6. 筛选闷杀股票

```text
npm run filter -- 输入R2 JSON路径 [输入R2 JSON路径 ...]
```

例如，可以同时输入多个回测文件：

```text
npm run filter -- test-cases/一进二回测_小于30元_20240104_20241231.json test-cases/一进二回测_小于30元_20250104_20251231.json test-cases/一进二回测_小于30元_20260106_20261231.json
```

命令会读取所有输入 R2 JSON，合并并去重后，直接查询外部历史行情，筛选出回测日的后一个交易日最高价达到涨停价 `t`、再后一个交易日最高价低于涨停价 `t` 的股票，固定写入 `test-cases/闷杀.json`，不需要启动本地网站服务。

## 7. 生成今日候选数据

> 2026-12-04 由「今日首板」改名为「今日候选」（文件 `daily-review/今日候选.json`），并加入一字板二板，给二进三用。每条记录有 `boardCount`：1＝首板（当天封死、前一交易日没封）；2＝一字板二板（当天和前一交易日都封死、再前一交易日没封，且当天全部成交都在涨停价，逐笔来自通达信），另带 `firstBoardDate`。都要主板、非 ST。一字板判断失败时这次只写首板，日志报 `!!!`、退出码 1。复盘页在二板的名称后面标「二板一字，二进三」。文件里一字板二板排在前面，后面是首板。

```text
npm run turnover -- --today
```

对应命令为：

```text
node turnover_json.js --today
```

功能：

- 目标日是最近一个已收盘的交易日 T(X)：从 T(X) 15:00 到 T(X+1) 15:00 之前运行（含周末、节假日）都生成 T(X)；北京时间 15:00 前从昨天往前找，涨停池接口非交易日返回空，第一个有数据的日期就是 T(X)；
- 条件：T(X) 收盘封死涨停、前一交易日没有封死涨停、主板、非 ST，从全市场涨停名单（同花顺涨停池，和问财「涨停」同口径）生成，不再开问财浏览器；
- 每次整体覆盖 `daily-review/今日候选.json`，配置 R2 后同时写 R2 的 `daily-review/今日候选.json`；
- 同时把 T(X) 的连板股票补进 `daily-review/连板股票.json` 并更新 R2，每日复盘页面在这一天也能看「连板股票」；
- 接着补自由流通市值，再对今日候选跑新闻判断（新闻、涨停原因 → 大模型 → 写入 `judge`，配置 R2 时上传）。大模型超过 100 只时先询问，`--yes` 不询问。

## 8. 为 JSON 添加同花顺新闻

```text
npm run add-news -- test-cases/输入文件.json
```

命令会遍历输入 JSON 的每条股票记录，按记录的 `date` 查询“前 4 个交易日 + 回测日”共 5 个交易日的数据，并分页获取同花顺新闻和股票公告，将两者按发布时间合并写入该记录的 `news` 数组。命令只修改本地 JSON 文件，不写入 R2；原有 `code`、`date` 等字段保持不变。

新闻时间线会递归检查 `combination` 的所有层级；标题只采集字符串，时间戳支持数字或数字字符串。

脚本对外部接口使用全局频率限制，相邻请求至少间隔 10ms。

如果接口返回 `403`，可以在浏览器开发者工具的 Network 面板中复制同花顺请求的完整 Cookie，填入项目根目录 `.env`：

```dotenv
THS_COOKIE=粘贴完整Cookie字符串，不要加引号
```

脚本会把它用于新闻、公告和交易日历请求。Cookie 属于临时登录凭证，不要提交到 Git 或发送给他人。

如果需要重新查询并覆盖已有 `news` 数组，使用：

```text
npm run add-news -- --overwrite test-cases/输入文件.json
```

页面加载带有 `news` 的回测文件后，点击图表上方 legend 右侧的“新闻”按钮，可以打开半透明新闻面板，通过手机上下滑动或电脑滚轮/右侧滚动条查看新闻和公告；再次点击按钮关闭。

`daily-review` 页面通过 `/api/news?code=股票代码&date=回测日期` 查询实时新闻。除历史分页接口外，服务端还会请求同花顺 `https://m.10jqka.com.cn/app/timeline/v2/list/{market}/{code}/first`，筛选回测日的 `recommendType: 2` 临时置顶新闻并放在列表最前。这些新闻返回时带有 `isPinned: true`，页面会额外显示“置顶”标记；`first` 接口失败时仍会返回历史新闻。

## 9. 从 R2 恢复所有文件

## 9. 保持 Render 服务活跃

```text
npm run keep-render
```

默认每 10 分钟访问一次 `https://stock-replay.onrender.com`。命令会立即访问一次，之后按间隔继续访问；按 `Ctrl+C` 停止。

可以通过环境变量修改地址和间隔：

```text
RENDER_URL=https://stock-replay.onrender.com
RENDER_KEEPALIVE_INTERVAL_MS=600000
```

该命令用于减少 Render 因无访问而休眠的情况，不能绕过 Render 平台本身的休眠或配额策略。

## 10. 从 R2 恢复所有文件

```text
npm run download:r2
```

对应命令为：

```text
node download-r2.js
```

功能：

- 列出 R2 Bucket 中的所有对象；
- 下载全部对象到项目根目录；
- 自动根据对象路径创建文件夹；
- 例如 R2 中的 `daily-review/今日候选.json` 会恢复到本地的 `daily-review/今日候选.json`；
- `favorites.json` 也会恢复到项目根目录。

本地恢复的 `daily-review/`、`test-cases/` 和 `favorites.json` 已加入 [.gitignore](.gitignore)，不会被 Git 提交。

## 10. 将本地数据上传到 R2

```text
npm run upload
npm run upload -- --force   # 允许记录变少（默认拒绝，防止拿旧的本地文件覆盖 R2）
```

上传本地 `test-cases/`、`daily-review/` 下全部 JSON 和 `favorites.json`，逐个覆盖 R2 同名对象（覆盖前自动备份到 `backups/`）。日常更新用 `npm run daily-update`，它只改有变化的字段，不需要这个命令。

## 11. 查询同花顺股票新闻

接口地址：

```text
https://news.10jqka.com.cn/timeline_web/web/v1/news/list
```

第一页请求使用当前时间的毫秒时间戳加 6 位小数作为 `offset`：

```text
https://news.10jqka.com.cn/timeline_web/web/v1/news/list?marketId=33&code=003032&offset=当前毫秒时间戳.六位数字&size=100
```

例如：

```text
https://news.10jqka.com.cn/timeline_web/web/v1/news/list?marketId=33&code=003032&offset=1789700000000.245617&size=100
```

参数说明：

| 参数 | 示例 | 说明 |
| --- | --- | --- |
| `marketId` | `33` | A 股深圳市场使用 `33` 上海使用 `17` |
| `code` | `003032` | 股票代码 |
| `offset` | `1789700000000.214685` | 第一页使用毫秒时间戳加 6 位小数 |
| `size` | `100` | 每页数量，建议使用 `100` |

接口返回的 `data.offset` 是下一页游标，必须原样传递，不要乘以 `1000` 或自行转换：

```text
https://news.10jqka.com.cn/timeline_web/web/v1/news/list?marketId=33&code=003032&offset=1785629606.605479&size=100
```

返回结果按 `publishTime` 倒序排列，`publishTime` 是毫秒时间戳。查询指定日期范围时，持续使用下一页游标，直到最旧新闻早于起始日期，再按时间过滤。例如查询 `003032` 在 2026-09-01 至今的新闻：

```js
const https = require('https');

function fetchNews(code, startDate) {
	const startTime = new Date(`${startDate}T00:00:00+08:00`).getTime();
	const news = [];
	let offset = `${Date.now()}.${String(Math.floor(Math.random() * 1000000)).padStart(6, '0')}`;

	function requestPage() {
		const url = new URL(
			'https://news.10jqka.com.cn/timeline_web/web/v1/news/list'
		);

		url.searchParams.set('marketId', '33');
		url.searchParams.set('code', code);
		url.searchParams.set('offset', String(offset));
		url.searchParams.set('size', '100');

		https.get(url, response => {
			let body = '';

			response.on('data', chunk => {
				body += chunk;
			});

			response.on('end', () => {
				const result = JSON.parse(body);
				const list = result.data.newsList || [];

				news.push(...list.filter(item => item.publishTime >= startTime));

				const oldestTime = list.at(-1)?.publishTime || 0;

				if (
					result.data.hasMore &&
					oldestTime >= startTime &&
					result.data.offset
				) {
					offset = result.data.offset;
					requestPage();
					return;
				}

				console.log(JSON.stringify(news, null, 2));
			});
		});
	}

	requestPage();
}

fetchNews('003032', '2026-09-01');
```

该命令会上传本地 `test-cases/`、`daily-review/` 下的全部 JSON 文件，以及根目录的 `favorites.json`（如果存在），并覆盖 R2 中的同名对象。

## 10. 恢复 R2 目录布局

如果此前误将回测文件迁移到了 R2 的 `daily-review/` 目录，执行：

```text
npm run restore:r2-layout
```

该命令只保留 `daily-review/今日候选.json`，并将其他每日复盘对象恢复到 `test-cases/`。确认复制成功后会删除 `daily-review/` 中对应的回测对象。只需执行一次。

## 11. 测试命令

```text
npm test
```

当前对应的命令是：

```text
 echo "Error: no test specified" && exit 1
```

项目目前没有配置自动化测试，因此该命令会主动返回失败状态。它只是 npm 的默认占位命令，暂时不用于验证业务功能。

## 12. npm 安全审计

```text
npm audit
```

检查项目依赖是否存在已知安全漏洞。该命令只进行检查，不会修改依赖。

尝试自动修复兼容范围内的问题：

```text
npm audit fix
```

执行后应检查 [package.json](package.json) 和 [package-lock.json](package-lock.json) 是否发生变化，并重新运行项目验证兼容性。

## 13. 导出量堆统计 CSV

先运行网站服务，再指定一个或多个每日复盘 JSON：

```text
npm start
npm run volume-pile-report -- 一进二回测_20260106_20261231.json
npm run volume-pile-report -- daily-review/文件A.json daily-review/文件B.json --out reports/量堆汇总.csv
```

脚本对每条股票信号记录扫描信号日之前的历史 K 线，输出吸筹/承接候选量堆数、获利兑现倾向量堆数、最新量堆类型和该记录的收益率。量堆的吸筹/兑现判断见 [VOLUME_PILE_INDICATOR_PLAN.md](VOLUME_PILE_INDICATOR_PLAN.md)（页面和脚本共用 [public/volume-pile.js](public/volume-pile.js)）：最低收盘K到中枢涨幅、或最高收盘K对中枢涨幅达到阈值就算兑现（2026-11-07 起，原来第二条是末根K对中枢）。固定检测配置见 [volume-pile-report.js](volume-pile-report.js)。文件可以指定为路径或 `daily-review/` 下的文件名。

可选参数：

```text
--workers 3                      并发 K 线请求数（范围 1–16，默认 3）
--base-url http://localhost:3000 网站服务地址
--out reports/summary.csv        输出 CSV 路径；省略时自动生成文件名
```

收益按 [review-pnl.js](review-pnl.js) 的逐笔成交规则实时重算，不读 JSON 中的 `pnl` 缓存，也不修改输入文件。脚本会连接通达信逐笔行情服务器，因此网络行情不可用时会在收益计算错误列注明；量堆检测或收益计算失败的记录仍写入 CSV，脚本结束时以非零状态提醒存在失败项。

CSV 使用不带双引号的逗号分隔格式：字段内的换行改为空格、双引号改为单引号、英文逗号改为全角逗号；`量堆检测参数` 列写成 `key=value;key=value`，因此每行都可以直接用英文逗号切分。旧版带引号的 CSV 仍可被下一节的转换脚本读取。

需要把导出的 CSV 转成回测页面可直接加载的 JSON 时，见下一节。

## 14. 将量堆统计 CSV 转换为回测 JSON

将上一节导出的 CSV 转换成回测用例 JSON：

```text
npm run volume-pile-backtest -- volume-pile-report-20261026_101051.csv
```

默认输出 `test-cases/volume-pile-report-20261026_101051.json`。输出文件已存在时命令会报错；确认覆盖请加 `--force`，或用 `--out` 指定其他路径。生成的 JSON 会出现在页面的测试用例下拉框中，直接选择即可回测。

转换规则：

- 只保留 `股票代码`、`市场代码`、`信号日期` 有效的记录，其余行跳过并在命令结束时汇总；
- 每条记录保留回测页面需要的 `id`、`date`、`code`、`marketCode`、`stockName`，并补充 `source`（原始每日复盘文件名）；
- `volumePile` 保存量堆统计：检测状态与错误、全局基线和全局中位量、吸筹/承接与获利兑现数量、最近量堆类型、起止日、峰值日、缩量 Top50 均值比；
- `pnl` 保存 CSV 中已算好的收益结果（`pnlPct`、买入/卖出日期和价格、计算状态与错误），便于离线核对；页面回放时仍按逐笔行情实时重算，不读取该字段；
- 量堆检测参数保留在源 CSV 的 `量堆检测参数` 列（`key=value;...`），转换结果不重复写入；
- 兼容旧版全字段带引号的 CSV、Excel 另存的混合格式（表头不带引号、含逗号的字段仍带引号）以及新版完全不带引号的 CSV；`2024/2/8` 这类日期会统一写成 `2024-02-08`；
- 多个 CSV 可以一起传入，按 `市场代码|信号日期` 去重，重复项保留第一次出现的记录。

可选参数：

| 参数 | 说明 |
| --- | --- |
| `--out <路径>` | 指定输出 JSON 路径；省略时写入 `test-cases/<第一个CSV文件名>.json` |
| `--latest-type 吸筹\|获利兑现\|无量堆` | 只导出最近量堆类型匹配的记录，也接受 `accumulation` / `profit-taking` / `none` |
| `--min-piles <数量>` | 只导出量堆总数不少于该值的记录 |
| `--strict` | 只导出 `量堆检测状态=成功` 且 `收益计算状态=实时计算成功` 的记录 |
| `--force` | 覆盖已存在的输出文件 |
| `--help` | 显示命令说明 |

示例：

```text
npm run volume-pile-backtest -- volume-pile-report-20261026_101051.csv --latest-type 获利兑现 --out test-cases/获利兑现回测.json
npm run volume-pile-backtest -- reports/量堆汇总.csv --min-piles 6 --strict
```

转换完成后终端会输出读取行数、跳过和重复数量、导出条数、各量堆类型数量以及输出路径。`test-cases/` 已加入 [.gitignore](.gitignore)，生成的 JSON 不会提交到 Git。

## 15. 生成连板题材演绎表（Excel，可编辑）

用途：用四连板股票检验「新闻/题材判断」程序化之后准不准。先运行网站服务（新闻和 K 线都从服务接口获取）：

```text
npm start
npm run news-theme
npm run news-theme -- --start 20250101 --end 20251231 --out reports/2025四连板题材演绎.xlsx
```

默认从 `daily-review/四连板及以上.json` 取股票（只用 `code`、`date`、`stockName`），对每只股票调用 `/api/news` 获取新闻（与回放页面新闻面板同源，含临时置顶；2025-06-01 起的首板传 `days=5`（首板日和前四个交易日），更早的传 `days=3`（首板日和前两个交易日），按同花顺交易日历取连续交易日，其间的周末/假期新闻也算；起始日写在「新闻起始日期」列），输出 `reports/四连板题材演绎.xlsx`。脚本见 [news-theme-table.js](news-theme-table.js)。

新闻按「代码|首板日」缓存在 `reports/news-cache.json`，重跑时不重复请求（新闻天数变了会自动重新获取）；加 `--refresh-news` 重新获取。

不使用 `daily-review/连板股票.json` 的涨停原因：那是同花顺事后整理的，不是首板时能看到的新闻。`连板股票.json` 留给「同题材更高连板」因子使用（见 [ROADMAP.md](ROADMAP.md)）。

工作簿包含四张表：

- **题材演绎**：每只股票一行，按首板日期排序。先列锚定的重要新闻（标题、时间、原文链接、类别、命中关键词、是否有重要新闻、其他候选），再列连板高度、首板到见顶/断板的天数和涨幅。
- **题材汇总**：只用 `人工题材`（按「+」拆成标签）：首次/最后出现日期、股票数、平均到见顶和断板天数、平均涨幅、股票列表和代表新闻。还没填人工题材时这张表是空的。
- **类别汇总**：按新闻类别（有人工类别时用人工类别）做同样的汇总，可以对比各类新闻的股票走得多远。
- **说明**：本次运行的输入、日期范围和全部判定规则。

重要新闻的判定规则：

- 新闻只用首板日和前两个交易日（含其间的周末/假期）的同花顺个股时间线标题，不用首板之后的信息。
- 五类实质语料：政策规范（部委、政策、规范、免签、补贴等）、新叙事（首个、首次、第一次、全球首等）、行业利好（订单、涨价、景气、开工、中标等）、海外/明星公司（特斯拉、英伟达、华为、DeepSeek 等）、资本运作转型（设立子公司、收购、重组、控制权变更等）。
- 排除龙虎榜、资金流向、涨停分析、例行公告等行情/例行信息；只描述板块拉升暴涨、没有命中五类的标题不算。
- 评分 = 命中类别数 + 1，标题点名个股再 +1；分数 ≥ 2 记为有重要新闻。同分时取更早的一条，作为锚定新闻。
- 规则是关键词匹配，会有误判和漏判，需要人工复核；关键词在脚本顶部的 `CATEGORIES`、`NOISE_PATTERN`、`MARKET_PATTERN` 中修改。
- 同一套标准写成了给大模型用的分类 prompt：[prompts/news-classification.md](prompts/news-classification.md)，包含判断依据、输入输出格式和示例。改判断标准时，脚本关键词和 prompt 要一起改。

到最高点天数：首板日算第 1 天，在首板日起 20 个交易日内找最高价。K 线接口只返回到首板后一个月（约 23 根），所以窗口最大 22。最高点落在窗口内最后一根 K 线时（窗口取满，或近期首板、长假导致数据不足一个窗口），`可能未见顶` 列标「是」。

断板日：首板之后第一根收盘不是涨停的 K 线，首板日算第 1 天，写入 `断板日期`、`到断板天数`。数据内一直涨停时，暂用最后一根 K 线，`断板未出现` 列标「是」。连板高度是首板起连续收盘涨停的天数（含首板），按 K 线计算，涨停按 5%/10%/20%/30% 涨停价识别。

每次运行会在 `--out` 同目录写出三个文件（以默认输出为例）：

```text
reports/四连板题材演绎.xlsx         Excel 表格
reports/四连板题材演绎.json         甘特图页面读取的数据
reports/四连板题材演绎.manual.json  人工列（页面编辑和 Excel 人工列共用）
reports/四连板题材演绎.review.json  新闻核对（Debug）的人工勾选和不符理由，在页面上保存时生成
reports/四连板题材演绎.review-diff.json  点「提交核对差异」时生成：所有不符的新闻和理由
reports/news-cache.json             新闻缓存（所有输出共用）
```

**甘特图页面**：网站服务启动后打开 `http://localhost:3000/theme-gantt.html`（新增了接口，已在运行的服务需要重启一次）。

- 一个月一行，横轴是当月 1～31 日（超出当月天数的部分画斜线），每只股票画一根从首板日到最高点日的横条，标注名称和到最高点天数。跨月的横条在下一行接着画，标「（续）」，断开处是虚线。横条右端有小箭头，表示可能未见顶。
- 顶部的「按断板日结束」开关：关闭时横条画到见顶日，标注到最高点天数；打开时画到断板日，标注到断板天数（开关状态记在浏览器里）。悬停详情里两个日期都会显示。
- 颜色按新闻类别区分：政策规范、新叙事、行业利好、海外/明星公司、资本运作转型、无重要新闻。顶部的类别按钮可以勾选要显示的类型，默认全部显示（勾选状态记在浏览器里）。命中多个类别的股票，只要有一个类别被勾选就显示。
- 搜索框按名称、代码、人工题材、新闻和备注过滤；下拉框可以切换 `reports/` 下的其他数据文件。
- 所有显示新闻的地方（悬停浮窗、侧边栏、其他候选）都带发布时间（年-月-日 时:分）。人工锚定新闻如果和某条新闻标题完全相同，会补上那条的时间，否则显示「时间未知」。
- 鼠标悬停显示详情；点击横条打开右侧编辑栏，可以改 `人工锚定新闻`、`人工类别`、`人工题材`、`备注`，保存后立刻写入 `.manual.json`。改了人工类别，横条颜色会跟着变；编辑过的横条带 ✎ 标记。

**新闻核对（Debug）**：用来检验自动判断准不准。**对比对象**：有大模型结果（`npm run news-llm`，见第 17 节）的股票和大模型比，没有的和关键词规则比。打开顶部的「新闻核对（Debug）」开关后点击股票，侧边栏会出现新闻核对区：

1. 按天分组列出首板日和前两个交易日（含其间的周末/假期）的全部新闻（新的在上，默认展开前两天），每条带发布时间和链接；抓到原文的可以点「原文」展开正文（`npm run news-body` 抓取）。
2. 勾选你认为重要的新闻；一条都不重要就勾「没有重要新闻」。
3. 先盲选：保存之前不显示自动判断，避免被带偏。点「保存并对比」后才揭晓：
   - 每条新闻标出「一致 / 你选了·模型没选 / 模型选了·你没选」，以及模型锚定的是哪条；
   - 大模型的类别、「新东西」和判断理由，无关或否定、中性、表象时另外标出，关键词规则的结论（规则：重要/不重要）放在后面做对照；
   - 结果区显示首板涨停原因和模型对整只股票的理由。
4. 不符的新闻下面有理由输入框，每条都可以写为什么，离开输入框自动保存（清空即删除）。
5. 点「重新选择」可以修改（已写的理由会保留）；「下一只未核对」跳到下一只没核对过的股票；「下一只不一致」跳到下一只「有无重要新闻」和自动判断不一致的股票，用来逐只重看分歧。
6. 核对完一批后点顶部的「提交核对差异」，把所有已核对股票里不符的新闻写入 `reports/四连板题材演绎.review-diff.json`：每条带模型的判断和理由、关键词规则的结论、涨停原因和你的理由，交给 Claude 读取并据此调 prompt。

顶部汇总所有已核对的股票：和谁比、有无重要新闻一致率、锚定命中率（你认为有重要新闻、且自动也锚定了一条时，锚定的那条在不在你的选择里）、逐条精确率（一致 ÷ 自动选中）和召回率（一致 ÷ 你选中）。甘特图上已核对的股票标 ✓（有无重要新闻与自动一致）或 ✗（不一致）。

核对结果保存在 `reports/四连板题材演绎.review.json`，与人工列分开，不进 Excel。对比每次打开时重新计算：重跑大模型或改了关键词规则，刷新页面就能看到新的一致率，不用重新生成表格。

**人工编辑**：上面四列在页面和 Excel 里都可以改，按「代码 + 首板日期」匹配。

- 页面上保存的内容立刻生效，下次运行脚本时写进 Excel。
- Excel 里改的内容，下次运行脚本时同步到页面。
- 两边改的不一样时，以较新的一方为准：页面编辑的保存时间晚于 Excel 文件的修改时间，就用页面的，否则用 Excel 的。
- 题材汇总优先使用 `人工题材`。其他列会按规则重新生成，手动改了也会被覆盖。
- 编辑只保存在本地 `reports/` 目录，不上传 R2。

可选参数：

| 参数 | 说明 |
| --- | --- |
| `--input <JSON>` | 用例文件（`code`、`date`、`stockName`），默认 `daily-review/四连板及以上.json` |
| `--start <日期>` | 只统计首板日不早于该日期的股票（`YYYYMMDD` 或 `YYYY-MM-DD`） |
| `--end <日期>` | 只统计首板日不晚于该日期的股票 |
| `--out <xlsx>` | 输出路径，默认 `reports/四连板题材演绎.xlsx` |
| `--window <天数>` | 首板日起找最高点的交易日窗口，默认 20，最大 22 |
| `--base-url <地址>` | 网站服务地址，默认 `http://localhost:3000` |
| `--workers <数量>` | 并发请求数（新闻和 K 线），默认 3 |
| `--refresh-news` | 忽略 `reports/news-cache.json` 的缓存，重新获取新闻 |

## 16. 获取首板当天的涨停原因

```bash
npm run first-board-reason
npm run first-board-reason -- daily-review/四连板及以上.json test-cases/三连板及以上.json
npm run first-board-reason -- --max-queries 30
```

获取用例 JSON 里每只股票首板当天的同花顺涨停原因（如「华为+鸿蒙概念+类脑智能感知」），按「代码|首板日」保存到 `reports/首板涨停原因.json`，供新闻判断读取。涨停原因是同花顺当天收盘后给出的，首板晚上复盘时能看到；它只用来判断新闻和个股有没有关联，不当作新闻本身。脚本见 [first-board-reason.js](first-board-reason.js)。

两个数据来源，脚本自动选择：

1. **同花顺涨停池接口**（`data.10jqka.com.cn/dataapi/limit_up/limit_up_pool`）：不用登录、不限次数，但只能查到大约一年内的日期（2026-10 实测最早到 2025-10-14）。
2. **问财**（更早的日期，以及接口里没有的股票）：通过 Chrome 9222 调试端口打开问财，需要先在 Chrome 窗口（`C:\chrome_temp` 配置，和 `chain-stocks.js` 共用）登录同花顺账号。
   - 免费账号一个问句最多 10 个条件，每个股票代码算一个，所以每问最多放 9 个代码，按月分组，一次拿到区间内每天的涨停原因。
   - 区间结果偶尔会漏掉某天的数据，漏掉的再按「同一天的代码 + 单个日期」补查一次，仍然没有才记为找不到。
   - 每个账号每天大约 100 次查询。次数用完时脚本会停下并提示，已获取的已经保存；在 Chrome 里换账号后重跑同一条命令，会跳过已完成的接着查。

输出格式：

```json
{
  "002819|2024-01-03": {
    "code": "002819",
    "date": "2024-01-03",
    "stockName": "东方中科",
    "reason": "华为+鸿蒙概念+类脑智能感知",
    "found": true,
    "source": "iwencai",
    "fetchedAt": "2026-10-29T01:02:03.000Z"
  }
}
```

`source` 是 `limit_up_pool`（接口）或 `iwencai`（问财）；`found: false` 且 `retried: true` 表示单日补查后仍然没有。

| 参数 | 说明 |
| --- | --- |
| `[用例JSON ...]` | 一个或多个用例文件（`code`、`date`、`stockName`），默认 `daily-review/四连板及以上.json` |
| `--max-queries <次数>` | 本次最多使用的问财查询次数，默认 90；设为 0 只走接口 |
| `--refresh` | 忽略已保存的记录，全部重新获取 |

注意：系统设置了 HTTP 代理时，脚本会自动把 `127.0.0.1` 加进 `NO_PROXY`，否则连不上 Chrome 调试端口。

## 17. 用大模型判断新闻（DeepSeek）

```bash
npm run news-llm -- --limit 20                 # 先跑前 20 只看效果
npm run news-llm -- --only-reviewed
npm run news-llm -- --keys "600593|2024-01-03"
npm run news-body                               # 只抓新闻原文（news-llm 也会自动抓缺的）
```

一次要调用超过 100 只时先显示只数和估算费用并询问（非交互运行时直接停下），加 `--yes` 不询问。

按 [prompts/news-classification.md](prompts/news-classification.md) 的「Prompt 正文」作为 system 消息，每只股票一次调用，逐条判断新闻的关联、肯定/否定、新东西、类别。**重要性只看标题措辞**（散户看到的是标题），原文只用来在标题看不出时确认关联。输入有四样：

- 题材演绎表的股票（`reports/四连板题材演绎.json`）；
- 新闻标题（`reports/news-cache.json`）；
- **新闻原文片段**：只用来确认关联。标题没点名本股时，从正文里截取提到本股（名称或代码）的一两句话，没有就截取提到涨停原因关键词的句子，每段前后各 60 字；
- 首板涨停原因（`reports/首板涨停原因.json`），只用来判断关联。

结果缓存在 `reports/news-llm.json`。prompt、搜索开关或输入（新闻、正文、涨停原因）变了，会自动重新调用。跑完会和人工核对（`.review.json`）对比，同时列出关键词规则的结果做对照。脚本见 [news-llm.js](news-llm.js)。

接口配置在 `.env`：`BASEURL`、`APIKEY`、`MODEL`。`BASEURL` 以 `/anthropic` 结尾时走 Anthropic 格式（如 DeepSeek 官方 `https://api.deepseek.com/anthropic`，支持联网搜索），否则走 OpenAI 格式（如阿里百炼 `.../compatible-mode/v1`，模型 `deepseek-v4.1-flash`）。

**省 token**：system prompt（约 7000 字）每次都一样、放在最前面，靠接口的前缀缓存命中；每只股票不同的部分只有新闻标题和原文片段。2026-10-29 在阿里接口上实测：每只输入约 4.7k token，其中约 85% 命中缓存；开思考时每只输出约 1150 token，关思考约 320 token。之前给 1200 字全文时，每只输入 7.5k、缓存命中只有 49%。

**回测一律不联网**（默认）：联网搜索拿到的是现在的网页，2026-10-29 试跑时，网址能看出日期的来源有 73% 晚于首板日（首板后的涨停分析、异常波动公告），是未来信息。`--search` 只在每天实盘时用。

| 参数 | 说明 |
| --- | --- |
| `--limit N` | 只处理前 N 只（按首板日期），默认全部 |
| `--keys` | 只处理指定股票，逗号分隔，格式 `代码|首板日` |
| `--only-reviewed` | 只处理已经人工核对过的股票 |
| `--workers N` | 并发请求数，默认 4。DeepSeek 会按账户余额限制并发（余额低时上限 5），超过会报 Too many requests |
| `--no-thinking` | 关闭模型思考，输出少约 70%，但试跑时精确率低 8 个点（默认开） |
| `--out 文件名` | 结果另存到 `reports/<文件名>`，不覆盖页面读取的 `news-llm.json`。关思考对照用 `--no-thinking --out news-llm-fast.json` |
| `--cascade` | 分层：先全部关思考跑（存 `news-llm-fast.json`），关思考结论和关键词规则不一致的（四连板约 23%）再开思考重跑，合并写入 `news-llm.json`（每只记 `cascade` 字段）。四连板实测 453 只空闲价约 1.95 元，比全开思考省约 35%，股票级一致率接近 |
| `--incremental` | 增量：旧结果里有的新闻（按「时间\|标题」对应）原样保留，只把新增的新闻送模型，再按当前新闻顺序合并（每只记 `incremental` 字段：保留、新判、丢弃条数）。只改了新闻窗口时用；改了判断标准要全量重跑。旧锚定还在就保留，否则取新增部分选的锚定 |
| `--search` | 给模型联网搜索工具（只用于实盘，只支持 Anthropic 格式） |
| `--no-body` | 不抓、不提供新闻原文 |
| `--refresh` | 忽略缓存重新调用 |
| `--report 名称` | 题材演绎表名称，默认 `四连板题材演绎` |

**新闻原文**（[news-body.js](news-body.js)）：同花顺新闻页和微信文章要执行脚本才有正文，所以用无头 Chrome 渲染后，从标题出现的位置往后截取文字。按链接缓存在 `reports/news-body-cache.json`，抓过的不再抓；`npm run news-body -- --retry-failed` 重抓失败的。浏览器用 `--no-proxy-server` 直连，因为新闻站点都在国内，走系统代理经常超时，直连约 0.5 秒一页。2026-10-29 四连板 2883 个链接拿到正文 2841 个，失败的主要是已删除的微信文章。

## 18. 一进二选股（四条件）

```bash
npm run stock-pick -- --start 20261030 --end 20261030 --name 今日选股
```

按 [STOCK_PICK_METHOD.md](STOCK_PICK_METHOD.md) 的条件，从首板股里选出次日（二板日）要盯的票：主板非 ST 首板 → 收盘价 < 30 元 → 活跃（近 20 日均量 ÷ 常态量 ≥ 1.27，且近 60 日放量天数 ≥ 7）→ 当天同题材另有 1–10 家涨停 → 重要新闻至少一条属于新叙事、海外/明星公司、企业荣誉/重要会议、资本运作转型 → 每天按近 60 日放量天数取前 2 只。需要先 `npm start`。脚本见 [stock-pick.js](stock-pick.js)，参数在顶部的 `RULES`。

- 先补齐 `reports/全市场涨停原因.json`（同花顺涨停池接口，近一年免费；15:00 前不取当天），同题材按 [theme-synonyms.json](theme-synonyms.json) 归并近义标签。
- 过了前三个条件的候选写入 `test-cases/<name>.json`。没有新闻结论时，脚本会提示依次运行 `first-board-reason`（加 `--max-queries 0`）、`news-theme --input`、`news-llm --report`，然后再跑一次本命令。
- 结果写入 `reports/<name>.结果.json`：`picks` 是所有条件都满足的票，`candidates` 是过了前三个条件的票。回看历史时，`triggered` 标出次日是否触发了买点（出现在 `test-cases/一进二回测_*.detail.json` 里、且竞价没有涨停开盘），`firstTouch` 是触板时间，`openAtLimit` 为 true 表示竞价涨停开盘（不买），`pnlPct` 是 `daily-review/` 里的收益。

| 参数 | 说明 |
| --- | --- |
| `--start` / `--end` | 首板日范围，`YYYYMMDD` |
| `--name` | 输出文件名，默认 `选股候选` |
| `--base-url` | 网站服务地址，默认 `http://localhost:3000` |
| `--workers` | 并发 K 线请求数，默认 4 |

## 19. 新闻类别评审页面

网站服务启动后打开 `http://localhost:3000/news-category.html`。按六个新闻类别浏览大模型判为重要的新闻：标题、首板涨停原因、模型类别、「新东西」和判断依据，顺序打乱。每条可以评「判断对 / 类别不对（勾选正确类别）/ 不算重要」并写理由，结果写入 `reports/news-category.review.json`。快捷键：J / K 上下移动，1 / 2 / 3 评审，0 撤销，B 展开原文。

## 20. 生成一进二回测用例（逐笔判断）

```bash
npm run yijiner-cases -- --start 20260106 --end 20261231
npm run yijiner-cases -- --start 20240104 --end 20241231 --replace   # 整段重查并重写
```

`npm run turnover -- 起始 结束` 内部调用的就是它（另外负责 R2 读写和每日复盘同步）。脚本见 [yijiner-cases.js](yijiner-cases.js)。

1. 先用同花顺涨停池接口把 `reports/全市场涨停原因.json` 补到 `--end`（见 [limit-up-list.js](limit-up-list.js)；接口只能查一年内，更早的历史是用问财按月区间问句取的）。
2. 对每个二板日 T，取前一交易日 D 的涨停名单里主板（60、00 开头）、非 ST、D 的前一交易日没有涨停的股票。
   交易日按个股自己的算（和 K 线图、盈亏一致，2026-11-15 起）：D 的前一天停牌的，看停牌前最后一个交易日有没有涨停，有就不算首板；D 之后停牌的，二板日 T 顺延到复牌日。停牌用通达信只取 1 笔成交判断。2025、2026 年样本已按此修正（各剔除 5 条，补 3、7 条），2024 年没有变化。
3. 用通达信逐笔成交：D 的最后一笔是原始收盘价，算出 T 的涨停价（× 1.1）；T 在 10:30 前（含 10:30 那一分钟）有成交在涨停价、且不是全天都在涨停价（一字板），就是一条用例。不需要网站服务，也不用问财额度。

输出 `test-cases/一进二回测_<start>_<end>.json`（格式与原来相同：`id`、`date`=首板日、`code`、`marketCode`、`stockName`），本次运行的首次触板时间和失败明细写入同名 `.detail.json`。已有同名文件时保留已有记录，从最后一个首板日之后接着查；`--replace` 整段重查。`--workers` 是并发的通达信连接数，默认 6，最大 12。

## 提交前约定

每次 `git commit` 前，都要同步检查并更新相关 Markdown 文档，至少确认命令、配置项、数据来源和使用说明与当前代码一致。完成文档更新后，再执行语法检查、功能验证和提交。

## 常用首次配置流程

```text
npm install
npx playwright install chromium
npm run turnover -- --today
npm start
```

如果要从 R2 恢复本地副本：

```text
npm run download:r2
```

## 21. 把选股判断写进每日复盘

```bash
npm run review-judge -- 一进二回测 --upload
```

给 `daily-review/` 下一进二回测 JSON 的每条记录加 `judge` 字段，每日复盘页面的新闻面板会显示：第一行是首板涨停原因，下面是同题材当天涨停（含连板数）、同题材当天刚断板的 2 板以上高标、大模型新闻判断（强类 / 仅弱类 / 无）；新闻列表里大模型判为重要的新闻标红，并显示类别、「新东西」和判断依据。二板日首次触板时间、是否竞价涨停开盘在买入或空仓后才显示。活跃度和量堆由页面按 K 线实时计算，不在这里写。

- 数据来自 `reports/首板涨停原因.json`、`reports/全市场涨停原因.json`、`reports/news-llm.json`、`test-cases/一进二回测_*.detail.json`；同题材的判断规则和 `stock-pick` 一样（[theme-synonyms.json](theme-synonyms.json)）。
- 不带关键字处理今日候选和全部一进二回测文件，`npm run review-judge -- 今日候选 --upload` 只处理今日候选；`--upload` 同时更新 R2 的 `daily-review/` 同名文件（读 R2 版本、只改 `judge` 再写回）。
- `npm run turnover` / `npm run daily-update` 会自动跑这一步（第 3 节）。没有新闻判断的记录只显示涨停原因和同题材。

## 24. 新闻日历

```powershell
npm run news-calendar -- [--upload] [--fill-ticks] [--max-ticks 2000] [--workers 6]
```

生成 `reports/新闻日历/`（按月，`--upload` 同时写 R2 的 `news-calendar/`，只传有变化的月份），网站服务启动后打开 `/news-calendar.html`。每日更新（`daily-update`）会自动跑。

- 范围：当天所有涨停股，不含北交所和当时是 ST 的票。连板股显示首板日、首板原因和首板时的新闻。
- 新闻：来自 `news-cache.json`、`news-llm.json`，只有跑过新闻判断的首板才有。没跑过的显示「未判断」，展开时现查标题，没有重要性判断，也不参与「只看重要新闻」。
- 涨停时间：涨停池的首次涨停时间（约一年内，不占问财）。更早的用 `--fill-ticks` 从通达信逐笔找第一笔涨停价成交，页面显示「约 09:41」，是首次触板，不一定封住。
- 题材：涨停原因按 + 拆开，每个概念都算（一只票可以属于多个题材），近义词按 `theme-synonyms.json` 合并；文字里含大题材名的并进大题材（机器人轴承 → 机器人，AI算力PCB → 算力、PCB），是机械匹配。只用在这个页面，选股和回测仍是第一概念口径。「新」表示前 10 个交易日这个题材没有出现过。点题材标签会显示它近 10 个交易日的走势和最早那天的票、重要新闻。
- 涨停原因佐证（第 25 节的结果）：跑过的日期，题材标签后面的「✓N」是当天用自己新闻佐证了这个题材的家数，一家都没有的题材变暗（只是静态标签）；「发动」表示今天有佐证、前 10 个交易日都没有。勾「只看有佐证」隐藏变暗的题材，题材走势也只数、只列有佐证的票（不勾时走势柱里绿色部分是有佐证的家数）。票的后面标出有佐证的题材，选中某个题材时标「佐证」或「跟风」；展开后列出首板涨停原因每个概念的结论、理由和佐证新闻。连板票沿用首板的结论，连板中后加的概念算跟风。
- 新闻类别：点图例里的类别，只看当天有这类新闻的票，展开后也只列这一类；再点一次取消。只对存了新闻的票有效。
- 新闻事件题材（第 26 节的结果）：跑过的日期，题材标签默认按新闻事件归（同一催化的票归在一起，题材名是从事件提炼的关键词，连板票沿用首板那天的），标签后面是最高板；票的后面标出它归到的题材，没有事件新闻的标「无事件」。勾「按涨停原因概念」改回上面的概念题材。没跑过的日期总是按概念。
- 题材走势：点题材标签，或在「搜索题材，看全部历史」里选一个事件题材（下拉按全年累计家数排，标出天数、最高板、起止日期），显示它从第一次出现到最新一天的全部历史（`news-calendar.js` 生成的 `themes.json` 索引，接口 `/api/news-calendar-themes`）。上面是最高板折线（纵轴固定 1 到 max(5, 最高板)），下面是按首板、2 板、≥3 板分层的家数柱；柱高按看得到的范围缩放，数字是实际家数。列多时横向滚动，« ‹ › » 跳到最早、往前、往后、最新。下面是全部历史里首次出现、有涨停天数、家数最多、最高板、最近一次，和选中那天每只票的板数、催化事件、依据新闻。点柱子只换下面的详情，不换页面日期；要换日期点「切到这天」。按涨停原因概念时仍是近一个月。地址可以写 `#日期/题材`（如 `#2026-09-15/电力`），打开时直接显示这个题材。
- 题材内部分化提示（2026-11-11 起，11-12 改口径）：同一题材里，今天的首板和二板及以上的票可能是不同的发酵。不替你判断，只做标记。题材内当天首板至少 3 只、又有二板及以上的票时，两种方法任一判为分化就标：
  - 标题法（[theme-divergence.js](theme-divergence.js)）：挂在至少一半首板（且至少 3 只）上、被模型当作这个题材依据引用过、而高位票首板那几天的新闻里没有的标题（复盘、榜单、股东类不算）。如 2026-03-27 创新药「生物医药首入新兴支柱产业」。
  - 模型（[theme-divergence-llm.js](theme-divergence-llm.js)，[prompts/theme-divergence.md](prompts/theme-divergence.md)）：每天把候选题材的首板、高位票各自的催化和依据标题交给模型，问首板是不是新的一次发酵，给区分关键词和一句说明，结果在 `reports/theme-divergence.json`。能找出只写在事件描述里的催化，如 2026-05-13 算电协同「四部门构建算电协同发展机制」。全部历史跑一遍约 0.44 元（闲时），每日更新只跑当天。
  - 页面：题材标签上「分化?」，走势柱数字前「!」，详情顶部列出模型说明和区分关键词、标题法找到的共同新标题；下面首板的新闻简介统一换成代表新闻（首板新闻里按「挂了几只首板 × 含几个区分关键词」打分最高的一条），看图表就知道这次发酵是什么，不用逐只展开；高位票标「和今天首板关联低」。复盘页「新闻题材」一行带「⚠可能分化」。并购重组、控制权变更、业绩增长这类按公司自身事项归的题材不判断。
- 事件题材的「新」：前 4 个交易日都没有这个题材（2026-11-12 起，原来是前 10 个交易日）。
- 复盘页「新闻题材」一行：首板日这只票在题材日历里归到的事件题材（当天家数、最高板），点题材名在新标签页打开题材日历的这个题材；带「⚠可能分化」时鼠标停上去看是哪几只高位票关联低。

## 25. 涨停原因佐证（DeepSeek）

```powershell
npm run theme-evidence -- --start 2026-06-01 [--end 2026-12-31] [--thinking] [--workers 5] [--yes]
npm run theme-evidence -- --keys 603131|2026-10-28 --thinking      # 只判指定首板
npm run theme-evidence -- --start 2026-01-01 --sample 50 --out theme-evidence-trial.json   # 固定抽样试跑，另存
```

把范围内每天涨停（不含北交所、ST）涉及的首板，连同首板涨停原因按 + 拆开的概念和首板日及前两个交易日的新闻标题，交给大模型逐个概念判断：这只票**自己**的新闻里有没有讲这个概念的动态事件（政策、会议、订单、资本运作、业绩公告、造势措辞等）。只复述涨停原因的异动解读、板块行情、概念标签、静态主营描述、否定澄清都不算。只用首板的涨停原因：一进二在首板当晚决定，连板中后加的概念是事后标签。Prompt 见 [prompts/theme-evidence.md](prompts/theme-evidence.md)。

- 结果写 `reports/theme-evidence.json`（键 `代码|首板日`）；prompt、模型、思考开关和新闻都没变的不重新调用，中断后重跑同一命令接着做。
- 缺三天新闻的先用 `/api/news` 补到 `news-cache.json`（要先开网站服务）。
- 超过 100 只要加 `--yes`。2026-11-03 实测开思考每只约 0.005 元（空闲价），6 月到 11 月 6189 只共 30.5 元；关思考约 0.0014 元，但会把纯行情标题当成佐证。DeepSeek 余额低时并发上限是 5，`--workers` 不要超过 5。

## 26. 新闻事件归题材（DeepSeek）

```powershell
npm run theme-events -- --start 2026-01-01 [--end 2026-12-31] [--thinking] [--out 文件名] [--yes]
```

每个交易日调用一次大模型：把当天全部首板（不含北交所、ST）首板日及前四个交易日的新闻标题（含其间节假日；多只票共有的标题只列一次，龙虎榜、资金类和等于涨停原因的「异动解读」「涨停分析」标题不给）交给模型，按新闻里的催化事件归成题材，题材名是事件提炼的关键词。不给涨停原因：例如 2026-11-05 国光电器的涨停原因写「AI眼镜」、日海智能和博通集成写「端侧AI」，新闻都是苹果国行 AI 接入千问，只看新闻才能归到同一个「端侧AI」。Prompt 见 [prompts/theme-events.md](prompts/theme-events.md)。

- 题材名要跨天连成走势，所以输入里带上前 30 个交易日用过的题材词表，按日期从前往后一天一天跑，不并发。
- 结果写 `reports/theme-events.json`（键是日期）；prompt、模型、思考开关和当天输入都没变的不重新调用（前几天重跑导致词表变了不算）。超过 20 天要加 `--yes`。
- 新闻用 `news-cache.json` 的 5 日新闻，缺的先用 `/api/news` 补（要先开网站服务）；`--news-only` 只补新闻不调用模型。
- 复看：第一遍跑完后，当天没归进任何题材的首板再调用一次模型（[prompts/theme-events-review.md](prompts/theme-events-review.md)），按它自己的新闻归进当天已有的题材；当天没有对应题材时也可以归进近期词表里的题材或新题材（如 2026-09-16 世联行当天只有它讲房地产）；结果存在 `review` 里，页面标「复看补」。每天一次小调用，全年不到 1 元。
- 同标题补（复看之后还没归类的）：一天上百只首板时模型偶尔漏掉几只（如 2026-11-02 的浙文影业）。新闻日历生成时，没归到任何题材的首板如果有某题材成员当天被引作依据的同一条标题，就补进那个题材，页面标「同标题补」；复盘、梳理、行情描述类标题不用来补。2026 全年补了 303 只，抽查大多合理，少数不对（如依据标题讲的是别家公司）。
- 近义题材用 `theme-event-merge.json` 合并（键是合并后的名字，值是别名，如 机器人 = 人形机器人 + 物理AI）。新闻日历生成时和本脚本给模型的词表都按它换名，模型原始结果不改；改表后重新生成日历即可，不用重跑模型。
- 2026 全年（1–11 月）已跑，1–5 月 2.75 元。2026-11-06 试跑 11-05（62 只首板）：关思考 5–6 秒、约 0.03 元（空闲价），两次都归出了端侧AI 4 只，一次漏了光伏；开思考约 150 秒、0.11 元，结果不更好，所以默认关思考。

## 23. 连板情绪周期

```powershell
npm run limit-up-cycle -- [--upload]
```

生成 `reports/连板情绪周期.json`（`--upload` 同时写 R2 的 `limit-up-cycle/`），网站服务启动后打开 `/limit-up-cycle.html` 查看。每日更新（`daily-update`）会自动跑。

- 上图最高连板、下图涨停家数，共用日期轴，可左右拖动、缩放；鼠标或手指所指那天的连板梯队显示在图上方。
- 涨停家数：沪深涨停，不含当时是 ST 的票，不含北交所（涨停池接口查不到，历史口径才一致）。
- 最高连板：二板到倒数第二板之间至少有一个换手板（非一字），这段连板才按完整天数计入，否则整段不算（第一板不看；只有最后一板换手也不算；两连板一共就两个板，都算）。还在走的连板按目前的板数判断，所以第二天可能变。当时是 ST 的票（涨幅 5% 左右）不计入高度和家数，当时还不是 ST 的（涨幅 10% 左右）照算；涨停名单里只有当前名称，所以按当天涨幅判断（不到 6% 就涨停算 ST），查不到 K 线的才看名称。
- 一字板和涨幅来自日 K，缓存在 `reports/连板一字板.json`，不用问财次数。

## 22. 自由流通市值

```text
npm run free-float                        # 默认最多问 20 次问财
npm run free-float -- --max-queries 90    # 补历史时加大次数
npm run free-float -- --upload            # 同时更新 R2 的 daily-review/
npm run free-float -- --today --upload    # 只处理今日候选，有票没拿到时退出码为 1
```

给 `daily-review/` 下今日候选和一进二回测文件的每条记录写 `freeFloatCap`（首板当天的自由流通市值，元），页面固定显示在成交额右边，不随鼠标所指的 K 线变化。

- 通达信只有流通股本（含持股 5% 以上的大股东），没有自由流通股，所以用问财（Chrome 调试端口，需要登录；账号每天约 100 次，和涨停原因共用）。2026-11-18 起默认用 headless 浏览器（见第 30 节）；`WENCAI_HEADLESS=0` 才改回旧方式：连 `WENCAI_DEBUG_PORT`（.env 里是 9223，9222 被别的程序占用）的有界面 Chrome。
- 专用 Chrome 偶尔卡住（端口能连上，但接管标签页时超时 30 秒）：脚本会只关掉这个端口自己的 Chrome、重新打开后再连一次（`first-board-reason.js` 的 `connectChrome`），登录状态不丢；9222 不会被自动重启。
- 按月分组，每问最多 9 个代码，一次拿到区间内每天的值；从最近的日期往前查，结果缓存在 `reports/自由流通市值.json`，查过的跳过。
- `npm run turnover` / `npm run daily-update` 会自动跑（第 3 节第 5 步），每天新增约 4 问；历史记录每天顺带补 20 问左右。
- `turnover_json.js --today` 覆盖今日候选后也会跑（`--today`），不动历史积压。次数用完、没登录或有票没拿到时，名单照样写好，但退出码为 1，`daily-update` 的汇总里今日候选显示 ✗。
- 最近 7 天查不到的会继续重查（收盘后不久问财可能还没有当天数据），更早的查不到就不再问。
- `--only-cases` 只追加回测和同步，不跑这一步。

## 27. 二进三回测

```bash
node erjinsan-cases.js --start 20260101 --end 20261231 --min-boards 2 --out 二进三回测_20260105_20261231
node pnl.js 二进三回测_20260105_20261231
```

- 首板、二板收盘封死，二板必须一字（每笔都在涨停价），主板非 ST；三板日不是一字、10:30 前在涨停价买得到（买点同一进二），卖点同一进二。
- `--min-boards 2`：不看买入之后的板数，三板炸板的也算（普通回测）；默认 5 是「二进三五连板及以上」（事后条件，只用来研究）。
- 首板、二板、三板和板数都按个股自己的交易日算，停牌日跳过（2026-11-14 起，和 K 线图一致）。
- `--out` 指定 daily-review/ 下的文件名，重跑时已有记录的 pnl、judge 保留。
- `npm run daily-update` 每天自动跑当年的（第 3 步，1 月同时跑上一年），算盈亏后上传 R2；暂不做新闻判断。
- 2026-11-25 起每日更新接着更新 `daily-review/二进三五连板及以上.json`：规则和二进三回测一样、只多了「最终 ≥5 板」，所以直接从各年 `二进三回测_*.json` 里筛 `boardCount >= 5`（核对过和 `erjinsan-cases.js --min-boards 5` 的结果逐字节一致），不再查逐笔，然后上传 R2。一次移出超过 3 条会当成异常不写。

## 28. 可转债名单和复盘页买入限制

```bash
node convertible-bonds.js --upload
```

- 从东方财富数据中心取全部可转债（含已摘牌），按正股整理成 `reports/可转债.json`（R2 `convertible-bonds/可转债.json`），每日更新自动跑。
- 复盘页（每日复盘模式）工具栏：「流通上限 N 亿」——自由流通市值超过就只能空仓（没有自由流通数据的票不受限）；「有转债只能空仓」——信号日已上市、还没摘牌的可转债。设置存在本机浏览器里，换设备要重新设。
- 工具栏一直显示「转债: XX转债 / 无」，鼠标悬停看上市、摘牌日期。

## 30. 问财 headless（可部署到无界面服务器）

```bash
npm run wencai-login                     # 只能在有界面的电脑上跑：打开 9223 的普通 Chrome，登录后导出登录状态
npx playwright install chromium          # 第一次用要装 Playwright 自带的 Chromium（Linux：npx playwright install --with-deps chromium）
```

- 问财查询（first-board-reason.js、free-float.js、chain-stocks.js 补旧日期）默认用 Playwright 自带的 Chromium 无界面启动，加载 `reports/wencai-state.json` 里的登录 cookie（`WENCAI_STATE_FILE` 可改路径）。2026-11-18 实测和有界面时结果一致，每问约 5 秒。
- 登录不能在 headless 里做：同花顺登录页会拒绝自动化浏览器（返回 Nginx forbidden）。所以登录在有界面的电脑上跑 `npm run wencai-login`，再把文件拷到服务器同一路径（scp 等）。文件里是登录凭证，已在 .gitignore 里，不要提交、不要外传。
- 登录约 3 个月过期（这次导出的到 2027-02-14）。剩 14 天起每次查询打 `!!! 问财登录 N 天后过期`；过期或被踢时报「问财要求登录」，不会当成查不到。每次跑完会把最新 cookie 写回文件。
- `WENCAI_HEADLESS=0` 改回连有界面 Chrome 的旧方式；`WENCAI_BROWSER_CHANNEL=chrome` 改用本机装的 Chrome。

## 31. 盘中自选同步（软路由，2026-11-24 起）

```bash
node watch-sync.js --once     # 只读一次同花顺自选并同步，测试用
```

- 软路由 cron 交易日 9:14 跑 `deploy/run-watch-sync.sh`，15:01 自己退出，日志 `reports/watch-sync-YYYYMMDD.log`。每分钟用 `watch-alerts.js` 的 `fetchWatchlist` 读同花顺自选，POST 到阿里云 ai-bark（`.env` 的 `WATCH_SYNC_URL`、`WATCH_SYNC_TOKEN`，口令不要提交、不要打印）。读自选失败、同步连续 5 次失败时用 `notify` 推一次。
- 盯盘规则和推送由 ai-bark 做，规则以 ai-bark 的 `src/watch.js` 为准，改门槛去改那边。`watch-alerts.js` 的盯盘部分不再运行，只是被 `watch-sync.js` 引用，不能删。
- 退回软路由自己盯盘：把 cron 和 `deploy/router-setup.sh` 里的 `run-watch-sync.sh` 换回 `run-watch.sh`，两边不要同时跑，否则每条提醒推两遍。

## 32. R2 本地镜像（家里的笔记本，2026-11-30 起）

笔记本一直开着、硬盘大，网站直接跑在上面。为了打开页面时不用每次去问 R2，`r2-mirror.js` 在后台把网站要读的目录同步到本机 `.r2-mirror/`：

```bash
npm run r2-mirror              # 一直运行，每 60 秒和 R2 比对一次（列目录比 ETag，变了才下载）
npm run r2-mirror -- --once    # 只同步一次
npm run r2-mirror -- --status  # 看镜像有多少文件、最近一次成功同步的时间
```

- 同步的目录：`daily-review/`、`test-cases/`、`news-calendar/`、`limit-up-cycle/`、`convertible-bonds/`（约 165 MB）。`backups/`、`state/`、`run-status/` 和根目录的 `favorites.json` 不镜像。
- 只下载、不上传：它从不写 R2。R2 被任何机器改了（每日更新、网页上的操作、阿里云兜底），下一轮就拉下来；想马上同步就在 `.r2-mirror/` 下建一个空文件 `.sync-now`。
- 网站怎么用它：启动时设 `R2_LOCAL_MIRROR=1`，`r2-storage.js` 的 `readJson`、`listJsonKeys` 遇到上面这些目录就直接读本地。写入不变，照常直接写 R2，写成功后顺手把内容放进镜像。
- 镜像失效时自动退回：超过 10 分钟（`R2_MIRROR_STALE_MIN`）没有成功同步过，`r2-storage.js` 就当镜像不存在，照原来的办法读 R2。所以 `r2-mirror` 停了不会让网站读到旧数据。
- 被新版本替换或 R2 上已删除的旧文件挪进 `.r2-mirror/.history/<时间>/`，留 30 天。一轮里要删掉某个目录一半以上的文件时不动手、只在日志里报警（多半是列目录出了问题）。
- 软路由、阿里云、Render 不设 `R2_LOCAL_MIRROR`，行为和以前完全一样。
- 笔记本上这两个进程（网站和 `r2-mirror`）由 `D:\workspace\autostart` 统一启动和守护，不在本仓库里。

## 33. 四连板及以上的子集（复盘页单独回测用，手动跑）

两个文件都从 `daily-review/四连板及以上.json` 挑，原样复制字段再加一个说明字段，写本地并上传 R2（`--no-upload` 只写本地）。不在每日更新里，四连板及以上更新后要新数据就再跑一次。

```bash
npm run four-board-early-volume   # 四连板及以上_一二板放量.json：首板或二板量 ≥ 首板前最大量 × 0.8（--min-share 可调），加 earlyVolume
npm run four-board-volume-exit    # 四连板及以上_兑现点不合理.json（量能提示的兑现点卖早或卖晚的票），加 volumeExit；同时生成 四连板及以上_没有兑现点.json，加 noVolumeExit
```

- 兑现点＝复盘页默认「量能提示」（2026-12-01 起「一二板放量按基数」开、倍数 1.8）从三板起第一根触发的 K 线。一二板放量的票（首板量 ≥ 首板前最大量 × 0.8 用首板量当基数，只有二板达到时用首板、二板平均量）：当天量 ≥ 基数 × 1.8（`--base-multiple` 可调）；其余的票：当天量 ÷ 图表已加载 K 线里此前最大量 ≥ 0.8，一二板较大量是首板前最大量 0.6–1.0 倍时门槛 1.0。`--no-early-base` 相当于页面上关掉「一二板放量按基数」。K 线和复盘页图表一样：同花顺接口只给到首板日之后一个月（16–22 根，`/api/kline` 的「后 30 根」实际到不了），这段时间内没触发的算没有兑现点。
- 选入条件（兑现点明显不合理）：**卖早**＝兑现点当天涨停、后一天还是涨停；**卖晚**＝兑现点前一天不是涨停（连板断了至少一天才提示）。断板当天提示、最后一板提示算合理，不选；断板当天提示、次日又涨停的反包也不选（用户定：当天不涨停算合理）。涨停＝收盘封死（`limit-up-list.js` 的 `createSealedChecker`，同花顺涨停池口径）；查不到涨停名单的不选入，日志里报 `!!!`。
- 三板低开的不要（2026-12-02 用户定）：三板开盘价低于二板收盘价（开盘涨幅 < 0%，平开保留）的去掉，`--keep-low-open` 保留。`volumeExit.thirdBoardOpenPct` 记着三板开盘涨幅。
- `volumeExit`：`date` 兑现点、`dayAfterFirstBoard` 首板后第几根（2 = 三板那天）、`rule` 按哪条触发（首板基数 / 一二板均量基数 / 此前最大量）、`ratio` 量比、`factor` 门槛或倍数、`earlyShare` 一二板较大量 ÷ 首板前最大量、`prevDate`/`prevSealed`、`daySealed`、`nextDate`/`nextSealed`（兑现点是最后一根时为 null）、`match` 卖早还是卖晚。
- 2026-12-01 跑（基数 × 1.8）：449 条里 381 条有兑现点（按基数触发 82 条）；断板当天提示 121、最后一板提示 85、断板当天提示次日反包 40 算合理，选中 135 条（卖早 120，卖晚 15）。
- 2026-12-02 跑（去掉三板低开）：451 条里 381 条有兑现点，选中 120 条（卖早 106，卖晚 14），另有 15 条三板低开的去掉了。
- `四连板及以上_单个吸筹量堆.json`（2027-01-01 用户要求，`npm run four-board-single-pile`）：首板前只有一个吸筹量堆的票——前面没有量堆，或者紧挨着的是兑现量堆；量堆按默认参数、只看首板前的 K 线，加 `singlePile` 字段。
- `四连板及以上_没有兑现点.json`（2026-12-02 用户要求）：图表上一直没触发兑现点的票，不看三板是否低开。`noVolumeExit`：`barsAfterFirstBoard` 首板后图表上有几根 K 线、`lastDate` 最后一根的日期、`ongoing` 首板到现在不满一个月（后面还可能触发，重跑后可能移出）。2026-12-02：70 条。

## 34. 盘口回放数据（2026-12-05）

复盘页「分时回放」用的报价簿快照和委托队列，来自付费数据服务（用户已订阅 paid 档）。`.env` 填 `PANKOU_BASE_URL`、`PANKOU_USER_AGENT`、`PANKOU_TIER`（见 `.env.example`），这些值不进仓库、不打印。

- `pankou.js`：下载（排队，间隔 ≥ 0.3 秒）、解压、解析；`GET /api/pankou?code=&date=` 返回帧列表和委托队列（gzip 后一天约 150–200 KB），没有数据时 `status_code: 1`，页面退回通达信分笔。
- 帧：`[时间 HHMMSS, 最新价(厘), 这一帧成交量(手), 方向 0 买 1 卖 2 中性, 盘口变化 [[价(厘), 0 买设 1 卖设 2 删买 3 删卖, 手]]]`；队列：`[时间, [[0 买 1 卖, 价(厘), 总量, [前 50 笔手数]]]]`。
- 缓存：`reports/pankou-cache/<代码>/<日期>.json.gz`，已收盘的日子不重取；改解析逻辑时把 `CACHE_VERSION` 加一。
- 能取到 2023 年及以后（更早没试）；沪深主板、创业板有，北交所 404。

## 35. 来不及买的票（2026-12-06）

用户的买点是冲到 +8% 直接扫板，股价突破 +6% 时收到通知开始盯盘（约 2 秒准备 + 3 秒一帧）。`npm run quick-seal-cases`（`--no-upload` 只写本地）从「四连板及以上」（一进二，买入日 = 二板）和「二进三五连板及以上」（二进三，买入日 = 三板）里，按买入日盘口快照（第 34 节）挑出三类，各写一个 daily-review 文件，两个来源混在一起：

- `来不及买_6点后5秒内封板.json`：连续竞价里第一次从 +6% 以下突破到 +6% 及以上后 5 秒内（含）封死涨停，之后不开板。快照约 3 秒一帧，5 秒内基本等于下一帧就封。
- `来不及买_8点下一笔封板.json`：最后封死涨停的那笔成交，前一笔还在 +8% 以下，之后不开板。
- `来不及买_8点高开秒封.json`：9:25 开盘 +8% 及以上、没到涨停，开盘后没有低于开盘价的成交，9:30:09 前封死，之后不开板。

封死 = 最新价是涨停价且卖盘一档都没有；不开板 = 从封死那一帧到 14:57 一直封死、之后成交（含 15:00）都在涨停价。涨停价 = 昨收 × 1.1（ST 1.05）四舍五入到分。每条记录加 `quickSeal`：来源、买入日、昨收、涨停价、开盘涨幅、突破 6% 的时间、封板时间、突破到封板的秒数、封板前一笔涨幅、开盘到封板的最低涨幅、封板那一刻和 14:57 前的买一封单（手）。全部样本的明细写 `reports/quick-seal-cases.detail.json`。

2026-12-06 首次跑：510 条都有盘口数据，买入日封死到收盘 488 条；三类分别 1、12、10 条。突破 6% 到最终封死的秒数：≤5 秒 1 条、6–10 秒 6 条、11–30 秒 23 条。

## 36. 买点规则回测：8% 扫板 vs 卖单总额（2026-12-06）

`node buy-rule-backtest.js [--amount 100000] [--delay 5] [--until 103059]`，样本是一进二回测 2024–2026（5472 条），数据是买入日盘口快照（只取报价簿，`getPankou(..., { withQueue: false })`，缓存里 queue 记为 null，回放要队列时再补取）。明细 `reports/buy-rule-backtest.json`，汇总日志 `reports/buy-rule-backtest.log`。

- 规则：S8＝最新价第一次 ≥ +8%；T1000 / T2000 / T3000＝没封死且卖一到涨停价的卖单总额 < 1000 / 2000 / 3000 万（涨停价不在显示的 20 档里时算不出来，不触发）。信号只看 9:30–10:30:59。
- 执行：信号后 5 秒之后的第一帧，挂涨停价买 10 万元、逐档吃到涨停价；吃不到的部分排队，之后开板才按涨停价成交（逆向选择）。卖出沿用样本的 `pnl.sellPrice`。
- **样本偏差**：一进二回测只收二板日 10:30 前摸到涨停价的票，冲到 8% 却没摸到涨停的假突破不在里面，S8 会被高估（S8 在样本里 100% 触发）。
- 2026-12-06 结果（全部）：S8 买到的收益均值 +0.60%（立即买到 76%，均值 +1.01%；排队开板才买到 18%，均值 −1.15%；没买到 6%，这些票样本收益均值 +6.24%）。T1000 / T2000 / T3000 买到的收益均值 +0.04% / +0.27% / +0.60%，开板才买到的比例 30% / 23% / 18%。卖单总额规则没有比 8% 扫板好，阈值越小越差，主要是排队后开板才成交的比例更高。三年方向一致。
