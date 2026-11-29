#!/usr/bin/env bash
set -euo pipefail

# Week 06 端到端验收辅助脚本（不输出任何明文密钥）
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

if [[ ! -f "${ROOT_DIR}/.env" ]]; then
  echo "ERROR: 未找到 ${ROOT_DIR}/.env，请先执行 cp .env.example .env 并填写配置。" >&2
  exit 1
fi

# shellcheck disable=SC1091
source "${ROOT_DIR}/.env"
COMPOSE=(docker compose --project-directory "${ROOT_DIR}" --env-file "${ROOT_DIR}/.env")

GATEWAY_PORT="${GATEWAY_PORT:-4000}"
AGENT_PORT="${AGENT_PORT:-8080}"
PROMETHEUS_PORT="${PROMETHEUS_PORT:-9090}"
GRAFANA_PORT="${GRAFANA_PORT:-8765}"
GATEWAY_MODEL_ID="${GATEWAY_MODEL_ID:-deepseek-flash}"

echo "=== 1. 容器状态检查 ==="
"${COMPOSE[@]}" ps

echo
echo "=== 2. 四个宿主机健康检查端点 ==="
echo -n "gateway   (/health/liveliness): "
curl -fsS "http://127.0.0.1:${GATEWAY_PORT}/health/liveliness"
echo
echo -n "agent     (/health):            "
curl -fsS "http://127.0.0.1:${AGENT_PORT}/health"
echo
echo -n "prometheus(/-/healthy):         "
curl -fsS "http://127.0.0.1:${PROMETHEUS_PORT}/-/healthy"
echo
echo -n "grafana   (/api/health):        "
curl -fsS "http://127.0.0.1:${GRAFANA_PORT}/api/health"
echo

echo
echo "=== 3. 网关直连推理测试 ==="
curl -fsS "http://127.0.0.1:${GATEWAY_PORT}/v1/chat/completions" \
  -H "Authorization: Bearer ${LITELLM_MASTER_KEY}" \
  -H "Content-Type: application/json" \
  -d "{\"model\":\"${GATEWAY_MODEL_ID}\",\"messages\":[{\"role\":\"user\",\"content\":\"用一句话说明什么是幂等\"}],\"max_tokens\":512}" \
  | python3 -c '
import json, sys
data = json.load(sys.stdin)
choice = data["choices"][0]
content = choice["message"].get("content")
if not isinstance(content, str) or not content.strip():
    sys.exit("ERROR: 网关返回空回答，finish_reason=" + str(choice.get("finish_reason")))
print("model:", data.get("model"), "| content:", content)'

curl -fsSL -H "Authorization: Bearer ${LITELLM_MASTER_KEY}" "http://127.0.0.1:${GATEWAY_PORT}/metrics" \
  | awk '/^litellm_proxy_total_requests_metric_total[{ ]/ {found=1} END {if (!found) exit 1; print "gateway /metrics: litellm_proxy_total_requests_metric_total"}'
curl -fsS "http://127.0.0.1:${AGENT_PORT}/metrics" \
  | awk '/^# TYPE agent_runs_total counter$/ {runs=1} /^# TYPE agent_run_duration_ms histogram$/ {duration=1} END {if (!runs || !duration) exit 1; print "agent /metrics: agent_runs_total, agent_run_duration_ms"}'

echo
echo "=== 4. Prometheus Targets 状态 ==="
check_targets() {
  curl -fsS "http://127.0.0.1:${PROMETHEUS_PORT}/api/v1/targets" | python3 -c '
import json, sys
from urllib.parse import urlparse
expected = {"prometheus": "localhost:9090", "gateway": "gateway:4000", "agent": "agent:8080"}
targets = json.load(sys.stdin)["data"]["activeTargets"]
for target in targets:
    print("{}: {} ({})".format(target["labels"]["job"], target["health"], target["scrapeUrl"]))
healthy = {t["labels"]["job"]: urlparse(t["scrapeUrl"]).netloc for t in targets if t["health"] == "up"}
sys.exit(any(healthy.get(job) != host for job, host in expected.items()))'
}

