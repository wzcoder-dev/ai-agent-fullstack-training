import { Counter, Histogram, Registry } from "prom-client";

export const metricsRegistry = new Registry();

export const agentRunsTotal = new Counter({
  name: "agent_runs_total",
  help: "Total number of PI Agent runs partitioned by status and tenant.",
  labelNames: ["status", "tenant"] as const,
  registers: [metricsRegistry],
});

export const agentRunDurationMs = new Histogram({
  name: "agent_run_duration_ms",
  help: "Duration of PI Agent runs in milliseconds.",
  labelNames: ["status", "tenant"] as const,
  buckets: [50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 120000],
  registers: [metricsRegistry],
});

export const agentRunErrorsTotal = new Counter({
  name: "agent_run_errors_total",
  help: "Total number of failed PI Agent runs partitioned by tenant and reason.",
  labelNames: ["tenant", "reason"] as const,
  registers: [metricsRegistry],
});

export const agentTokensTotal = new Counter({
  name: "agent_tokens_total",
  help: "Total LLM tokens observed by PI Agent partitioned by tenant and token type.",
  labelNames: ["tenant", "type"] as const,
  registers: [metricsRegistry],
});

export function recordRunMetrics(params: {
  status: "completed" | "failed";
  tenant: string;
  durationMs: number;
  errorReason?: string;
  usage?: {
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
  } | null;
}): void {
  const { status, tenant, durationMs, errorReason, usage } = params;
  agentRunsTotal.inc({ status, tenant }, 1);
  agentRunDurationMs.observe({ status, tenant }, Math.max(0, durationMs));

  if (status === "failed") {
    agentRunErrorsTotal.inc({ tenant, reason: errorReason ?? "unknown" }, 1);
  }

  if (usage) {
    if (usage.input_tokens > 0) {
      agentTokensTotal.inc({ tenant, type: "input" }, usage.input_tokens);
    }
    if (usage.output_tokens > 0) {
      agentTokensTotal.inc({ tenant, type: "output" }, usage.output_tokens);
    }
    if (usage.total_tokens > 0) {
      agentTokensTotal.inc({ tenant, type: "total" }, usage.total_tokens);
    }
  }
}

export async function renderMetrics(): Promise<{ contentType: string; body: string }> {
  return {
    contentType: metricsRegistry.contentType,
    body: await metricsRegistry.metrics(),
  };
}
