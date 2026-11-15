/** Scoped model-facing tools for the opt-in Agent Teams runtime. */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-subagent'
import { TeamError, TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team'
import type { TeamMemberView } from '@deepseek-ai/dsh-experimental-agent-team'
import type { TeamNativeTool } from '@deepseek-ai/dsh-experimental-agent-team/native-tools'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { InferValue, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  assertBackendAvailable,
  backendGuidance,
  TeamBackendConfig,
  resolveConfig,
  resolveSpawnContext,
  type ResolvedConfig,
  type ResolvedTeamBackend,
  type TeamBackend,
} from './backends.ts'

/** Cordis plugin name. */
export const name = 'tool-agent-team'
/** Services required by the Team tool plugin. */
export const inject = ['agents', 'agentTeams', 'tools', 'systemPrompt', 'subagents']

/** Tool routing configuration. */
export interface Config {
  /** Register `interrupt_agent` and its policy guidance. Defaults to true; false leaves the domain API available. */
  readonly interrupt?: boolean
  /** Continuable-subagent provider used for fresh teammates. */
  readonly freshProvider?: string
  /** Continuable-subagent provider used for completed-prefix fork teammates. */
  readonly forkProvider?: string
  /**
   * Host-configured teammate backends keyed by model-facing alias. An alias
   * names a registered provider plus optional child composition; the model
   * selects only the alias and never an executable, account, or path.
   */
  readonly backends?: Readonly<Record<string, TeamBackend>>
}

/** Loader schema for the opt-in Team tool plugin. */
export const Config: z<Config> = z.object({
  interrupt: z.boolean().default(true),
  freshProvider: z.string().default('spawn'),
  forkProvider: z.string().default('fork'),
  backends: z.dict(TeamBackendConfig).default({}),
})

/** Model-facing collaboration guidance shared by Lead and teammates. */
function teamPolicy(interrupt: boolean): string {
  return `Agent Teams is available in this session

The Team Lead and all teammates share the same working directory and filesystem. Edits are immediately visible to every member. Split write work into disjoint scopes, record expected write scopes on shared tasks, and use task dependencies when work must be ordered. Write-scope overlap is advisory, not a lock.

Prefer read/edit/write for file changes. If a file operation returns FS_STALE_VERSION, read the current file, rebase your intended change onto the new content, and retry. Bash, formatters, code generators, and scripts are not fully protected by the filesystem version guard; coordinate them explicitly and have the Lead review the final diff and run tests.

Use the target returned by spawn_teammate or list_agents for send_message${interrupt ? ' and interrupt_agent' : ''}, or as owner when assigning or filtering shared tasks. send_message steers a running target at its nearest step boundary and starts or resumes an inactive target. inactive means no turn is executing; it does not describe task completion, success, failure, or waiting for other agents. provisioning means member creation is in progress; failed means member creation failed. A peer message starts with its sender name. A successful send does not mean the recipient has processed it. Shared-task workflow is list, get, claim with the current revision, perform the work, then complete. Task readiness never starts an owner. Before wait_agent, use list_agents and make sure another required member is running or provisioning; use send_message first when the required member is inactive. wait_agent observes only changes after that call starts, never wakes a member, and returns noProgress immediately when no other member can produce a change. Re-list after wakeup or timeout. The Lead must wait for required teammates before giving the final answer.`
}

const ACTIVE_WAIT_STATUSES: ReadonlySet<TeamMemberView['status']> = new Set(['running', 'provisioning'])
const NO_ACTIVE_PEER_MESSAGE = 'No other Team member is running or provisioning. wait_agent cannot make progress or wake inactive teammates. Re-list with list_agents and team_task_list, then use send_message to wake each required inactive teammate before waiting again.'

/**
 * One model-facing roster row. The Lead pseudo-row omits the
 * teammate-only provisioning fields, so only identity, role, status, and
 * diagnostics are required.
 */
const MEMBER_VIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    target: { type: 'string', required: true },
    role: { type: 'string', required: true, enum: ['lead', 'teammate'] },
    status: { type: 'string', required: true, enum: ['running', 'inactive', 'provisioning', 'failed'] },
    description: { type: 'string' },
    provider: { type: 'string' },
    context: { type: 'string', enum: ['fresh', 'fork'] },
    model: { type: 'string' },
    diagnostics: { type: 'array', required: true, items: { type: 'string' } },
  },
} as const

