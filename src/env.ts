import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Config, LlmProvider, RunMode } from "./types.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_PROJECT_DIR = path.resolve(__dirname, "..");

const ALLOWED_GRANULARITIES = new Set(["1m", "5m", "15m", "30m", "1H", "4H", "6H", "12H", "1Dutc"]);

export function parseEnvFile(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const withoutExport = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eqIndex = withoutExport.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = withoutExport.slice(0, eqIndex).trim();
    let val = withoutExport.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    } else {
      const hashIdx = val.indexOf(" #");
      if (hashIdx >= 0) {
        val = val.slice(0, hashIdx).trim();
      }
    }
    result[key] = val;
  }
  return result;
}

export function loadDotEnv(projectDir = DEFAULT_PROJECT_DIR): void {
  const envPath = path.join(projectDir, ".env");
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, "utf8");
  const parsed = parseEnvFile(content);
  for (const [k, v] of Object.entries(parsed)) {
    if (process.env[k] === undefined) {
      process.env[k] = v;
    }
  }
}

export function normalizeGranularity(raw: string | undefined): string {
  const value = (raw ?? "4H").trim();
  const map: Record<string, string> = {
    "1m": "1m",
    "5m": "5m",
    "15m": "15m",
    "30m": "30m",
    "1h": "1H",
    "1H": "1H",
    "4h": "4H",
    "4H": "4H",
    "6h": "6H",
    "6H": "6H",
    "12h": "12H",
    "12H": "12H",
    "1d": "1Dutc",
    "1D": "1Dutc",
    "1dutc": "1Dutc",
    "1Dutc": "1Dutc",
  };
  const normalized = map[value] ?? value;
  if (!ALLOWED_GRANULARITIES.has(normalized)) {
    throw new Error(`Unsupported GRANULARITY "${value}". Allowed: ${Array.from(ALLOWED_GRANULARITIES).join(", ")}`);
  }
  return normalized;
}

export function granularityToMs(granularity: string): number {
  switch (granularity) {
    case "1m":
      return 60_000;
    case "5m":
      return 5 * 60_000;
    case "15m":
      return 15 * 60_000;
    case "30m":
      return 30 * 60_000;
    case "1H":
      return 60 * 60_000;
    case "4H":
      return 4 * 60 * 60_000;
    case "6H":
      return 6 * 60 * 60_000;
    case "12H":
      return 12 * 60 * 60_000;
    case "1Dutc":
      return 24 * 60 * 60_000;
    default:
      return 4 * 60 * 60_000;
  }
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const lower = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(lower)) return true;
  if (["0", "false", "no", "off"].includes(lower)) return false;
  return fallback;
}

function parseNumber(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

export interface ConfigOverrides {
  projectDir?: string;
  runMode?: RunMode;
  llmProvider?: LlmProvider;
}

export function loadConfig(overrides: ConfigOverrides = {}): Config {
  const projectDir = overrides.projectDir ?? DEFAULT_PROJECT_DIR;
  loadDotEnv(projectDir);

  const rawRunMode = (overrides.runMode ?? process.env.RUN_MODE ?? "dry_run").trim().toLowerCase();
  const runMode: RunMode = rawRunMode === "live" ? "live" : "dry_run";

  const rawProvider = (overrides.llmProvider ?? process.env.LLM_PROVIDER ?? "gemini").trim().toLowerCase();
  const llmProvider: LlmProvider =
    rawProvider === "openai" || rawProvider === "cli" || rawProvider === "mock" ? rawProvider : "gemini";

  const symbolsRaw =
    process.env.SYMBOLS ??
    "BTCUSDT,ETHUSDT,SOLUSDT,DOGEUSDT,XRPUSDT,SUIUSDT,NVDAUSDT,TSLAUSDT,AAPLUSDT,QQQUSDT,PAXGUSDT,XAUUSDT";
  const symbols = Array.from(
    new Set(
      symbolsRaw
        .split(",")
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean)
    )
  );
  if (symbols.length === 0) {
    throw new Error("SYMBOLS must contain at least one futures symbol, e.g. SOLUSDT");
  }

  const rawCliArgs = (process.env.LLM_CLI_ARGS ?? "").trim();
  const llmCliArgs = rawCliArgs ? rawCliArgs.split(/\s+/).filter(Boolean) : [];

  return {
    projectDir,
    runMode,
    bitgetDemo: parseBool(process.env.BITGET_DEMO, false),
    bitgetApiKey: (process.env.BITGET_API_KEY ?? "").trim(),
    bitgetApiSecret: (process.env.BITGET_API_SECRET ?? "").trim(),
    bitgetApiPassphrase: (process.env.BITGET_API_PASSPHRASE ?? "").trim(),
    symbols,
    granularity: normalizeGranularity(process.env.GRANULARITY),
    windowBars: clamp(Math.floor(parseNumber(process.env.WINDOW_BARS, 48)), 10, 200),
    maxLeverage: clamp(Math.floor(parseNumber(process.env.MAX_LEVERAGE, 30)), 1, 30),
    maxConcurrentPositions: clamp(Math.floor(parseNumber(process.env.MAX_CONCURRENT_POSITIONS, 3)), 1, 20),
    maxMarginUsagePct: clamp(parseNumber(process.env.MAX_MARGIN_USAGE_PCT, 0.85), 0.1, 0.98),
    minEquityStopUsdt: Math.max(0, parseNumber(process.env.MIN_EQUITY_STOP_USDT, 200)),
    requireStopLoss: parseBool(process.env.REQUIRE_STOP_LOSS, true),
    llmProvider,
    geminiApiKey: (process.env.GEMINI_API_KEY ?? "").trim(),
    geminiModel: (process.env.GEMINI_MODEL ?? "gemini-2.5-pro").trim(),
    openaiBaseUrl: (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").trim().replace(/\/+$/, ""),
    openaiApiKey: (process.env.OPENAI_API_KEY ?? "").trim(),
    openaiModel: (process.env.OPENAI_MODEL ?? "gpt-4o").trim(),
    llmCliCmd: (process.env.LLM_CLI_CMD ?? "gemini").trim(),
    llmCliArgs,
    dryRunEquityUsdt: Math.max(0.1, parseNumber(process.env.DRY_RUN_EQUITY_USDT, 1000)),
  };
}

export function hasBitgetCredentials(config: Config): boolean {
  return Boolean(config.bitgetApiKey && config.bitgetApiSecret && config.bitgetApiPassphrase);
}
