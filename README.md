# AI Bitget Trader

**Zero-Dependency Multi-Asset Autonomous Trading & Real-Time Sentinel Framework for Bitget USDT-M Perpetuals**  
*(Crypto · US Equities / ETFs · Gold)*

Built with Node.js native TypeScript and zero third-party `npm` dependencies, inspired by stateless isolated-session LLM trading architectures (`say` + rolling `memo`) combined with deterministic local risk guardrails and exchange-side protective orders.

---

## Architecture

```text
+-----------------------------------------------------------------------+
|                       Real-Time Sentinel (src/sentinel.ts)            |
|  10s Public Market Poll -> Price Alerts / Volatility Spikes / Timer   |
+-----------------------------------+-----------------------------------+
                                    | Triggers on signal or candle close
                                    v
+-----------------------------------------------------------------------+
|                     AI Reasoning Engine (src/prompt.ts + llm.ts)      |
|  Closed Candles + Live Mark/Funding + Account Snapshot + Rolling Memo |
|                     -> Strict Structured JSON Decision                |
+-----------------------------------+-----------------------------------+
                                    | Raw AI Proposal
                                    v
+-----------------------------------------------------------------------+
|                    Deterministic Risk Guard (src/risk.ts + sizing.ts) |
|  Whitelist · Leverage Cap · Pre-Liquidation SL Clamp · Margin Budget  |
|  Max Concurrent Positions · Equity Circuit Breaker · Lot Precision    |
+-----------------------------------+-----------------------------------+
                                    | Approved & Sized Orders
                                    v
+-----------------------------------------------------------------------+
|               Bitget Execution Layer (REST v2 or Agentic MCP)         |
|  Isolated Margin · Hedge/One-Way Auto-Detect · Server-Side TP / SL    |
+-----------------------------------------------------------------------+
```

---

## Key Features

- **Multi-Asset USDT-M Perpetual Universe**: Supports major Crypto (`BTC`, `ETH`, `SOL`, `DOGE`, `XRP`, `SUI`), US Stock/ETF RWA Perpetuals (`NVDA`, `TSLA`, `AAPL`, `QQQ`), and Gold Perpetuals (`PAXG`, `XAU`) out of the box via configurable `SYMBOLS`.
- **Deterministic Risk Guardrails** (enforced locally — never overridable by the LLM):
  - **Isolated Margin Enforcement**: Automatically switches symbols to `isolated` margin before opening.
  - **Hard Leverage Ceiling**: Clamps requested leverage to `MAX_LEVERAGE` and the exchange's per-contract limit.
  - **Pre-Liquidation Stop-Loss Clamping**: Rejects trades without a valid stop-loss (when `REQUIRE_STOP_LOSS=true`) and tightens stop-loss distances that exceed `85% / leverage` so exchange-side stops trigger before isolated liquidation.
  - **Exchange Precision & Min-Notional Verification**: Aligns order sizes and trigger prices to Bitget `minTradeUSDT`, `minTradeNum`, `sizeMultiplier`, `pricePlace`, and `priceEndStep`.
  - **Portfolio & Circuit Breaker Limits**: Caps `MAX_CONCURRENT_POSITIONS`, limits total margin allocation (`MAX_MARGIN_USAGE_PCT`), handles reverse-position close-before-open ordering, and blocks new entries if equity drops below `MIN_EQUITY_STOP_USDT`.
- **Dual Operation Modes**:
  1. **Standalone CLI Mode (`src/cli.ts`)**: Direct Bitget REST API v2 execution with `dry_run`, official Bitget Demo (`BITGET_DEMO=true` / `paptrading: 1`), or live trading, plus `gemini`, `openai`-compatible, `cli`, and `mock` LLM backends.
  2. **Bitget Agentic MCP + Real-Time Sentinel Mode (`src/sentinel.ts`)**: Pair with Bitget's OAuth-based Agentic Account (`https://agent.bitget.com/mcp`) and the lightweight `10s` background market sentinel for near-zero idle token overhead.
- **Zero Dependencies**: Runs directly on Node.js 22+ (`v26` tested) using built-in `fetch`, `node:crypto`, and `node:test`.

---

## Quick Start

### 1. Clone & Configure

```bash
git clone https://github.com/ZQJ261710/ai-bitget-trader.git
cd ai-bitget-trader
cp .env.example .env   # On Windows PowerShell: Copy-Item .env.example .env
```

Edit `.env` with your configuration:
- **Exchange Credentials**: Create a dedicated Bitget sub-account API key with **Futures Trade + Read-Only** permissions only (**never** enable Withdraw or Transfer, and bind an IP whitelist). For Bitget Demo trading, set `BITGET_DEMO=true`.
- **AI Provider**: Choose `LLM_PROVIDER=gemini` (`GEMINI_API_KEY`) or `LLM_PROVIDER=openai` (`OPENAI_BASE_URL`, `OPENAI_API_KEY`, `OPENAI_MODEL`).
- **Safety Default**: `RUN_MODE=dry_run` is enabled by default so you can verify signals and risk checks before switching to `RUN_MODE=live`.

### 2. Commands

```bash
# 1. Inspect contract specs, minimum notional thresholds, and margin requirements (plus account check if keys are set)
node src/cli.ts check

# 2. Run a zero-cost dry-run cycle (live Bitget candles + mock AI decision)
node src/cli.ts once --dry-run --mock

# 3. Run a single live-AI dry-run cycle (prints AI reasoning, risk checks, and simulated sizes)
node src/cli.ts once --dry-run

# 4. Run according to .env RUN_MODE (single shot or scheduled candle-close loop)
node src/cli.ts once
node src/cli.ts loop

# 5. Start the lightweight real-time market sentinel (single poll test or continuous watcher)
node src/sentinel.ts --once
node src/sentinel.ts

# 6. Emergency close all open USDT-FUTURES positions (dry-run preview unless --live is passed)
node src/cli.ts close-all --live

# 7. Run unit tests
node --test tests/*.test.ts
```

---

## Bitget Agentic MCP + Real-Time Sentinel

If you prefer **zero manual API keys** via Bitget's OAuth-isolated **Agentic Account**:

1. Add the Bitget remote MCP endpoint to your AI client's `mcp_config.json`:
   ```json
   {
     "mcpServers": {
       "bitget": {
         "url": "https://agent.bitget.com/mcp"
       }
     }
   }
   ```
2. Complete the browser OAuth flow for your dedicated Agentic sub-account.
3. Configure `data/sentinel.json` with target `priceAlerts`, `spikeThresholdPct` (default `1.5%` / `5m`), and `maxPatrolMinutes` (default `60m`), then run `node src/sentinel.ts` as a background watcher to trigger AI reviews only on meaningful market moves or scheduled check-ins.

---

## Risk Disclaimer

This software is provided for **educational, research, and experimental automation purposes only** and does not constitute financial or investment advice. Leveraged perpetual futures carry substantial risk of rapid capital loss. Always validate strategies in `dry_run` or demo environments, use isolated sub-accounts with strictly bounded capital, and never expose live credentials in prompts or version control.

## License

MIT
