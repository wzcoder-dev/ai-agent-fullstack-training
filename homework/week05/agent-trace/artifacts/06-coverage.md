# 阶段 6 测试与覆盖率报告

版本 1.0.1，验证于 2026-11-18。干净目录使用 Node.js 25.8.0、Chrome 157.0.8103.79 和依赖锁文件。

| 范围 | 行覆盖率 | 分支覆盖率 | 门槛 | 结果 |
| --- | ---: | ---: | --- | --- |
| 采集与解析合计，Node.js 测试覆盖率 | 100.00% | 97.52% | 行 80%、分支 70% | 通过 |
| `trace-extension.ts` | 100.00% | 95.45% | 行 80%、分支 70% | 通过 |
| `trace-data.ts` | 100.00% | 98.70% | 行 80%、分支 70% | 通过 |
| `App.vue`，Chrome V8 映射到源码 | 100.00%（188/188） | 90.36%（75/83） | 行 80%、分支 70% | 通过 |

组件的行覆盖率只计 Vue 和 esbuild 映射到生成代码的行，分支统计来自 V8 执行范围。`scripts/coverage.mjs` 同时检查核心模块合计和组件阈值。CSS 的窄屏呈现由浏览器场景验证。

- 11 项核心测试通过，覆盖两轮对话、同名调用乱序、墙钟跳变、模型取消和失败、无配对完成、回复摘要限制和导入校验。
- 6 个浏览器场景通过，覆盖真实调用详情、键盘交互、轮间等待、文件导入失败、多会话及未完成轮次、异步重置和窄屏布局。Node 测试运行器另外计入一条上层测试。
- 当前实现要求有 6/6 对应验证。各项证据见 [设计与需求追溯](04-design-review.md)。

```sh
npm test
PLAYWRIGHT_CHANNEL=chrome npm run test:web
PLAYWRIGHT_CHANNEL=chrome npm run coverage
```

浏览器测试和覆盖率可以使用 Playwright 自带 Chromium，运行 `npx playwright install chromium` 后省略 `PLAYWRIGHT_CHANNEL`。`test:web` 使用 `npm run build` 生成的生产产物。
