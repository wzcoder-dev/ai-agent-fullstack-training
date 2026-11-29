import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { recordRunMetrics, renderMetrics } from "./metrics.js";
import { runPiAgent, type AgentConfig, type RunExecutionResult } from "./pi-runner.js";
import { RunStore, type RunRecord } from "./store.js";

export interface ServerOptions {
  host: string;
  port: number;
  dataDir?: string;
  agentConfig: AgentConfig;
  executor?: typeof runPiAgent;
}

type SseListener = (event: string, payload: unknown) => void;

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw Object.assign(new Error("Request body too large"), { statusCode: 413 });
    }
    chunks.push(buf);
  }

  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) {
    throw Object.assign(new Error("Request body must be a JSON object"), { statusCode: 400 });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw Object.assign(new Error("Invalid JSON body"), { statusCode: 400 });
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw Object.assign(new Error("Request body must be a JSON object"), { statusCode: 400 });
  }

  return parsed as Record<string, unknown>;
}

function classifyError(message: string): string {
  const lower = message.toLowerCase();
  if (lower.includes("timeout") || lower.includes("timed out") || lower.includes("abort")) {
    return "timeout";
  }
  if (lower.includes("401") || lower.includes("unauthorized") || lower.includes("api key")) {
    return "auth_error";
  }
  if (lower.includes("429") || lower.includes("rate limit")) {
    return "rate_limit";
  }
  if (lower.includes("empty output")) {
    return "empty_output";
  }
  return "upstream_error";
}

function sanitizeTenant(raw: unknown): string {
  if (typeof raw !== "string") return "default";
  const cleaned = raw.trim().slice(0, 64);
  return cleaned.length > 0 ? cleaned : "default";
}

function logEvent(level: "info" | "error", event: string, fields: Record<string, unknown>): void {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    service: "pi-agent",
    event,
    ...fields,
  });
  if (level === "error") {
    process.stderr.write(`${line}\n`);
  } else {
    process.stdout.write(`${line}\n`);
  }
}

