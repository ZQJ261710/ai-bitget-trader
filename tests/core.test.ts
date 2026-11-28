import assert from "node:assert/strict";
import test from "node:test";
import { signRequest } from "../src/bitget.ts";
import { extractJsonObject, validateAndNormalizeDecisions } from "../src/risk.ts";
import { computeOrderSize, formatPrice } from "../src/sizing.ts";
import type { AccountSnapshot, Config, ContractInfo, PositionInfo, TickerInfo } from "../src/types.ts";

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    projectDir: ".",
    runMode: "dry_run",
    bitgetDemo: false,
    bitgetApiKey: "",
    bitgetApiSecret: "",
    bitgetApiPassphrase: "",
    symbols: ["BTCUSDT", "ETHUSDT", "SOLUSDT", "DOGEUSDT"],
    granularity: "4H",
    windowBars: 48,
    maxLeverage: 30,
    maxConcurrentPositions: 3,
    maxMarginUsagePct: 0.85,
    minEquityStopUsdt: 3,
    requireStopLoss: true,
    llmProvider: "mock",
    geminiApiKey: "",
    geminiModel: "gemini-2.5-pro",
    openaiBaseUrl: "https://api.openai.com/v1",
    openaiApiKey: "",
    openaiModel: "gpt-4o",
    llmCliCmd: "gemini",
    llmCliArgs: [],
    dryRunEquityUsdt: 15,
    ...overrides,
  };
}

function makeContracts(): Map<string, ContractInfo> {
  const list: ContractInfo[] = [
    {
      symbol: "BTCUSDT",
      baseCoin: "BTC",
      quoteCoin: "USDT",
      minTradeNum: 0.001,
      minTradeUSDT: 5,
      sizeMultiplier: 0.001,
      volumePlace: 3,
      pricePlace: 1,
      priceEndStep: 1,
      minLever: 1,
      maxLever: 125,
      makerFeeRate: 0.0002,
      takerFeeRate: 0.0006,
      symbolStatus: "normal",
    },
    {
      symbol: "ETHUSDT",
      baseCoin: "ETH",
      quoteCoin: "USDT",
      minTradeNum: 0.01,
      minTradeUSDT: 5,
      sizeMultiplier: 0.01,
      volumePlace: 2,
      pricePlace: 2,
      priceEndStep: 1,
      minLever: 1,
      maxLever: 125,
      makerFeeRate: 0.0002,
      takerFeeRate: 0.0006,
      symbolStatus: "normal",
    },
    {
      symbol: "SOLUSDT",
      baseCoin: "SOL",
      quoteCoin: "USDT",
      minTradeNum: 0.1,
      minTradeUSDT: 5,
      sizeMultiplier: 0.1,
      volumePlace: 1,
      pricePlace: 3,
      priceEndStep: 1,
      minLever: 1,
      maxLever: 100,
      makerFeeRate: 0.0002,
      takerFeeRate: 0.0006,
      symbolStatus: "normal",
    },
    {
      symbol: "DOGEUSDT",
      baseCoin: "DOGE",
      quoteCoin: "USDT",
      minTradeNum: 10,
      minTradeUSDT: 5,
      sizeMultiplier: 1,
      volumePlace: 0,
      pricePlace: 5,
      priceEndStep: 1,
      minLever: 1,
      maxLever: 75,
      makerFeeRate: 0.0002,
      takerFeeRate: 0.0006,
      symbolStatus: "normal",
    },
  ];
  return new Map(list.map((c) => [c.symbol, c]));
}

function makeTickers(): Map<string, TickerInfo> {
  const prices: Record<string, number> = {
    BTCUSDT: 60000,
    ETHUSDT: 2500,
    SOLUSDT: 140,
    DOGEUSDT: 0.15,
  };
  const map = new Map<string, TickerInfo>();
  for (const [symbol, price] of Object.entries(prices)) {
    map.set(symbol, {
      symbol,
      lastPr: price,
      markPrice: price,
      indexPrice: price,
      bidPr: price,
      askPr: price,
      change24h: 0.01,
      fundingRate: 0.0001,
      high24h: price * 1.02,
      low24h: price * 0.98,
      usdtVolume: 1_000_000,
    });
  }
  return map;
}

