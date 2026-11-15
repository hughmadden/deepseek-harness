---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-11-15-native-execution-events

[English](2026-11-15-native-execution-events.md) | 中文

## 概述

新增三个必须读取的实验性 Session 事件，用于 OAR 原生子执行：原生实例绑定、每个输入的调拨状态，以及原生系统/指令文本。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-11-15-native-execution-events
baseline: false
changes:
  - root: "event:native/agent-binding"
    previous: null
    after: "5f4d3eb47a0c4339c3d47c870cc54e6000718507b7b20d1861e170a4f6e4cb5a"
    decision: same-version
  - root: "event:native/input-dispatch"
    previous: null
    after: "a25ac29295794f25aa4a21277f8c8d2d6eb3c2058683fdfb8d06d6735d90b0fe"
    decision: same-version
  - root: "event:native/system-instruction"
    previous: null
    after: "57a9e7a776956325de40a5c3cd5f105811ec333e1bf8b440063cdee71b4b8b27"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

现有会话与事件根保持不变；新的判别值不会与已有事件混淆。不认识这些必需事件的旧读取器会拒绝加载日志，而不是解释或跳过原生执行状态，因此恢复原生子会话时不会在绑定或调拨历史不完整的情况下静默继续。由于了解这些判别值的读取器会按声明精确解释每个载荷，格式版本保持不变。

<a id="verification"></a>
## 验证

pnpm exec vitest run packages/core/agent-loop/tests/step-executor.spec.ts packages/subagent/subagent/tests/native-provider.spec.ts（10 个测试）。冷恢复拒绝与调拨结果不明路径由本次变更附带的执行器单元测试覆盖。

<a id="dev-note"></a>
## 开发备注

无。
