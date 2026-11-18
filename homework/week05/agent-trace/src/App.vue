<template>
  <header class="site-header">
    <div class="shell toolbar">
      <div class="product">Pi <span>·</span> Agent 调试</div>
      <div class="toolbar-actions">
        <input ref="fileInput" type="file" class="file-input" accept=".jsonl,.ndjson,application/x-ndjson" aria-label="选择轨迹文件" @change="importTrace" />
        <button type="button" class="button button-secondary" @click="resetExample">载入示例</button>
        <button type="button" class="button button-primary" @click="fileInput?.click()">导入 JSONL</button>
      </div>
    </div>
  </header>

  <main class="shell workspace">
    <div class="page-heading">
      <div>
        <h1>Agent 对话轨迹</h1>
        <p v-if="session" class="heading-meta">
          <span class="source-label">{{ fileName ? "本地文件" : "实测示例" }}</span>
          <span class="file-name" :title="fileName || 'pi-session.jsonl'">{{ fileName || "pi-session.jsonl" }}</span>
          <template v-if="firstRound">
            <span class="metadata-separator" aria-hidden="true"></span>
            <span class="capture-date">{{ dateFormatter.format(new Date(firstRound.startAt)) }}</span>
          </template>
        </p>
      </div>
      <label v-if="sessions.length > 1" class="session-picker">
        <span>会话</span>
        <select v-model="sessionId" @change="selectedKey = ''">
          <option v-for="(item, index) in sessions" :key="item.sessionId" :value="item.sessionId">
            {{ index + 1 }} · {{ item.sessionId.slice(0, 12) }}
          </option>
        </select>
      </label>
    </div>

    <p v-if="error" role="alert" class="file-error">无法导入。{{ error }}</p>

    <template v-if="session">
      <section class="metrics" aria-label="会话统计">
        <div class="metric metric-main">
          <div class="metric-label">总运行时长</div>
          <strong data-testid="total-runtime">{{ formatDuration(session.totalRuntimeMs) }}</strong>
          <span class="metric-note">各轮 Agent 运行时间之和，不含轮间等待</span>
        </div>
        <div class="metric">
          <div class="metric-label">用户轮次</div>
          <strong data-testid="round-count">{{ session.rounds.length }}</strong>
          <span class="metric-note">{{ unfinished ? "含未完成的轮次" : "从用户提问到 Agent 完成" }}</span>
        </div>
        <div class="metric">
          <div class="metric-label">调用次数</div>
          <strong data-testid="call-count">{{ session.callCount }}</strong>
          <span class="metric-note">{{ session.modelCount }} 次模型 <span class="metric-dot">·</span> {{ session.toolCount }} 次工具</span>
        </div>
      </section>

      <div class="trace-layout">
        <section class="panel timeline" aria-labelledby="timeline-heading">
          <header class="panel-header timeline-header">
            <div>
              <h2 id="timeline-heading">调用时间轴</h2>
              <p>横轴按 Agent 累计运行时间排列</p>
            </div>
            <div class="legend" aria-label="调用类型">
              <span><i class="legend-marker model-marker" aria-hidden="true"></i>模型</span>
              <span><i class="legend-marker tool-marker" aria-hidden="true"></i>工具</span>
            </div>
          </header>

          <div class="axis timeline-columns" aria-hidden="true">
            <span>调用</span>
            <div class="ticks">
              <span v-for="(tick, index) in axis.ticks" :key="index" :style="{ left: `${index / axis.intervals * 100}%` }">{{ tickLabel(tick) }}</span>
            </div>
            <span class="duration">时长 / 开始</span>
          </div>

          <section v-for="round in session.rounds" :key="round.id" class="round" :aria-label="`第 ${round.index} 轮`">
            <header class="round-heading">
              <h3>第 {{ round.index }} 轮</h3>
              <div class="round-meta"><time :datetime="round.startAt">{{ formatTime(round.startAt) }}</time><span>{{ formatDuration(round.durationMs) }}</span></div>
            </header>
            <p v-if="!round.calls.length" class="empty-round">这一轮没有记录到调用</p>
            <button v-for="call in round.calls" :key="callKey(round, call)" type="button"
              class="call-row timeline-columns" :class="{ 'is-selected': isSelected(round, call) }"
              :aria-pressed="isSelected(round, call)" @click="selectedKey = callKey(round, call)">
              <span class="call-identity">
                <span class="call-name" :title="call.name">{{ call.name }}</span>
                <span class="call-summary" :title="call.summary">{{ call.summary }}</span>
              </span>
              <span class="track" :style="{ '--grid-step': `${100 / axis.intervals}%` }" aria-hidden="true">
                <span class="time-bar" :class="[call.kind, call.status]" :style="barStyle(call)"></span>
              </span>
              <span class="duration">
                {{ formatDuration(call.durationMs) }}
                <time class="call-start" :datetime="call.startAt">{{ formatTime(call.startAt) }}</time>
              </span>
            </button>
          </section>
        </section>

        <aside class="panel details" aria-labelledby="details-heading">
          <header class="panel-header details-header">
            <h2 id="details-heading">调用详情</h2>
            <span v-if="selection" class="status" :class="selection.call.status"><i aria-hidden="true"></i>{{ statusLabels[selection.call.status] }}</span>
          </header>
          <template v-if="selection">
            <div class="details-title">
              <span class="details-kind" :class="selection.call.kind">{{ selection.call.kind === "model" ? "模型" : "工具" }}</span>
              <h3>{{ selection.call.name }}</h3>
            </div>
            <dl class="detail-list">
              <div><dt>所属轮次</dt><dd>第 {{ selection.round.index }} 轮</dd></div>
              <div><dt>开始时间</dt><dd><time :datetime="selection.call.startAt">{{ formatDateTime(selection.call.startAt) }}</time></dd></div>
              <div><dt>持续时长</dt><dd>{{ formatDuration(selection.call.durationMs) }}</dd></div>
              <div class="summary-detail"><dt>调用摘要</dt><dd>{{ selection.call.summary }}</dd></div>
              <div class="source-detail"><dt>调用 ID</dt><dd><code>{{ selection.call.id }}</code></dd></div>
            </dl>
          </template>
          <p v-else class="empty-detail">当前会话没有调用记录</p>
        </aside>
      </div>
    </template>
  </main>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef } from "vue";
