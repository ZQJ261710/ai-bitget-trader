# AI Bitget Trader（15U 多资产合约实测框架）

基于 `Imontlaji/ai-fx-contest` 的“无状态 AI JSON 决策 + `memo`/`say` 复盘记忆 + 本地确定性风控与执行”隔离架构，专为 **Bitget USDT-M 永续合约** 打造，默认支持 **主流加密货币（BTC/ETH/SOL/DOGE/XRP/SUI）+ 美股/ETF（NVDA/TSLA/AAPL/QQQ）+ 黄金（PAXG/XAU）**。**零第三方 npm 依赖**，直接由 Node.js v26 原生 TypeScript 运行。

---

## 1. 安全配置（必看）

1. **在 Bitget 开一个独立子账户**，只划转你准备用于实验的 **15 USDT**，与主资金彻底隔离。
2. **创建 API Key 时严格限制权限**：
   - ✅ 仅勾选 **合约交易（Futures Trade）** 与只读权限；
   - ❌ **严禁勾选** 提币（Withdraw）、划转（Transfer）、现货交易等无关权限；
   - ✅ 强烈建议绑定 **本机出口 IP 白名单**。
3. **绝对不要把 API Key / Secret / Passphrase 发到聊天窗口或提交到 Git**。
4. 如需先跑 Bitget 官方**模拟盘**：在 Bitget 网页切换至模拟交易生成专用模拟盘 API Key，并在 `.env` 中设置 `BITGET_DEMO=true`（程序会自动附带 `paptrading: 1` 请求头）。

---

## 2. 快速开始

```powershell
# 1. 进入项目目录
cd C:\Users\zqj20\.gemini\antigravity\scratch\ai-bitget-trader

# 2. 复制环境变量模板并填写密钥（可用记事本或 VS Code 打开 .env）
Copy-Item .env.example .env
```

在 `.env` 中按需填写：
- `BITGET_API_KEY` / `BITGET_API_SECRET` / `BITGET_API_PASSPHRASE`
- AI 模型配置：`LLM_PROVIDER=gemini`（填 `GEMINI_API_KEY`）或 `LLM_PROVIDER=openai`（填兼容接口 `OPENAI_BASE_URL` / `OPENAI_API_KEY` / `OPENAI_MODEL`）。
- 默认 `RUN_MODE=dry_run`，先模拟跑通再自己改 `RUN_MODE=live`。

---

## 3. 常用命令

> 注意：Windows PowerShell 若策略限制了 `npm.ps1`，请直接用 `node ...` 运行以下命令，无需 `npm`。

```powershell
# 1. 币种门槛与 15U/30x 可行性体检（若已填 Bitget 密钥会同时校验余额与持仓）
node src/cli.ts check

# 2. 跑一轮模拟测试（拉取真实行情 + mock AI，不消耗 AI Token，不发真单）
node src/cli.ts once --dry-run --mock

# 3. 跑一轮真实 AI 决策的 dry-run（查看 AI 输出、风控拦截与拟下单数量）
node src/cli.ts once --dry-run

# 4. 按 .env 的 RUN_MODE 执行单轮（若 RUN_MODE=live 会真实下单）
node src/cli.ts once

# 5. 按 GRANULARITY（默认 4H）收盘自动定时循环运行
node src/cli.ts loop

# 6. 紧急全平所有 USDT-FUTURES 持仓（默认预览，加 --live 才真正市价平仓）
node src/cli.ts close-all --live

# 7. 运行单元测试
node --test tests/core.test.ts
```

---

## 4. 15U + 最高 30x 实盘风控说明

本地代码已写死多层硬风控，AI 无法突破：
1. **强制逐仓（Isolated）**：开仓前自动切换逐仓模式，单个币种极端插针爆仓不会连累其余保证金。
2. **硬锁定最高 30x 杠杆**：`.env` 中 `MAX_LEVERAGE=30`（也可随时下调），且受单个合约上限约束。
3. **止损与强平缓冲校验**：默认 `REQUIRE_STOP_LOSS=true`，无有效止损拒绝开仓；若 AI 给出的止损距离超过 `85% / leverage`（即可能先触发强平再触发止损），本地风控会自动收紧止损价到安全区以内，并随开仓单一起下到 Bitget 服务器端。
4. **手续费提示与最小下单门槛**：Prompt 会实时注入各币种 `minTradeUSDT` / `minTradeNum` 与 10x/30x 最低保证金要求，并提醒 AI 20x–30x 高杠杆下往返 Taker 手续费（~0.12% × 杠杆）占比极高。
5. **净值熔断**：当账户总净值跌破 `MIN_EQUITY_STOP_USDT`（默认 `3` USDT）时，本地直接封锁所有开新仓请求，仅允许平仓。
6. **并发与保证金上限**：最多同时持有 `MAX_CONCURRENT_POSITIONS`（默认 `3`）个仓位，总占用不超过可用保证金的 `MAX_MARGIN_USAGE_PCT`（默认 `85%`）。

---

## 5. 方案 1：小哨兵 + Bitget Agentic MCP 准实时盯盘

`src/sentinel.ts` 是一个零成本的轻量行情哨兵，可由 AI 放在后台任务中每 10 秒轮询一次 Bitget 公开行情（平时不消耗大模型额度）：

- 触发条件（满足任一即唤醒 AI）：
  1. `PRICE_ALERT`：命中 `data/sentinel.json` 中预设的突破/跌破/止损邻近价位；
  2. `VOLATILITY_SPIKE`：5 分钟内任意监控币种波动幅度达到阈值（默认 `1.5%`）；
  3. `ROUTINE_CHECK`：达到例行巡检间隔（默认 `60` 分钟）。
- 手动单次测试：`node src/sentinel.ts --once`