/** Expose the member name as its model-facing target. */
function modelMember(member: TeamMemberView): InferValue<typeof MEMBER_VIEW_SCHEMA> {
  const { id: _id, name, ...details } = member
  return { target: name, ...details }
}

/** One shared task, matching the public `TeamTaskView`. */
const TASK_VIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    revision: { type: 'integer', required: true },
    subject: { type: 'string', required: true },
    description: { type: 'string', required: true },
    status: { type: 'string', required: true, enum: ['pending', 'in_progress', 'completed', 'deleted'] },
    ownerName: { type: 'string' },
    blockedBy: { type: 'array', required: true, items: { type: 'string' } },
    writeScopes: { type: 'array', required: true, items: { type: 'string' } },
    ready: { type: 'boolean', required: true },
    writeScopeWarnings: { type: 'array', required: true, items: { type: 'string' } },
  },
} as const

const SPAWN_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    member: { ...MEMBER_VIEW_SCHEMA, required: true },
  },
} as const

const MEMBER_LIST_VALUE_SCHEMA = { type: 'array', items: MEMBER_VIEW_SCHEMA } as const

const SEND_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sent: { type: 'boolean', required: true, const: true },
  },
} as const

/** `noProgress` is present only on the model-only shortcut that skips the wait. */
const WAIT_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    timedOut: { type: 'boolean', required: true },
    noProgress: {
      type: 'object',
      additionalProperties: false,
      properties: {
        reason: { type: 'string', required: true, const: 'no-active-peer' },
        message: { type: 'string', required: true },
      },
    },
  },
} as const

const INTERRUPT_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    previousStatus: { type: 'string', required: true, enum: ['running', 'inactive'] },
  },
} as const

const TASK_LIST_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    tasks: { type: 'array', required: true, items: TASK_VIEW_SCHEMA },
    nextCursor: { type: 'integer' },
  },
} as const

/**
 * Declare one canonical output schema with compact model-facing JSON. Every
 * Team result is a fixed record, so the declared schema is what makes the
 * compiler check `execute` against the value the model is promised.
 * @param schema - canonical value schema for one tool.
 * @returns the `output` declaration accepted by {@link defineTool}.
 */
function jsonOutput<const S extends ValueSchemaSpec>(schema: S): {
  schema: S
  render: (args: unknown, value: InferValue<S>) => [{ type: 'text'; text: string }]
} {
  return {
    schema,
    render: (_args: unknown, value: InferValue<S>) => [{ type: 'text', text: JSON.stringify(value) }],
  }
}

/** Recover the exact caller guaranteed by Agent-scoped tool discovery. */
function callingAgent(agent: Agent | undefined, toolName: string): Agent {
  /* v8 ignore next 2 -- Team tools are registered only in an exact Agent scope, so discovery supplies this carrier. */
  if (agent === undefined) throw new Error(`${toolName} requires a calling Agent`)
  return agent
}

/** Model-facing description of the Lead-only creation tool. */
const SPAWN_DESCRIPTION = 'Create one named, durable teammate. Only the Team Lead may call this tool.'

/** Parameters accepted by the default creation tool, which uses the configured providers. */
const SPAWN_PARAMETERS = {
  name: { type: 'string', required: true, description: 'Unique lower-kebab-case teammate name.' },
  description: { type: 'string', required: true, description: 'Short description of the delegated responsibility.' },
  prompt: { type: 'string', required: true, description: 'Complete initial task for the teammate.' },
  context: {
    type: 'string',
    enum: ['fresh', 'fork'],
    description: 'fresh starts without Lead history; fork inherits completed Lead turns. Defaults to fresh.',
  },
} as const