import example from "../examples/pi-session.jsonl";
import { parseTrace, type SessionTrace, type TraceCall, type TraceRound } from "./trace-data";

const exampleSessions = parseTrace(example);
const sessions = shallowRef(exampleSessions);
const sessionId = ref(exampleSessions[0]?.sessionId ?? "");
const selectedKey = ref("");
const fileName = ref("");
const error = ref("");
const fileInput = ref<HTMLInputElement | null>(null);
let loadRequest = 0;

const timeFormatter = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3, hourCycle: "h23",
});
const dateFormatter = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "short", day: "numeric",
});
const durationFormatter = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 3 });
const statusLabels = { completed: "已完成", failed: "失败", incomplete: "未完成" };

const session = computed(() => sessions.value.find((item) => item.sessionId === sessionId.value));
const firstRound = computed(() => session.value?.rounds[0]);
const allCalls = computed(() => session.value?.rounds.flatMap((round) => round.calls.map((call) => ({ round, call }))) ?? []);
const selection = computed(() => allCalls.value.find(({ round, call }) => callKey(round, call) === selectedKey.value) ?? allCalls.value[0]);
const unfinished = computed(() => session.value?.rounds.some((round) => round.endAt === null) ?? false);
const axis = computed(() => {
  const extent = Math.max(session.value?.extentMs ?? 0, 1);
  const targetStep = extent / 5;
  const magnitude = 10 ** Math.floor(Math.log10(targetStep));
  const step = ([1, 2, 2.5, 5, 10].find((candidate) => candidate * magnitude >= targetStep) ?? 10) * magnitude;
  const intervals = Math.ceil(extent / step);
  return { ticks: Array.from({ length: intervals + 1 }, (_, index) => index * step), extent: intervals * step, intervals };
});

function load(sources: SessionTrace[], name: string) {
  sessions.value = sources;
  sessionId.value = sources[0]?.sessionId ?? "";
  selectedKey.value = "";
  fileName.value = name;
  error.value = "";
}

function resetExample() {
  loadRequest += 1;
  load(exampleSessions, "");
}

async function importTrace(event: Event) {
  const input = event.currentTarget as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;

  const request = ++loadRequest;
  error.value = "";
  try {
    const text = await file.text();
    if (request !== loadRequest) return;
    load(parseTrace(text), file.name);
  } catch (cause) {
    if (request === loadRequest) error.value = cause instanceof Error ? cause.message : "读取轨迹失败，请重新选择文件。";
  }
}

function callKey(round: TraceRound, call: TraceCall) {
  return `${round.id}/${call.kind}/${call.id}`;
}

function isSelected(round: TraceRound, call: TraceCall) {
  return selection.value?.round.id === round.id && selection.value.call.id === call.id && selection.value.call.kind === call.kind;
}

function formatDuration(ms: number | null) {
  if (ms === null) return "未记录";
  return ms >= 1000 ? `${durationFormatter.format(ms / 1000)} s` : `${durationFormatter.format(ms)} ms`;
}

function tickLabel(ms: number) {
  const seconds = axis.value.extent >= 1000;
  return `${durationFormatter.format(seconds ? ms / 1000 : ms)} ${seconds ? "s" : "ms"}`;
}

function formatTime(value: string) {
  return timeFormatter.format(new Date(value));
}

function formatDateTime(value: string) {
  const date = new Date(value);
  return `${dateFormatter.format(date)} ${timeFormatter.format(date)}`;
}

function barStyle(call: TraceCall) {
  const extent = axis.value.extent;
  const offset = Math.min(Math.max(call.offsetMs, 0), extent);
  const duration = Math.min(call.durationMs ?? 0, extent - offset);
  return { left: `${offset / extent * 100}%`, width: `${duration / extent * 100}%` };
}
</script>
