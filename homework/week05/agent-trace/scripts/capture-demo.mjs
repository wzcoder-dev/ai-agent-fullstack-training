import { spawnSync } from "node:child_process";
import { copyFileSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = process.argv[2]
  ? resolve(process.argv[2])
  : join(root, "runs", `pi-session-${Date.now()}.jsonl`);
const project = mkdtempSync(join(tmpdir(), "week05-pi-session-"));
const traceFile = join(project, "trace.jsonl");

const piArgs = [
  "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files",
  "--offline", "-e", join(root, "src/trace-extension.ts"),
  "--provider", process.env.PI_TRACE_PROVIDER ?? "deepseek",
  "--model", process.env.PI_TRACE_MODEL ?? "deepseek-flash",
  "--thinking", "off", "--mode", "json", "--session-dir", join(project, "sessions"),
  "--tools", "read", "--print",
];

function runRound(number, prompt) {
  const args = number === 1 ? [...piArgs, prompt] : [...piArgs, "--continue", prompt];
  const result = spawnSync("pi", args, {
    cwd: project,
    env: { ...process.env, PI_TELEMETRY: "0", PI_TRACE_FILE: traceFile, PI_TRACE_INCLUDE_RESPONSE_PREVIEW: "1" },
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`第 ${number} 轮 Pi 退出，退出码 ${result.status}。`);

  const messages = result.stdout.split("\n").filter(line => line.startsWith("{"))
    .map(line => JSON.parse(line))
    .filter(event => event.type === "message_end" && event.message.role === "assistant");
  const answer = messages.at(-1)?.message;
  if (!answer || answer.stopReason === "error" || answer.stopReason === "aborted") {
    throw new Error(`第 ${number} 轮模型没有完成回复，请检查 Pi 的模型配置。`);
  }
  return answer.content.filter(block => block.type === "text").map(block => block.text).join(" ");
}

try {
  writeFileSync(join(project, "demo.txt"), "Trace collection example. Project name: cedar.\n");
  const first = runRound(1, "先用 read 工具读取 demo.txt，然后告诉我文件中 project name 的值。");
  const second = runRound(2, "根据你上一轮回答，把 project name 转成大写，只回复值，不使用工具。");
  const events = readFileSync(traceFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const starts = events.filter(event => event.type === "round_start");
  const ends = events.filter(event => event.type === "round_end");
  const sameSession = new Set(events.map(event => event.sessionId)).size === 1;
  const hasSuccessfulRead = events.some(event => event.type === "tool_execution_end" && event.toolName === "read" && event.isError === false);
  if (starts.length !== 2 || ends.length !== 2 || !sameSession || !hasSuccessfulRead ||
      !first.toLowerCase().includes("cedar") || !second.includes("CEDAR")) {
    throw new Error("演示校验失败，需要同一个会话中的两轮回复和至少一次成功的 read 调用。");
  }
  mkdirSync(dirname(output), { recursive: true });
  copyFileSync(traceFile, output, constants.COPYFILE_EXCL);
  console.log(`已采集两轮真实 Pi 对话到 ${output}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  rmSync(project, { recursive: true, force: true });
}
