import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseTrace } from "../src/trace-data.ts";
import traceExtension from "../src/trace-extension.ts";

function capture(t, { preview = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "pi-trace-test-"));
  const traceFile = join(directory, "trace.jsonl");
  const previousEnvironment = {
    PI_TRACE_FILE: process.env.PI_TRACE_FILE,
    PI_TRACE_INCLUDE_RESPONSE_PREVIEW: process.env.PI_TRACE_INCLUDE_RESPONSE_PREVIEW,
  };
  process.env.PI_TRACE_FILE = traceFile;
  process.env.PI_TRACE_INCLUDE_RESPONSE_PREVIEW = preview ? "1" : "0";
  t.after(() => {
    for (const [key, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  });

  let elapsedMs = 0;
  let wallOffsetMs = 0;
  const clockOrigin = Date.UTC(2026, 10, 18);
  t.mock.method(performance, "now", () => elapsedMs);
  t.mock.timers.enable({ apis: ["Date"], now: clockOrigin });
  const handlers = new Map();
  traceExtension({ on: (type, handler) => handlers.set(type, handler) });

  function emit(time, type, details = {}, model = { id: "test-model" }) {
    elapsedMs = time;
    t.mock.timers.setTime(clockOrigin + time + wallOffsetMs);
    handlers.get(type)({ type, ...details }, { sessionManager: { getSessionId: () => "test-session" }, model });
  }

  const read = () => existsSync(traceFile) ? readFileSync(traceFile, "utf8") : "";
  return {
    emit,
    read,
    records: () => read().trim().split("\n").filter(Boolean).map(JSON.parse),
    setWallOffset: (offsetMs) => { wallOffsetMs = offsetMs; },
  };
}

function assistantMessage(content, stopReason = "stop") {
  return { message: { role: "assistant", content, stopReason } };
}

test("two calls to read are timed by ID when the second call finishes first", (t) => {
  const { emit, records } = capture(t);
  emit(0, "before_agent_start");
  emit(0, "tool_execution_start", { toolCallId: "A", toolName: "read", args: { path: "/local/private/a.txt" } });
  emit(10, "tool_execution_start", { toolCallId: "B", toolName: "read", args: { path: "b.txt" } });
  emit(20, "tool_execution_end", { toolCallId: "B", toolName: "read", isError: false });
  emit(40, "tool_execution_end", { toolCallId: "A", toolName: "read", isError: true });

  const [round, startA, startB, endB, endA] = records();
  assert.equal(round.type, "round_start");
  assert.deepEqual([startA.toolCallId, startB.toolCallId], ["A", "B"]);
  assert.equal(startA.summary, "读取 a.txt");
  assert.deepEqual([endB.toolCallId, endB.durationMs, endB.isError], ["B", 10, false]);
  assert.deepEqual([endA.toolCallId, endA.durationMs, endA.isError], ["A", 40, true]);
});

test("closes the model before its tools and sums settled rounds without idle time", (t) => {
  const { emit, read, records } = capture(t);

  emit(0, "agent_settled");
  assert.equal(read(), "");
  emit(10, "before_agent_start");
  emit(11, "turn_start");
  emit(12, "message_end", { message: { role: "user" } });
  emit(20, "message_end", assistantMessage([{ type: "toolCall", name: "grep" }], "toolUse"));
  emit(22, "tool_execution_start", { toolCallId: "grep-1", toolName: "grep", args: { pattern: "private-pattern" } });
  emit(32, "tool_execution_end", { toolCallId: "grep-1", toolName: "grep", isError: false });
  emit(33, "turn_start");
  emit(50, "message_end", assistantMessage([{ type: "text", text: "private-reply" }]));
  emit(52, "agent_settled");
  emit(30052, "before_agent_start");
  emit(30053, "turn_start");
  emit(30059, "message_end", assistantMessage([{ type: "text", text: "second reply" }]));
  emit(30060, "agent_settled");

  const trace = read();
  const [session] = parseTrace(trace);
  assert.doesNotMatch(trace, /private-pattern|private-reply/);
  assert.equal(session.sessionId, "test-session");
  assert.equal(session.totalRuntimeMs, 50);
  assert.deepEqual(session.rounds.map(round => round.durationMs), [42, 8]);
  assert.equal(Date.parse(session.rounds[1].startAt) - Date.parse(session.rounds[0].endAt), 30_000);
  assert.notEqual(session.rounds[0].id, session.rounds[1].id);
  assert.deepEqual(session.rounds[0].calls.map(({ kind, durationMs, summary }) => [kind, durationMs, summary]), [
    ["model", 9, "请求调用 grep"],
    ["tool", 10, "调用 grep"],
    ["model", 17, "生成回复"],
  ]);
  const modelCalls = records().filter(event => event.type.startsWith("model_"));
  assert.equal(modelCalls[0].modelCallId, modelCalls[1].modelCallId);
  assert.notEqual(modelCalls[1].modelCallId, modelCalls[2].modelCallId);
});

test("keeps only a bounded, whitespace-normalized model reply when previews are enabled", (t) => {
  const { emit, records } = capture(t, { preview: true });
  emit(0, "before_agent_start");
  emit(2, "turn_start");
  emit(4, "message_end", assistantMessage([
    { type: "thinking", thinking: "private reasoning" },
    { type: "text", text: "  résumé\n example " },
  ]));
  emit(6, "turn_start");
  emit(9, "message_end", assistantMessage([{ type: "text", text: "x".repeat(135) }]));
  emit(10, "agent_settled");

  const summaries = records().filter(event => event.type === "model_end").map(({ summary }) => summary);
  assert.deepEqual(summaries, ["résumé example", `${"x".repeat(120)}…`]);
});

test("retains model error and cancellation status and closes both rounds", (t) => {
  const { emit, read } = capture(t, { preview: true });
  emit(0, "before_agent_start");
  emit(1, "turn_start");
  emit(5, "message_end", assistantMessage([], "error"));
  emit(6, "agent_settled");
  emit(10, "before_agent_start");
  emit(11, "turn_start", {}, null);
  emit(15, "message_end", assistantMessage([], "aborted"));
  emit(16, "agent_settled");

  const [session] = parseTrace(read());
  assert.equal(session.totalRuntimeMs, 12);
  assert.deepEqual(session.rounds.flatMap(round => round.calls.map(({ name, status, summary }) => [name, status, summary])), [
    ["test-model", "failed", "模型调用失败"],
    ["模型", "failed", "模型调用取消"],
  ]);
});

test("keeps a call in its round when the wall clock changes during capture", (t) => {
  const { emit, read, records, setWallOffset } = capture(t);
  emit(0, "before_agent_start");
  setWallOffset(1000);
  emit(50, "tool_execution_start", { toolCallId: "A", toolName: "read", args: { path: "a.txt" } });
  emit(60, "tool_execution_end", { toolCallId: "A", toolName: "read", isError: false });
  emit(100, "agent_settled");
  emit(200, "before_agent_start");
  emit(220, "turn_start");
  emit(240, "message_end", assistantMessage([{ type: "text", text: "done" }]));
  emit(300, "agent_settled");

  assert.deepEqual(records().map(event => event.roundOffsetMs), [0, 50, 60, 100, 0, 20, 40, 100]);
  const [session] = parseTrace(read());
  const [first, second] = session.rounds;
  assert.equal(session.totalRuntimeMs, 200);
  assert.equal(session.extentMs, 200);
  assert.equal(Date.parse(first.calls[0].startAt) - Date.parse(first.startAt), 1050);
  assert.deepEqual([first.calls[0].offsetMs, second.calls[0].offsetMs], [50, 120]);
});

test("skips pre-round starts and finishes without a matching start", (t) => {
  const { emit, read, records } = capture(t);
  emit(0, "turn_start");
  emit(1, "tool_execution_start", { toolCallId: "before-round", toolName: "read" });
  emit(2, "before_agent_start");
  emit(3, "tool_execution_end", { toolCallId: "before-round", toolName: "read", isError: false });
  emit(4, "tool_execution_end", { toolCallId: "unknown", toolName: "read", isError: false });
  emit(5, "message_end", assistantMessage([{ type: "text", text: "outside turn" }]));
  emit(6, "agent_settled");

  assert.deepEqual(records().map(event => event.type), ["round_start", "round_end"]);
  assert.equal(parseTrace(read())[0].callCount, 0);
});
