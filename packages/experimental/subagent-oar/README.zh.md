---
description: "通过 OAR 添加实验性单次编程智能体委派，并允许每次调用选择运行时。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-subagent-oar

[English](README.md) | 中文

## 概述

将此实验性提供方与 `subagent_oar` 工具组合，即可在选定的工作区中向 Codex 和 Claude Code 委派独立文本任务。提供方内嵌 OAR 库，因此无需单独安装 OAR CLI。Codex 和 Claude Code 使用已安装的原生 CLI、认证和设置。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与待完善事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

### 组合 Profile

委派前，请先安装并认证原生 Codex 和 Claude Code CLI。DSH Host 必须能访问它们的可执行文件。提供方在接受委派之前不会启动原生会话。

在组合中将此提供方和 `@deepseek-ai/dsh-experimental-tool-subagent-oar` 声明为依赖，然后通过 Profile 补丁添加这些行：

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

通过 `dsh` Profile 启动完成后的组合。此示例为每个提供方分配不同名称，并在模型可以委派任务之前固定原生权限参数。

### 提供的能力

独立的 [`subagent_oar` 工具](../tool-subagent-oar/README.zh.md)为每次调用选择已配置的运行时。其包文档定义参数和父智能体可见的通知。

| `runtime` | 提供方 | 示例中的原生权限 |
|---|---|---|
| `codex` | `oar-codex` | Codex `workspace-write` 沙箱；不弹出审批提示 |
| `claude` | `oar-claude` | Claude Code `dontAsk`；禁用权限提示 |

每次委派都会启动一个原生会话，执行一个文本任务。父 Session 保留外部任务标识和最终结果；此提供方不创建 DSH 子 Session，也不提供后续输入或恢复操作。

### 配置运行时实例

