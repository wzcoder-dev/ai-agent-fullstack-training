# 轨迹图设计与实现

## 采集

Pi 扩展在本地追加 JSONL。每个事件包含会话 ID、用户轮次 ID、事件类型和采集器收到事件时的绝对时间。模型和工具调用也有各自的调用 ID。

| 对象 | 开始 | 结束 | 摘要 |
| --- | --- | --- | --- |
| 用户轮次 | `before_agent_start` | `agent_settled` | 界面按开始顺序编号 |
| 模型调用 | `turn_start` | Assistant 的 `message_end` | 工具请求、失败状态或简短回复预览 |
| 工具调用 | `tool_execution_start` | `tool_execution_end` | 工具名，读取操作附文件名 |

Pi 的一次内部 `turn` 可以包括一条模型回复和随后的工具调用。用 Assistant 的 `message_end` 结束模型计时，避免把随后的工具时间算进模型调用。工具调用耗时以扩展观察到的两个事件为边界，可能包含工具预检时间。工具的开始和结束事件按 `toolCallId` 配对，同名工具可以同时计时。采集器跳过轮次外的工具事件和无法配对的结束事件。

## 展示

`src/trace-data.ts` 把 JSONL 归并成会话、轮次和调用。会话的总运行时长来自各条 `round_end.durationMs` 的和。时间轴把下一轮放在上一轮运行区间之后。横条位置和时长使用单调时钟，轮内位置由 `roundOffsetMs` 提供，调用详情仍显示 `observedAt` 的绝对时间。旧版 JSONL 缺少 `roundOffsetMs` 时，用该事件和轮次开始的绝对时间差还原偏移。缺少结束的轮次会标记为未完成，已观测部分仍可查看。

页面用 Vue 3 渲染总时长、轮次、调用数量和调用详情。对照作业现有参考图，保留时间轴、调用列表、详情三部分，调用列表按用户轮次分组。模型与工具使用不同颜色并配有文本图例。单体本地应用由 Pi 采集和浏览器展示组成，JSONL 是两者的交接文件。esbuild 调用 Vue 官方 SFC 编译器生成静态页面，开发、生产和覆盖率产物各有独立目录，预览默认监听 `127.0.0.1`。

## 课程交付流程

用 `software-delivery-pm` 提炼必填字段和演示验收，用 `software-delivery-architect` 定下事件边界和本地文件接口，用 `software-delivery-frontend` 实现页面，用 `software-delivery-tester` 核对样例、异常测试和生产构建。
