# Week 06：用 Docker Compose 部署并验收 PI Agent

本项目使用单一 `docker-compose.yml` 编排四个容器（无 Postgres），完成 **PI Agent → LiteLLM 网关 → DeepSeek 上游模型** 的真实调用闭环，并通过 **Prometheus + Grafana** 实现指标抓取与可视化监控。

---

## 一、架构与调用关系

```mermaid
flowchart TD
    Grafana["Grafana (:8765)"] -->|查询指标 http://prometheus:9090| Prometheus["Prometheus (:9090)"]
    Prometheus -->|抓取 agent:8080/metrics| Agent["PI Agent (:8080)"]
    Prometheus -->|抓取 gateway:4000/metrics (Bearer)| Gateway["LiteLLM 网关 (:4000)"]
    Agent -->|调用 http://gateway:4000/v1/chat/completions| Gateway
    Gateway -->|转发 HTTPS + DEEPSEEK_API_KEY| Upstream["DeepSeek 上游 API"]
```

- **容器间通信**：全部通过 Compose 内部网络服务名互访（`gateway:4000`、`agent:8080`、`prometheus:9090`），宿主机端口统一绑定在 `127.0.0.1`。
- **启动顺序**：通过 `healthcheck` + `depends_on: condition: service_healthy` 严格保证 `gateway → agent → prometheus → grafana`。
- **凭据隔离**：
  - `DEEPSEEK_API_KEY` **仅注入 `gateway` 容器**，`agent`、`prometheus`、`grafana` 均不接触厂商密钥。
  - `LITELLM_MASTER_KEY` 在无 Postgres 本地模式下映射为 `agent` 的 `GATEWAY_API_KEY`，并在 `prometheus` 启动时由运行用户（`nobody`）写入容器内受限权限文件 `/tmp/gateway-token`（`umask 077`，权限 `0600`），写入后立即 `unset LITELLM_MASTER_KEY` 再 `exec` 启动 Prometheus。

---

## 二、端口与服务清单

| Compose 服务名 | 职责 | 容器内端口 | 宿主机默认地址 | `.env` 端口变量 | 健康检查端点 |
| --- | --- | --- | --- | --- | --- |
| `gateway` | LiteLLM 模型网关 | `4000` | `http://127.0.0.1:4000` | `GATEWAY_PORT` | `GET /health/liveliness` |
| `agent` | PI Agent HTTP 服务 | `8080` | `http://127.0.0.1:8080` | `AGENT_PORT` | `GET /health` |
| `prometheus` | 抓取和查询指标 | `9090` | `http://127.0.0.1:9090` | `PROMETHEUS_PORT` | `GET /-/healthy` |
| `grafana` | 展示监控面板 | `8765` | `http://127.0.0.1:8765` | `GRAFANA_PORT` | `GET /api/health` |

> 若宿主机 `8765` 端口被课程 Eval 后端占用，在 `.env` 中将 `GRAFANA_PORT=8766`，验收命令同步替换为 `8766` 即可。

---

## 三、依赖版本与镜像基线

- **Node.js**：`node:22-bookworm-slim`（满足 `>=22.19.0`）
- **PI SDK**（已锁定于 `agent/package.json` 与 `agent/package-lock.json`）：
  - `@earendil-works/pi-agent-core`: `0.87.1`
  - `@earendil-works/pi-ai`: `0.87.1`
- **指标采集**：`prom-client`: `15.1.3`
- **第三方容器镜像**：
  - `ghcr.io/berriai/litellm:main-stable`（本次验收的 LiteLLM 运行版本为 `1.111.1`，镜像摘要见 `check.md`）
  - `prom/prometheus:v3.1.0`
  - `grafana/grafana:11.4.0`

---

## 四、接口与指标映射

### 1. PI Agent HTTP 接口（`agent:8080`）

| 接口 | 说明 | 响应摘要 |
| --- | --- | --- |
| `GET /health` | 健康检查 | HTTP 200，`{"status":"ok","service":"pi-agent","model":"deepseek-flash"}` |
| `POST /v1/runs` | 提交运行（默认同步，支持 `"async": true` 异步） | 同步返回 HTTP 200 `{run_id, status: "completed", tenant, model, output, duration_ms, usage}`；异步返回 HTTP 202 `{run_id, status: "running", ...}` |
| `GET /v1/runs/{run_id}` | 查询运行终态与输出（持久化在 `/app/data/runs.jsonl`） | HTTP 200，包含 `run_id`、`status`、`output`、`duration_ms` |
| `GET /v1/runs/{run_id}/events` | 可选 SSE 事件流 | `text/event-stream`，推送 `status` / `delta` / `done` 事件 |
| `GET /metrics` | Prometheus 文本指标 | 暴露下方真实运行指标 |

### 2. Prometheus 指标与 Grafana 面板映射

