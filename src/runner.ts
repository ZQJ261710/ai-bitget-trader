import { BitgetClient } from "./bitget.ts";
import { granularityToMs, hasBitgetCredentials } from "./env.ts";
import { requestAiDecision } from "./llm.ts";
import { buildPrompt } from "./prompt.ts";
import { validateAndNormalizeDecisions } from "./risk.ts";
import { minMarginRequired, minNotionalRequired } from "./sizing.ts";
import { loadState, saveState, writeRoundLog } from "./state.ts";
import type {
  AccountSnapshot,
  ApprovedAction,
  Candle,
  Config,
  ExecutionResult,
  PositionInfo,
  TickerInfo,
} from "./types.ts";

function padCell(text: string, width: number): string {
  return text.length >= width ? text : text + " ".repeat(width - text.length);
}

export async function runCheck(config: Config): Promise<void> {
  const client = new BitgetClient(config);
  console.log(`\n=== Bitget 多资产合约规格与保证金体检 (${config.bitgetDemo ? "DEMO 模拟盘" : "REAL 实盘端点"}) ===`);
  console.log(`白名单标的: ${config.symbols.join(", ")} | 周期: ${config.granularity} | 杠杆上限: ${config.maxLeverage}x\n`);

  const contracts = await client.getContracts(config.symbols);
  const tickers = new Map<string, TickerInfo>();
  await Promise.all(
    config.symbols.map(async (sym) => {
      if (contracts.has(sym)) {
        tickers.set(sym, await client.getTicker(sym));
      }
    })
  );

  const header = [
    padCell("Symbol", 10),
    padCell("MarkPrice", 12),
    padCell("MinUSDT", 9),
    padCell("MinQty", 10),
    padCell("MinNotional", 13),
    padCell("5xMargin", 10),
    padCell("10xMargin", 11),
    padCell(`${config.maxLeverage}xMargin`, 11),
    padCell("MaxLev", 7),
  ].join(" | ");
  console.log(header);
  console.log("-".repeat(header.length));

  for (const sym of config.symbols) {
    const c = contracts.get(sym);
    const t = tickers.get(sym);
    if (!c || !t) {
      console.log(`${padCell(sym, 10)} | NOT FOUND ON BITGET USDT-FUTURES`);
      continue;
    }
    const price = t.markPrice || t.lastPr;
    const minNotional = minNotionalRequired(price, c);
    const m5 = minMarginRequired(price, Math.min(5, c.maxLever), c);
    const m10 = minMarginRequired(price, Math.min(10, c.maxLever), c);
    const mMax = minMarginRequired(price, Math.min(config.maxLeverage, c.maxLever), c);
    console.log(
      [
        padCell(sym, 10),
        padCell(price.toFixed(c.pricePlace), 12),
        padCell(String(c.minTradeUSDT), 9),
        padCell(String(c.minTradeNum), 10),
        padCell(`${minNotional.toFixed(2)}U`, 13),
        padCell(`${m5.toFixed(2)}U`, 10),
        padCell(`${m10.toFixed(2)}U`, 11),
        padCell(`${mMax.toFixed(2)}U`, 11),
        padCell(`${c.maxLever}x`, 7),
      ].join(" | ")
    );
  }

  if (hasBitgetCredentials(config)) {
    console.log("\n--- 私有账户校验 ---");
    const account = await client.getAccountSummary(config.symbols[0]);
    const positions = await client.getPositions();
    console.log(
      `账户连通成功 | 持仓模式: ${account.posMode} | 总净值: ${account.usdtEquity.toFixed(4)} USDT | 可用: ${account.available.toFixed(4)} USDT | 逐仓最大可用: ${account.isolatedMaxAvailable.toFixed(4)} USDT`
    );
    if (positions.length === 0) {
      console.log("当前持仓: 无");
    } else {
      console.log(`当前持仓 (${positions.length}):`);
      for (const p of positions) {
        console.log(
          `  - ${p.symbol} ${p.holdSide.toUpperCase()} ${p.total} @ ${p.openPriceAvg} | ${p.leverage}x ${p.marginMode} | 浮盈 ${p.unrealizedPL.toFixed(4)}U`
        );
      }
    }
  } else {
    console.log(
      `\n(未配置 BITGET_API_KEY/SECRET/PASSPHRASE，跳过私有账户校验；dry-run 将使用虚拟 ${config.dryRunEquityUsdt} USDT 账户)`
    );
  }
  console.log("");
}

