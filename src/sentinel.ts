import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface PriceAlert {
  symbol: string;
  above?: number;
  below?: number;
  label?: string;
}

export interface SentinelConfig {
  symbols: string[];
  pollIntervalSec: number;
  maxPatrolMinutes: number;
  spikeWindowMinutes: number;
  spikeThresholdPct: number;
  priceAlerts: PriceAlert[];
  thesis?: string;
}

export interface PriceSample {
  ts: number;
  price: number;
}

export interface TickerSnapshotItem {
  markPrice: number;
  lastPr: number;
  change24h: number;
}

export type TriggerReason = "PRICE_ALERT" | "VOLATILITY_SPIKE" | "ROUTINE_CHECK" | "NETWORK_ERROR";

export interface TriggerEvent {
  reason: TriggerReason;
  symbol?: string;
  detail: string;
  triggeredAt: string;
  snapshot: Record<string, TickerSnapshotItem>;
}

const DEFAULT_CONFIG: SentinelConfig = {
  symbols: [
    "BTCUSDT",
    "ETHUSDT",
    "SOLUSDT",
    "DOGEUSDT",
    "XRPUSDT",
    "SUIUSDT",
    "NVDAUSDT",
    "TSLAUSDT",
    "AAPLUSDT",
    "QQQUSDT",
    "PAXGUSDT",
    "XAUUSDT",
  ],
  pollIntervalSec: 10,
  maxPatrolMinutes: 60,
  spikeWindowMinutes: 5,
  spikeThresholdPct: 1.5,
  priceAlerts: [],
};

const BITGET_BASE_URL = "https://api.bitget.com";
const PRODUCT_TYPE = "USDT-FUTURES";

export function evaluateTriggers(params: {
  config: SentinelConfig;
  startedAtMs: number;
  nowMs: number;
  snapshot: Record<string, TickerSnapshotItem>;
  history: Map<string, PriceSample[]>;
}): TriggerEvent | null {
  const { config, startedAtMs, nowMs, snapshot, history } = params;
  const triggeredAt = new Date(nowMs).toISOString();

  // 1. Price alerts (key breakout / breakdown / TP-SL proximity levels)
  for (const alert of config.priceAlerts) {
    const sym = alert.symbol.toUpperCase();
    const tick = snapshot[sym];
    if (!tick || !Number.isFinite(tick.markPrice) || tick.markPrice <= 0) continue;

    if (alert.above !== undefined && tick.markPrice >= alert.above) {
      const label = alert.label ? ` (${alert.label})` : "";
      return {
        reason: "PRICE_ALERT",
        symbol: sym,
        detail: `${sym} markPrice ${tick.markPrice} crossed >= ${alert.above}${label}`,
        triggeredAt,
        snapshot,
      };
    }
    if (alert.below !== undefined && tick.markPrice <= alert.below) {
      const label = alert.label ? ` (${alert.label})` : "";
      return {
        reason: "PRICE_ALERT",
        symbol: sym,
        detail: `${sym} markPrice ${tick.markPrice} crossed <= ${alert.below}${label}`,
        triggeredAt,
        snapshot,
      };
    }
  }

  // 2. Rapid volatility spike within spikeWindowMinutes
  const windowStartMs = nowMs - Math.max(1, config.spikeWindowMinutes) * 60_000;
  for (const symRaw of config.symbols) {
    const sym = symRaw.toUpperCase();
    const tick = snapshot[sym];
    if (!tick || !Number.isFinite(tick.markPrice) || tick.markPrice <= 0) continue;

    const samples = (history.get(sym) ?? []).filter((s) => s.ts >= windowStartMs && s.ts <= nowMs && s.price > 0);
    if (samples.length === 0) continue;

    let minSample = samples[0];
    let maxSample = samples[0];
    for (const s of samples) {
      if (s.price < minSample.price) minSample = s;
      if (s.price > maxSample.price) maxSample = s;
    }

    const upPct = ((tick.markPrice - minSample.price) / minSample.price) * 100;
    const downPct = ((maxSample.price - tick.markPrice) / maxSample.price) * 100;
    if (upPct >= config.spikeThresholdPct) {
      return {
        reason: "VOLATILITY_SPIKE",
        symbol: sym,
        detail: `${sym} surged +${upPct.toFixed(2)}% from ${minSample.price} to ${tick.markPrice} within ${config.spikeWindowMinutes}m`,
        triggeredAt,
        snapshot,
      };
    }
    if (downPct >= config.spikeThresholdPct) {
      return {
        reason: "VOLATILITY_SPIKE",
        symbol: sym,
        detail: `${sym} dropped -${downPct.toFixed(2)}% from ${maxSample.price} to ${tick.markPrice} within ${config.spikeWindowMinutes}m`,
        triggeredAt,
        snapshot,
      };
    }
  }

  // 3. Routine check-in timer
  if (nowMs - startedAtMs >= Math.max(1, config.maxPatrolMinutes) * 60_000) {
    return {
      reason: "ROUTINE_CHECK",
      detail: `Routine check after ${config.maxPatrolMinutes}m patrol window`,
      triggeredAt,
      snapshot,
    };
  }

  return null;
}

