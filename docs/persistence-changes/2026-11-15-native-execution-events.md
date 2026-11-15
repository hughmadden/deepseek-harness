---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-11-15-native-execution-events

English | [中文](2026-11-15-native-execution-events.zh.md)

## Summary

Adds three required-on-read experimental Session events for OAR-native child execution: the native instance binding, each input's native dispatch state, and the native system/instruction text. The binding records the explicit `userConfiguration` include/exclude choice and the normalized host-only built-in `nativeToolAllowlist` alongside the instance identity so a later resume refuses a changed live-configuration or built-in approval policy.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Existing sessions and event roots are unchanged; the new discriminators cannot be mistaken for an existing event. An older reader that does not know these required event types refuses the log instead of interpreting or skipping native execution state, so a resumed native child cannot silently run with an incomplete binding or dispatch history. The format version is unchanged because a reader that knows the discriminators interprets each payload exactly as declared.

<a id="verification"></a>
## Verification

pnpm exec vitest run packages/core/agent-loop/tests/step-executor.spec.ts packages/subagent/subagent/tests/native-provider.spec.ts (10 tests). Cold-resume rejection and ambiguous-dispatch paths are covered by the executor unit suite added with this change.

<a id="dev-note"></a>
## Dev Note

None.
