export type RunMode = "dry_run" | "live";
export type LlmProvider = "gemini" | "openai" | "cli" | "mock";
export type PosMode = "one_way_mode" | "hedge_mode";
export type HoldSide = "long" | "short";
export type AiAction = "open_long" | "open_short" | "close" | "update_tpsl" | "hold";

export interface Config {
  projectDir: string;
  runMode: RunMode;
  bitgetDemo: boolean;
  bitgetApiKey: string;
  bitgetApiSecret: string;
  bitgetApiPassphrase: string;
  symbols: string[];
  granularity: string;
  windowBars: number;
  maxLeverage: number;
  maxConcurrentPositions: number;
  maxMarginUsagePct: number;
  minEquityStopUsdt: number;
  requireStopLoss: boolean;
  llmProvider: LlmProvider;
  geminiApiKey: string;
  geminiModel: string;
  openaiBaseUrl: string;
  openaiApiKey: string;
  openaiModel: string;
  llmCliCmd: string;
  llmCliArgs: string[];
  dryRunEquityUsdt: number;
}

export interface ContractInfo {
  symbol: string;
  baseCoin: string;
  quoteCoin: string;
  minTradeNum: number;
  minTradeUSDT: number;
  sizeMultiplier: number;
  volumePlace: number;
  pricePlace: number;
  priceEndStep: number;
  minLever: number;
  maxLever: number;
  makerFeeRate: number;
  takerFeeRate: number;
  symbolStatus: string;
}

export interface Candle {
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  baseVol: number;
  quoteVol: number;
}

export interface TickerInfo {
  symbol: string;
  lastPr: number;
  markPrice: number;
  indexPrice: number;
  bidPr: number;
  askPr: number;
  change24h: number;
  fundingRate: number;
  high24h: number;
  low24h: number;
  usdtVolume: number;
}

export interface AccountSnapshot {
  usdtEquity: number;
  available: number;
  isolatedMaxAvailable: number;
  crossedMaxAvailable: number;
  posMode: PosMode;
  isVirtual: boolean;
}

export interface PositionInfo {
  symbol: string;
  holdSide: HoldSide;
  total: number;
  available: number;
  openPriceAvg: number;
  markPrice: number;
  unrealizedPL: number;
  marginSize: number;
  leverage: number;
  liquidationPrice: number;
  marginMode: string;
  stopLossPrice?: number;
  takeProfitPrice?: number;
}

export interface PendingTpslOrder {
  orderId: string;
  symbol: string;
  planType: string;
  holdSide: string;
  triggerPrice: number;
  size: number;
}

export interface AiDecisionItem {
  symbol: string;
  action: AiAction;
  margin_usdt?: number | null;
  leverage?: number | null;
  stop_loss?: number | null;
  take_profit?: number | null;
  reason?: string;
}

export interface AiDecisionPayload {
  say: string;
  memo: string;
  decisions: AiDecisionItem[];
}

export interface ApprovedAction {
  symbol: string;
  action: Exclude<AiAction, "hold">;
  direction?: HoldSide;
  marginUsdt?: number;
  leverage?: number;
  formattedSize?: string;
  sizeNum?: number;
  notionalUsdt?: number;
  formattedStopLoss?: string;
  formattedTakeProfit?: string;
  stopLossNum?: number;
  takeProfitNum?: number;
  holdSide?: HoldSide;
  reason: string;
  warnings: string[];
}

export interface RejectedAction {
  symbol: string;
  action: AiAction;
  reason: string;
}

export interface RiskVerdict {
  approved: ApprovedAction[];
  rejected: RejectedAction[];
  circuitBreakerTriggered: boolean;
  warnings: string[];
}

export interface RecentSay {
  round: number;
  timestamp: string;
  say: string;
}

export interface TraderState {
  round: number;
  memo: string;
  recentSays: RecentSay[];
  lastRunAt: string | null;
}

export interface ExecutionResult {
  symbol: string;
  action: string;
  status: "executed" | "simulated" | "failed";
  detail: string;
  orderId?: string;
}