export function createAgentHttpServer(options: ServerOptions) {
  const store = new RunStore(options.dataDir);
  const executeRun = options.executor ?? runPiAgent;
  const sseListeners = new Map<string, Set<SseListener>>();

  const emitSse = (runId: string, event: string, payload: unknown): void => {
    const listeners = sseListeners.get(runId);
    if (!listeners) return;
    for (const listener of listeners) {
      listener(event, payload);
    }
  };

  const runTask = async (record: RunRecord, systemPrompt?: string): Promise<RunRecord> => {
    const startedAt = Date.now();
    record.status = "running";
    record.updated_at = new Date().toISOString();
    store.save(record, false);
    emitSse(record.run_id, "status", { run_id: record.run_id, status: "running" });

    try {
      const result: RunExecutionResult = await executeRun(options.agentConfig, {
        input: record.input,
        systemPrompt,
        onDelta: (delta) => emitSse(record.run_id, "delta", { run_id: record.run_id, delta }),
      });

      const durationMs = Date.now() - startedAt;
      record.status = "completed";
      record.model = result.model;
      record.output = result.output;
      record.duration_ms = durationMs;
      record.usage = result.usage;
      record.updated_at = new Date().toISOString();
      store.save(record, true);

      recordRunMetrics({
        status: "completed",
        tenant: record.tenant,
        durationMs,
        usage: result.usage,
      });

      logEvent("info", "run_completed", {
        run_id: record.run_id,
        tenant: record.tenant,
        model: record.model,
        duration_ms: durationMs,
        stop_reason: result.stop_reason,
      });

      emitSse(record.run_id, "done", {
        run_id: record.run_id,
        status: record.status,
        output: record.output,
        duration_ms: durationMs,
      });

      return record;
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      const message = error instanceof Error ? error.message : String(error);
      const reason = classifyError(message);

      record.status = "failed";
      record.error = message;
      record.duration_ms = durationMs;
      record.updated_at = new Date().toISOString();
      store.save(record, true);

      recordRunMetrics({
        status: "failed",
        tenant: record.tenant,
        durationMs,
        errorReason: reason,
      });

      logEvent("error", "run_failed", {
        run_id: record.run_id,
        tenant: record.tenant,
        duration_ms: durationMs,
        reason,
        error: message,
      });

      emitSse(record.run_id, "done", {
        run_id: record.run_id,
        status: record.status,
        error: message,
        duration_ms: durationMs,
      });

      return record;
    } finally {
      sseListeners.delete(record.run_id);
    }
  };

  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const pathname = url.pathname;

    try {
      // 1. 健康检查
      if (method === "GET" && pathname === "/health") {
        sendJson(res, 200, {
          status: "ok",
          service: "pi-agent",
          model: options.agentConfig.modelId,
        });
        return;
      }

      // 2. Prometheus 指标端点
      if (method === "GET" && pathname === "/metrics") {
        const { contentType, body } = await renderMetrics();
        res.writeHead(200, {
          "Content-Type": contentType,
          "Content-Length": Buffer.byteLength(body),
        });
        res.end(body);
        return;
      }

      // 3. 提交运行任务（默认同步返回终态，支持 async: true 返回 202）
      if (method === "POST" && pathname === "/v1/runs") {
        const body = await readJsonBody(req);
        const input = typeof body.input === "string" ? body.input.trim() : "";
        if (!input) {
          sendJson(res, 400, { error: "Field 'input' must be a non-empty string" });
          return;
        }

        const tenant = sanitizeTenant(body.tenant);
        const isAsync = body.async === true;
        const systemPrompt = typeof body.system_prompt === "string" ? body.system_prompt : undefined;
        const now = new Date().toISOString();

        const record: RunRecord = {
          run_id: `run_${randomUUID()}`,
          tenant,
          status: "queued",
          input,
          model: options.agentConfig.modelId,
          output: "",
          created_at: now,
          updated_at: now,
        };
        store.save(record, false);

        if (isAsync) {
          void runTask(record, systemPrompt);
          sendJson(res, 202, {
            run_id: record.run_id,
            status: record.status,
            tenant: record.tenant,
            output: record.output,
          });
          return;
        }

        const finished = await runTask(record, systemPrompt);
        const statusCode = finished.status === "completed" ? 200 : 502;
        sendJson(res, statusCode, {
          run_id: finished.run_id,
          status: finished.status,
          tenant: finished.tenant,
          model: finished.model,
          output: finished.output,
          duration_ms: finished.duration_ms,
          usage: finished.usage ?? null,
          ...(finished.error ? { error: finished.error } : {}),
        });
        return;
      }

      // 4. 查询单次运行结果 GET /v1/runs/{run_id}
      const runMatch = pathname.match(/^\/v1\/runs\/([^/]+)$/);
      if (method === "GET" && runMatch) {
        const runId = decodeURIComponent(runMatch[1]);
        const record = store.get(runId);
        if (!record) {
          sendJson(res, 404, { error: `Run not found: ${runId}` });
          return;
        }
        sendJson(res, 200, {
          run_id: record.run_id,
          status: record.status,
          tenant: record.tenant,
          model: record.model,
          output: record.output,
          duration_ms: record.duration_ms ?? null,
          usage: record.usage ?? null,
          ...(record.error ? { error: record.error } : {}),
        });
        return;
      }

      // 5. 可选 SSE 事件流 GET /v1/runs/{run_id}/events
      const eventsMatch = pathname.match(/^\/v1\/runs\/([^/]+)\/events$/);
      if (method === "GET" && eventsMatch) {
        const runId = decodeURIComponent(eventsMatch[1]);
        const record = store.get(runId);
        if (!record) {
          sendJson(res, 404, { error: `Run not found: ${runId}` });
          return;
        }

        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });

        const writeSse = (event: string, payload: unknown): void => {
          res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
        };

        writeSse("status", { run_id: record.run_id, status: record.status });
        if (record.status === "completed" || record.status === "failed") {
          writeSse("done", {
            run_id: record.run_id,
            status: record.status,
            output: record.output,
            ...(record.error ? { error: record.error } : {}),
          });
          res.end();
          return;
        }

        const listener: SseListener = (event, payload) => {
          writeSse(event, payload);
          if (event === "done") {
            res.end();
          }
        };

        let set = sseListeners.get(runId);
        if (!set) {
          set = new Set();
          sseListeners.set(runId, set);
        }
        set.add(listener);

        req.on("close", () => {
          set?.delete(listener);
        });
        return;
      }

      sendJson(res, 404, { error: "Not Found" });
    } catch (error) {
      const statusCode =
        typeof (error as { statusCode?: unknown })?.statusCode === "number"
          ? ((error as { statusCode: number }).statusCode)
          : 500;
      const message = error instanceof Error ? error.message : String(error);
      sendJson(res, statusCode, { error: message });
    }
  });

  return server;
}

function startFromEnv(): void {
  const host = process.env.AGENT_HOST ?? "0.0.0.0";
  const port = parsePositiveInt(process.env.AGENT_PORT, 8080);
  const agentConfig: AgentConfig = {
    gatewayBaseUrl: process.env.GATEWAY_BASE_URL ?? "http://gateway:4000",
    gatewayApiKeyEnv: "GATEWAY_API_KEY",
    modelId: process.env.GATEWAY_MODEL_ID ?? "deepseek-flash",
    maxTokens: parsePositiveInt(process.env.AGENT_MAX_TOKENS, 1024),
    timeoutMs: parsePositiveInt(process.env.AGENT_RUN_TIMEOUT_MS, 120000),
  };

  const server = createAgentHttpServer({
    host,
    port,
    dataDir: process.env.AGENT_DATA_DIR,
    agentConfig,
  });

  server.listen(port, host, () => {
    logEvent("info", "server_started", {
      host,
      port,
      gateway_base_url: agentConfig.gatewayBaseUrl,
      model: agentConfig.modelId,
      max_tokens: agentConfig.maxTokens,
      timeout_ms: agentConfig.timeoutMs,
    });
  });

  const shutdown = (signal: string): void => {
    logEvent("info", "server_stopping", { signal });
    server.close(() => {
      process.exit(0);
    });
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

const isMain = process.argv[1]?.endsWith("/server.js") || process.argv[1]?.endsWith("\\server.js");
if (isMain) {
  startFromEnv();
}
