---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-11-17-native-default-config-dir

English | [中文](2026-11-17-native-default-config-dir.zh.md)

## Summary

Allows an explicit null configDir in the native Claude binding to record deletion of CLAUDE_CONFIG_DIR and selection of native defaults.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Existing version-1 string bindings remain readable and retain their exact explicit-directory meaning. New readers accept null only when present; missing values remain invalid. Resume compares the saved choice exactly and rejects default-to-explicit, explicit-to-default, and instance changes before native I/O. Older readers reject null in their binding validator before native execution; this projection failure does not invoke JSONL repair or truncate stored events. The Session format and native record version remain unchanged. The nativeOarExecution cache version advances to 2 so incompatible caches are discarded and rebuilt from the unchanged log.

<a id="verification"></a>
## Verification

node node_modules/vitest/vitest.mjs run packages/experimental/subagent-oar/tests/execution.spec.ts packages/experimental/subagent-oar/tests/execution-handled.spec.ts packages/experimental/subagent-oar/tests/execution-acquisition.spec.ts packages/experimental/subagent-oar/tests/real-loader-ownership.spec.ts: 62 tests passed. Regressions failed before the fix. Coverage includes real OAR probe/auth/session subprocess environment observations, Team tools, exact resume identity, cold replay and checkpoint rebuild. Executing the pre-change isBinding implementation from Git HEAD accepted a string directory and rejected null. The final executor-only rerun passed 45 tests. The native-execution SDK Session snapshot was refreshed and replayed successfully using an absolute tsx/esm source hook; its binding records configDir: null.

<a id="dev-note"></a>
## Dev Note

None.
