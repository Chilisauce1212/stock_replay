# stock_replay

A 股打板复盘工具：生成「一进二」等回测用例和每日复盘数据，在网页上逐只回放 K 线练习买卖，并做新闻、题材、量能等辅助判断。

- 项目说明、部署方式、协作约定、已检验的结论：[CLAUDE.md](CLAUDE.md)
- npm 命令逐个说明：[NPM_COMMANDS.md](NPM_COMMANDS.md)
- R2 配置：[R2_SETUP.md](R2_SETUP.md)；选股方法：[STOCK_PICK_METHOD.md](STOCK_PICK_METHOD.md)；卖点规则：[REVIEW_PNL_RULES.md](REVIEW_PNL_RULES.md)

快速开始（Node 20）：

```sh
npm ci
npx playwright install chromium
cp .env.example .env   # 填 R2 等配置，不要提交
npm run download:r2    # 可选：拉本地数据
npm start              # http://localhost:3000/replay.html
```

每日更新在服务器上自动跑（家里软路由 21:00 做主、阿里云 22:30 兜底），开发机不跑，详见 CLAUDE.md。