/** Host tool parameters for spawn_teammate, including the backend selector when configured. */
function spawnParameters(config: ResolvedConfig) {
  return {
    ...SPAWN_PARAMETERS,
    ...config.backends.size === 0 ? {} : {
      backend: {
        type: 'string' as const,
        enum: [...config.backends.keys()],
        description: backendGuidance(config.backends),
      },
    },
  }
}

/** One typed creation request after model argument validation. */
interface SpawnArguments {
  readonly name: string
  readonly description: string
  readonly prompt: string
  readonly context?: 'fresh' | 'fork'
  readonly backend?: string
}

/** Resolve one configured backend alias or fail loud with the configured choices. */
function requireBackend(config: ResolvedConfig, alias: string): ResolvedTeamBackend {
  const backend = config.backends.get(alias)
  if (backend === undefined) {
    const available = [...config.backends.keys()].join(', ')
    throw new TeamError(
      `unknown teammate backend "${alias}"; configured backends are ${available}`,
      'TEAM_BACKEND_UNKNOWN',
    )
  }
  return backend
}

/** Run one creation request through the selected backend and default providers. */
async function runSpawn(
  ctx: Context,
  agent: Agent,
  config: ResolvedConfig,
  args: SpawnArguments,
  signal: AbortSignal,
): Promise<InferValue<typeof SPAWN_VALUE_SCHEMA>> {
  // Authorize before consulting host backend configuration: a non-Lead caller
  // must receive the authority denial, not a probe of configured aliases.
  if (ctx.agentTeams.membership(agent).role !== 'lead') {
    throw new TeamError('only the Team Lead can create teammates', 'TEAM_LEAD_REQUIRED')
  }
  const backend = args.backend === undefined ? undefined : requireBackend(config, args.backend)
  const context = resolveSpawnContext(args.context, backend)
  if (backend !== undefined) assertBackendAvailable(ctx.subagents, backend, context)
  const result = await ctx.agentTeams.spawnTeammate(agent, {
    name: args.name,
    description: args.description,
    prompt: [{ type: 'text', text: args.prompt }],
    context,
    provider: backend?.provider ?? (context === 'fork' ? config.forkProvider : config.freshProvider),
    ...backend?.agentPreset === undefined ? {} : { agentPreset: backend.agentPreset },
    ...backend?.agentOptions === undefined ? {} : { agentOptions: backend.agentOptions },
    signal,
  })
  return { member: modelMember(result.member) }
}

/** Parameters of the compare-and-set task mutation tool. */
const UPDATE_TASK_PARAMETERS = {
  task_id: { type: 'string', required: true, description: 'Shared task id.' },
  expected_revision: { type: 'integer', required: true, description: 'Current task revision used as the CAS precondition.' },
  action: {
    type: 'string',
    required: true,
    enum: ['claim', 'release', 'edit', 'set_dependencies', 'complete', 'reopen', 'reassign', 'delete'],
    description: 'Task transition to apply.',
  },
  subject: { type: 'string', description: 'Replacement title for edit.' },
  description: { type: 'string', description: 'Replacement details for edit.' },
  blocked_by: { type: 'array', items: { type: 'string' }, description: 'Complete blocker list for set_dependencies.' },
  write_scopes: { type: 'array', items: { type: 'string' }, description: 'Replacement advisory write scopes for edit.' },
  owner: { type: 'string', description: 'Member target from spawn_teammate or list_agents for Lead-only reassign; omit to unassign.' },
} as const

