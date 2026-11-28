import crypto from "node:crypto";
import type {
  AccountSnapshot,
  Candle,
  Config,
  ContractInfo,
  HoldSide,
  PendingTpslOrder,
  PosMode,
  PositionInfo,
  TickerInfo,
} from "./types.ts";

const BITGET_BASE_URL = "https://api.bitget.com";
const PRODUCT_TYPE = "USDT-FUTURES";
const MARGIN_COIN = "USDT";

export function signRequest(
  timestamp: string,
  method: string,
  requestPath: string,
  body: string,
  secret: string
): string {
  const prehash = `${timestamp}${method.toUpperCase()}${requestPath}${body}`;
  return crypto.createHmac("sha256", secret).update(prehash).digest("base64");
}

interface BitgetApiResponse<T> {
  code: string;
  msg: string;
  requestTime?: number;
  data: T;
}

export class BitgetApiError extends Error {
  code: string;
  endpoint: string;

  constructor(endpoint: string, code: string, msg: string) {
    super(`Bitget API error on ${endpoint} [${code}]: ${msg}`);
    this.name = "BitgetApiError";
    this.code = code;
    this.endpoint = endpoint;
  }
}

export class BitgetClient {
  private readonly config: Config;

  constructor(config: Config) {
    this.config = config;
  }

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    query?: Record<string, string | number | undefined>,
    bodyObj?: Record<string, unknown>,
    isPrivate = false
  ): Promise<T> {
    const params = new URLSearchParams();
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== "") {
          params.set(k, String(v));
        }
      }
    }
    const qs = params.toString();
    const requestPath = qs ? `${path}?${qs}` : path;
    const url = `${BITGET_BASE_URL}${requestPath}`;
    const body = bodyObj ? JSON.stringify(bodyObj) : "";

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };

    if (this.config.bitgetDemo) {
      headers["paptrading"] = "1";
    }

    if (isPrivate) {
      if (!this.config.bitgetApiKey || !this.config.bitgetApiSecret || !this.config.bitgetApiPassphrase) {
        throw new Error("Missing Bitget API credentials (BITGET_API_KEY / BITGET_API_SECRET / BITGET_API_PASSPHRASE)");
      }
      const timestamp = String(Date.now());
      headers["ACCESS-KEY"] = this.config.bitgetApiKey;
      headers["ACCESS-SIGN"] = signRequest(timestamp, method, requestPath, body, this.config.bitgetApiSecret);
      headers["ACCESS-TIMESTAMP"] = timestamp;
      headers["ACCESS-PASSPHRASE"] = this.config.bitgetApiPassphrase;
      headers["locale"] = "en-US";
    }

    const res = await fetch(url, {
      method,
      headers,
      body: method === "POST" ? body : undefined,
      signal: AbortSignal.timeout(15_000),
    });

    const text = await res.text();
    let parsed: BitgetApiResponse<T> | null = null;
    try {
      parsed = JSON.parse(text) as BitgetApiResponse<T>;
    } catch {
      throw new Error(`Bitget HTTP ${res.status} on ${path}: non-JSON response (${text.slice(0, 200)})`);
    }

    if (!res.ok || parsed.code !== "00000") {
      throw new BitgetApiError(path, parsed.code ?? String(res.status), parsed.msg ?? res.statusText);
    }

    return parsed.data;
  }

  async getContracts(symbols?: string[]): Promise<Map<string, ContractInfo>> {
    const raw = await this.request<Array<Record<string, string>>>("GET", "/api/v2/mix/market/contracts", {
      productType: PRODUCT_TYPE,
    });
    const filter = symbols ? new Set(symbols.map((s) => s.toUpperCase())) : null;
    const map = new Map<string, ContractInfo>();
    for (const item of raw) {
      const sym = String(item.symbol ?? "").toUpperCase();
      if (!sym) continue;
      if (filter && !filter.has(sym)) continue;
      map.set(sym, {
        symbol: sym,
        baseCoin: String(item.baseCoin ?? ""),
        quoteCoin: String(item.quoteCoin ?? "USDT"),
        minTradeNum: Number(item.minTradeNum ?? 0),
        minTradeUSDT: Number(item.minTradeUSDT ?? 5),
        sizeMultiplier: Number(item.sizeMultiplier ?? 0.001),
        volumePlace: Number(item.volumePlace ?? 3),
        pricePlace: Number(item.pricePlace ?? 2),
        priceEndStep: Number(item.priceEndStep ?? 1),
        minLever: Number(item.minLever ?? 1),
        maxLever: Number(item.maxLever ?? 20),
        makerFeeRate: Number(item.makerFeeRate ?? 0.0002),
        takerFeeRate: Number(item.takerFeeRate ?? 0.0006),
        symbolStatus: String(item.symbolStatus ?? "normal"),
      });
    }
    return map;
  }

  async getCandles(symbol: string, granularity: string, limit: number): Promise<Candle[]> {
    const raw = await this.request<string[][]>("GET", "/api/v2/mix/market/candles", {
      symbol,
      productType: PRODUCT_TYPE,
      granularity,
      limit,
    });
    const candles: Candle[] = raw.map((row) => ({
      ts: Number(row[0]),
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      baseVol: Number(row[5]),
      quoteVol: Number(row[6]),
    }));
    candles.sort((a, b) => a.ts - b.ts);
    return candles;
  }

  async getTicker(symbol: string): Promise<TickerInfo> {
    const raw = await this.request<Record<string, string> | Array<Record<string, string>>>(
      "GET",
      "/api/v2/mix/market/ticker",
      {
        symbol,
        productType: PRODUCT_TYPE,
      }
    );
    const item = Array.isArray(raw) ? raw[0] : raw;
    if (!item) {
      throw new Error(`Empty ticker response for ${symbol}`);
    }
    return {
      symbol: String(item.symbol ?? symbol),
      lastPr: Number(item.lastPr ?? 0),
      markPrice: Number(item.markPrice ?? item.lastPr ?? 0),
      indexPrice: Number(item.indexPrice ?? item.lastPr ?? 0),
      bidPr: Number(item.bidPr ?? item.lastPr ?? 0),
      askPr: Number(item.askPr ?? item.lastPr ?? 0),
      change24h: Number(item.change24h ?? 0),
      fundingRate: Number(item.fundingRate ?? 0),
      high24h: Number(item.high24h ?? 0),
      low24h: Number(item.low24h ?? 0),
      usdtVolume: Number(item.usdtVolume ?? 0),
    };
  }

  async getAccountSummary(firstSymbol: string): Promise<AccountSnapshot> {
    const accounts = await this.request<Array<Record<string, string>>>(
      "GET",
      "/api/v2/mix/account/accounts",
      { productType: PRODUCT_TYPE },
      undefined,
      true
    );
    const usdtAccount = accounts.find((a) => String(a.marginCoin).toUpperCase() === MARGIN_COIN) ?? accounts[0];
    const singleAccount = await this.request<Record<string, string>>(
      "GET",
      "/api/v2/mix/account/account",
      {
        symbol: firstSymbol,
        productType: PRODUCT_TYPE,
        marginCoin: MARGIN_COIN,
      },
      undefined,
      true
    );

    const rawPosMode = String(singleAccount?.posMode ?? "hedge_mode");
    const posMode: PosMode = rawPosMode === "one_way_mode" ? "one_way_mode" : "hedge_mode";

    return {
      usdtEquity: Number(usdtAccount?.usdtEquity ?? usdtAccount?.available ?? 0),
      available: Number(usdtAccount?.available ?? 0),
      isolatedMaxAvailable: Number(usdtAccount?.isolatedMaxAvailable ?? usdtAccount?.available ?? 0),
      crossedMaxAvailable: Number(usdtAccount?.crossedMaxAvailable ?? usdtAccount?.available ?? 0),
      posMode,
      isVirtual: false,
    };
  }

  async getPositions(): Promise<PositionInfo[]> {
    const raw = await this.request<Array<Record<string, string>>>(
      "GET",
      "/api/v2/mix/position/all-position",
      {
        productType: PRODUCT_TYPE,
        marginCoin: MARGIN_COIN,
      },
      undefined,
      true
    );
    const positions: PositionInfo[] = [];
    for (const item of raw ?? []) {
      const total = Number(item.total ?? 0);
      if (total <= 0) continue;
      const holdSide: HoldSide = String(item.holdSide).toLowerCase() === "short" ? "short" : "long";
      positions.push({
        symbol: String(item.symbol ?? "").toUpperCase(),
        holdSide,
        total,
        available: Number(item.available ?? total),
        openPriceAvg: Number(item.openPriceAvg ?? 0),
        markPrice: Number(item.markPrice ?? 0),
        unrealizedPL: Number(item.unrealizedPL ?? 0),
        marginSize: Number(item.marginSize ?? 0),
        leverage: Number(item.leverage ?? 1),
        liquidationPrice: Number(item.liquidationPrice ?? 0),
        marginMode: String(item.marginMode ?? "isolated"),
      });
    }
    return positions;
  }

  async getPendingTpslOrders(symbol: string): Promise<PendingTpslOrder[]> {
    const raw = await this.request<{ entrustedList?: Array<Record<string, string>> } | Array<Record<string, string>>>(
      "GET",
      "/api/v2/mix/order/orders-plan-pending",
      {
        productType: PRODUCT_TYPE,
        planType: "profit_loss",
        symbol,
      },
      undefined,
      true
    );
    const list = Array.isArray(raw) ? raw : raw?.entrustedList ?? [];
    return list.map((item) => ({
      orderId: String(item.orderId ?? item.planOrderId ?? ""),
      symbol: String(item.symbol ?? symbol).toUpperCase(),
      planType: String(item.planType ?? ""),
      holdSide: String(item.holdSide ?? item.posSide ?? "").toLowerCase(),
      triggerPrice: Number(item.triggerPrice ?? 0),
      size: Number(item.size ?? 0),
    }));
  }

  async setMarginMode(symbol: string, marginMode: "isolated" | "crossed" = "isolated"): Promise<void> {
    try {
      await this.request(
        "POST",
        "/api/v2/mix/account/set-margin-mode",
        undefined,
        {
          symbol,
          productType: PRODUCT_TYPE,
          marginCoin: MARGIN_COIN,
          marginMode,
        },
        true
      );
    } catch (err) {
      if (err instanceof BitgetApiError) {
        const lower = err.message.toLowerCase();
        // Bitget rejects switching margin mode if a position or open order already exists, or if already set.
        if (lower.includes("position") || lower.includes("order") || lower.includes("same") || lower.includes("already")) {
          return;
        }
      }
      throw err;
    }
  }

  async setLeverage(symbol: string, leverage: number, posMode: PosMode, holdSide?: HoldSide): Promise<void> {
    const body: Record<string, unknown> = {
      symbol,
      productType: PRODUCT_TYPE,
      marginCoin: MARGIN_COIN,
      leverage: String(Math.round(leverage)),
    };
    if (posMode === "hedge_mode" && holdSide) {
      body.holdSide = holdSide;
    }
    await this.request("POST", "/api/v2/mix/account/set-leverage", undefined, body, true);
  }

  async placeMarketOpenOrder(params: {
    symbol: string;
    direction: HoldSide;
    size: string;
    posMode: PosMode;
    stopLossPrice?: string;
    takeProfitPrice?: string;
  }): Promise<{ orderId?: string }> {
    const body: Record<string, unknown> = {
      symbol: params.symbol,
      productType: PRODUCT_TYPE,
      marginCoin: MARGIN_COIN,
      marginMode: "isolated",
      size: params.size,
      side: params.direction === "long" ? "buy" : "sell",
      orderType: "market",
    };
    if (params.posMode === "hedge_mode") {
      body.tradeSide = "open";
    }
    if (params.stopLossPrice) {
      body.presetStopLossPrice = params.stopLossPrice;
    }
    if (params.takeProfitPrice) {
      body.presetStopSurplusPrice = params.takeProfitPrice;
    }
    return await this.request<{ orderId?: string }>(
      "POST",
      "/api/v2/mix/order/place-order",
      undefined,
      body,
      true
    );
  }

  async closePosition(params: {
    symbol: string;
    holdSide: HoldSide;
    posMode: PosMode;
  }): Promise<unknown> {
    const body: Record<string, unknown> = {
      symbol: params.symbol,
      productType: PRODUCT_TYPE,
    };
    if (params.posMode === "hedge_mode") {
      body.holdSide = params.holdSide;
    }
    return await this.request("POST", "/api/v2/mix/order/close-positions", undefined, body, true);
  }

  async cancelPlanOrder(symbol: string, orderId: string, planType: string): Promise<void> {
    await this.request(
      "POST",
      "/api/v2/mix/order/cancel-plan-order",
      undefined,
      {
        symbol,
        productType: PRODUCT_TYPE,
        marginCoin: MARGIN_COIN,
        orderId,
        planType,
      },
      true
    );
  }

  async placePosTpsl(params: {
    symbol: string;
    holdSide: HoldSide;
    stopLossPrice?: string;
    takeProfitPrice?: string;
  }): Promise<unknown> {
    const body: Record<string, unknown> = {
      symbol: params.symbol,
      productType: PRODUCT_TYPE,
      marginCoin: MARGIN_COIN,
      holdSide: params.holdSide,
    };
    if (params.stopLossPrice) {
      body.stopLossTriggerPrice = params.stopLossPrice;
      body.stopLossTriggerType = "mark_price";
    }
    if (params.takeProfitPrice) {
      body.stopSurplusTriggerPrice = params.takeProfitPrice;
      body.stopSurplusTriggerType = "mark_price";
    }
    return await this.request("POST", "/api/v2/mix/order/place-pos-tpsl", undefined, body, true);
  }
}
