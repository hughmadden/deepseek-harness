---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-01-native-antigravity-binding

English | [中文](2026-12-01-native-antigravity-binding.zh.md)

## Summary

Adds an Antigravity variant to the native Agent binding, identified by its runtime tag, configured instance, executable, conversation ID, explicit permission mode, Neon model and effort.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Existing Claude records keep their fields and are replayed unchanged. The preceding reader explicitly requires the claude runtime tag; it rejects an antigravity record rather than reinterpreting it as Claude or opening another conversation. A new reader rejects unknown runtime tags. No Session header version change is required.

<a id="verification"></a>
## Verification

Replayed a historical Claude binding and a Neon High binding against the previous release and the current nativeOarExecution projection. Both accepted Claude; only the current reader accepted Neon.

<a id="dev-note"></a>
## Dev Note

None.
