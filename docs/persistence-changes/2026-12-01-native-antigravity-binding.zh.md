---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-01-native-antigravity-binding

[English](2026-12-01-native-antigravity-binding.md) | 中文

## 概述

为原生 Agent 绑定增加 Antigravity 分支，记录运行时标记、配置的实例、可执行文件、会话 ID、显式权限模式、Neon 模型和推理强度。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-01-native-antigravity-binding
baseline: false
changes:
  - root: "event:native/agent-binding"
    previous: "2026-11-17-native-default-config-dir"
    after: "308ee93f31da24dc4e16f08125343dac7c0722e9942a1d7a5e35013c39441a0a"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

已有 Claude 记录保留原字段，重放行为不变。上一版读取器明确要求 claude 运行时标记，因此拒绝 antigravity 记录，不会将其误识别为 Claude 或开启其他会话。新版拒绝未知的运行时标记。无需更改 Session 标头版本。

<a id="verification"></a>
## 验证

分别在上一版和当前版 nativeOarExecution 投影中重放历史 Claude 绑定和 Neon High 绑定。两版均接受 Claude，只有当前版接受 Neon。

<a id="dev-note"></a>
## 开发备注

无。