async function fetchBitgetJson<T>(endpoint: string): Promise<T> {
  const res = await fetch(`${BITGET_BASE_URL}${endpoint}`, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  let parsed: { code?: string; msg?: string; data?: T } | null = null;
  try {
    parsed = JSON.parse(text) as { code?: string; msg?: string; data?: T };
  } catch {
    throw new Error(`HTTP ${res.status} non-JSON response on ${endpoint}`);
  }
  if (!res.ok || parsed.code !== "00000" || parsed.data === undefined) {
    throw new Error(`Bitget API error [${parsed.code ?? res.status}]: ${parsed.msg ?? res.statusText}`);
  }
  return parsed.data;
}

async function fetchSingleTicker(symbol: string): Promise<TickerSnapshotItem> {
  const raw = await fetchBitgetJson<Record<string, string> | Array<Record<string, string>>>(
    `/api/v2/mix/market/ticker?productType=${PRODUCT_TYPE}&symbol=${encodeURIComponent(symbol)}`
  );
  const item = Array.isArray(raw) ? raw[0] : raw;
  if (!item) {
    throw new Error(`Empty ticker for ${symbol}`);
  }
  const lastPr = Number(item.lastPr ?? 0);
  return {
    markPrice: Number(item.markPrice ?? lastPr),
    lastPr,
    change24h: Number(item.change24h ?? 0),
  };
}

export async function fetchTickerSnapshot(symbols: string[]): Promise<Record<string, TickerSnapshotItem>> {
  const wanted = new Set(symbols.map((s) => s.toUpperCase()));
  const snapshot: Record<string, TickerSnapshotItem> = {};

  try {
    const all = await fetchBitgetJson<Array<Record<string, string>>>(
      `/api/v2/mix/market/tickers?productType=${PRODUCT_TYPE}`
    );
    for (const item of all) {
      const sym = String(item.symbol ?? "").toUpperCase();
      if (!wanted.has(sym)) continue;
      const lastPr = Number(item.lastPr ?? 0);
      snapshot[sym] = {
        markPrice: Number(item.markPrice ?? lastPr),
        lastPr,
        change24h: Number(item.change24h ?? 0),
      };
    }
  } catch {
    // Fall back to individual ticker calls below
  }

  const missing = Array.from(wanted).filter((s) => !snapshot[s]);
  if (missing.length > 0) {
    await Promise.all(
      missing.map(async (sym) => {
        snapshot[sym] = await fetchSingleTicker(sym);
      })
    );
  }

  return snapshot;
}

function loadSentinelConfig(configPath: string, overrides: { minutes?: number; spike?: number }): SentinelConfig {
  let base: Partial<SentinelConfig> = {};
  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, "utf8");
    base = JSON.parse(raw) as Partial<SentinelConfig>;
  }
  const symbols =
    Array.isArray(base.symbols) && base.symbols.length > 0
      ? base.symbols.map((s) => String(s).trim().toUpperCase()).filter(Boolean)
      : DEFAULT_CONFIG.symbols;

  return {
    symbols,
    pollIntervalSec: Math.max(3, Number(base.pollIntervalSec ?? DEFAULT_CONFIG.pollIntervalSec)),
    maxPatrolMinutes: Math.max(
      1,
      Number(overrides.minutes ?? base.maxPatrolMinutes ?? DEFAULT_CONFIG.maxPatrolMinutes)
    ),
    spikeWindowMinutes: Math.max(1, Number(base.spikeWindowMinutes ?? DEFAULT_CONFIG.spikeWindowMinutes)),
    spikeThresholdPct: Math.max(
      0.1,
      Number(overrides.spike ?? base.spikeThresholdPct ?? DEFAULT_CONFIG.spikeThresholdPct)
    ),
    priceAlerts: Array.isArray(base.priceAlerts) ? base.priceAlerts : [],
    thesis: typeof base.thesis === "string" ? base.thesis : undefined,
  };
}

