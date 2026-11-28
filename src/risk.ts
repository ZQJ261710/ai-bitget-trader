import { computeOrderSize, formatPrice } from "./sizing.ts";
import type {
  AccountSnapshot,
  AiDecisionItem,
  AiDecisionPayload,
  ApprovedAction,
  Config,
  ContractInfo,
  HoldSide,
  PositionInfo,
  RejectedAction,
  RiskVerdict,
  TickerInfo,
} from "./types.ts";

export function extractJsonObject(rawText: string): unknown {
  const trimmed = rawText.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall back to fenced block or outermost brace extraction
  }

  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    try {
      return JSON.parse(fenceMatch[1].trim());
    } catch {
      // Continue to brace scan
    }
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const slice = trimmed.slice(firstBrace, lastBrace + 1);
    return JSON.parse(slice);
  }

  throw new Error("Could not extract valid JSON object from AI response");
}

function isValidNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

function validateAndAdjustSlTp(params: {
  direction: HoldSide;
  refPrice: number;
  leverage: number;
  stopLoss: number | null | undefined;
  takeProfit: number | null | undefined;
  contract: ContractInfo;
  requireStopLoss: boolean;
}): {
  ok: boolean;
  reason?: string;
  stopLossNum?: number;
  takeProfitNum?: number;
  formattedStopLoss?: string;
  formattedTakeProfit?: string;
  warnings: string[];
} {
  const { direction, refPrice, leverage, contract, requireStopLoss } = params;
  let sl = isValidNumber(params.stopLoss) ? params.stopLoss : undefined;
  const tp = isValidNumber(params.takeProfit) ? params.takeProfit : undefined;
  const warnings: string[] = [];

  if (requireStopLoss && sl === undefined) {
    return { ok: false, reason: "Missing stop_loss while REQUIRE_STOP_LOSS=true", warnings };
  }

  if (sl !== undefined) {
    if (direction === "long" && sl >= refPrice) {
      return {
        ok: false,
        reason: `Invalid long stop_loss ${sl} >= reference price ${refPrice}`,
        warnings,
      };
    }
    if (direction === "short" && sl <= refPrice) {
      return {
        ok: false,
        reason: `Invalid short stop_loss ${sl} <= reference price ${refPrice}`,
        warnings,
      };
    }

    // Isolated margin liquidation happens roughly around 1/leverage (minus fees/MMR).
    // Clamp SL within 85% of theoretical 1/leverage distance so SL triggers before liquidation.
    const maxSafeDistPct = 0.85 / Math.max(1, leverage);
    const actualDistPct = Math.abs(refPrice - sl) / refPrice;
    if (actualDistPct > maxSafeDistPct) {
      const tightened = direction === "long" ? refPrice * (1 - maxSafeDistPct) : refPrice * (1 + maxSafeDistPct);
      warnings.push(
        `Tightened ${contract.symbol} stop_loss from ${sl} to ${tightened.toFixed(contract.pricePlace)} so it stays inside isolated ${leverage}x liquidation buffer (${(maxSafeDistPct * 100).toFixed(2)}%)`
      );
      sl = tightened;
    }
  }

  if (tp !== undefined) {
    if (direction === "long" && tp <= refPrice) {
      return {
        ok: false,
        reason: `Invalid long take_profit ${tp} <= reference price ${refPrice}`,
        warnings,
      };
    }
    if (direction === "short" && tp >= refPrice) {
      return {
        ok: false,
        reason: `Invalid short take_profit ${tp} >= reference price ${refPrice}`,
        warnings,
      };
    }
  }

  const formattedStopLoss = sl !== undefined ? formatPrice(sl, contract) : undefined;
  const formattedTakeProfit = tp !== undefined ? formatPrice(tp, contract) : undefined;

  return {
    ok: true,
    stopLossNum: formattedStopLoss ? Number(formattedStopLoss) : undefined,
    takeProfitNum: formattedTakeProfit ? Number(formattedTakeProfit) : undefined,
    formattedStopLoss,
    formattedTakeProfit,
    warnings,
  };
}