function makeAccount(usdtEquity = 15, isolatedMaxAvailable = 15): AccountSnapshot {
  return {
    usdtEquity,
    available: isolatedMaxAvailable,
    isolatedMaxAvailable,
    crossedMaxAvailable: isolatedMaxAvailable,
    posMode: "hedge_mode",
    isVirtual: true,
  };
}

test("signRequest generates deterministic Bitget HMAC-SHA256 base64 signature", () => {
  const s1 = signRequest("1700000000000", "GET", "/api/v2/mix/account/accounts?productType=USDT-FUTURES", "", "secret123");
  const s2 = signRequest("1700000000000", "get", "/api/v2/mix/account/accounts?productType=USDT-FUTURES", "", "secret123");
  const s3 = signRequest("1700000000001", "GET", "/api/v2/mix/account/accounts?productType=USDT-FUTURES", "", "secret123");
  assert.equal(s1, s2);
  assert.notEqual(s1, s3);
  assert.match(s1, /^[A-Za-z0-9+/=]+$/);
});

test("formatPrice and computeOrderSize enforce exchange minTradeNum and minTradeUSDT on low-balance accounts", () => {
  const contracts = makeContracts();

  // BTC at 60,000 needs >= 0.001 BTC (= 60U notional); 2.5U @ 30x = 75U -> 0.001 BTC
  const btcSize = computeOrderSize({
    marginUsdt: 2.5,
    leverage: 30,
    price: 60000,
    contract: contracts.get("BTCUSDT")!,
  });
  assert.equal(btcSize.ok, true);
  if (btcSize.ok) {
    assert.equal(btcSize.formattedSize, "0.001");
  }

  // BTC with 1.5U @ 10x = 15U notional < 60U minTradeNum*price -> rejected
  const btcTooSmall = computeOrderSize({
    marginUsdt: 1.5,
    leverage: 10,
    price: 60000,
    contract: contracts.get("BTCUSDT")!,
  });
  assert.equal(btcTooSmall.ok, false);

  // SOL at 140 with 3U @ 10x = 30U notional -> 0.2 SOL (28U)
  const solSize = computeOrderSize({
    marginUsdt: 3,
    leverage: 10,
    price: 140,
    contract: contracts.get("SOLUSDT")!,
  });
  assert.equal(solSize.ok, true);
  if (solSize.ok) {
    assert.equal(solSize.formattedSize, "0.2");
  }

  // DOGE at 0.15 with 4U @ 5x = 20U -> 133 DOGE
  const dogeSize = computeOrderSize({
    marginUsdt: 4,
    leverage: 5,
    price: 0.15,
    contract: contracts.get("DOGEUSDT")!,
  });
  assert.equal(dogeSize.ok, true);
  if (dogeSize.ok) {
    assert.equal(dogeSize.formattedSize, "133");
  }

  assert.equal(formatPrice(140.12349, contracts.get("SOLUSDT")!), "140.123");
  assert.equal(formatPrice(0.151234, contracts.get("DOGEUSDT")!), "0.15123");
});

test("extractJsonObject handles raw JSON and markdown code fences", () => {
  const plain = extractJsonObject('{"say":"ok","memo":"m","decisions":[]}') as { say: string };
  assert.equal(plain.say, "ok");

  const fenced = extractJsonObject('Here is my answer:\n```json\n{"say":"hi","memo":"note","decisions":[]}\n```') as {
    say: string;
  };
  assert.equal(fenced.say, "hi");
});