每个提供方实例选择一个 OAR 运行时，并注册唯一的 `providerName`。要暴露另一个运行时，请添加提供方行并扩展[外部工具的提供方映射](../tool-subagent-oar/README.zh.md#use-this-package)。后续 Profile 层可以覆盖这些配置。未知 OAR 运行时 id 会在其提供方加载时失败。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `runtime` | 必填 | OAR 默认注册表中的运行时 id |
| `providerName` | `oar` | 向 DSH 子智能体服务注册的名称 |
| `model` | 原生设置 | 可选的原生模型选择 |
| `effort` | 原生设置 | 可选的原生推理强度，由运行时决定是否支持 |
| `launchArgs` | `[]` | 原生运行时参数，包括权限设置 |
| `env` | `{}` | 清理环境中的凭据和 DSH 变量后应用的显式环境覆盖；`null` 移除变量 |
| `timeoutMs` | 无 | 可选的启动后轮次时限；省略时仅由父会话取消 |

对于 Claude，请在 `launchArgs` 中显式选择原生权限模式，并保留 `--permission-prompts none` 以便无人值守运行。Claude 实例如果不提供权限模式参数，会继承 OAR 默认的权限绕过。替换示例的参数数组也会替换其中显式设置的权限。

[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-experimental-subagent-oar)定义接受的字段和校验规则。如果子进程需要环境变量中的 API 凭据，必须通过 `env` 提供；原生账户文件仍可通过原生运行时设置访问。

固定版本的 OAR 默认注册表包含 `antigravity`、`claude`、`codex`、`grok`、`kimi`、`opencode` 和 `pi`。提供方配置接受每个已注册的运行时 id。一次性委派的原生 e2e 测试覆盖 Codex 和 Claude。下文的持久 Antigravity 集成使用另一入口。

### 运行原生 Antigravity Team 智能体

在原生 preset 中挂载 `/execution`，设置 `runtime: antigravity`、指向已登录的原版 `agy` CLI 的绝对路径 `executable`、独立的 `instance`、`model: gemini-4-neon`、`effort: high` 或 `xhigh`，以及 `permissionMode: dangerously-skip-permissions`。OAR 启动 `agy acp --dangerously-skip-permissions --process-per-session`。此模式在运行原生工具前不会询问；仅适用于可信的单用户主机和工作区。Team 角色限制的是 DSH Team 操作，而不是 Antigravity 的 shell 或文件系统访问。

在空白 Web 会话中选择根 preset 即可运行 Lead。对于 teammate，将 fresh Team 后端指向成员 preset，并在其进程内提供方上设置 `requiresAgentStepExecutor: true`；不要传入 DSH 模型选项。原生 CLI 管理认证、工具和会话历史。Team MCP 中继采用仅在当前激活期间有效的 Unix 套接字，因此 HTTP bearer 不会传入 Antigravity 或保存在其会话中。此中继不能隔离同一操作系统账号下运行的进程。

### 选择原生 Claude 账号

对于 Claude，`/execution` 插件要求显式提供 `configDir`：使用 `null` 删除继承的 `CLAUDE_CONFIG_DIR` 并选择 Claude 默认账号，或使用绝对路径选择已认证的备用目录。默认全局配置为 `~/.claude.json`；显式选择 `~/.claude` 则会选择 `~/.claude/.claude.json`，两者并不等价。安装检查、认证检查、启动和恢复使用同一选择。缺失值、空字符串和相对路径会被拒绝；环境中的 API 凭据默认仍被禁用。

通过不同的原生 preset 和后端别名分别提供主账号与备用账号，每个 preset 挂载 `/execution` 并使用不同的 `instance`：主账号使用 `configDir: null`，备用账号例如使用 `configDir: /home/tester/.claude-alt`。两者都通过同一 `nativeExecutionContext` 集成获得 Team Lead 与 teammate 工具。host 组合负责这些别名和认证；执行器既不复制凭据，也不替换账号。

绑定保留确切的目录选择，包括 `null`。在探测 CLI 之前，恢复会拒绝默认目录与显式目录之间、不同显式目录之间或不同实例别名之间的切换。已有字符串绑定保留显式目录的含义，绝不会被转换为默认账号绑定。目录选择不标识实际登录的账号：在同一位置替换认证由 host 负责。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部细节 — 点击展开</summary>

本包还在 `@deepseek-ai/dsh-experimental-subagent-oar/execution` 导出 preset 作用域内的原生步骤执行器。在同一个 `cordis:group` 隔离 realm 内，把它与原生提供方 `subagent-spawn-in-process` 行 `{ providerName: 'spawn-native', inheritsParentAgentRoute: false, requiresAgentStepExecutor: true }` 以及注册 `nativeExecutionContext` 的业务插件一起组合进 Agent preset。执行器每次 activation 打开或恢复一个 OAR Antigravity 或 Claude CLI 会话，把原生实例绑定、每个输入的调拨状态以及原生系统指令文本记录为必需 Session 事件，并为每个原生轮次追加一条纯文本 assistant 结算；DSH 循环仍负责轮次/步骤边界、surface 用户消息、状态、取消与拆除。执行器对 Agent 角色是中立的：它为任何在 preset 中挂载它的 Agent 提供同一套按确切 Agent 的步骤服务；该 Agent 是 Team Lead 还是 teammate、获得哪些 Team 工具，由业务 `nativeExecutionContext` 投影决定，而非本包。对于 Claude，`/execution` 的 Config 要求显式 `instance`、`executable`、`configDir`、`permissionMode` 与 `userConfiguration`（`include` 或 `exclude`，无默认值），以及可选的 `model`、`effort`、`allowAmbientCredentials`（默认 false）、`timeoutMs`、`evidenceProvider` 与 `nativeToolAllowlist`。`permissionMode` 只接受本运行时能够无人值守驱动的已安装 CLI 模式：`dontAsk`、`acceptEdits`、`plan`；`plan` 不执行任何工具，已退役的 `default` 选择会被拒绝而不是继续宣传。`nativeToolAllowlist` 是可选的 host-only 窄内置规则列表（例如 `Read` 或 `Bash(pnpm test:*)`），默认为空，拒绝通配符、裸 `Bash` 与 MCP 模式（所提供的 Team 工具会自动预批准），其规范化形式会绑定到恢复身份。执行器要求 `sessionProjections` 服务，并注册 host-only 的 `nativeOarExecution` 投影单元，折叠原生绑定、输入派发标记与子 Session 自己的 surface 用户消息；生产读取使用投影句柄而非同步事件历史扫描。缺少 `sessionProjections` 的组合会在启动时以 `projection-unavailable` 失败；插件激活会在提供执行器之前等待注册完成；持久化的原生记录损坏则在恢复时以 `invalid-native-state` 失败。原生绑定记录这些身份字段；后续恢复在打开 CLI 之前拒绝已更改的实例、权限模式、用户配置选择或内置允许列表。preset 注册表会把同一个执行器服务共享给选择该 preset 的每个 Agent；服务为每个确切 Agent 保留一个 activation、steer 状态与所提供的 MCP 端点，随 Agent 作用域释放该执行器，并在 preset 卸载时释放其余执行器。`userConfiguration: include` 可能加载实时 Claude 设置、hooks、插件和额外 MCP server，且原生权限模式只是审批策略而非 OS 沙箱；`exclude` 避免加载这些实时用户配置。省略 `model` 或 `effort` 时使用所选 `userConfiguration` 策略下的 CLI 默认值；它不会覆盖该策略，因此 `exclude` 不会保留实时设置中用户选择的值。冷恢复依赖原生 transcript 持久化，因此它保持开启，原生会话会写入显式配置目录；当 `configDir` 为 null 时则写入 Claude 默认位置。原生 Claude 的审批仅针对本执行器所提供的工具显式开放：`permissionMode: dontAsk` 配合 OAR 强制注入的 `--permission-prompts none` 会拒绝任何本应提示的工具，因此执行器推导确切的 `mcp__dsh-team__<name>` 列表并作为单个 `--allowedTools` 参数传入。它绝不使用通配符、笼统的内置工具许可或绕过标志；更广泛的内置 Bash/Edit 使用需要该审批面之外的独立窄配置。取消操作会在步骤报告停止之前，等待最多 2 秒的有界宽限期，让晚到的获取资源（所提供的 MCP 端点或原生会话）完成撤销；若资源在宽限期之后才结束，即使 host 可能已报告停止，仍会以尽力而为的方式撤销（永不结束的获取结果相同）。当 OAR 自己的 `dispose()` 仍在等待进程退出时，有界拆除等待并不证明原生进程已消失。下面的示例挂载同一提供方的两个一次性实例和[外部委派工具](../tool-subagent-oar/README.zh.md)。[`src/index.ts`](src/index.ts)注册提供方；工具包负责运行时选择和任务展示。提供方使用 OAR 的运行时注册表和会话 API 完成启动、单次提示、答复收集、取消及释放。OAR 负责原生进程；这些会话不使用 DSH 子进程提供方。

依赖补丁对原生安装探测应用环境覆盖，并允许 Claude 显式使用 `--permission-mode`，并在存在该参数时关闭 OAR 强制的权限绕过。示例传入 `--permission-mode dontAsk --permission-prompts none`。Codex 接收 `-c sandbox_mode="workspace-write"`。OAR 将 Codex 审批策略设为 `never`。两条路径均不将原生审批请求转发到 DSH 交互界面。Codex 启动失败时会停止 app-server 并等待其退出，包括响应中缺少线程 id 的情况。

只有根智能体文本参与答复。当 OAR 提供消息 id 时，选择最后一条非空消息；否则拼接根文本。原生推理、工具事件和转录历史不会进入父 Session。原生历史遵循所选运行时自身的持久化行为。提供方错误保留原生原因供本地调试；默认日志仅输出安全的阶段和类别摘要，因为原生原因可能包含凭据。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [实验性包](../README.zh.md) — 实验性状态与可选交付。
- [子智能体服务](../../subagent/subagent/README.zh.md) — 提供方生命周期和最终结果。
- [OAR 子智能体工具](../tool-subagent-oar/README.zh.md) — 运行时选择和父智能体可见行为。
- [子智能体子系统](../../../docs/subsystems/subagent.zh.md) — 父智能体调度和完成通知。
- [架构](../../../docs/architecture.zh.md) — Profile 层组合。

-----

<a id="model-experience"></a>
## 模型体验

### 子请求

#### 模型看到什么

所选原生运行时接收 `prompt` 中的文本，`cwd` 设为解析后的子任务目录。其自身的模型、工具、配置和历史决定子请求；实例配置提供模型、推理强度、参数和环境覆盖。

#### Token 影响

原生运行时承担独立上下文和轮次的 token。子智能体推理和工具流量不会添加到父上下文。

#### KV Cache 影响

子请求独立于父请求的缓存前缀。原生运行时行为决定子请求的缓存复用。

### 父智能体结果（间接）

#### 模型看到什么

通过[OAR 子智能体工具](../tool-subagent-oar/README.zh.md#model-experience)，父智能体收到此提供方选中的根答复或失败通知。消费者负责工具 schema 和确认消息。

#### Token 影响

最终通知将选中的答复或失败详情加入父上下文。

#### KV Cache 影响

提供方结果通过共享子智能体服务追加。[消费者](../tool-subagent-oar/README.zh.md#model-experience)负责会影响父请求缓存前缀的工具 schema 变更。

## 已知限制与待完善事项

<a id="known-limitations-and-deferred-work"></a>

- **实验性运行时覆盖：** 一次性提供方的原生 e2e 测试覆盖 Codex 和 Claude Code；独立的 preset 步骤执行器提供可按需运行的 Antigravity Team 测试。
- **原生配置：** 此提供方不安装、认证或升级原生智能体。缺少可执行文件和原生配置错误会在委派启动时呈现。
- **无人值守权限：** 原生权限模式生效，但没有 DSH 审批界面。Claude 需要支持 `--permission-prompts none` 的 CLI 版本；此提供方不提供工具限制功能。OAR 会记录意外的 Codex 审批或用户输入请求，但不会回答。如果运行时等待输入，请取消任务或配置 `timeoutMs`。
- **启动取消：** OAR 不提供会话打开期间的即时取消。取消操作会等待打开完成并释放迟到的会话；显式配置的 `timeoutMs` 仅在成功打开后开始计时。
- **进程与历史所有权：** OAR 处理原生进程，原生运行时可能保留转录记录。DSH 不对这些进程应用其子进程沙箱或受管理的后代进程清理。
- **单次文本：** 不提供继续、恢复、结构化输出、进度流或副作用回滚。取消前的原生更改会保留。
- **原生执行器流式输出：**`/execution` 子路径记录持久轮次结算，而不是实时 token 流；原生 CLI 的 `stream-json` 事件不会重建为 DSH `assistant/message` chunk。
- **原生执行器恢复：** 原生目标缺失或不可用、或宿主重启后调拨结果不明时，会显式失败，绝不用新的原生会话替代。原生子级绝不继承 DSH 模型路由；后端别名配置不得提供 `agentOptions`。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

无。

</details>