export function validateAndNormalizeDecisions(params: {
  payload: AiDecisionPayload;
  config: Config;
  account: AccountSnapshot;
  positions: PositionInfo[];
  contracts: Map<string, ContractInfo>;
  tickers: Map<string, TickerInfo>;
}): RiskVerdict {
  const { payload, config, account, positions, contracts, tickers } = params;
  const whitelist = new Set(config.symbols);
  const approvedCloses: ApprovedAction[] = [];
  const approvedUpdates: ApprovedAction[] = [];
  const approvedOpens: ApprovedAction[] = [];
  const rejected: RejectedAction[] = [];
  const globalWarnings: string[] = [];

  const circuitBreakerTriggered = account.usdtEquity < config.minEquityStopUsdt;
  if (circuitBreakerTriggered) {
    globalWarnings.push(
      `Circuit breaker active: equity ${account.usdtEquity.toFixed(2)}U < MIN_EQUITY_STOP_USDT ${config.minEquityStopUsdt.toFixed(2)}U; blocking all new opens.`
    );
  }

  // Track active positions so we know remaining slots and freed margin after closes
  const activePositions = new Map<string, PositionInfo>();
  for (const pos of positions) {
    activePositions.set(`${pos.symbol}:${pos.holdSide}`, pos);
  }

  const rawItems: AiDecisionItem[] = Array.isArray(payload.decisions) ? payload.decisions : [];

  // Phase 1: process explicit closes first
  const closedKeys = new Set<string>();
  let freedMarginUsdt = 0;

  for (const item of rawItems) {
    const symbol = String(item.symbol ?? "").trim().toUpperCase();
    if (!whitelist.has(symbol)) {
      rejected.push({ symbol: symbol || "UNKNOWN", action: item.action, reason: "Symbol not in SYMBOLS whitelist" });
      continue;
    }
    if (item.action !== "close") continue;

    const matching = positions.filter((p) => p.symbol === symbol);
    if (matching.length === 0) {
      rejected.push({ symbol, action: "close", reason: "No open position to close" });
      continue;
    }
    for (const pos of matching) {
      const key = `${pos.symbol}:${pos.holdSide}`;
      if (closedKeys.has(key)) continue;
      closedKeys.add(key);
      activePositions.delete(key);
      const estMargin =
        pos.marginSize > 0 ? pos.marginSize : (pos.total * (pos.markPrice || pos.openPriceAvg)) / Math.max(1, pos.leverage);
      freedMarginUsdt += estMargin;
      approvedCloses.push({
        symbol,
        action: "close",
        holdSide: pos.holdSide,
        reason: item.reason ?? "AI requested close",
        warnings: [],
      });
    }
  }

  // Phase 2: inspect open_long / open_short for opposite positions (auto-close before reverse)
  const pendingOpens: AiDecisionItem[] = [];
  for (const item of rawItems) {
    const symbol = String(item.symbol ?? "").trim().toUpperCase();
    if (!whitelist.has(symbol)) continue;
    if (item.action === "hold" || item.action === "close") continue;

    if (item.action === "update_tpsl") {
      const matching = positions.filter((p) => p.symbol === symbol && !closedKeys.has(`${p.symbol}:${p.holdSide}`));
      if (matching.length === 0) {
        rejected.push({ symbol, action: "update_tpsl", reason: "No open position to update TP/SL" });
        continue;
      }
      const contract = contracts.get(symbol);
      const ticker = tickers.get(symbol);
      if (!contract || !ticker) {
        rejected.push({ symbol, action: "update_tpsl", reason: "Missing contract or ticker data" });
        continue;
      }
      for (const pos of matching) {
        const refPrice = ticker.markPrice || pos.markPrice || ticker.lastPr;
        const sltp = validateAndAdjustSlTp({
          direction: pos.holdSide,
          refPrice,
          leverage: pos.leverage,
          stopLoss: item.stop_loss,
          takeProfit: item.take_profit,
          contract,
          requireStopLoss: false,
        });
        if (!sltp.ok) {
          rejected.push({ symbol, action: "update_tpsl", reason: sltp.reason ?? "Invalid TP/SL" });
          continue;
        }
        if (!sltp.formattedStopLoss && !sltp.formattedTakeProfit) {
          rejected.push({ symbol, action: "update_tpsl", reason: "Neither stop_loss nor take_profit provided" });
          continue;
        }
        approvedUpdates.push({
          symbol,
          action: "update_tpsl",
          holdSide: pos.holdSide,
          formattedStopLoss: sltp.formattedStopLoss,
          formattedTakeProfit: sltp.formattedTakeProfit,
          stopLossNum: sltp.stopLossNum,
          takeProfitNum: sltp.takeProfitNum,
          reason: item.reason ?? "AI updated TP/SL",
          warnings: sltp.warnings,
        });
      }
      continue;
    }

    if (item.action === "open_long" || item.action === "open_short") {
      pendingOpens.push({ ...item, symbol });
    } else {
      rejected.push({ symbol, action: item.action, reason: `Unknown action "${String(item.action)}"` });
    }
  }

  // Phase 3: validate opens with circuit breaker, reverse-close emission, slot cap & margin budget
  let remainingMarginBudget = (account.isolatedMaxAvailable + freedMarginUsdt) * config.maxMarginUsagePct;
  const openedSymbolsThisRound = new Set<string>();

  for (const item of pendingOpens) {
    const symbol = item.symbol;
    const direction: HoldSide = item.action === "open_long" ? "long" : "short";
    const opposite: HoldSide = direction === "long" ? "short" : "long";

    if (circuitBreakerTriggered) {
      rejected.push({
        symbol,
        action: item.action,
        reason: `Circuit breaker: equity ${account.usdtEquity.toFixed(2)}U < ${config.minEquityStopUsdt.toFixed(2)}U`,
      });
      continue;
    }

    if (openedSymbolsThisRound.has(symbol)) {
      rejected.push({ symbol, action: item.action, reason: "Duplicate open request for same symbol in one round" });
      continue;
    }

    const sameKey = `${symbol}:${direction}`;
    if (activePositions.has(sameKey)) {
      rejected.push({
        symbol,
        action: item.action,
        reason: `Already holding ${direction} position on ${symbol} (use hold, update_tpsl, or close)`,
      });
      continue;
    }

    const contract = contracts.get(symbol);
    const ticker = tickers.get(symbol);
    if (!contract || !ticker) {
      rejected.push({ symbol, action: item.action, reason: "Missing contract or ticker data" });
      continue;
    }
    if (contract.symbolStatus !== "normal") {
      rejected.push({ symbol, action: item.action, reason: `Contract status is ${contract.symbolStatus}` });
      continue;
    }

    // Validate SL/TP & leverage before emitting an auto-close for opposite position
    const rawLev = Number(item.leverage ?? 5);
    const maxAllowedLev = Math.min(config.maxLeverage, contract.maxLever);
    const leverage = Math.max(contract.minLever, Math.min(maxAllowedLev, Math.round(rawLev)));
    const warnings: string[] = [];
    if (Number.isFinite(rawLev) && Math.round(rawLev) > maxAllowedLev) {
      warnings.push(`Clamped ${symbol} leverage from ${rawLev}x to ${maxAllowedLev}x`);
    }

    const refPrice = ticker.markPrice || ticker.lastPr;
    const sltp = validateAndAdjustSlTp({
      direction,
      refPrice,
      leverage,
      stopLoss: item.stop_loss,
      takeProfit: item.take_profit,
      contract,
      requireStopLoss: config.requireStopLoss,
    });
    if (!sltp.ok) {
      rejected.push({ symbol, action: item.action, reason: sltp.reason ?? "Invalid SL/TP" });
      continue;
    }
    warnings.push(...sltp.warnings);

    // Check if opposite position exists and needs closing first
    const oppKey = `${symbol}:${opposite}`;
    const oppPos = activePositions.get(oppKey);
    const estOppFreed = oppPos
      ? oppPos.marginSize > 0
        ? oppPos.marginSize
        : (oppPos.total * (oppPos.markPrice || oppPos.openPriceAvg)) / Math.max(1, oppPos.leverage)
      : 0;

    // Position slot count after potential reverse-close
    const currentSlotsAfterReverse = activePositions.size - (oppPos ? 1 : 0);
    if (currentSlotsAfterReverse >= config.maxConcurrentPositions) {
      rejected.push({
        symbol,
        action: item.action,
        reason: `Max concurrent positions (${config.maxConcurrentPositions}) reached`,
      });
      continue;
    }

    const effectiveBudget = remainingMarginBudget + estOppFreed * config.maxMarginUsagePct;
    const requestedMargin = Number(item.margin_usdt ?? 0);
    if (!Number.isFinite(requestedMargin) || requestedMargin <= 0) {
      rejected.push({ symbol, action: item.action, reason: "margin_usdt must be > 0" });
      continue;
    }

    const cappedMargin = Math.min(requestedMargin, effectiveBudget);
    if (cappedMargin < requestedMargin) {
      warnings.push(
        `Capped ${symbol} margin_usdt from ${requestedMargin.toFixed(2)}U to remaining budget ${cappedMargin.toFixed(2)}U`
      );
    }

    const sizing = computeOrderSize({
      marginUsdt: cappedMargin,
      leverage,
      price: refPrice,
      contract,
    });
    if (!sizing.ok) {
      rejected.push({ symbol, action: item.action, reason: sizing.reason });
      continue;
    }

    if (oppPos) {
      activePositions.delete(oppKey);
      closedKeys.add(oppKey);
      remainingMarginBudget += estOppFreed * config.maxMarginUsagePct;
      approvedCloses.push({
        symbol,
        action: "close",
        holdSide: opposite,
        reason: `Auto-close opposite ${opposite} position before ${item.action}`,
        warnings: [],
      });
    }

    remainingMarginBudget = Math.max(0, remainingMarginBudget - sizing.marginUsdt);
    openedSymbolsThisRound.add(symbol);
    activePositions.set(sameKey, {
      symbol,
      holdSide: direction,
      total: sizing.sizeNum,
      available: sizing.sizeNum,
      openPriceAvg: refPrice,
      markPrice: refPrice,
      unrealizedPL: 0,
      marginSize: sizing.marginUsdt,
      leverage,
      liquidationPrice: 0,
      marginMode: "isolated",
    });

    approvedOpens.push({
      symbol,
      action: item.action,
      direction,
      marginUsdt: sizing.marginUsdt,
      leverage,
      formattedSize: sizing.formattedSize,
      sizeNum: sizing.sizeNum,
      notionalUsdt: sizing.notionalUsdt,
      formattedStopLoss: sltp.formattedStopLoss,
      formattedTakeProfit: sltp.formattedTakeProfit,
      stopLossNum: sltp.stopLossNum,
      takeProfitNum: sltp.takeProfitNum,
      reason: item.reason ?? `AI requested ${item.action}`,
      warnings,
    });
  }

  return {
    approved: [...approvedCloses, ...approvedUpdates, ...approvedOpens],
    rejected,
    circuitBreakerTriggered,
    warnings: globalWarnings,
  };
}
