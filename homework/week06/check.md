# Week 06 Docker Compose 验收记录

2026-11-29，macOS Docker Desktop，`linux/arm64`，Docker Engine `29.8.0`、Compose `v5.5.1`。使用真实 DeepSeek `deepseek-flash`。下文只记录测试输入、脱敏响应和指标。

## 1. 构建与凭据隔离

- `npm --prefix agent run check`、`npm --prefix agent run build`、`npm --prefix agent test` 均通过，单元测试 2/2。Compose 使用 `.env.example` 和本地 `.env` 的 `config --quiet` 均通过。
- Agent 镜像运行 Node `22.23.5` 和 PI SDK `0.87.1`。网关 LiteLLM `1.111.1`，本次官方镜像摘要为 `sha256:83ead050a8e93842f3468a6cad3c43a0abb267915cdc84a0db8354cfd42dfd7c`。Prometheus `3.1.0`，Grafana `11.4.0`。
- 本地 `.env` 文件权限为 `0600`，Git 忽略该文件。Agent 构建上下文限于 `agent/`，`.dockerignore` 排除宿主机依赖、构建产物、数据、`.env*`、`*.key` 和 `*.secret`。独立启动 Agent 镜像验证了镜像内有 `dist/server.js`，并检查了 `.env`、源码、TypeScript 和两种模型凭据变量均未打包。
- 容器内检查确认只有 `gateway` 收到 `DEEPSEEK_API_KEY`，`agent`、`prometheus` 和 `grafana` 都没有该变量。Agent 使用内部网关的 `GATEWAY_API_KEY`，运行用户为 `uid=1000(node)`。Prometheus 网关凭据文件权限为 `0600`，归属运行用户 `65534`。
- 工程优化为 Agent 多阶段构建与运行镜像瘦身。用 `docker build --target builder -t week06-pi-agent-builder:measurement agent` 构建测量用的编译阶段，再用 `docker image inspect --format '{{.Size}}'` 比较两个阶段。`builder` 为 `567279063` 字节，`runtime` 为 `491185433` 字节，约小 13.4%。

## 2. 四个服务与健康入口

执行 `docker compose up -d --build --wait`，四个服务为 `healthy`。各端点的响应如下。

| 服务 | 宿主机入口 | HTTP | 响应摘要 |
| --- | --- | --- | --- |
| gateway | `127.0.0.1:4000/health/liveliness` | 200 | `"I'm alive!"` |
| agent | `127.0.0.1:8080/health` | 200 | `{"status":"ok","service":"pi-agent","model":"deepseek-flash"}` |
| prometheus | `127.0.0.1:9090/-/healthy` | 200 | `Prometheus Server is Healthy.` |
| grafana | `127.0.0.1:8765/api/health` | 200 | `{"database":"ok","version":"11.4.0"}`（摘录） |

## 3. 网关直连与 Prometheus Targets

- 使用本地网关凭据向 `/v1/chat/completions` 发起真实请求，HTTP 200，模型 `deepseek-flash`。回答为“幂等是指同一个操作执行一次和执行多次所产生的效果或结果相同。”
- 携带网关凭据访问 `/metrics`，HTTP 200，确认 `litellm_proxy_total_requests_metric_total` 实际存在。Agent `/metrics` 返回 `agent_runs_total` 和 `agent_run_duration_ms`。

| Job | 实际抓取地址 | 状态 |
| --- | --- | --- |
| gateway | `http://gateway:4000/metrics` | `UP` |
| agent | `http://agent:8080/metrics` | `UP` |
| prometheus | `http://localhost:9090/metrics` | `UP` |

## 4. 单次 Agent 请求端到端验收

- 请求 `POST /v1/runs`，`tenant=demo`，`input=用一句话说明什么是幂等`。
- HTTP 200，`run_id=run_6f9dbce6-87a9-4273-9de7-dc5abfda523c`，终态 `completed`，耗时 `524 ms`，共 `76 tokens`。回答为“幂等是指同一个操作执行一次和执行多次所产生的效果相同。”

| 指标 | 直连请求入库后、Agent 请求前 | Agent 请求后 |
| --- | ---: | ---: |
| 网关请求总数 `litellm_proxy_total_requests_metric_total` | 1 | 2 |
| Agent 运行总数 `agent_runs_total` | 无样本 | 1 |

## 5. Grafana 实际看板

`PI Agent & LiteLLM Gateway Overview` 由 provisioning 自动加载，共 8 个面板。Grafana 数据源检查返回 `OK`，Prometheus 地址为 `http://prometheus:9090`。重建复验后的截图显示 4 个非零面板，分别是网关请求数 `2`、网关 Token `169`、Agent 运行数 `1`、Agent 平均运行耗时 `509 ms`。

![Grafana 真实看板](docs/grafana-dashboard.png)

## 6. 保留数据卷重建并复验

执行 `docker compose down`，再用 `docker compose up -d --build --wait`。对比确认四个容器均重新创建，`agent-data`、`prometheus-data`、`grafana-data` 三个卷的名称和创建时间均保留。四个服务恢复 `healthy`，三个 Targets 为 `UP`。Grafana 启动日志显示 Dashboard provisioning 完成，数据源检查通过，从宿主机打开看板可看到第 5 节的实测数据。

- 重建后，查询首次运行的 `run_6f9dbce6-87a9-4273-9de7-dc5abfda523c` 返回 HTTP 200、`completed` 和原回答，确认运行结果仍可检索。
- 网关直连返回非空回答。再向 Agent 提交同一输入，得到 `run_id=run_97703a59-c5db-436e-92c9-10b587bd20ab`，终态 `completed`，耗时 `509 ms`，共 `77 tokens`。回答为“幂等是指对同一操作执行一次和执行多次所产生的效果相同。”
- 首次尝试重建时，普通 `sum(...)` 在回看窗口内读到了旧采样，两个计数的基线被抬高。修正后的 `scripts/verify.sh` 仅采用各服务最近一次成功抓取的样本，重复重建复验通过。

| 指标 | 直连请求入库后、Agent 请求前 | Agent 请求后 |
| --- | ---: | ---: |
| 网关请求总数 `litellm_proxy_total_requests_metric_total` | 1 | 2 |
| Agent 运行总数 `agent_runs_total` | 无样本 | 1 |
