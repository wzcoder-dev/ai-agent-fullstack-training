import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import test from "node:test";
import { chromium } from "playwright";

const project = new URL("../", import.meta.url);
const sample = (await readFile(new URL("../examples/pi-session.jsonl", import.meta.url), "utf8"))
  .trim().split("\n").map(JSON.parse);
const readStart = sample.find((event) => event.type === "tool_execution_start" && event.toolName === "read");
const readEnd = sample.find((event) => event.type === "tool_execution_end" && event.toolCallId === readStart.toolCallId);
const totalRuntime = sample.filter((event) => event.type === "round_end")
  .reduce((total, event) => total + event.durationMs, 0);
const totalLabel = `${new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 3 }).format(totalRuntime / 1000)} s`;

function traceFile(name, events) {
  const text = typeof events === "string" ? events : events.map((event) => JSON.stringify(event)).join("\n");
  return { name, mimeType: "application/x-ndjson", buffer: Buffer.from(text) };
}

async function startPreview(t) {
  const baseUrl = process.env.TRACE_WEB_BASE_URL;
  if (baseUrl) return baseUrl;

  const args = ["scripts/web.mjs", "preview", "--host", "127.0.0.1", "--port", "0", "--strictPort"];
  if (process.env.TRACE_WEB_COVERAGE) args.push("--coverage");
  const server = spawn(process.execPath, args, { cwd: project, stdio: ["ignore", "pipe", "pipe"] });
  const stopped = once(server, "close");
  t.after(async () => {
    if (server.pid && server.exitCode === null && server.signalCode === null) server.kill();
    await stopped;
  });

  return await new Promise((resolve, reject) => {
    let output = "";
    const timeout = setTimeout(() => reject(new Error(`预览服务未就绪\n${output}`)), 10_000);
    const readOutput = (chunk) => {
      output += String(chunk);
      const address = output.match(/http:\/\/127\.0\.0\.1:[1-9]\d*\//);
      if (address) {
        clearTimeout(timeout);
        resolve(address[0]);
      }
    };
    server.stdout.on("data", readOutput);
    server.stderr.on("data", readOutput);
    stopped.then(([code]) => {
      clearTimeout(timeout);
      reject(new Error(`预览服务退出，状态码 ${code}\n${output}`));
    }, (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

test("Agent trace renders, imports and explains complete and partial sessions", { timeout: 40_000 }, async (t) => {
  const baseUrl = await startPreview(t);
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
  try {
    const page = await browser.newPage({ timezoneId: "Asia/Shanghai", viewport: { width: 1440, height: 900 } });
    const coveragePath = process.env.TRACE_WEB_COVERAGE;
    if (coveragePath) await page.coverage.startJSCoverage({ reportAnonymousScripts: false, resetOnNavigation: false });

    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    const row = page.locator(".call-row");
    const readRow = row.filter({ hasText: "读取 demo.txt" });
    const input = page.getByLabel("选择轨迹文件");
    const reset = page.getByRole("button", { name: "载入示例" });
    const details = page.getByRole("complementary", { name: "调用详情" });
    const alert = page.getByRole("alert");
    const total = page.getByTestId("total-runtime");

    await page.goto(baseUrl);
    await page.getByRole("heading", { name: "Agent 对话轨迹" }).waitFor();

    await t.test("built-in trace shows exact call order, metrics and keyboard-accessible details", async () => {
      assert.equal(await total.innerText(), totalLabel);
      assert.equal(await page.getByTestId("round-count").innerText(), "2");
      assert.equal(await page.getByTestId("call-count").innerText(), "4");
      assert.deepEqual(await row.locator(".call-name").allTextContents(), ["deepseek-flash", "read", "deepseek-flash", "deepseek-flash"]);

      await readRow.focus();
      await readRow.press("Enter");
      assert.equal(await readRow.getAttribute("aria-pressed"), "true");
      assert.equal(await details.locator("time").getAttribute("datetime"), readStart.observedAt);
      assert.equal(await details.locator("code").innerText(), readStart.toolCallId);
      const localClock = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3,
      }).format(new Date(readStart.observedAt));
      assert.ok((await details.innerText()).includes(localClock));
      assert.equal(await details.getByText(`${readEnd.durationMs} ms`, { exact: true }).count(), 1);
      assert.equal(await details.locator(".summary-detail dd").innerText(), readStart.summary);

      await row.filter({ has: page.getByText("CEDAR", { exact: true }) }).click();
      assert.equal(await details.locator(".summary-detail dd").innerText(), "CEDAR");
    });

    await t.test("import keeps 30 seconds of added waiting out of the total and bar positions", async () => {
      const secondRound = sample.findLast((event) => event.type === "round_start");
      const originalBars = await row.locator(".time-bar").evaluateAll((bars) => bars.map((bar) => bar.style.cssText));
      const later = sample.map((event) => event.roundId === secondRound.roundId ? {
        ...event, observedAt: new Date(Date.parse(event.observedAt) + 30_000).toISOString(),
      } : event);

      const chooserPromise = page.waitForEvent("filechooser");
      await page.getByRole("button", { name: "导入 JSONL" }).click();
      await (await chooserPromise).setFiles(traceFile("delayed.jsonl", later));
      await page.getByText("delayed.jsonl", { exact: true }).waitFor();
      assert.equal(await total.innerText(), totalLabel);
      assert.deepEqual(await row.locator(".time-bar").evaluateAll((bars) => bars.map((bar) => bar.style.cssText)), originalBars);
      const secondStart = await page.getByRole("region", { name: "第 2 轮" }).locator("header time").getAttribute("datetime");
      assert.equal(Date.parse(secondStart) - Date.parse(secondRound.observedAt), 30_000);
    });

    await t.test("invalid and empty imports retain the last valid trace and can be reset", async () => {
      await reset.click();
      const validLine = JSON.stringify(sample[0]);
      await input.setInputFiles(traceFile("bad.jsonl", `${validLine}\n{`));
      await alert.waitFor();
      assert.match(await alert.innerText(), /第 2 行.*JSON 格式无效/);
      assert.equal(await total.innerText(), totalLabel);
      await input.setInputFiles(traceFile("empty.jsonl", "\n"));
      await page.getByText(/轨迹文件为空/).waitFor();
      assert.equal(await row.count(), 4);
      await reset.click();
      await alert.waitFor({ state: "hidden" });
      await page.getByText("pi-session.jsonl", { exact: true }).waitFor();
    });

    await t.test("multiple sessions show empty rounds, in-progress calls and errors without invented timings", async () => {
      const base = { observedAt: readStart.observedAt, roundId: "demo-round" };
      const empty = { ...base, sessionId: "empty", type: "round_start" };
      const partial = { ...base, sessionId: "partial" };
      const tool = { toolName: "read", toolCallId: "unfinished-call", summary: "读取 <strong>demo</strong>" };
      const events = [...sample, empty,
        { ...partial, type: "round_start" },
        { ...partial, ...tool, type: "tool_execution_start" },
        { ...partial, ...tool, toolCallId: "failed-call", summary: "读取缺失文件", type: "tool_execution_start" },
        { ...partial, toolCallId: "failed-call", durationMs: 1, isError: true, type: "tool_execution_end" },
      ];
      await input.setInputFiles(traceFile("sessions.ndjson", events));
      const picker = page.getByRole("combobox", { name: "会话" });
      await picker.waitFor();
      assert.equal(await picker.getByRole("option").count(), 3);
      await picker.selectOption("empty");
      await page.getByText("这一轮没有记录到调用").waitFor();
      assert.match(await details.innerText(), /当前会话没有调用记录/);
      assert.equal(await page.getByTestId("call-count").innerText(), "0");

      await picker.selectOption("partial");
      await page.getByText("含未完成的轮次").waitFor();
      assert.equal(await total.innerText(), "0 ms");
      assert.equal(await details.locator(".status").innerText(), "未完成");
      assert.match(await details.innerText(), /未记录/);
      assert.equal(await details.locator(".summary-detail dd").innerText(), tool.summary);
      assert.equal(await details.locator(".summary-detail strong").count(), 0);
      await row.filter({ hasText: "读取缺失文件" }).click();
      assert.equal(await details.locator(".status").innerText(), "失败");
      assert.equal(await details.locator("code").innerText(), "failed-call");

      await reset.click();
      await picker.waitFor({ state: "hidden" });
      assert.equal(await total.innerText(), totalLabel);
    });

    await t.test("reset cancels an earlier pending import", async () => {
      await page.evaluate(() => {
        const originalText = File.prototype.text;
        File.prototype.text = function () {
          if (this.name !== "slow.jsonl") return originalText.call(this);
          return new Promise((resolve) => {
            window.finishPendingTrace = async () => {
              File.prototype.text = originalText;
              resolve(await originalText.call(this));
            };
          });
        };
      });
      await input.setInputFiles(traceFile("slow.jsonl", sample));
      await page.waitForFunction(() => typeof window.finishPendingTrace === "function");
      await reset.click();
      await page.evaluate(() => window.finishPendingTrace());
      assert.equal(await page.getByText("pi-session.jsonl", { exact: true }).count(), 1);
      assert.equal(await page.getByText("slow.jsonl", { exact: true }).count(), 0);
    });

    await t.test("mobile viewport keeps the timeline and details inside the screen", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await readRow.click();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
      assert.equal(await details.locator(".summary-detail dd").innerText(), readStart.summary);
      assert.deepEqual(pageErrors, []);
    });

    if (coveragePath) {
      const entries = await page.coverage.stopJSCoverage();
      await mkdir(dirname(coveragePath), { recursive: true });
      await writeFile(coveragePath, JSON.stringify(entries));
    }
  } finally {
    await browser.close();
  }
});