/** Register the complete Team tool set in one exact Agent scope. */
function install(agent: Agent, ctx: Context, config: ResolvedConfig): () => void {
  const scoped = agent.ctx
  const disposers: Array<() => unknown> = []
  const register = (disposer: () => unknown): void => { disposers.push(disposer) }
  try {
    register(scoped.systemPrompt.section({
      name: 'team:policy',
      order: scoped.systemPrompt.getSectionOrder('TEAM_POLICY'),
      text: teamPolicy(config.interrupt),
    }))
    register(scoped.systemPrompt.context({
      name: 'team:identity',
      order: scoped.systemPrompt.getContextOrder('TEAM_IDENTITY'),
      required: true,
      text: () => {
        const { role, name } = ctx.agentTeams.membership(agent)
        return `${role === 'lead'
          ? 'You are the Team Lead named "lead".'
          : `You are teammate "${name}".\nYour Team Lead is named "lead".\nTo message your Team Lead, use send_message({ target: "lead", message: "..." }).`}
Use list_agents({}) to find your teammates and their names.
To message another teammate, use send_message({ target: "<teammate name>", message: "..." }).`
      },
    }))

    register(scoped.tools.register(defineTool({
      name: 'spawn_teammate',
      description: SPAWN_DESCRIPTION,
      parameters: spawnParameters(config),
      output: jsonOutput(SPAWN_VALUE_SCHEMA),
      async execute(args, exec) {
        return await runSpawn(
          ctx,
          callingAgent(exec.agent, 'spawn_teammate'),
          config,
          args,
          exec.signal,
        )
      },
    })))

    register(scoped.tools.register(defineTool({
      name: 'send_message',
      description: 'Send one message to another Team member. A running target receives it at the nearest step boundary; an inactive target starts or resumes a turn.',
      parameters: {
        target: { type: 'string', required: true, description: 'Member target returned by spawn_teammate or list_agents, including lead.' },
        message: { type: 'string', required: true, description: 'Self-contained message for the target.' },
      },
      output: jsonOutput(SEND_VALUE_SCHEMA),
      async execute(args, exec) {
        await ctx.agentTeams.sendMessage(callingAgent(exec.agent, 'send_message'), {
          target: args.target,
          content: [{ type: 'text', text: args.message }],
          signal: exec.signal,
        })
        return { sent: true }
      },
    })))

    register(scoped.tools.register(defineTool({
      name: 'list_agents',
      description: 'List the Lead and every durable teammate with an addressable target and current availability. inactive means no turn is executing, not a task result. provisioning and failed describe member creation.',
      parameters: {},
      output: jsonOutput(MEMBER_LIST_VALUE_SCHEMA),
      execute(_args, exec) {
        return Promise.resolve(ctx.agentTeams.listMembers(callingAgent(exec.agent, 'list_agents')).map(modelMember))
      },
    })))

    register(scoped.tools.register(defineTool({
      name: 'wait_agent',
      description: 'Wait for the next teammate status, message, or shared-task change after this call starts. This never wakes inactive members and returns noProgress immediately when no other member is running or provisioning. Re-list after wakeup or timeout instead of polling.',
      parameters: {
        timeout_ms: {
          type: 'integer',
          description: 'Wait duration in milliseconds, from 10000 through 3600000. Defaults to 30000.',
        },
      },
      output: jsonOutput(WAIT_VALUE_SCHEMA),
      async execute(args, exec) {
        const caller = callingAgent(exec.agent, 'wait_agent')
        const timeoutMs = args.timeout_ms ?? 30_000
        // Preserve TeamService's authoritative timeout validation before the
        // model-only no-progress shortcut.
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 10_000 || timeoutMs > 3_600_000) {
          return await ctx.agentTeams.waitForChange(caller, timeoutMs, exec.signal)
        }
        // The active-peer read and waiter registration must remain one synchronous
        // span; awaiting between them can lose the only peer-status edge.
        const hasActivePeer = ctx.agentTeams.listMembers(caller).some(member =>
          member.id !== caller.id && ACTIVE_WAIT_STATUSES.has(member.status))
        if (!hasActivePeer) {
          return {
            timedOut: false,
            noProgress: {
              reason: 'no-active-peer' as const,
              message: NO_ACTIVE_PEER_MESSAGE,
            },
          }
        }
        return await ctx.agentTeams.waitForChange(caller, timeoutMs, exec.signal)
      },
    })))

    if (config.interrupt) {
      register(scoped.tools.register(defineTool({
        name: 'interrupt_agent',
        description: 'Interrupt one teammate\'s current turn while preserving its pending inbox. Team Lead only.',
        parameters: {
          target: { type: 'string', required: true, description: 'Teammate target returned by spawn_teammate or list_agents.' },
        },
        output: jsonOutput(INTERRUPT_VALUE_SCHEMA),
        execute(args, exec) {
          return Promise.resolve(ctx.agentTeams.interrupt(callingAgent(exec.agent, 'interrupt_agent'), args.target))
        },
      })))
    }

    register(scoped.tools.register(defineTool({
      name: 'team_task_create',
      description: 'Create one unowned pending task on the shared Team task board.',
      parameters: {
        subject: { type: 'string', required: true, description: 'Concise task title.' },
        description: { type: 'string', required: true, description: 'Complete task details and acceptance criteria.' },
        blocked_by: { type: 'array', items: { type: 'string' }, description: 'Task ids that must complete first.' },
        write_scopes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Advisory workspace-relative file or directory prefixes this task expects to modify.',
        },
      },
      output: jsonOutput(TASK_VIEW_SCHEMA),
      async execute(args, exec) {
        return await ctx.agentTeams.createTask(callingAgent(exec.agent, 'team_task_create'), {
          subject: args.subject,
          description: args.description,
          ...args.blocked_by === undefined ? {} : { blockedBy: args.blocked_by.map(TeamTaskId) },
          ...args.write_scopes === undefined ? {} : { writeScopes: args.write_scopes },
        })
      },
    })))

    register(scoped.tools.register(defineTool({
      name: 'team_task_list',
      description: 'List shared tasks, including readiness, owner, revision, blockers, and write-scope warnings.',
      parameters: {
        status: {
          type: 'string',
          enum: ['pending', 'in_progress', 'completed'],
          description: 'Optional exact status filter.',
        },
        owner: { type: 'string', description: 'Optional member target from spawn_teammate or list_agents, matching ownerName; use unowned for tasks without an owner.' },
        ready: { type: 'boolean', description: 'Optional readiness filter.' },
        cursor: { type: 'integer', description: 'Zero-based result offset. Defaults to 0.' },
        limit: { type: 'integer', description: 'Number of rows, 1 through 100. Defaults to 50.' },
      },
      output: jsonOutput(TASK_LIST_VALUE_SCHEMA),
      execute(args, exec) {
        const status = args.status
        const filtered = ctx.agentTeams.listTasks(callingAgent(exec.agent, 'team_task_list')).filter(task =>
          (status === undefined || task.status === status)
          && (args.owner === undefined || (args.owner === 'unowned' ? task.ownerName === undefined : task.ownerName === args.owner))
          && (args.ready === undefined || task.ready === args.ready))
        const cursor = args.cursor ?? 0
        const limit = args.limit ?? 50
        if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error('cursor must be a non-negative safe integer')
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('limit must be an integer from 1 through 100')
        return Promise.resolve({
          tasks: filtered.slice(cursor, cursor + limit),
          ...(cursor + limit < filtered.length ? { nextCursor: cursor + limit } : {}),
        })
      },
    })))

    register(scoped.tools.register(defineTool({
      name: 'team_task_get',
      description: 'Read the complete latest value of one shared task before changing or executing it.',
      parameters: {
        task_id: { type: 'string', required: true, description: 'Shared task id.' },
      },
      output: jsonOutput(TASK_VIEW_SCHEMA),
      async execute(args, exec) {
        return Promise.resolve(ctx.agentTeams.getTask(
          callingAgent(exec.agent, 'team_task_get'),
          TeamTaskId(args.task_id),
        ))
      },
    })))

    register(scoped.tools.register(defineTool({
      name: 'team_task_update',
      description: 'Compare-and-set a shared task action using the latest revision from team_task_get or team_task_list.',
      parameters: UPDATE_TASK_PARAMETERS,
      output: jsonOutput(TASK_VIEW_SCHEMA),
      async execute(args, exec) {
        return await ctx.agentTeams.updateTask(callingAgent(exec.agent, 'team_task_update'), {
          taskId: TeamTaskId(args.task_id),
          expectedRevision: args.expected_revision,
          action: args.action,
          ...args.subject === undefined ? {} : { subject: args.subject },
          ...args.description === undefined ? {} : { description: args.description },
          ...args.blocked_by === undefined ? {} : { blockedBy: args.blocked_by.map(TeamTaskId) },
          ...args.write_scopes === undefined ? {} : { writeScopes: args.write_scopes },
          ...args.owner === undefined ? {} : { owner: args.owner },
        })
      },
    })))
  } catch (error: unknown) {
    for (const dispose of disposers.reverse()) void dispose()
    throw error
  }
  return () => {
    for (const dispose of disposers.reverse()) void dispose()
  }
}

