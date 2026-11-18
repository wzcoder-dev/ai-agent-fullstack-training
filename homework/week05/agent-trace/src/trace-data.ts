export interface TraceCall {
  id: string;
  kind: "model" | "tool";
  name: string;
  summary: string;
  startAt: string;
  endAt: string | null;
  durationMs: number | null;
  status: "completed" | "failed" | "incomplete";
  offsetMs: number;
}

export interface TraceRound {
  id: string;
  index: number;
  startAt: string;
  endAt: string | null;
  durationMs: number | null;
  offsetMs: number;
  calls: TraceCall[];
}

export interface SessionTrace {
  sessionId: string;
  rounds: TraceRound[];
  totalRuntimeMs: number;
  extentMs: number;
  callCount: number;
  modelCount: number;
  toolCount: number;
}

interface RoundState {
  round: TraceRound;
  startedAtMs: number;
  observedMs: number;
  calls: Map<string, TraceCall>;
}

function invalid(line: number, detail: string): never {
  throw new Error(`第 ${line} 行：${detail}`);
}

function textField(event: Record<string, unknown>, key: string, line: number): string {
  const value = event[key];
  if (typeof value !== "string" || !value.trim()) invalid(line, `${key} 必须是非空字符串`);
  return value;
}

function nonnegativeNumberField(event: Record<string, unknown>, key: string, line: number): number {
  const value = event[key];
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    invalid(line, `${key} 必须是非负数`);
  }
  return value;
}

function parseLine(source: string, line: number): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    invalid(line, "JSON 格式无效");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(line, "事件必须是对象");
  return value as Record<string, unknown>;
}

export function parseTrace(text: string): SessionTrace[] {
  const sessions = new Map<string, Map<string, RoundState>>();
  for (const [index, source] of text.split(/\r?\n/).entries()) {
    if (!source.trim()) continue;
    const line = index + 1;
    const event = parseLine(source.trim(), line);
    const type = textField(event, "type", line);
    const sessionId = textField(event, "sessionId", line);
    const roundId = textField(event, "roundId", line);
    const observedAt = textField(event, "observedAt", line);
    const observedAtMs = Date.parse(observedAt);
    if (!Number.isFinite(observedAtMs)) invalid(line, "observedAt 不是有效时间");
    const roundOffsetMs = event.roundOffsetMs === undefined
      ? undefined
      : nonnegativeNumberField(event, "roundOffsetMs", line);

    let rounds = sessions.get(sessionId);
    if (type === "round_start") {
      if (!rounds) {
        rounds = new Map();
        sessions.set(sessionId, rounds);
      }
      if (rounds.has(roundId)) invalid(line, "轮次重复开始");
      rounds.set(roundId, {
        round: { id: roundId, index: rounds.size + 1, startAt: observedAt, endAt: null, durationMs: null, offsetMs: 0, calls: [] },
        startedAtMs: observedAtMs,
        observedMs: 0,
        calls: new Map(),
      });
      continue;
    }

    const state = rounds?.get(roundId);
    if (!state || state.round.endAt !== null) invalid(line, "事件没有对应的活动轮次");
    const localOffsetMs = roundOffsetMs ?? Math.max(0, observedAtMs - state.startedAtMs);
    state.observedMs = Math.max(state.observedMs, localOffsetMs);
    if (type === "round_end") {
      state.round.durationMs = nonnegativeNumberField(event, "durationMs", line);
      state.round.endAt = observedAt;
      continue;
    }

    const isModel = type === "model_start" || type === "model_end";
    if (!isModel && type !== "tool_execution_start" && type !== "tool_execution_end") {
      invalid(line, `不支持的事件类型 ${type}`);
    }
    const kind = isModel ? "model" : "tool";
    const id = textField(event, isModel ? "modelCallId" : "toolCallId", line);
    const key = `${kind}:${id}`;
    const existing = state.calls.get(key);
    if (type === "model_start" || type === "tool_execution_start") {
      if (existing) invalid(line, "调用重复开始");
      const name = isModel && event.model === undefined
        ? "模型"
        : textField(event, isModel ? "model" : "toolName", line);
      const summary = isModel ? `请求 ${name}` : textField(event, "summary", line);
      state.calls.set(key, {
        id,
        kind,
        name,
        summary,
        startAt: observedAt,
        endAt: null,
        durationMs: null,
        status: "incomplete",
        offsetMs: localOffsetMs,
      });
      continue;
    }

    if (!existing || existing.endAt !== null) invalid(line, "调用结束事件没有对应的开始事件");
    if (typeof event.isError !== "boolean") invalid(line, "isError 必须是布尔值");
    existing.endAt = observedAt;
    existing.durationMs = event.durationMs === null ? null : nonnegativeNumberField(event, "durationMs", line);
    existing.status = event.isError ? "failed" : "completed";
    if (isModel) existing.summary = textField(event, "summary", line);
  }

  if (!sessions.size) throw new Error("轨迹文件为空");
  return Array.from(sessions, ([sessionId, rounds]) => {
    let offsetMs = 0;
    let extentMs = 1;
    let totalRuntimeMs = 0;
    let modelCount = 0;
    let toolCount = 0;
    const traceRounds = Array.from(rounds.values(), ({ round, observedMs, calls }) => {
      round.offsetMs = offsetMs;
      let widthMs = round.durationMs ?? observedMs;
      round.calls = Array.from(calls.values(), (call) => {
        widthMs = Math.max(widthMs, call.offsetMs + (call.durationMs ?? 0));
        call.offsetMs += offsetMs;
        if (call.kind === "model") modelCount++;
        else toolCount++;
        return call;
      });
      extentMs = Math.max(extentMs, offsetMs + widthMs);
      offsetMs += round.durationMs ?? widthMs;
      totalRuntimeMs += round.durationMs ?? 0;
      return round;
    });
    return { sessionId, rounds: traceRounds, totalRuntimeMs, extentMs, callCount: modelCount + toolCount, modelCount, toolCount };
  });
}
