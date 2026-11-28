import { loadConfig } from "./env.ts";
import { runCheck, runCloseAll, runLoop, runOnce } from "./runner.ts";
import type { LlmProvider, RunMode } from "./types.ts";

function printHelp(): void {
  console.log(`
ai-bitget-trader — Bitget USDT-M 合约 AI 交易助手 (Node.js 原生 TS)

用法:
  node src/cli.ts check                  体检白名单合约规格、最小名义门槛与保证金可行性（有密钥时同时校验账户）
  node src/cli.ts once [--dry-run] [--mock]   立即执行一轮数据拉取 -> AI 决策 -> 风控校验 -> 下单/模拟
  node src/cli.ts loop [--dry-run]       按 GRANULARITY 收盘自动定时循环执行
  node src/cli.ts close-all [--live]     紧急全平所有 USDT-FUTURES 持仓（默认 dry-run 预览，加 --live 执行）

提示:
  - 优先使用 .env 中的 RUN_MODE（默认 dry_run），--dry-run 始终强制模拟不发真单。
  - Windows PowerShell 若禁用 npm.ps1，请直接使用 node src/cli.ts ... 运行。
`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0] ?? "help";
  const flags = new Set(args.slice(1));

  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    printHelp();
    return;
  }

  let runModeOverride: RunMode | undefined;
  if (flags.has("--dry-run")) {
    runModeOverride = "dry_run";
  } else if (flags.has("--live") && cmd === "close-all") {
    runModeOverride = "live";
  }

  const llmOverride: LlmProvider | undefined = flags.has("--mock") ? "mock" : undefined;

  const config = loadConfig({
    runMode: runModeOverride,
    llmProvider: llmOverride,
  });

  switch (cmd) {
    case "check":
      await runCheck(config);
      break;
    case "once":
      await runOnce(config);
      break;
    case "loop":
      await runLoop(config);
      break;
    case "close-all":
      await runCloseAll(config);
      break;
    default:
      console.error(`未知命令: ${cmd}`);
      printHelp();
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("[FATAL]", err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
