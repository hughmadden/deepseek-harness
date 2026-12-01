---
description: "Add experimental one-shot coding-agent delegation through OAR with per-call runtime selection."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-subagent-oar

English | [中文](README.zh.md)

## Summary

Compose this experimental provider with the `subagent_oar` tool to delegate standalone text tasks to Codex and Claude Code in the selected workspace. The provider embeds the OAR library, so no separate OAR CLI installation is required. Codex and Claude Code use their installed native CLIs, authentication, and settings.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

### Compose a profile

Install and authenticate the native Codex and Claude Code CLIs before delegating to them. Their executables must be available to the DSH Host. The provider starts no native session until a delegation is accepted.

Declare this provider and `@deepseek-ai/dsh-experimental-tool-subagent-oar` as dependencies of your composition, then add these rows through a profile patch:

```yaml
- insert:
    - id: experimental-subagent-oar-codex
      name: '@deepseek-ai/dsh-experimental-subagent-oar'
      config:
        runtime: codex
        providerName: oar-codex
        launchArgs:
          - -c
          - sandbox_mode="workspace-write"
    - id: experimental-subagent-oar-claude
      name: '@deepseek-ai/dsh-experimental-subagent-oar'
      config:
        runtime: claude
        providerName: oar-claude
        launchArgs:
          - --permission-mode
          - dontAsk
          - --permission-prompts
          - none
    - id: tool-subagent-oar
      name: '@deepseek-ai/dsh-experimental-tool-subagent-oar'
      config:
        providers:
          codex: oar-codex
          claude: oar-claude
```

Launch the completed composition through a `dsh` profile. The example assigns each provider a distinct name and fixes its native permission arguments before the model can delegate work.

### What you get

The separate [`subagent_oar` tool](../tool-subagent-oar/README.md) selects a configured runtime for each call. Its package documents the arguments and parent-facing notices.

| `runtime` | Provider | Native permissions in the example |
|---|---|---|
| `codex` | `oar-codex` | Codex `workspace-write` sandbox; no approval prompts |
| `claude` | `oar-claude` | Claude Code `dontAsk`; permission prompts disabled |

Each delegation starts one native session for one text task. The parent Session retains the external task identity and terminal result; this provider creates no DSH child Session and exposes no follow-up or resume operation.

### Configure a runtime instance

