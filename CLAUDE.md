# stock_replay 项目说明（给 Claude Code 和新机器）

> 2026-11-29 写入。用户换开发机后不迁移 Claude 的本地记忆，以本文件和仓库里的文档为准。本仓库是**公开仓库**：这里和任何提交里都不能出现密钥、口令、cookie、token、账号名。

## 回答和协作约定

- 所有回答用**简体中文**；代码、命令、文件名保持原样。
- 提交身份：`git -c user.name=Chilisauce1212 -c user.email=chilisauce1212@outlook.com commit ...`，提交信息末尾带 Co-Authored-By 等署名行（按当前会话给的）。
- **每次 `git push` 前单独问用户**，上一次同意不延续；「提交」≠ 推送。部署（`deploy/deploy.sh`）也是对外操作，先说清楚再做。
- 凭据文件不提交、不打印内容、不贴进对话或记忆（见下面「不进 git 的文件」）。
- 9222 端口的 Chrome 属于别的程序，**不要连**（连上会卡住它）；本项目的专用有界面 Chrome 是 **9223**。不截桌面截图。
- 开发机（家里的笔记本 alien-server）上 **3000** 端口是常驻的网站服务（对外 `https://stock.onecontext.cloud`，由 `D:\workspace\autostart` 守护），不要随手停它；改了 `server.js` 或它用到的模块后用 `autostart restart stock-replay` 重启。自己测试用 **3100**（`PORT=3100 node server.js`），测完关掉。
- 改软路由的 `stock-replay` 容器、系统配置、OpenClash、网络和防火墙前先问用户；阿里云上还有用户别的服务（new-api、nginx、yicijing-usage、cloudflared、ai-bark、Bark 调试页），不要动。
- 花钱的操作（大模型批量判断、重跑大量新闻）先估算费用、问用户；费用如实报告。
- 指标用市场通用口径：**涨停 = 收盘封死**（同花顺/问财涨停池口径），「收盘价等于涨停价但没封死」不算。新定义特征先确认是不是通用口径。
- 题材、分化等辅助判断只做「可点开查证的提示」，不要把模型判断直接替换进分类。
- `daily-review/`（复盘页数据）只保留这些文件：一进二回测 2024/2025/2026、二进三回测 2024/2025/2026、二进三五连板及以上、今日候选、四连板及以上、连板股票.json，外加用户要的四连板及以上_一二板放量.json、四连板及以上_兑现点不合理.json、四连板及以上_没有兑现点.json、四连板及以上_单个吸筹量堆.json（这四个不在每日更新里，手动跑 `npm run four-board-early-volume`、`npm run four-board-volume-exit`、`npm run four-board-single-pile` 生成），以及来不及买_6点后5秒内封板.json、来不及买_8点下一笔封板.json、来不及买_8点高开秒封.json（`npm run quick-seal-cases`，见 `NPM_COMMANDS.md` 第 35 节）。新的检验不要默认生成新的 daily-review 文件，先问用户。

## 项目是什么

A 股打板复盘工具：生成「一进二」等回测用例和每日复盘数据，在网页上逐只回放 K 线练习买卖（`public/replay.html`），并做新闻、题材、量能等辅助判断。