| 指标名 | 类型 | 标签 | 含义 / 对应看板查询 |
| --- | --- | --- | --- |
| `litellm_proxy_total_requests_metric_total` | Counter | `status_code`, `requested_model` 等 | 网关累计请求数：`sum(litellm_proxy_total_requests_metric_total)` |
| `litellm_total_tokens_metric_total` | Counter | — | 网关累计 Token 用量：`sum(litellm_total_tokens_metric_total)` |
| `litellm_spend_metric_total` | Counter | — | 网关累计估算成本（USD）：`sum(litellm_spend_metric_total)` |
| `agent_runs_total` | Counter | `status`, `tenant` | Agent 运行次数：`sum(agent_runs_total)` / `sum by (tenant, status) (agent_runs_total)` |
| `agent_run_duration_ms` | Histogram | `status`, `tenant` | 单次运行耗时（ms）：平均耗时与 P50/P95 分位 |
| `agent_run_errors_total` | Counter | `tenant`, `reason` | Agent 失败次数细分 |
| `agent_tokens_total` | Counter | `tenant`, `type` | Agent 侧观测到的 Token 用量 |

---

## 五、快速配置与启动

1. **确保 Docker Desktop 已启动**。
2. **创建本地 `.env` 并填入真实密钥**（`.env` 已被 `.gitignore` 忽略）：

```bash
cd homework/week06
cp .env.example .env
# 编辑 .env，至少替换：
# - DEEPSEEK_API_KEY
# - LITELLM_MASTER_KEY / LITELLM_VIRTUAL_KEY（保持一致）
# - GRAFANA_ADMIN_PASSWORD
```

3. **一条命令构建并启动四个容器**：

```bash
docker compose up -d --build
docker compose ps
```

4. **停止并清理容器（保留数据卷）**：

```bash
docker compose down
```

---

## 六、按顺序验收命令

### 1. 检查四个宿主机健康入口

```bash
curl -fsS http://127.0.0.1:4000/health/liveliness
curl -fsS http://127.0.0.1:8080/health
curl -fsS http://127.0.0.1:9090/-/healthy
curl -fsS http://127.0.0.1:8765/api/health
```

### 2. 验证网关直连、`/metrics` 与 Prometheus Targets

```bash
set -a; source .env; set +a

curl -fsS http://127.0.0.1:4000/v1/chat/completions \
  -H "Authorization: Bearer $LITELLM_MASTER_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"deepseek-flash","messages":[{"role":"user","content":"用一句话说明什么是幂等"}],"max_tokens":512}'

curl -fsSL -H "Authorization: Bearer $LITELLM_MASTER_KEY" http://127.0.0.1:4000/metrics | head -n 40
curl -fsS http://127.0.0.1:8080/metrics
curl -fsS http://127.0.0.1:9090/api/v1/targets
```

### 3. 端到端验收（基线 → Agent 请求 → 指标增量 → Grafana）

```bash
# 记录基线
curl -fsSG http://127.0.0.1:9090/api/v1/query \
  --data-urlencode 'query=sum(litellm_proxy_total_requests_metric_total)'
curl -fsSG http://127.0.0.1:9090/api/v1/query \
  --data-urlencode 'query=sum(agent_runs_total)'

# 提交一次真实 Agent 请求
curl -fsS http://127.0.0.1:8080/v1/runs \
  -H 'Content-Type: application/json' \
  -d '{"input":"用一句话说明什么是幂等","tenant":"demo"}'

# 等待 15~30 秒 Prometheus 抓取后再次查询两条 PromQL，确认两侧计数均增长
```

也可直接运行一键辅助验收脚本（输出已自动脱敏）：

```bash
./scripts/verify.sh
```

脚本使用各服务最近一次成功抓取的样本比较计数。重建时会保留 Prometheus 数据卷，直接查 `sum(...)` 可能在回看窗口内读到上次启动的样本。

随后浏览器打开 `http://127.0.0.1:8765`（账号密码见 `.env`），进入 **Dashboards → PI Agent Monitoring → PI Agent & LiteLLM Gateway Overview** 查看并截图。

### 4. 重建并复验

```bash
docker compose down
docker compose up -d --build
docker compose ps
./scripts/verify.sh
```

---

## 七、所做的工程优化

本次作业选定的优化是 **Agent 多阶段构建与运行镜像瘦身**，改动位于 [`agent/Dockerfile`](agent/Dockerfile)。`builder` 阶段安装完整依赖并编译 TypeScript。`runtime` 阶段用 `npm ci --omit=dev` 安装生产依赖并清除 npm 缓存，只从构建阶段复制 `dist/`。同机 `linux/arm64` 构建的 `builder` 和 `runtime` 镜像分别为 567.3 MB 和 491.2 MB，运行镜像约小 13.4%。

两个阶段先复制依赖清单再安装，源码改动可复用依赖层。运行镜像使用 `node` 用户，只将需要写入的 `/app/data` 交给该用户，避免递归修改依赖文件的属主而放大镜像层。构建上下文通过 `agent/.dockerignore` 排除宿主机依赖、构建产物、数据和凭据文件。

## 八、实测结果

首次部署和保留数据卷重建后的复验均通过。两轮中四个容器均为 `healthy`，三个 Prometheus Targets 均为 `UP`，Agent 真实模型请求均返回 `completed`。每次 Agent 请求令网关计数从 `1` 增至 `2`，Agent 计数从无样本变为 `1`。重建后查询首次运行仍可取得原结果，Grafana 自动加载并显示真实的请求、Token、运行数和耗时。详见 [验收记录](check.md)和 [Grafana 截图](docs/grafana-dashboard.png)。