/** One host tool parameter declaration, as accepted by `defineTool`. */
interface HostParameterSpec {
  readonly type: string
  readonly required?: boolean
  readonly description?: string
  readonly enum?: readonly string[]
  readonly items?: { readonly type: string }
}

/**
 * Convert one host tool parameter map into the object-rooted JSON Schema a
 * native runtime expects.
 * @param parameters - host tool parameters.
 * @returns object-rooted JSON Schema for the same input.
 */
function nativeInputSchema(
  parameters: Readonly<Record<string, HostParameterSpec>>,
): Readonly<Record<string, unknown>> {
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  for (const [name, spec] of Object.entries(parameters)) {
    properties[name] = {
      type: spec.type,
      ...spec.description === undefined ? {} : { description: spec.description },
      ...spec.enum === undefined ? {} : { enum: [...spec.enum] },
      ...spec.items === undefined ? {} : { items: { type: spec.items.type } },
    }
    if (spec.required === true) required.push(name)
  }
  return { type: 'object', additionalProperties: false, properties, required }
}

/** Read one required string field from native Lead tool input. */
function nativeString(input: Readonly<Record<string, unknown>>, toolName: string, key: string): string {
  const value = input[key]
  if (typeof value !== 'string' || value.length === 0) {
    throw new TeamError(`${toolName}: "${key}" must be a non-empty string`, 'TEAM_INVALID_ARGUMENT')
  }
  return value
}

