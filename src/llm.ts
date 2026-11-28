import { spawnSync } from "node:child_process";
import { extractJsonObject } from "./risk.ts";
import type { AiDecisionPayload, Config } from "./types.ts";

function normalizePayload(raw: unknown): AiDecisionPayload {
  if (!raw || typeof raw !== "object") {
    throw new Error("AI response JSON is not an object");
  }
  const obj = raw as Record<string, unknown>;
  const say = typeof obj.say === "string" ? obj.say.trim() : "";
  const memo = typeof obj.memo === "string" ? obj.memo.trim() : "";
  const decisions = Array.isArray(obj.decisions) ? obj.decisions : [];
  return {
    say: say || "(no say)",
    memo,
    decisions: decisions.map((d) => {
      const item = (d && typeof d === "object" ? d : {}) as Record<string, unknown>;
      return {
        symbol: String(item.symbol ?? "").trim().toUpperCase(),
        action: String(item.action ?? "hold").trim() as AiDecisionPayload["decisions"][number]["action"],
        margin_usdt: item.margin_usdt === null || item.margin_usdt === undefined ? null : Number(item.margin_usdt),
        leverage: item.leverage === null || item.leverage === undefined ? null : Number(item.leverage),
        stop_loss: item.stop_loss === null || item.stop_loss === undefined ? null : Number(item.stop_loss),
        take_profit: item.take_profit === null || item.take_profit === undefined ? null : Number(item.take_profit),
        reason: typeof item.reason === "string" ? item.reason : undefined,
      };
    }),
  };
}

async function callGemini(prompt: string, config: Config): Promise<string> {
  if (!config.geminiApiKey) {
    throw new Error("Missing GEMINI_API_KEY in .env");
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.geminiModel)}:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: "application/json",
      },
    }),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Gemini API HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  const data = JSON.parse(text) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const out = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
  if (!out) {
    throw new Error(`Gemini API returned empty content: ${text.slice(0, 300)}`);
  }
  return out;
}

async function callOpenAiCompatible(prompt: string, config: Config): Promise<string> {
  if (!config.openaiApiKey) {
    throw new Error("Missing OPENAI_API_KEY in .env");
  }
  const url = `${config.openaiBaseUrl}/chat/completions`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.openaiApiKey}`,
    },
    body: JSON.stringify({
      model: config.openaiModel,
      temperature: 0.2,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: "You are a disciplined crypto perpetual futures trader. Respond with a single valid JSON object only.",
        },
        { role: "user", content: prompt },
      ],
    }),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`OpenAI-compatible API HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  const data = JSON.parse(text) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const out = data.choices?.[0]?.message?.content ?? "";
  if (!out) {
    throw new Error(`OpenAI-compatible API returned empty content: ${text.slice(0, 300)}`);
  }
  return out;
}

function callCli(prompt: string, config: Config): string {
  if (!config.llmCliCmd) {
    throw new Error("Missing LLM_CLI_CMD in .env");
  }
  const res = spawnSync(config.llmCliCmd, config.llmCliArgs, {
    input: prompt,
    encoding: "utf8",
    timeout: 90_000,
    shell: process.platform === "win32",
  });
  if (res.error) {
    throw new Error(`LLM CLI error: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`LLM CLI exited with code ${res.status}: ${(res.stderr || res.stdout || "").slice(0, 300)}`);
  }
  return res.stdout;
}

function callMock(): string {
  return JSON.stringify({
    say: "Mock mode: market check passed, holding cash and observing structure.",
    memo: "Mock test round completed. Waiting for real LLM provider configuration.",
    decisions: [],
  });
}

export async function requestAiDecision(
  prompt: string,
  config: Config
): Promise<{ rawText: string; payload: AiDecisionPayload }> {
  let rawText: string;
  switch (config.llmProvider) {
    case "gemini":
      rawText = await callGemini(prompt, config);
      break;
    case "openai":
      rawText = await callOpenAiCompatible(prompt, config);
      break;
    case "cli":
      rawText = callCli(prompt, config);
      break;
    case "mock":
      rawText = callMock();
      break;
  }
  const extracted = extractJsonObject(rawText);
  const payload = normalizePayload(extracted);
  return { rawText, payload };
}