async function fetchAccountAndPositions(
  client: BitgetClient,
  config: Config
): Promise<{ account: AccountSnapshot; positions: PositionInfo[] }> {
  if (!hasBitgetCredentials(config)) {
    if (config.runMode === "live") {
      throw new Error("RUN_MODE=live requires BITGET_API_KEY, BITGET_API_SECRET, and BITGET_API_PASSPHRASE");
    }
    return {
      account: {
        usdtEquity: config.dryRunEquityUsdt,
        available: config.dryRunEquityUsdt,
        isolatedMaxAvailable: config.dryRunEquityUsdt,
        crossedMaxAvailable: config.dryRunEquityUsdt,
        posMode: "hedge_mode",
        isVirtual: true,
      },
      positions: [],
    };
  }

  const account = await client.getAccountSummary(config.symbols[0]);
  const positions = await client.getPositions();

  // Enrich open positions with existing pending TP/SL trigger prices if any
  const uniquePosSymbols = Array.from(new Set(positions.map((p) => p.symbol)));
  await Promise.all(
    uniquePosSymbols.map(async (sym) => {
      try {
        const pending = await client.getPendingTpslOrders(sym);
        for (const p of positions.filter((pos) => pos.symbol === sym)) {
          for (const ord of pending) {
            if (ord.holdSide && ord.holdSide !== p.holdSide) continue;
            if (ord.planType === "pos_loss" || ord.planType === "loss_plan") {
              p.stopLossPrice = ord.triggerPrice;
            } else if (ord.planType === "pos_profit" || ord.planType === "profit_plan") {
              p.takeProfitPrice = ord.triggerPrice;
            }
          }
        }
      } catch {
        // Non-fatal: pending TP/SL lookup is informational
      }
    })
  );

  return { account, positions };
}

