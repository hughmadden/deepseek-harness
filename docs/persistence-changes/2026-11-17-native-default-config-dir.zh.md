---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-11-17-native-default-config-dir

[English](2026-11-17-native-default-config-dir.md) | 中文

## 概述

允许原生 Claude 绑定使用显式 null configDir，记录删除 CLAUDE_CONFIG_DIR 并选择原生默认值。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-11-17-native-default-config-dir
baseline: false
changes:
  - root: "event:native/agent-binding"
    previous: "2026-11-15-native-execution-events"
    after: "92d0c8a49b2bd7e580ac63ef36886b4a3abe6fae32aaddb4002f5d5c5714236d"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

已有 version-1 字符串绑定仍可读取，并保留其确切的显式目录含义。新读取方仅在字段存在时接受 null；缺失值仍无效。恢复逐项比较保存的选择，并在原生 I/O 之前拒绝默认到显式、显式到默认以及实例切换。旧读取方在原生执行前通过绑定验证器拒绝 null；该投影失败不会触发 JSONL 修复或截断已存事件。Session 格式和原生记录版本保持不变。nativeOarExecution 缓存版本升至 2，从而丢弃不兼容缓存并从未改动的日志重建。

<a id="verification"></a>
## 验证

node node_modules/vitest/vitest.mjs run packages/experimental/subagent-oar/tests/execution.spec.ts packages/experimental/subagent-oar/tests/execution-handled.spec.ts packages/experimental/subagent-oar/tests/execution-acquisition.spec.ts packages/experimental/subagent-oar/tests/real-loader-ownership.spec.ts：62 个测试通过。回归测试在修复前失败。覆盖真实 OAR 探测、认证与会话子进程的环境观察、Team 工具、确切恢复身份、冷回放与检查点重建。执行 Git HEAD 中修改前的 isBinding 实现，确认其接受字符串目录并拒绝 null。 最终单独重跑执行器套件，45 个测试通过。使用绝对路径的 tsx/esm 源码 hook 成功刷新并回放 native-execution SDK Session 快照，其中绑定记录 configDir: null。

<a id="dev-note"></a>
## 开发备注

无。
