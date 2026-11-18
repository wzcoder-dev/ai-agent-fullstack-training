# Agent 对话轨迹

第五周作业。用 Pi 采集同一会话中的模型和工具调用，在浏览器里按用户轮次查看。顶部的总运行时长累加各轮 Agent 运行时间，跳过轮间等待。

## 运行

需要 Node.js 22.18 或更新的 LTS 版本，以及 npm。依赖版本由 `package-lock.json` 锁定。

```sh
npm ci
npm run dev
```

打开终端打印的本地地址即可查看内置的两轮真实演示。点任意调用可核对开始时间、持续时长、摘要和调用 ID。「导入 JSONL」可以查看另外一份采集记录。浏览器在本地解析文件。

内置样例的第一轮让 Pi 用 `read` 读取 `demo.txt` 并返回项目名，第二轮继续同一会话，将项目名转换成大写。原始记录见 [examples/pi-session.jsonl](examples/pi-session.jsonl)。

## 重新采集

需要可用的 Pi CLI 和已配置的模型。实测使用 Pi 0.87.1 与 DeepSeek Flash。内置样例的浏览和构建可直接在本地完成。

```sh
npm run capture:demo
```

脚本用临时目录和只读 `read` 工具跑两轮真实对话，验证结果后把 JSONL 写到 `runs/`。也可以通过 `npm run capture:demo -- 路径` 指定一个新文件。可用 `PI_TRACE_PROVIDER` 和 `PI_TRACE_MODEL` 指定 Pi 里已配置的其他模型。

采集扩展只写轨迹字段和摘要。演示脚本针对自带的 `demo.txt` 打开了回复预览，提供可核对的简短回复内容。

## 验收

```sh
npm run lint
npm test
npm run build
npm run preview
```

需要复跑浏览器测试和覆盖率时，先用 `npx playwright install chromium` 安装测试浏览器。已安装 Chrome 的环境也可以设置 `PLAYWRIGHT_CHANNEL=chrome`。

```sh
npm run test:web
npm run coverage
npm audit
```

测试覆盖同名工具乱序完成、30 秒轮间等待、系统时间跳变、无配对结束事件、真实样例、未结束的记录和格式错误。参见 [设计与实现说明](DESIGN.md)、[验收记录](artifacts/acceptance.md) 和 [运行截图](artifacts/agent-trace.png)。