async function executeApprovedAction(
  client: BitgetClient,
  config: Config,
  account: AccountSnapshot,
  action: ApprovedAction
): Promise<ExecutionResult> {
  if (config.runMode === "dry_run") {
    const summary =
      action.action === "close"
        ? `DRY-RUN close ${action.holdSide ?? ""}`
        : action.action === "update_tpsl"
          ? `DRY-RUN update TP=${action.formattedTakeProfit ?? "-"} SL=${action.formattedStopLoss ?? "-"}`
          : `DRY-RUN ${action.action} size=${action.formattedSize} (~${action.notionalUsdt?.toFixed(2)}U notional, margin~${action.marginUsdt?.toFixed(2)}U @ ${action.leverage}x) SL=${action.formattedStopLoss ?? "-"} TP=${action.formattedTakeProfit ?? "-"}`;
    return { symbol: action.symbol, action: action.action, status: "simulated", detail: summary };
  }

  try {
    if (action.action === "close") {
      await client.closePosition({
        symbol: action.symbol,
        holdSide: action.holdSide ?? "long",
        posMode: account.posMode,
      });
      return {
        symbol: action.symbol,
        action: "close",
        status: "executed",
        detail: `Closed ${action.holdSide ?? ""} position at market`,
      };
    }

    if (action.action === "update_tpsl") {
      const holdSide = action.holdSide ?? "long";
      const pending = await client.getPendingTpslOrders(action.symbol);
      for (const ord of pending) {
        if (ord.holdSide && ord.holdSide !== holdSide) continue;
        const isSl = ord.planType === "pos_loss" || ord.planType === "loss_plan";
        const isTp = ord.planType === "pos_profit" || ord.planType === "profit_plan";
        if ((action.formattedStopLoss && isSl) || (action.formattedTakeProfit && isTp)) {
          if (ord.orderId) {
            await client.cancelPlanOrder(action.symbol, ord.orderId, ord.planType);
          }
        }
      }
      await client.placePosTpsl({
        symbol: action.symbol,
        holdSide,
        stopLossPrice: action.formattedStopLoss,
        takeProfitPrice: action.formattedTakeProfit,
      });
      return {
        symbol: action.symbol,
        action: "update_tpsl",
        status: "executed",
        detail: `Updated TP=${action.formattedTakeProfit ?? "-"} SL=${action.formattedStopLoss ?? "-"}`,
      };
    }

    // open_long or open_short
    const direction = action.direction ?? "long";
    const leverage = action.leverage ?? 5;
    await client.setMarginMode(action.symbol, "isolated");
    await client.setLeverage(action.symbol, leverage, account.posMode, direction);
    const res = await client.placeMarketOpenOrder({
      symbol: action.symbol,
      direction,
      size: action.formattedSize!,
      posMode: account.posMode,
      stopLossPrice: action.formattedStopLoss,
      takeProfitPrice: action.formattedTakeProfit,
    });
    return {
      symbol: action.symbol,
      action: action.action,
      status: "executed",
      detail: `Opened ${direction} size=${action.formattedSize} (~${action.notionalUsdt?.toFixed(2)}U @ ${leverage}x) SL=${action.formattedStopLoss ?? "-"} TP=${action.formattedTakeProfit ?? "-"}`,
      orderId: res?.orderId,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { symbol: action.symbol, action: action.action, status: "failed", detail: msg };
  }
}

export async function runOnce(config: Config): Promise<void> {
  const client = new BitgetClient(config);
  const state = loadState(config.projectDir);
  const startedAt = new Date().toISOString();

  console.log(
    `\n[${startedAt}] 第 ${state.round + 1} 轮 | 模式: ${config.runMode.toUpperCase()}${config.bitgetDemo ? " (BITGET DEMO)" : ""} | AI: ${config.llmProvider} | 周期: ${config.granularity}`
  );

  const contracts = await client.getContracts(config.symbols);
  const tickers = new Map<string, TickerInfo>();
  const candlesBySymbol = new Map<string, Candle[]>();

  await Promise.all(
    config.symbols.map(async (sym) => {
      if (!contracts.has(sym)) {
        console.warn(`[WARN] 合约 ${sym} 在 Bitget USDT-FUTURES 中未找到，跳过`);
        return;
      }
      const [ticker, candles] = await Promise.all([
        client.getTicker(sym),
        client.getCandles(sym, config.granularity, config.windowBars + 2),
      ]);
      tickers.set(sym, ticker);
      candlesBySymbol.set(sym, candles);
    })
  );

  const { account, positions } = await fetchAccountAndPositions(client, config);
  console.log(
    `账户净值: ${account.usdtEquity.toFixed(4)}U | 可用: ${account.available.toFixed(4)}U | 持仓数: ${positions.length} (${account.isVirtual ? "虚拟dry-run账户" : account.posMode})`
  );

  const prompt = buildPrompt({
    config,
    state,
    account,
    positions,
    contracts,
    tickers,
    candlesBySymbol,
  });

  const { rawText, payload } = await requestAiDecision(prompt, config);
  console.log(`AI 独白 (say): ${payload.say}`);
  if (payload.memo) {
    console.log(`AI 笔记 (memo): ${payload.memo}`);
  }

  const verdict = validateAndNormalizeDecisions({
    payload,
    config,
    account,
    positions,
    contracts,
    tickers,
  });

  for (const w of verdict.warnings) {
    console.warn(`[RISK WARN] ${w}`);
  }
  for (const r of verdict.rejected) {
    console.warn(`[REJECTED] ${r.symbol} ${r.action}: ${r.reason}`);
  }

  const results: ExecutionResult[] = [];
  for (const act of verdict.approved) {
    for (const w of act.warnings) {
      console.warn(`[ACTION WARN] ${w}`);
    }
    const res = await executeApprovedAction(client, config, account, act);
    results.push(res);
    console.log(`[${res.status.toUpperCase()}] ${res.symbol} ${res.action}: ${res.detail}`);
  }

  if (verdict.approved.length === 0) {
    console.log("[HOLD] 本轮无可执行交易动作，保持观望。");
  }

  const nextState = {
    round: state.round + 1,
    memo: payload.memo || state.memo,
    recentSays: [...state.recentSays, { round: state.round + 1, timestamp: startedAt, say: payload.say }].slice(-8),
    lastRunAt: startedAt,
  };
  saveState(config.projectDir, nextState);

  const logPath = writeRoundLog(config.projectDir, {
    round: nextState.round,
    startedAt,
    runMode: config.runMode,
    bitgetDemo: config.bitgetDemo,
    llmProvider: config.llmProvider,
    granularity: config.granularity,
    account,
    positionsBefore: positions,
    promptLength: prompt.length,
    aiRawLength: rawText.length,
    aiPayload: payload,
    verdict,
    executionResults: results,
  });
  console.log(`已保存状态与复盘日志: ${logPath}`);
}

export function msUntilNextCandleClose(granularity: string, nowMs = Date.now(), bufferMs = 10_000): number {
  const stepMs = granularityToMs(granularity);
  const nextClose = Math.ceil((nowMs + 1) / stepMs) * stepMs;
  return Math.max(1_000, nextClose - nowMs + bufferMs);
}

export async function runLoop(config: Config): Promise<void> {
  let stopping = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const onStop = () => {
    stopping = true;
    if (timer) clearTimeout(timer);
    console.log("\n收到退出信号，正在停止循环调度...");
  };
  process.on("SIGINT", onStop);
  process.on("SIGTERM", onStop);

  console.log(`启动定时循环调度 | 周期: ${config.granularity} | 模式: ${config.runMode.toUpperCase()}`);
  while (!stopping) {
    try {
      await runOnce(config);
    } catch (err) {
      console.error("[LOOP ERROR]", err instanceof Error ? err.message : String(err));
    }
    if (stopping) break;

    const waitMs = msUntilNextCandleClose(config.granularity);
    const nextRunTime = new Date(Date.now() + waitMs).toISOString();
    console.log(`等待下一根 ${config.granularity} K 线收盘... 预计执行时间: ${nextRunTime} (${Math.round(waitMs / 1000)}s 后)`);
    await new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timer = null;
        resolve();
      }, waitMs);
    });
  }
}

export async function runCloseAll(config: Config): Promise<void> {
  if (!hasBitgetCredentials(config)) {
    throw new Error("close-all requires BITGET_API_KEY, BITGET_API_SECRET, and BITGET_API_PASSPHRASE");
  }
  const client = new BitgetClient(config);
  const account = await client.getAccountSummary(config.symbols[0]);
  const positions = await client.getPositions();

  if (positions.length === 0) {
    console.log("当前无任何 USDT-FUTURES 持仓。");
    return;
  }

  console.log(`发现 ${positions.length} 个持仓 (${config.runMode === "live" ? "准备实盘市价全平" : "DRY-RUN 预览，加 --live 才会真实平仓"}):`);
  for (const p of positions) {
    if (config.runMode !== "live") {
      console.log(`  [DRY-RUN] 将平仓 ${p.symbol} ${p.holdSide.toUpperCase()} 数量=${p.total} 浮盈=${p.unrealizedPL.toFixed(4)}U`);
      continue;
    }
    await client.closePosition({
      symbol: p.symbol,
      holdSide: p.holdSide,
      posMode: account.posMode,
    });
    console.log(`  [CLOSED] 已市价平仓 ${p.symbol} ${p.holdSide.toUpperCase()} 数量=${p.total}`);
  }
}
