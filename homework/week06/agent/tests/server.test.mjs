import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAgentHttpServer } from "../dist/server.js";
import { normalizeGatewayBaseUrl } from "../dist/pi-runner.js";

test("normalizeGatewayBaseUrl appends /v1 once", () => {
  assert.equal(normalizeGatewayBaseUrl("http://gateway:4000"), "http://gateway:4000/v1");
  assert.equal(normalizeGatewayBaseUrl("http://gateway:4000/"), "http://gateway:4000/v1");
  assert.equal(normalizeGatewayBaseUrl("http://gateway:4000/v1"), "http://gateway:4000/v1");
  assert.equal(normalizeGatewayBaseUrl("http://gateway:4000/v1/"), "http://gateway:4000/v1");
});

test("HTTP server handles /health, sync & async /v1/runs, /v1/runs/:id, and /metrics", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "week06-agent-test-"));
  const server = createAgentHttpServer({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    agentConfig: {
      gatewayBaseUrl: "http://gateway:4000",
      gatewayApiKeyEnv: "GATEWAY_API_KEY",
      modelId: "deepseek-flash",
      maxTokens: 512,
      timeoutMs: 5000,
    },
    executor: async (_cfg, params) => {
      params.onDelta?.("幂等是指");
      params.onDelta?.("同一操作重复执行结果一致。");
      return {
        output: "幂等是指同一操作重复执行结果一致。",
        model: "deepseek-flash",
        stop_reason: "stop",
        usage: { input_tokens: 18, output_tokens: 14, total_tokens: 32 },
      };
    },
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;

  try {
    // 1. /health
    const healthRes = await fetch(`${base}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.status, "ok");

    // 2. Sync POST /v1/runs
    const runRes = await fetch(`${base}/v1/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input: "用一句话说明什么是幂等", tenant: "demo" }),
    });
    assert.equal(runRes.status, 200);
    const runJson = await runRes.json();
    assert.equal(runJson.status, "completed");
    assert.match(runJson.run_id, /^run_/);
    assert.ok(runJson.output.length > 0);

    // 3. GET /v1/runs/:run_id
    const queryRes = await fetch(`${base}/v1/runs/${runJson.run_id}`);
    assert.equal(queryRes.status, 200);
    const queryJson = await queryRes.json();
    assert.equal(queryJson.run_id, runJson.run_id);
    assert.equal(queryJson.status, "completed");

    // 4. Async POST /v1/runs
    const asyncRes = await fetch(`${base}/v1/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input: "异步测试", tenant: "demo-async", async: true }),
    });
    assert.equal(asyncRes.status, 202);
    const asyncJson = await asyncRes.json();
    assert.match(asyncJson.run_id, /^run_/);

    // Poll until completed
    let finalAsync;
    for (let i = 0; i < 20; i += 1) {
      const poll = await fetch(`${base}/v1/runs/${asyncJson.run_id}`);
      finalAsync = await poll.json();
      if (finalAsync.status === "completed") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(finalAsync.status, "completed");
    assert.ok(finalAsync.output.length > 0);

    // 5. GET /metrics
    const metricsRes = await fetch(`${base}/metrics`);
    assert.equal(metricsRes.status, 200);
    const metricsText = await metricsRes.text();
    assert.match(metricsText, /agent_runs_total\{status="completed",tenant="demo"\} 1/);
    assert.match(metricsText, /agent_runs_total\{status="completed",tenant="demo-async"\} 1/);
    assert.match(metricsText, /agent_run_duration_ms_count\{status="completed",tenant="demo"\} 1/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dataDir, { recursive: true, force: true });
  }
});