- 网站：`server.js`（Express，`npm start`，端口读 `PORT`，默认 3000）。页面在 `public/`，复盘页 `public/replay.html`，量堆指标 `public/volume-pile.js`。线上还有 Render 部署（从 GitHub 拉代码）。
- 分时图（2026-12-01）：复盘页双击日 K（手机点信息栏的「分时」按钮）看那一天的分钟走势，`/api/intraday`（`intraday.js`）把通达信逐笔（`tdx_tick.js`）按分钟汇总，已收盘的日子存 `reports/intraday-cache/`。只能看已揭晓的 K 线。价格是当时成交价（不复权），昨收用前一交易日真实收盘，除权日按日 K 涨幅折算。个别通达信服务器对某些日期会读超时，分时图把单次超时设成 2.5 秒后换服务器。分时图右侧有成交分布（各价位成交量，按主动买卖分色）。**分时回放**（2026-12-05）：主图「分时回放」或分时图里「回放下一天」；看已揭晓的某天时点「回放这天」从开盘重放那一天（不揭晓新 K 线、不把票记为已决定）。按帧放下一根还没揭晓的日 K：优先用付费的盘口快照（`pankou.js` + `/api/pankou`，报价簿约 3 秒一帧、带真实时分秒，买卖委托队列前 50 笔；地址和客户端标识在 `.env` 的 `PANKOU_*`，不进仓库；解析好的存 `reports/pankou-cache/`），右边显示五档盘口、买一 / 卖一队列和成交明细；没有盘口数据的日子（北交所、没配置）退回通达信分笔（时间只到分钟）。2026-12-05 核对：盘口帧的成交和通达信分笔逐笔一致；报价簿每帧只记变化的档位，要逐帧累积（接入文档的单帧重建不对）；成交方向字段要沿用上一帧，2 是主动买、1 是主动卖（文档写反了）；集合竞价时买一 = 卖一 = 虚拟匹配价，连续竞价时同价位才互删；封死涨跌停时队列里对手盘是价格为 0 的占位记录。**集合竞价**（2026-12-06）：报价簿里价格为 0 的明细是未匹配量（0 设未匹配买、1 设未匹配卖、2 / 3 清零，增量、要沿用；接入文档 7.5 节按单帧算是错的），9:25 那一帧清掉后铺满真实盘口；回放的「竞价阶段」开关（默认开，记在浏览器里）开着从 9:15 放，五档的买一 / 卖一是匹配价和匹配量，未匹配量放在买二或卖二（价格写匹配价，不另外标注），成交明细列出匹配量的每次变化（数量白色，不另外标注），关掉从 9:30 开始（9:25 开盘那笔已放出）。开关在分时图标题栏，平时看分时图也生效：开着时分时图前面多画 9:15–9:24 的匹配价走势（浅紫色线，要取盘口数据），开盘和收盘竞价时段加半透明背景。竞价的量（2026-12-29）：量柱栏里画开盘、收盘竞价的已匹配（蓝）和未匹配（叠在上面，红＝买、绿＝卖），每 15 秒取一帧，开盘、收盘各用独立刻度，不能和盘中的量柱比高低；回放时只画已放出的帧。委托队列里 0 手的挂单（已撤单的空位）不显示。速度从 1 帧 / 3 秒到 60 分钟 / 秒，可 ±1 帧（↓ / ↑）、±1 分（→ / ←），可记一笔买入、一笔卖出（回放里买过的要到下一个交易日才能卖）；还没点买入 / 空仓的票一开始回放就按回放处理（记为已决定）；放完或点「结束回放」后这根日 K 才揭晓（等于一次「快进」），中途关掉则作废。回放时价格刻度固定为跌停到涨停、时间轴固定全天、成交分布和累计量都只算到当前时刻，不能泄露后面的走势，改这部分时要保持。右侧盘口和成交明细可切换手数 / 金额（按当时价格，记在浏览器里），委托队列只用手数；点五档打开「全部盘口」浮窗（最多各 20 档，跟着回放更新）；成交明细不单列买卖，数量红＝主动买、绿＝主动卖、白＝中性。回放的买卖点只存在页面内存里，刷新就没了，和每日复盘「买入」按钮的盈亏统计是两套。
- 数据存储：Cloudflare R2（`r2-storage.js`，`.env` 配 R2）。`daily-review/` 是 R2 的本地副本；`reports/` 是本地缓存和中间产物（新闻正文缓存很大）。
- 每日更新：`daily-update.js`（步骤写在文件头注释）：今日候选（2026-12-04 由「今日首板」改名：当天首板 + 一字板二板，含新闻判断、自由流通市值；一字板二板的新闻按首板日取，只看首板当天及之前的，采集、判断、页面显示都是）→ 当年一进二回测 → 四连板及以上 → 二进三回测 → 可转债名单、连板情绪周期 → 新闻事件归题材 → 新闻日历 → 清理 R2 旧备份。
- 盯盘分组页（`public/watch-groups.html`）的可疑检测（2026-12-30）：`public/board-check.js` 把自选里的票和计划日前一个交易日的二板及以上比对（新闻题材、涨停原因、重要新闻标题、手写分组名），分红、黄、折叠三档，只提示不屏蔽；数据来自 `/api/news-calendar`，不调大模型。本地量化的 9:15 推送也用这个文件，改接口（`snapshot` / `check`）前先告诉量化会话。
- 主要脚本分工见 `NPM_COMMANDS.md`（每个 npm 命令一节）；选股方法 `STOCK_PICK_METHOD.md`；卖点规则 `REVIEW_PNL_RULES.md`；量堆指标 `VOLUME_PILE_INDICATOR_PLAN.md`；模式说明 `MODE.md`；R2 配置 `R2_SETUP.md`。