for i in $(seq 1 12); do
  if check_targets; then break; fi
  if [[ "${i}" == 12 ]]; then
    echo 'ERROR: 60 秒内未观察到全部三个 target 为 UP。' >&2
    exit 1
  fi
  sleep 5
done

query_counter() {
  local metric="$1"
  # TSDB can return pre-restart series during the lookback window. Keep only samples from the latest successful scrape.
  local latest_scrape="timestamp(${metric}) == on(job,instance) group_left timestamp(up)"
  local expr="sum(${metric} and (${latest_scrape}) and on(job,instance) (up == 1))"
  curl -fsSG "http://127.0.0.1:${PROMETHEUS_PORT}/api/v1/query" --data-urlencode "query=${expr}" \
    | python3 -c '
import json, math, sys
data = json.load(sys.stdin)
if data["status"] != "success":
    sys.exit("ERROR: Prometheus 查询失败。")
results = data["data"]["result"]
if not results:
    print("无样本")
    sys.exit(0)
value = float(results[0]["value"][1])
if not math.isfinite(value):
    sys.exit("ERROR: Prometheus 返回非有限值。")
print(value)'
}

echo
echo "=== 5. 等待网关直连样本入库并记录基线（等待 16 秒） ==="
sleep 16
GW_BEFORE="$(query_counter litellm_proxy_total_requests_metric_total)"
AGENT_BEFORE="$(query_counter agent_runs_total)"
echo "基线 gateway requests: ${GW_BEFORE}"
echo "基线 agent runs:       ${AGENT_BEFORE}"

echo
echo "=== 6. 提交一次真实 Agent 请求 ==="
RUN_RESP="$(curl -fsS "http://127.0.0.1:${AGENT_PORT}/v1/runs" \
  -H "Content-Type: application/json" \
  -d '{"input":"用一句话说明什么是幂等","tenant":"demo"}')"
printf '%s\n' "${RUN_RESP}" | python3 -c '
import json, sys
run = json.load(sys.stdin)
if run.get("status") != "completed" or not isinstance(run.get("output"), str) or not run["output"].strip():
    sys.exit("ERROR: Agent 未返回带有效输出的 completed 终态。")
print(json.dumps(run, ensure_ascii=False, indent=2))'

echo
echo "=== 7. 轮询 Prometheus 指标增量（最多 60 秒） ==="
GW_AFTER="${GW_BEFORE}"
AGENT_AFTER="${AGENT_BEFORE}"
for i in $(seq 1 12); do
  sleep 5
  GW_AFTER="$(query_counter litellm_proxy_total_requests_metric_total)"
  AGENT_AFTER="$(query_counter agent_runs_total)"
  echo "[第 ${i} 次轮询] gateway=${GW_AFTER}, agent=${AGENT_AFTER}"
  if python3 -c '
import sys
gw_before, gw_after, agent_before, agent_after = sys.argv[1:]
def increased(before, after):
    return after != "无样本" and float(after) > (0 if before == "无样本" else float(before))
sys.exit(not (increased(gw_before, gw_after) and increased(agent_before, agent_after)))' \
    "${GW_BEFORE}" "${GW_AFTER}" "${AGENT_BEFORE}" "${AGENT_AFTER}"; then
    echo "PASS: 网关与 Agent 两侧计数均已超过基线。"
    break
  fi
  if [[ "${i}" == 12 ]]; then
    echo 'ERROR: 60 秒内未观察到网关和 Agent 两侧计数均增长。' >&2
    exit 1
  fi
done

echo
echo "=== 8. 凭据隔离检查（仅输出变量名与检查结论，不输出明文值） ==="
for service in agent prometheus grafana; do
  "${COMPOSE[@]}" exec -T "${service}" sh -ec 'test -z "${DEEPSEEK_API_KEY+x}"'
  echo "${service} 不含 DEEPSEEK_API_KEY"
done
"${COMPOSE[@]}" exec -T gateway sh -ec 'test -n "${DEEPSEEK_API_KEY:-}"'
echo 'gateway 已收到 DEEPSEEK_API_KEY'
"${COMPOSE[@]}" exec -T agent sh -ec 'test "$(id -u)" -ne 0; id'
echo "Grafana 看板地址: http://127.0.0.1:${GRAFANA_PORT}"