/** Read one optional native Lead tool field without trusting its runtime type. */
function nativeOptional(input: Readonly<Record<string, unknown>>, key: string): unknown {
  return input[key]
}

/** Validate one native spawn input object. */
function nativeSpawnArguments(
  input: Readonly<Record<string, unknown>>,
): SpawnArguments {
  const name = nativeString(input, 'spawn_teammate', 'name')
  const description = nativeString(input, 'spawn_teammate', 'description')
  const prompt = nativeString(input, 'spawn_teammate', 'prompt')
  const context = nativeOptional(input, 'context')
  if (context !== undefined && context !== 'fresh' && context !== 'fork') {
    throw new TeamError('spawn_teammate: "context" must be fresh or fork', 'TEAM_INVALID_ARGUMENT')
  }
  const backend = nativeOptional(input, 'backend')
  if (backend !== undefined && typeof backend !== 'string') {
    throw new TeamError('spawn_teammate: "backend" must be a configured alias string', 'TEAM_INVALID_ARGUMENT')
  }
  return { name, description, prompt, ...context === undefined ? {} : { context }, ...backend === undefined ? {} : { backend } }
}

/**
 * Project the host-owned Lead-only tools for one exact live Lead Agent.
 *
 * The creation tool forwards to the same backend-alias dispatcher the host tool
 * uses, so a native Lead selects only a configured alias and never a provider
 * executable, account, or path. Both tools preserve TeamService authorization.
 * @param ctx - context carrying the Team service.
 * @param config - resolved host backend configuration.
 * @param agent - exact live Agent whose Team role is checked here.
 * @returns the Lead-only tools, or empty for a teammate/non-Team Agent.
 */
