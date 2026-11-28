import fs from "node:fs";
import path from "node:path";
import type { TraderState } from "./types.ts";

const DEFAULT_STATE: TraderState = {
  round: 0,
  memo: "",
  recentSays: [],
  lastRunAt: null,
};

export function loadState(projectDir: string): TraderState {
  const statePath = path.join(projectDir, "data", "state.json");
  if (!fs.existsSync(statePath)) {
    return { ...DEFAULT_STATE, recentSays: [] };
  }
  try {
    const raw = fs.readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<TraderState>;
    return {
      round: typeof parsed.round === "number" ? parsed.round : 0,
      memo: typeof parsed.memo === "string" ? parsed.memo : "",
      recentSays: Array.isArray(parsed.recentSays) ? parsed.recentSays.slice(-10) : [],
      lastRunAt: typeof parsed.lastRunAt === "string" ? parsed.lastRunAt : null,
    };
  } catch {
    return { ...DEFAULT_STATE, recentSays: [] };
  }
}

export function saveState(projectDir: string, state: TraderState): void {
  const dataDir = path.join(projectDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const statePath = path.join(dataDir, "state.json");
  const trimmed: TraderState = {
    ...state,
    recentSays: state.recentSays.slice(-8),
  };
  fs.writeFileSync(statePath, JSON.stringify(trimmed, null, 2) + "\n", "utf8");
}

export function writeRoundLog(projectDir: string, payload: unknown): string {
  const roundsDir = path.join(projectDir, "logs", "rounds");
  fs.mkdirSync(roundsDir, { recursive: true });
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  const filePath = path.join(roundsDir, `${stamp}.json`);
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2) + "\n", "utf8");
  return filePath;
}