## 三处部署，谁是主

| 位置 | 作用 | 怎么跑 |
| --- | --- | --- |
| 开发机（Windows，家里的笔记本 alien-server） | **做主**（2026-11-30 起）：交易日 21:00 跑每日更新；也是写代码、做分析、浏览器实测的地方；常驻网站（3000 端口，经 SSH 反向隧道和阿里云 nginx 对外）和 R2 本地镜像（`r2-mirror.js`，见 `NPM_COMMANDS.md` 第 32 节） | `D:\workspace\autostart` 里的 `stock-daily`（`stock-daily.ps1` 跑 `run-coordinator.js --role primary --host alien-server`）、`stock-replay`、`r2-mirror`、`stock-tunnel` |
| 家里软路由 `/mnt/sata2-4/stock_replay`（Docker 容器 `stock-replay`，node:20） | 原来做主；2026-11-30 起 21:00 每日更新的 cron 已注释掉（`router-setup.sh` 重跑会加回来，要再注释）；盯盘自选同步（9:14）、同花顺登录（8:30）仍在这里 | cron（已停）`docker exec stock-replay sh /app/deploy/run-daily.sh` |
| 阿里云 `/root/stock_replay` | **兜底**：22:30 systemd 定时器；21:15 watchdog 查有没有开始；Bark 调试页；nginx 反代 `stock.onecontext.cloud` 到笔记本 | `stock-replay-daily.timer` / `stock-replay-watchdog.timer` / `stock-replay-bark-debug.service` |

- 主备不会重复跑：`run-coordinator.js` 在 R2 `run-status/<交易日>.json` 抢运行标记，2 分钟心跳，15 分钟没心跳算挂（`--stale-minutes` 可调）；共享缓存经 `state-sync.js` 增量同步（R2 `state/v2/`）。跑完 Bark 推送一句话结果。
- 查每日更新：先看笔记本 `D:\workspace\stock_replay\reports\daily-update-YYYYMMDD.log`（末尾 `__DONE__ 退出码 N`；CPU 采样在 `D:\workspace\autostart\logs\daily-cpu-YYYYMMDD.csv`，`autostart logs stock-daily` 看汇总），再看软路由、阿里云同名日志（R2 `run-status/<交易日>.json` 记着是哪台跑的）。手动重跑：`powershell -File D:\workspace\autostart\stock-daily.ps1 -Now`。汇总全 ✓ 也要搜 `!!!` 和「后续步骤有 N 项失败」（自由流通市值失败不会让汇总变 ✗）。
- 自由流通市值没补全：`npm run free-float -- --today --upload`，再 `npm run free-float -- --upload`，直到「还剩 0 条没查」。
- **更新代码**：开发机提交后 `sh deploy/deploy.sh [aliyun|router|all]`，只传 git 当前提交（`git archive HEAD`），不动数据、`.env`、登录状态；软路由首次部署先跑 `deploy/router-setup.sh`。ssh 用 `$HOME/.ssh/id_ed25519`，软路由经阿里云 frp 跳转（见脚本）。
- 软路由的 R2 走 OpenClash 代理（`.env` 的 `R2_PROXY`），代理节点卡住时 `r2-storage.js` 会经 mihomo 控制接口换节点再直连。软路由 R2 慢时先查 OpenClash 和覆写。
- 盯盘提醒 2026-11-24 起由阿里云 ai-bark（另一个仓库）做；软路由交易日 9:14 跑 `deploy/run-watch-sync.sh` 把同花顺自选同步过去，8:30 `ths-qr-login.js --if-needed` 维持同花顺登录（扫码登录 30 天）。两边不要同时盯。

## 新开发机从零部署

1. 装 Git for Windows、Node 20（三处部署都是 Node 20）、Python 3（可选）、Chrome。
2. `git clone https://github.com/Chilisauce1212/stock_replay.git`，`npm ci`，`npx playwright install chromium`。
3. 放好不进 git 的文件（从旧机器或服务器经局域网/U 盘拷，不经过聊天和网盘）：

   | 文件 | 用途 | 哪里有 |
   | --- | --- | --- |
   | `.env` | R2、大模型 API、Bark 等配置（字段名见 `.env.example`） | 开发机、软路由、阿里云各一份，内容按机器不同（例如阿里云 `PORT=3100`、软路由有 `R2_PROXY`） |
   | `reports/wencai-state.json` | 问财 headless 登录状态（查涨停原因、自由流通市值） | 开发机、软路由、阿里云 |
   | `reports/ths-state.json` | 同花顺网页登录 cookie（盯盘读自选） | 软路由 |
   | `reports/bark-debug.pass` | 阿里云 Bark 调试页密码 | 阿里云 |

