import { granularityToMs } from "./env.ts";
import { minMarginRequired, minNotionalRequired } from "./sizing.ts";
import type {
  AccountSnapshot,
  Candle,
  Config,
  ContractInfo,
  PositionInfo,
  TickerInfo,
  TraderState,
} from "./types.ts";

function formatTsUtc(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

export function buildPrompt(params: {
  config: Config;
  state: TraderState;
  account: AccountSnapshot;
  positions: PositionInfo[];
  contracts: Map<string, ContractInfo>;
  tickers: Map<string, TickerInfo>;
  candlesBySymbol: Map<string, Candle[]>;
  nowMs?: number;
}): string {
  const { config, state, account, positions, contracts, tickers, candlesBySymbol } = params;
  const nowMs = params.nowMs ?? Date.now();
  const granMs = granularityToMs(config.granularity);

  const posText =
    positions.length === 0
      ? "- 无持仓（空仓）"
      : positions
          .map((p) => {
            const slText = p.stopLossPrice ? `止损=${p.stopLossPrice}` : "止损=未挂单";
            const tpText = p.takeProfitPrice ? `止盈=${p.takeProfitPrice}` : "止盈=未挂单";
            return `- ${p.symbol} | ${p.holdSide.toUpperCase()} | 数量=${p.total} | 开仓均价=${p.openPriceAvg} | 标记价=${p.markPrice} | 杠杆=${p.leverage}x (${p.marginMode}) | 占用保证金=${p.marginSize.toFixed(2)}U | 浮盈=${p.unrealizedPL.toFixed(3)}U | 强平价=${p.liquidationPrice || "N/A"} | ${slText} | ${tpText}`;
          })
          .join("\n");

  const contractRows = config.symbols
    .map((sym) => {
      const c = contracts.get(sym);
      const t = tickers.get(sym);
      if (!c || !t) return `- ${sym}: 数据缺失`;
      const refPrice = t.markPrice || t.lastPr;
      const minNotional = minNotionalRequired(refPrice, c);
      const minMargin10x = minMarginRequired(refPrice, Math.min(10, config.maxLeverage, c.maxLever), c);
      const minMarginMax = minMarginRequired(refPrice, Math.min(config.maxLeverage, c.maxLever), c);
      const maxLev = Math.min(config.maxLeverage, c.maxLever);
      return `- ${sym}: 标记价=${refPrice}, 最小名义=${minNotional.toFixed(2)}U (minTradeNum=${c.minTradeNum}, minTradeUSDT=${c.minTradeUSDT}), 10x最低保证金=${minMargin10x.toFixed(2)}U, ${maxLev}x最低保证金=${minMarginMax.toFixed(2)}U, 交易所最大杠杆=${c.maxLever}x`;
    })
    .join("\n");

  const recentSayText =
    state.recentSays.length === 0
      ? "（无）"
      : state.recentSays.map((r) => `- 第 ${r.round} 轮 (${r.timestamp}): ${r.say}`).join("\n");

  const marketSections = config.symbols
    .map((sym) => {
      const c = contracts.get(sym);
      const t = tickers.get(sym);
      const rawBars = candlesBySymbol.get(sym) ?? [];
      // Drop the currently forming candle so the AI only analyzes closed bars alongside the live ticker
      const closedBars =
        rawBars.length > 0 && rawBars[rawBars.length - 1].ts + granMs > nowMs
          ? rawBars.slice(0, -1)
          : rawBars;
      const tailBars = closedBars.slice(-config.windowBars);
      const priceDecimals = c?.pricePlace ?? 4;

      const csvHeader = "time_utc,open,high,low,close,quote_vol_usdt";
      const csvLines = tailBars.map(
        (b) =>
          `${formatTsUtc(b.ts)},${b.open.toFixed(priceDecimals)},${b.high.toFixed(priceDecimals)},${b.low.toFixed(priceDecimals)},${b.close.toFixed(priceDecimals)},${Math.round(b.quoteVol)}`
      );

      const tickerLine = t
        ? `实时行情: last=${t.lastPr}, mark=${t.markPrice}, 24h涨跌=${(t.change24h * 100).toFixed(2)}%, 资金费率=${(t.fundingRate * 100).toFixed(4)}%, 24h成交额=${Math.round(t.usdtVolume).toLocaleString("en-US")}U`
        : "实时行情: 缺失";

      return `### ${sym} (${config.granularity} 已收盘 K 线，共 ${tailBars.length} 根)
${tickerLine}
\`\`\`csv
${csvHeader}
${csvLines.join("\n")}
\`\`\``;
    })
    .join("\n\n");

  return `# Bitget USDT-M 多资产合约实盘/模拟盘决策（第 ${state.round + 1} 轮）

你是一名谨慎且有纪律的多资产永续合约交易员，管理一个小型实验账户（初始规模约 15 USDT），可交易标的覆盖 **加密货币 + 美股/ETF 永续合约 + 黄金永续合约**。
你每次都是全新的无状态会话，请根据当前账户、各标的近期已收盘 ${config.granularity} K 线、实时标记价格、资金费率，以及你上一轮留给自己的 \`memo\`，输出结构化交易决策。

## 硬性规则与交易环境
1. **逐仓合约、多空双向、多资产可选**：只能交易白名单中的标的：${config.symbols.join(", ")}。
   - **美股/ETF 永续（如 NVDAUSDT / TSLAUSDT / AAPLUSDT / QQQUSDT）**：非美股盘中时段流动性偏弱、周末休市后开盘存在跳空风险，且部分标的交易所杠杆上限更低（如 QQQUSDT 最高 20x）。
   - **黄金永续（PAXGUSDT / XAUUSDT）**：波动率相对加密货币更温和，适合配合趋势结构控制合理仓位与止损距离。
2. **最高杠杆上限**：本地风控锁死最高 **${config.maxLeverage} 倍**（1–${config.maxLeverage}x 自选，且不超过单个合约上限）。高杠杆会急剧放大强平风险：30 倍杠杆约 **3.3%** 反向波动就会触发强平。
3. **最大同时持仓数**：最多同时持有 **${config.maxConcurrentPositions}** 个仓位；开新仓总保证金不得超过可用保证金的 **${Math.round(config.maxMarginUsagePct * 100)}%**。
4. **必须设置止损**：${config.requireStopLoss ? "所有开仓 (`open_long` / `open_short`) **必须**附带合理 `stop_loss`（且止损距离不能宽于逐仓强平线，建议留出安全缓冲）。" : "建议附带 `stop_loss`。"}
5. **手续费与资金费率磨损**：Bitget 合约 Taker 市价单单边约 0.06%（来回约 0.12% × 杠杆）。例如 20x 杠杆开平一次就要吃掉约 **2.4%** 保证金！没有明确盈亏比优势时，**宁可空仓/观望 (\`hold\`)，不要为了交易而交易**。
6. **最小下单门槛（极重要）**：15U 账户开仓必须满足交易所 \`minTradeUSDT\` 与 \`minTradeNum\`，否则订单会被拒绝。你分配给单个币种的 \`margin_usdt * leverage\` 必须大于该币种最小名义价值：
${contractRows}
7. **账户净值熔断**：若总净值低于 ${config.minEquityStopUsdt} USDT，本地风控将禁止开新仓，仅允许平仓。

## 当前账户状态（${account.isVirtual ? "虚拟模拟账户" : "Bitget 账户"} | 持仓模式: ${account.posMode}）
- 总净值 (USDT Equity): ${account.usdtEquity.toFixed(4)} USDT
- 可用保证金 (Available): ${account.available.toFixed(4)} USDT
- 逐仓最大可用 (Isolated Max Available): ${account.isolatedMaxAvailable.toFixed(4)} USDT
- 当前持仓 (${positions.length} / ${config.maxConcurrentPositions}):
${posText}

## 你上一轮留给自己的笔记 (memo)
${state.memo ? state.memo : "（无）"}

## 你最近几轮的公开复盘 (say)
${recentSayText}

## 各币种行情数据
${marketSections}

## 输出格式要求（严格只输出一个 JSON 对象，不要附加任何解释文字）
\`\`\`json
{
  "say": "一句话总结本轮市场判断与操作思路（最多 200 字）",
  "memo": "留给下一轮自己的复盘笔记：关键支撑阻力位、持仓观察点、风控提醒（最多 400 字）",
  "decisions": [
    {
      "symbol": "SOLUSDT",
      "action": "open_long",
      "margin_usdt": 4.0,
      "leverage": 10,
      "stop_loss": 135.5,
      "take_profit": 152.0,
      "reason": "简述理由"
    }
  ]
}
\`\`\`
- \`decisions\` 可以包含 0 到多个操作（如果没有值得出手的信号且现有持仓无需调整，返回空数组 \`[]\` 或对持仓写 \`hold\` 即可）：
  - \`open_long\` / \`open_short\`：开多或开空，必须提供 \`symbol\`, \`margin_usdt\`, \`leverage\`, \`stop_loss\`（\`take_profit\` 可选或 null）。若当前持有该币种反向仓位，系统会先平反向仓再开新仓。
  - \`close\`：市价平掉该币种当前持仓。
  - \`update_tpsl\`：更新现有持仓的止损/止盈价格（提供 \`stop_loss\` 和/或 \`take_profit\`）。
  - \`hold\`：保持现有仓位或继续观望。
`;
}