function nativeLeadTools(
  ctx: Context,
  config: ResolvedConfig,
  agent: Agent,
  active: () => boolean,
): readonly TeamNativeTool[] {
  if (ctx.agentTeams.tryMembership(agent)?.role !== 'lead') return []
  /** Refuse retained descriptors once this contribution generation is unloaded or replaced. */
  const assertActive = (): void => {
    if (!active()) {
      throw new TeamError('native Team Lead tools are no longer active', 'TEAM_DISPOSED')
    }
  }
  const tools: TeamNativeTool[] = [
    {
      name: 'spawn_teammate',
      description: SPAWN_DESCRIPTION,
      inputSchema: nativeInputSchema(spawnParameters(config)),
      async handler(input, { signal }) {
        assertActive()
        signal.throwIfAborted()
        // native runtime input crosses an MCP JSON boundary the static type cannot guarantee.
        // oxlint-disable-next-line typescript/no-unnecessary-condition
        if (typeof input !== 'object' || input === null || Array.isArray(input)) {
          throw new TeamError('spawn_teammate: arguments must be a JSON object', 'TEAM_INVALID_ARGUMENT')
        }
        const result = await runSpawn(ctx, agent, config, nativeSpawnArguments(input), signal)
        return JSON.stringify(result)
      },
    },
  ]
  if (config.interrupt) {
    tools.push({
      name: 'interrupt_agent',
      description: "Interrupt one teammate's current turn while preserving its pending inbox. Team Lead only.",
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          target: { type: 'string', description: 'Teammate target returned by spawn_teammate or list_agents.' },
        },
        required: ['target'],
      },
      handler(input, { signal }) {
        return Promise.resolve().then(() => {
          assertActive()
          signal.throwIfAborted()
          // native runtime input crosses an MCP JSON boundary the static type cannot guarantee.
          // oxlint-disable-next-line typescript/no-unnecessary-condition
          if (typeof input !== 'object' || input === null || Array.isArray(input)) {
            throw new TeamError('interrupt_agent: arguments must be a JSON object', 'TEAM_INVALID_ARGUMENT')
          }
          return JSON.stringify(ctx.agentTeams.interrupt(agent, nativeString(input, 'interrupt_agent', 'target')))
        })
      },
    })
  }
  return tools
}

/** Install Team tools in every live or subsequently published Team member scope. */
export function apply(ctx: Context, config: Config = {}): void {
  const resolved = resolveConfig(config)
  const installed = new Map<Agent, () => void>()
  const maybeInstall = (agent: Agent): void => {
    if (installed.has(agent) || ctx.agentTeams.tryMembership(agent) === undefined) return
    installed.set(agent, install(agent, ctx, resolved))
  }
  for (const agent of ctx.agents.list()) maybeInstall(agent)
  // A native Lead runs the same Team service as a host Lead; provide the
  // Lead-only creation/interruption tools to the shared native projection. The
  // contribution lives in this plugin because it owns backend alias dispatch.
  // Retained descriptors compare their own generation with the currently
  // provided function, so unloading or HMR-replacing this plugin revokes them
  // instead of letting stale aliases or handlers outlive the provider.
  const generation = {
    forAgent: (agent: Agent): readonly TeamNativeTool[] =>
      nativeLeadTools(ctx, resolved, agent, () => ctx.get('teamNativeLeadTools') === generation),
  }
  ctx.provide('teamNativeLeadTools', generation)
  ctx.on('agent/created', ({ agent }) => { maybeInstall(agent) })
  ctx.on('agent/disposed', ({ agent }) => {
    installed.get(agent)?.()
    installed.delete(agent)
  })
  ctx.effect(() => () => {
    for (const dispose of installed.values()) dispose()
    installed.clear()
  }, 'tool-team.scopedTools()')
}
