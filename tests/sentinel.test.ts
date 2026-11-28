import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateTriggers,
  type PriceSample,
  type SentinelConfig,
  type TickerSnapshotItem,
} from "../src/sentinel.ts";

function makeConfig(overrides: Partial<SentinelConfig> = {}): SentinelConfig {
  return {
    symbols: ["BTCUSDT", "SOLUSDT"],
    pollIntervalSec: 10,
    maxPatrolMinutes: 60,
    spikeWindowMinutes: 5,
    spikeThresholdPct: 1.5,
    priceAlerts: [],
    ...overrides,
  };
}

function makeSnapshot(btc: number, sol: number): Record<string, TickerSnapshotItem> {
  return {
    BTCUSDT: { markPrice: btc, lastPr: btc, change24h: 0.01 },
    SOLUSDT: { markPrice: sol, lastPr: sol, change24h: 0.02 },
  };
}

test("evaluateTriggers fires PRICE_ALERT when crossing above or below", () => {
  const startedAtMs = 1_000_000;
  const nowMs = startedAtMs + 30_000;
  const history = new Map<string, PriceSample[]>();

  const aboveConfig = makeConfig({
    priceAlerts: [{ symbol: "BTCUSDT", above: 60000, label: "breakout" }],
  });
  const aboveHit = evaluateTriggers({
    config: aboveConfig,
    startedAtMs,
    nowMs,
    snapshot: makeSnapshot(60050, 70),
    history,
  });
  assert.equal(aboveHit?.reason, "PRICE_ALERT");
  assert.equal(aboveHit?.symbol, "BTCUSDT");

  const belowConfig = makeConfig({
    priceAlerts: [{ symbol: "SOLUSDT", below: 68.5, label: "stop proximity" }],
  });
  const belowHit = evaluateTriggers({
    config: belowConfig,
    startedAtMs,
    nowMs,
    snapshot: makeSnapshot(59500, 68.4),
    history,
  });
  assert.equal(belowHit?.reason, "PRICE_ALERT");
  assert.equal(belowHit?.symbol, "SOLUSDT");
});

test("evaluateTriggers detects VOLATILITY_SPIKE inside window and ignores stale samples", () => {
  const startedAtMs = 1_000_000;
  const nowMs = startedAtMs + 10 * 60_000;
  const config = makeConfig({ spikeWindowMinutes: 5, spikeThresholdPct: 1.5 });

  // Stale sample (6 minutes ago) would be > 1.5%, but recent samples (2 minutes ago) are flat
  const staleHistory = new Map<string, PriceSample[]>([
    [
      "SOLUSDT",
      [
        { ts: nowMs - 6 * 60_000, price: 68.0 },
        { ts: nowMs - 2 * 60_000, price: 70.0 },
      ],
    ],
  ]);
  const quiet = evaluateTriggers({
    config,
    startedAtMs,
    nowMs,
    snapshot: makeSnapshot(59500, 70.5), // +0.71% from 70.0 -> below 1.5%
    history: staleHistory,
  });
  assert.equal(quiet, null);

  // Recent drop >= 1.5% inside 5-minute window
  const dropHistory = new Map<string, PriceSample[]>([
    ["SOLUSDT", [{ ts: nowMs - 2 * 60_000, price: 70.0 }]],
  ]);
  const spike = evaluateTriggers({
    config,
    startedAtMs,
    nowMs,
    snapshot: makeSnapshot(59500, 68.9), // -1.57% from 70.0
    history: dropHistory,
  });
  assert.equal(spike?.reason, "VOLATILITY_SPIKE");
  assert.equal(spike?.symbol, "SOLUSDT");
});

test("evaluateTriggers fires ROUTINE_CHECK after maxPatrolMinutes and returns null when quiet", () => {
  const startedAtMs = 1_000_000;
  const config = makeConfig({ maxPatrolMinutes: 60 });
  const history = new Map<string, PriceSample[]>([
    ["BTCUSDT", [{ ts: startedAtMs + 59 * 60_000, price: 59500 }]],
    ["SOLUSDT", [{ ts: startedAtMs + 59 * 60_000, price: 70.0 }]],
  ]);

  const before = evaluateTriggers({
    config,
    startedAtMs,
    nowMs: startedAtMs + 59 * 60_000 + 59_000,
    snapshot: makeSnapshot(59550, 70.1),
    history,
  });
  assert.equal(before, null);

  const after = evaluateTriggers({
    config,
    startedAtMs,
    nowMs: startedAtMs + 60 * 60_000,
    snapshot: makeSnapshot(59550, 70.1),
    history,
  });
  assert.equal(after?.reason, "ROUTINE_CHECK");
});
