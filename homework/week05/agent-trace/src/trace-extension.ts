import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { basename } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function measureDuration(startedAt: number, endedAt: number): number {
  return Math.round((endedAt - startedAt) * 1000) / 1000;
}

export default function traceExtension(pi: ExtensionAPI): void {
  const tracePath = process.env.PI_TRACE_FILE;
  if (!tracePath) throw new Error("Set PI_TRACE_FILE to the path for the trace JSONL file.");
  const includeResponsePreview = process.env.PI_TRACE_INCLUDE_RESPONSE_PREVIEW === "1";

  const toolStarts = new Map<string, number>();
  let round: { sessionId: string; roundId: string; startedAt: number } | undefined;
  let modelCall: { modelCallId: string; startedAt: number } | undefined;
  const writeEvent = (event: Record<string, unknown>, elapsedAt: number) => {
    if (!round) return;
    const { sessionId, roundId, startedAt } = round;
    const roundOffsetMs = measureDuration(startedAt, elapsedAt);
    appendFileSync(tracePath, `${JSON.stringify({ sessionId, roundId, roundOffsetMs, ...event })}\n`, { mode: 0o600 });
  };

  pi.on("before_agent_start", (_event, ctx) => {
    const observedAt = new Date().toISOString();
    const startedAt = performance.now();
    round = { sessionId: ctx.sessionManager.getSessionId(), roundId: randomUUID(), startedAt };
    writeEvent({ type: "round_start", observedAt }, startedAt);
  });

  pi.on("agent_settled", () => {
    if (!round) return;
    const observedAt = new Date().toISOString();
    const endedAt = performance.now();
    writeEvent({ type: "round_end", observedAt, durationMs: measureDuration(round.startedAt, endedAt) }, endedAt);
    round = undefined;
    modelCall = undefined;
    toolStarts.clear();
  });

  // Pi's turn starts before the model responds. The assistant message closes the model
  // span before any tools run, while turn_end can include those tool calls.
  pi.on("turn_start", (_event, ctx) => {
    if (!round) return;
    const observedAt = new Date().toISOString();
    const startedAt = performance.now();
    modelCall = { modelCallId: randomUUID(), startedAt };
    writeEvent({ type: "model_start", modelCallId: modelCall.modelCallId, observedAt, model: ctx.model?.id }, startedAt);
  });

  pi.on("message_end", ({ message }) => {
    if (message.role !== "assistant" || !modelCall) return;
    const observedAt = new Date().toISOString();
    const endedAt = performance.now();
    const isError = message.stopReason === "error" || message.stopReason === "aborted";
    const tools = message.content.flatMap((block) => block.type === "toolCall" ? [block.name] : []);
    let summary = "生成回复";
    if (isError) summary = message.stopReason === "aborted" ? "模型调用取消" : "模型调用失败";
    else if (tools.length) summary = `请求调用 ${tools.join("、")}`;
    else if (includeResponsePreview) {
      const text = message.content.flatMap((block) => block.type === "text" ? [block.text] : [])
        .join(" ").replace(/\s+/g, " ").trim();
      if (text) summary = text.length > 120 ? `${text.slice(0, 120)}…` : text;
    }

    writeEvent({
      type: "model_end",
      modelCallId: modelCall.modelCallId,
      observedAt,
      durationMs: measureDuration(modelCall.startedAt, endedAt),
      summary,
      isError,
    }, endedAt);
    modelCall = undefined;
  });

  pi.on("tool_execution_start", (event) => {
    if (!round) return;
    const observedAt = new Date().toISOString();
    const startedAt = performance.now();
    toolStarts.set(event.toolCallId, startedAt);

    const path = event.args?.path;
    const summary = event.toolName === "read" && typeof path === "string"
      ? `读取 ${basename(path).slice(0, 120)}`
      : `调用 ${event.toolName}`;

    writeEvent({
      type: event.type,
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      observedAt,
      summary,
    }, startedAt);
  });

  pi.on("tool_execution_end", (event) => {
    const observedStart = toolStarts.get(event.toolCallId);
    if (observedStart === undefined) return;
    const observedAt = new Date().toISOString();
    const observedEnd = performance.now();
    toolStarts.delete(event.toolCallId);

    writeEvent({
      type: event.type,
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      observedAt,
      durationMs: measureDuration(observedStart, observedEnd),
      isError: event.isError,
    }, observedEnd);
  });
}
