import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseTrace } from "../src/trace-data.ts";

function line(type, offset, details = {}) {
  return JSON.stringify({
    sessionId: "session-1",
    roundId: "round-1",
    type,
    observedAt: new Date(Date.UTC(2026, 10, 18) + offset).toISOString(),
    ...details,
  });
}

test("loads both rounds and all calls from the recorded Pi session", () => {
  const sample = readFileSync(new URL("../examples/pi-session.jsonl", import.meta.url), "utf8");
  const events = sample.trim().split("\n").map(JSON.parse);
  const [session] = parseTrace(sample);
  assert.equal(session.rounds.length, 2);
  assert.equal(session.modelCount, 3);
  assert.equal(session.toolCount, 1);
  assert.equal(session.callCount, 4);
  assert.equal(session.totalRuntimeMs, events.filter(event => event.type === "round_end")
    .reduce((sum, event) => sum + event.durationMs, 0));
  const [first, second] = session.rounds;
  assert.equal(first.offsetMs, 0);
  assert.equal(second.offsetMs, first.durationMs);
  assert.deepEqual(first.calls.map(call => call.kind), ["model", "tool", "model"]);
  assert.deepEqual(second.calls.map(call => call.kind), ["model"]);
});

test("preserves overlapping calls in start order and excludes a 30-second idle interval", () => {
  const trace = [
    line("round_start", 0),
    line("tool_execution_start", 0, { toolCallId: "A", toolName: "read", summary: "读取 a.txt" }),
    line("tool_execution_start", 10, { toolCallId: "B", toolName: "read", summary: "读取 b.txt" }),
    line("tool_execution_end", 20, { toolCallId: "B", durationMs: 10, isError: false }),
    line("tool_execution_end", 40, { toolCallId: "A", durationMs: 40, isError: true }),
    line("round_end", 40, { durationMs: 40 }),
    line("round_start", 30040, { roundId: "round-2" }),
    line("round_end", 30200, { roundId: "round-2", durationMs: 160 }),
  ];
  const [session] = parseTrace(trace.join("\n"));
  const [first, second] = session.rounds;
  assert.equal(session.totalRuntimeMs, 200);
  assert.equal(session.extentMs, 200);
  assert.equal(second.offsetMs, 40);
  assert.deepEqual(first.calls.map(call => [call.id, call.offsetMs, call.durationMs, call.status]), [
    ["A", 0, 40, "failed"],
    ["B", 10, 10, "completed"],
  ]);
});

test("represents an interrupted round without inventing a completion or duration", () => {
  const [first, second] = parseTrace([
    line("round_start", 0),
    line("model_start", 5, { modelCallId: "model-1", model: "pi-model" }),
    line("round_start", 10, { sessionId: "session-2" }),
    line("round_end", 20, { sessionId: "session-2", durationMs: 10 }),
  ].join("\n"));
  assert.equal(first.totalRuntimeMs, 0);
  assert.equal(first.extentMs, 5);
  assert.equal(first.rounds[0].durationMs, null);
  assert.equal(first.rounds[0].calls[0].status, "incomplete");
  assert.equal(first.rounds[0].calls[0].durationMs, null);
  assert.equal(second.totalRuntimeMs, 10);
});

test("reports the line for invalid JSON and an unmatched end event", () => {
  const start = line("round_start", 0);
  assert.throws(() => parseTrace(`${start}\n\n{broken`), /第 3 行.*JSON/);
  assert.throws(() => parseTrace(`${start}\n${line("model_end", 1, { modelCallId: "missing" })}`), /第 2 行.*开始事件/);
});

test("rejects invalid trace structure with a useful import error", () => {
  const start = line("round_start", 0);
  const toolStart = line("tool_execution_start", 1, { toolCallId: "tool-1", toolName: "read", summary: "读取 a.txt" });
  const end = line("round_end", 10, { durationMs: 10 });

  assert.throws(() => parseTrace("\n  \n"), /轨迹文件为空/);
  assert.throws(() => parseTrace("[]"), /第 1 行.*事件必须是对象/);
  assert.throws(() => parseTrace(line("round_start", 0, { sessionId: "" })), /第 1 行.*sessionId/);
  assert.throws(() => parseTrace(line("round_start", 0, { observedAt: "not-a-date" })), /第 1 行.*observedAt/);
  assert.throws(() => parseTrace(line("round_start", 0, { roundOffsetMs: -1 })), /第 1 行.*roundOffsetMs/);
  assert.throws(() => parseTrace([start, start].join("\n")), /第 2 行.*轮次重复开始/);
  assert.throws(() => parseTrace([start, toolStart, toolStart].join("\n")), /第 3 行.*调用重复开始/);
  assert.throws(() => parseTrace([start, line("unsupported", 1)].join("\n")), /第 2 行.*不支持的事件类型/);
  assert.throws(() => parseTrace([start, end, toolStart].join("\n")), /第 3 行.*活动轮次/);
  assert.throws(() => parseTrace([start, line("round_end", 10, { durationMs: -1 })].join("\n")), /第 2 行.*durationMs/);
  const toolEnd = line("tool_execution_end", 2, { toolCallId: "tool-1", durationMs: 1, isError: "no" });
  assert.throws(() => parseTrace([start, toolStart, toolEnd].join("\n")), /第 3 行.*isError/);
});