Each provider instance selects one OAR runtime and registers a unique `providerName`. To expose another runtime, add its provider row and extend the [external tool's provider mapping](../tool-subagent-oar/README.md#use-this-package). Later profile layers can override these configurations. An unknown OAR runtime id fails when its provider loads.

| Field | Default | Meaning |
|---|---|---|
| `runtime` | required | Runtime id in OAR's default registry |
| `providerName` | `oar` | Name registered with the DSH subagent service |
| `model` | native settings | Optional native model selection |
| `effort` | native settings | Optional native reasoning effort, where supported by the runtime |
| `launchArgs` | `[]` | Native runtime arguments, including permission settings |
| `env` | `{}` | Explicit environment overrides after ambient credential and DSH-variable scrubbing; `null` removes a variable |
| `timeoutMs` | none | Optional turn deadline after startup; omission uses parent cancellation only |

For Claude, select the native permission mode explicitly in `launchArgs` and retain `--permission-prompts none` for unattended work. A Claude instance with no permission-mode argument inherits OAR's permission bypass default. Replacing the example's argument array also replaces its explicit permission settings.

The [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-experimental-subagent-oar) owns accepted fields and validation. A child that needs an API credential from an environment variable must receive it through `env`; native account files remain available through the native runtime's settings.

OAR's pinned default registry includes `antigravity`, `claude`, `codex`, `grok`, `kimi`, `opencode`, and `pi`. Provider configuration accepts every registered runtime id. Codex and Claude have native e2e coverage for one-shot delegation. The durable Antigravity integration below uses a different entry point.

### Run a native Antigravity Team agent

Mount `/execution` in a native preset with `runtime: antigravity`, an absolute `executable` pointing to the signed-in stock `agy` CLI, a distinct `instance`, `model: gemini-4-neon`, `effort: high` or `xhigh`, and `permissionMode: dangerously-skip-permissions`. OAR launches `agy acp --dangerously-skip-permissions --process-per-session`. This mode does not ask before native tool use; use only on a trusted single-user host and workspace. The Team role controls DSH Team operations, not shell or filesystem access by Antigravity.

Select the root preset on a blank Web session to run a Lead. For a teammate, configure a fresh Team backend pointing at the member preset with `requiresAgentStepExecutor: true` on its in-process provider; do not supply DSH model options. The native CLI owns authentication, tools and conversation history. Its Team MCP relay uses an activation-scoped Unix socket so the HTTP bearer is not passed to Antigravity or saved in its conversation. The relay does not isolate processes running under the same OS account.

### Select native Claude accounts

For Claude, the `/execution` plugin requires `configDir`: use `null` to remove inherited `CLAUDE_CONFIG_DIR` and select Claude's default account, or an absolute path to select an explicitly authenticated alternate directory. Default global configuration is `~/.claude.json`; explicitly selecting `~/.claude` instead selects `~/.claude/.claude.json` and is not equivalent. Installation checks, auth checks, startup, and resume all use the same choice. Missing, empty, and relative values are rejected; ambient API credentials remain disabled by default.

Expose the primary and alternate lanes through distinct native presets and backend aliases, each mounting `/execution` with a distinct `instance`: the primary uses `configDir: null`, while an alternate uses, for example, `configDir: /home/tester/.claude-alt`. Both use the same `nativeExecutionContext` integration for Team Lead and teammate tools. The host composition owns those aliases and authentication; the executor neither copies credentials nor substitutes another account.

Bindings retain the exact directory choice, including `null`. A resume rejects changing between default and explicit directories, between explicit directories, or between instance aliases before probing the CLI. Existing string bindings retain their explicit-directory meaning; they are never converted to default-account bindings. Directory selection does not fingerprint the signed-in account: replacing authentication at the same location is a host responsibility.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The package also exports a preset-scoped native step executor at `@deepseek-ai/dsh-experimental-subagent-oar/execution`. Compose it in an Agent preset inside one `cordis:group` isolation realm together with the native provider `subagent-spawn-in-process` row `{ providerName: 'spawn-native', inheritsParentAgentRoute: false, requiresAgentStepExecutor: true }` and a business plugin that registers `nativeExecutionContext`. The executor opens or resumes one OAR Antigravity or Claude CLI session per activation, records the native instance binding, every input's dispatch state, and the native system-instruction text as required Session events, and appends a single text-only assistant settlement per native turn; the DSH loop still owns turn/step boundaries, surface user messages, status, cancellation, and teardown. The executor is Agent-role-neutral: it serves any Agent whose preset mounts it through the same exact-Agent step service; whether that Agent is a Team Lead or a teammate, and which Team tools it receives, is decided by the business `nativeExecutionContext` projection, not by this package. For Claude, the `/execution` Config requires explicit `instance`, `executable`, `configDir`, `permissionMode`, and `userConfiguration` (`include` or `exclude`; no default) fields, plus optional `model`, `effort`, `allowAmbientCredentials` (default false), `timeoutMs`, `evidenceProvider`, and `nativeToolAllowlist`. `permissionMode` accepts only the installed CLI modes this runtime can drive unattended: `dontAsk`, `acceptEdits`, and `plan`; `plan` executes no tools, and the retired `default` choice is refused rather than advertised. `nativeToolAllowlist` is an optional host-only list of narrow built-in rules such as `Read` or `Bash(pnpm test:*)`; it defaults to empty, refuses wildcards, bare `Bash`, and MCP patterns (served Team tools are pre-approved automatically), and its normalized form is bound for resume identity. The executor requires the `sessionProjections` service and registers a host-only `nativeOarExecution` unit that folds the native binding, input-dispatch markers, and child-owned surface user messages; production reads use the projection handle instead of synchronous event-history scans. A composition without `sessionProjections` fails startup with `projection-unavailable`, plugin activation awaits registration before providing the executor, and a malformed persisted native record fails resume with `invalid-native-state`. The native binding records these identity fields, and a later resume refuses a changed instance, permission mode, user-configuration choice, or built-in allowlist before opening the CLI. A preset registry shares one executor service across every Agent selecting that preset; the service keeps one activation, steer state, and served MCP endpoint per exact Agent, disposes that executor with the Agent scope, and disposes the rest when the preset unloads. `userConfiguration: include` may load live Claude settings, hooks, plugins, and extra MCP servers, and the native permission mode is an approval policy, not an OS sandbox; `exclude` avoids loading that live user configuration. Omitting `model` or `effort` uses the CLI defaults under the selected `userConfiguration` policy; it does not override that policy, so `exclude` does not preserve user-selected values from live settings. Claude's native transcript persistence remains enabled because cold resume depends on it, so native sessions write under the explicit config directory or Claude’s default location when `configDir` is null. Native Claude approval is explicit only for the tools this executor serves: `permissionMode: dontAsk` plus OAR's forced `--permission-prompts none` denies any tool that would otherwise prompt, so the executor derives the exact served `mcp__dsh-team__<name>` list and passes it as one `--allowedTools` argument. It never uses a wildcard, blanket built-in allowance, or bypass flag; broader built-in Bash/Edit use needs its own narrow configuration outside this approval surface. Cancellation waits up to a bounded 2 s grace for a late acquisition resource (served MCP endpoint or native session) to be revoked before the step reports stopped; a resource that settles after that grace is revoked best-effort even though the host may already have reported stopped (a never-resolving acquisition has the same outcome). Bounded teardown waits do not prove the native process is gone when OAR's own `dispose()` is still awaiting its exit. The example below mounts two one-shot instances of the same provider and the [external delegation tool](../tool-subagent-oar/README.md). [`src/index.ts`](src/index.ts) registers providers; the tool package owns runtime selection and task presentation. The provider uses OAR's runtime registry and session API for startup, one prompt, answer collection, cancellation, and disposal. OAR owns native processes; these sessions do not use the DSH subprocess provider.

OAR applies the session environment overlay to native installation probes. It accepts Claude's explicit `--permission-mode` and, when one is present, omits its forced permission bypass and adds `--permission-prompts none`. The example passes `--permission-mode dontAsk --permission-prompts none`. Codex receives `-c sandbox_mode="workspace-write"`. OAR sets Codex approval policy to `never`. Neither path forwards native approval requests to a DSH interaction UI. Codex startup failure stops app-server and waits for its exit, including a response without a thread id.

Only root assistant text contributes to the answer. When OAR supplies message ids, the last nonempty message is selected; otherwise root text is concatenated. Native reasoning, tool events, and transcript history do not enter the parent Session. Native history follows the selected runtime's own persistence behavior. Provider errors retain native causes for local debugging; default logs emit only safe stage and category summaries because native causes can contain credentials.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Experimental packages](../README.md) — experimental status and optional delivery.
- [Subagent service](../../subagent/subagent/README.md) — provider lifecycle and terminal results.
- [OAR subagent tool](../tool-subagent-oar/README.md) — runtime selection and parent-facing behavior.
- [Subagent subsystem](../../../docs/subsystems/subagent.md) — parent scheduling and completion notices.
- [Architecture](../../../docs/architecture.md) — profile layer composition.

-----

<a id="model-experience"></a>
## Model Experience

### Child request

#### What the model sees

The selected native runtime receives the text from `prompt` with `cwd` set to the resolved child directory. Its own model, tools, configuration, and history determine the child request; instance configuration supplies any model, effort, arguments, and environment overrides.

#### Token effect

The native runtime pays for an independent context and turn. Child reasoning and tool traffic are not added to the parent context.

#### KV Cache effect

The child request is independent of the parent's cached prefix. Native runtime behavior determines child cache reuse.

### Parent results, indirectly

#### What the model sees

Through the [external subagent tool](../tool-subagent-oar/README.md#model-experience), the parent receives this provider's selected root answer or failure notice. The consumer owns the tool schema and acknowledgement.

#### Token effect

The terminal notice adds the selected answer or failure detail to the parent context.

#### KV Cache effect

Provider results append through the shared subagent service. The [consumer](../tool-subagent-oar/README.md#model-experience) owns tool-schema changes that affect the parent's cached prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Experimental runtime coverage:** the one-shot provider has native e2e coverage for Codex and Claude Code. The separate preset-scoped executor has opt-in Team tests for Antigravity.
- **Native setup:** this provider does not install, authenticate, or upgrade native agents. Missing executables and native configuration failures surface when delegation starts.
- **Unattended permissions:** native permission modes apply without a DSH approval UI. Claude needs a CLI version that supports `--permission-prompts none`; the provider does not expose a tool-restriction feature. OAR records unexpected Codex approval or user-input requests without answering them. If the runtime waits, cancel the task or configure `timeoutMs`.
- **Startup cancellation:** OAR does not expose immediate cancellation while a session is opening. Cancellation waits for that operation and disposes a late session; an explicitly configured `timeoutMs` starts only after opening succeeds.
- **Process and history ownership:** OAR handles native processes, and native runtimes can retain transcripts. DSH does not apply its subprocess sandbox or managed descendant cleanup to those processes.
- **One-shot text:** no continuation, resume, structured output, progress stream, or side-effect rollback is provided. Native changes made before cancellation remain in place.
- **Native executor streaming:** the `/execution` subpath records durable turn settlement, not a live token stream; the native CLI's `stream-json` events are not reconstructed as DSH `assistant/message` chunks.
- **Native executor resume:** a missing or unavailable native target, or a dispatch whose outcome is unknown after a host restart, fails visibly and is never replaced by a new native conversation. A native child never inherits a DSH model route; configure the backend alias with no `agentOptions`.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