function parseCliArgs(argv: string[]): {
  configPath: string;
  once: boolean;
  minutes?: number;
  spike?: number;
} {
  const __filename = fileURLToPath(import.meta.url);
  const projectDir = path.resolve(path.dirname(__filename), "..");
  let configPath = path.join(projectDir, "data", "sentinel.json");
  let once = false;
  let minutes: number | undefined;
  let spike: number | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--once") {
      once = true;
    } else if (arg === "--config" && argv[i + 1]) {
      configPath = path.resolve(argv[++i]);
    } else if (arg === "--minutes" && argv[i + 1]) {
      minutes = Number(argv[++i]);
    } else if (arg === "--spike" && argv[i + 1]) {
      spike = Number(argv[++i]);
    }
  }
  return { configPath, once, minutes, spike };
}

function printWakeup(event: TriggerEvent, thesis?: string): void {
  console.log("\n=== SENTINEL WAKEUP ===");
  console.log(`Reason: ${event.reason}`);
  if (event.symbol) console.log(`Symbol: ${event.symbol}`);
  console.log(`Detail: ${event.detail}`);
  if (thesis) console.log(`Thesis: ${thesis}`);
  console.log("Snapshot:");
  for (const [sym, tick] of Object.entries(event.snapshot)) {
    console.log(`  - ${sym}: mark=${tick.markPrice} last=${tick.lastPr} 24h=${(tick.change24h * 100).toFixed(2)}%`);
  }
  console.log("--- JSON ---");
  console.log(JSON.stringify(event, null, 2));
}

async function runCli(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const config = loadSentinelConfig(args.configPath, { minutes: args.minutes, spike: args.spike });

  if (args.once) {
    const snapshot = await fetchTickerSnapshot(config.symbols);
    console.log(`Sentinel single poll OK (${config.symbols.length} symbols @ ${new Date().toISOString()}):`);
    for (const sym of config.symbols) {
      const t = snapshot[sym];
      if (!t) continue;
      console.log(`  - ${sym}: mark=${t.markPrice} | last=${t.lastPr} | 24h=${(t.change24h * 100).toFixed(2)}%`);
    }
    return;
  }

  let stopping = false;
  process.on("SIGINT", () => {
    stopping = true;
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    stopping = true;
    process.exit(0);
  });

  const startedAtMs = Date.now();
  const history = new Map<string, PriceSample[]>();
  const keepHistoryMs = Math.max(2, config.spikeWindowMinutes) * 60_000;
  let consecutiveFailures = 0;
  let lastSnapshot: Record<string, TickerSnapshotItem> = {};

  console.log(
    `Sentinel watching [${config.symbols.join(", ")}] every ${config.pollIntervalSec}s | spike >= ${config.spikeThresholdPct}%/${config.spikeWindowMinutes}m | alerts=${config.priceAlerts.length} | routine=${config.maxPatrolMinutes}m`
  );

  while (!stopping) {
    const nowMs = Date.now();
    try {
      const snapshot = await fetchTickerSnapshot(config.symbols);
      lastSnapshot = snapshot;
      consecutiveFailures = 0;

      for (const [sym, tick] of Object.entries(snapshot)) {
        const list = history.get(sym) ?? [];
        list.push({ ts: nowMs, price: tick.markPrice });
        const cutoff = nowMs - keepHistoryMs;
        history.set(
          sym,
          list.filter((s) => s.ts >= cutoff)
        );
      }

      const event = evaluateTriggers({
        config,
        startedAtMs,
        nowMs,
        snapshot,
        history,
      });
      if (event) {
        printWakeup(event, config.thesis);
        return;
      }
    } catch (err) {
      consecutiveFailures += 1;
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[WARN ${consecutiveFailures}/12] ${msg}`);
      if (consecutiveFailures >= 12) {
        printWakeup(
          {
            reason: "NETWORK_ERROR",
            detail: `12 consecutive Bitget ticker fetch failures: ${msg}`,
            triggeredAt: new Date(nowMs).toISOString(),
            snapshot: lastSnapshot,
          },
          config.thesis
        );
        return;
      }
    }

    await new Promise((resolve) => setTimeout(resolve, config.pollIntervalSec * 1000));
  }
}

const isMainModule =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  runCli().catch((err) => {
    console.error("[SENTINEL FATAL]", err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