test("risk guard clamps leverage to 30x, tightens SL inside liquidation buffer, and rejects invalid SL", () => {
  const contracts = makeContracts();
  const tickers = makeTickers();
  const config = makeConfig({ maxLeverage: 30 });
  const account = makeAccount(15, 15);

  const verdict = validateAndNormalizeDecisions({
    payload: {
      say: "test",
      memo: "test",
      decisions: [
        {
          symbol: "SOLUSDT",
          action: "open_long",
          margin_usdt: 4,
          leverage: 50, // exceeds 30x -> clamped to 30x
          stop_loss: 120, // ~14.3% below 140, way beyond 30x liquidation (~2.83% buffer) -> tightened
          take_profit: 160,
        },
        {
          symbol: "DOGEUSDT",
          action: "open_short",
          margin_usdt: 4,
          leverage: 10,
          stop_loss: 0.14, // invalid: short SL below markPrice 0.15 -> rejected
        },
      ],
    },
    config,
    account,
    positions: [],
    contracts,
    tickers,
  });

  assert.equal(verdict.approved.length, 1);
  assert.equal(verdict.approved[0].symbol, "SOLUSDT");
  assert.equal(verdict.approved[0].leverage, 30);
  // Tightened SL for 30x long at 140: 140 * (1 - 0.85/30) = 136.033...
  assert.ok((verdict.approved[0].stopLossNum ?? 0) > 135.9 && (verdict.approved[0].stopLossNum ?? 0) < 136.1);
  assert.ok(verdict.approved[0].warnings.length >= 2);

  assert.equal(verdict.rejected.length, 1);
  assert.equal(verdict.rejected[0].symbol, "DOGEUSDT");
});

test("risk guard enforces maxConcurrentPositions, margin budget, reverse-close ordering, and circuit breaker", () => {
  const contracts = makeContracts();
  const tickers = makeTickers();
  const config = makeConfig({ maxConcurrentPositions: 2, maxMarginUsagePct: 0.85, minEquityStopUsdt: 3 });

  // Case 1: Reverse position emits close first, then open; respects maxConcurrentPositions=2
  const existingPositions: PositionInfo[] = [
    {
      symbol: "SOLUSDT",
      holdSide: "short",
      total: 0.5,
      available: 0.5,
      openPriceAvg: 140,
      markPrice: 140,
      unrealizedPL: 0,
      marginSize: 7,
      leverage: 10,
      liquidationPrice: 152,
      marginMode: "isolated",
    },
    {
      symbol: "ETHUSDT",
      holdSide: "long",
      total: 0.02,
      available: 0.02,
      openPriceAvg: 2500,
      markPrice: 2500,
      unrealizedPL: 0,
      marginSize: 5,
      leverage: 10,
      liquidationPrice: 2260,
      marginMode: "isolated",
    },
  ];

  const verdict = validateAndNormalizeDecisions({
    payload: {
      say: "reverse SOL and try DOGE",
      memo: "memo",
      decisions: [
        {
          symbol: "SOLUSDT",
          action: "open_long",
          margin_usdt: 4,
          leverage: 10,
          stop_loss: 135,
        },
        {
          symbol: "DOGEUSDT",
          action: "open_long",
          margin_usdt: 3,
          leverage: 10,
          stop_loss: 0.145,
        },
      ],
    },
    config,
    account: makeAccount(15, 3),
    positions: existingPositions,
    contracts,
    tickers,
  });

  // SOLUSDT reverse -> close short first, then open_long; DOGEUSDT rejected because ETH + SOL already hit maxConcurrentPositions=2
  assert.equal(verdict.approved.length, 2);
  assert.equal(verdict.approved[0].action, "close");
  assert.equal(verdict.approved[0].symbol, "SOLUSDT");
  assert.equal(verdict.approved[0].holdSide, "short");
  assert.equal(verdict.approved[1].action, "open_long");
  assert.equal(verdict.approved[1].symbol, "SOLUSDT");

  assert.equal(verdict.rejected.length, 1);
  assert.equal(verdict.rejected[0].symbol, "DOGEUSDT");

  // Case 2: Circuit breaker triggers when equity < MIN_EQUITY_STOP_USDT
  const brokenVerdict = validateAndNormalizeDecisions({
    payload: {
      say: "try open while broken",
      memo: "m",
      decisions: [
        {
          symbol: "DOGEUSDT",
          action: "open_long",
          margin_usdt: 2,
          leverage: 10,
          stop_loss: 0.145,
        },
        {
          symbol: "ETHUSDT",
          action: "close",
        },
      ],
    },
    config,
    account: makeAccount(2.5, 2.5),
    positions: existingPositions,
    contracts,
    tickers,
  });

  assert.equal(brokenVerdict.circuitBreakerTriggered, true);
  assert.equal(brokenVerdict.approved.length, 1);
  assert.equal(brokenVerdict.approved[0].action, "close");
  assert.equal(brokenVerdict.rejected.length, 1);
  assert.equal(brokenVerdict.rejected[0].symbol, "DOGEUSDT");
});