4. 9223 专用 Chrome：用单独的用户数据目录启动有界面 Chrome，`--remote-debugging-port=9223`；`npm run wencai-login` 会打开它，登录问财后把登录状态导出到 `reports/wencai-state.json`，再 scp 到软路由和阿里云的 `reports/`。问财登录状态会过期，日志出现「问财要求登录」或「问财登录 N 天后过期」时重做。
5. 需要本地数据时 `npm run download:r2`（下载到 `test-cases/`、`daily-review/`）。
6. 本地看页面：常驻服务在 3000；测试用 `PORT=3100 node server.js`，playwright 无头浏览器验证，测完关掉。

## 改代码的坑

- Windows 上仓库文件是 **CRLF**。用 sed/脚本批量改会把换行变成 LF，改完检查并转回 CRLF。
- 服务器内存小：阿里云 service 设了 `NODE_OPTIONS=--max-old-space-size=1100`、MemoryMax；软路由容器 3 GB。大缓存（如 `news-body-cache.json` 两百多 MB）不要整份反复重写，`news-body.js` 用 journal 追加 + 流式落盘。
- 端口一律读 `PORT`（阿里云 3000 被别的服务占用）；服务器上不能指定 Playwright 的 `channel: 'chrome'`。
- 同花顺会把新闻从时间线撤掉：新闻缓存只增不减，改窗口、补数据走 `mergeNewsEntry`，不要删了重取。
- 同花顺 K 线接口偶尔返回错的成交量，刷新即可。`fetchThsKlineData` 一次约 350 根，只给到指定日期之后一个月；`/api/kline` 取前 500、后 30，所以首板后实际只有 16–22 根。
- 新闻判断窗口是三天（`NEWS_TRADING_DAYS=3`），不要改回。更新到今天就包含今日候选的新闻判断。
- 不逆向、不伪装绕过网站风控（同花顺登录页、微信公众号文章在机房 IP 下的验证等）。

## 已检验过的结论（改规则前先看）

样本口径：一进二 = 二板日 10:30 前（含）在涨停价有成交、非一字、**竞价涨停开盘不买**（`yijiner-cases.js` 逐笔重建）。旧问财样本偏乐观，不再使用。卖点按 `REVIEW_PNL_RULES.md`。

- **量能提示**（复盘页「量堆设置」，默认开）：用 2024–2026 一进二二板封住后、三板起的持有日检验。当天量 ÷ 图表已加载 K 线（约 350 根，不随拖动缩放变）此前最大量 ≥ 0.8：次日继续涨停约 34%（没触发约 43%），5 日最低中位约 −11%（约 −7%），三年方向一致；是「风险变大」提示，不是必卖。一二板较大量到首板前最大量 0.6–1.0 倍时门槛提到 1.0。开关「一二板放量按基数 ×倍数」（2026-12-01 起默认开、倍数默认 1.8，用户定的，1.8 没有单独检验过）：首板到首板前最大量 0.8 倍用首板量当基数，只有二板到 0.8 倍用首板、二板平均量。不要用四连板样本检验卖点（幸存者偏差）。
- **量堆吸筹/兑现分类没有区分度**；只有活跃度（近 20 日均量 / 常态量、近 60 日放量天数）三年同向且效果小，只适合排序或排除冷门票。兑现区间：低点到高点 ≥ 阈值（默认 25%，可调）。
- **新闻**：有没有重要新闻单独看几乎没区分；只有「政策/行业利好」两类的偏差。题材当天同题材 2–6 家（第一概念）、梯队 1–3 只较好；独苗和过热偏差。
- **情绪**：涨停家数比连板高度更有用；20 日新高日偏差，涨停 ≥110 且高度回落较好。阈值都是看数据定的，没有样本外检验，只当参考。
- 首板前两个月涨停天数、题材批量首板大小：都不适合做硬过滤。
- 选股、卖点、样本口径的改动都要先问用户。
