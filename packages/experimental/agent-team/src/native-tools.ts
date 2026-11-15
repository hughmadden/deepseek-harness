/**
 * Team-domain tool projection for native agent runtimes served over MCP.
 *
 * A native executor (an unmodified external agent CLI) cannot call DSH tools
 * directly, so it receives the same Team operations as host-served MCP tools.
 * The projection binds one exact live Agent: every handler authorizes through
 * `ctx.agentTeams.*(agent, …)`, and tool input never names a sender, owner, or
 * teammate identity. A native Lead receives the common peer tools plus the
 * host-owned Lead creation/interruption tools contributed by the plugin that
 * owns the backend aliases; a native teammate receives only the common peer
 * tools; a non-Team or stale Agent receives none.
 *
 * Transport and lifetime belong to the native executor. It must build one
 * projection per activation from the current exact Agent, serve it only to that
 * Agent's runtime session, and drop it when that session or Agent is disposed;
 * a retained handler keeps failing closed through the Team service's live-Agent
 * checks.
 *
 * @module @deepseek-ai/dsh-experimental-agent-team/native-tools
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { TeamError } from './error.ts'
import type { TeamMembership } from './roster.ts'
import { TeamTaskId } from './types.ts'
import type { TeamMemberView, TeamTaskAction } from './types.ts'

/** One model-facing Team tool served to a native runtime for one exact live teammate. */
export interface TeamNativeTool {
  /** Tool name the native runtime shows the model; stable Team vocabulary. */
  readonly name: string
  /** Model-facing description, identical in meaning to the host Team tool. */
  readonly description: string
  /** Object-rooted JSON Schema of the input, passed to the native runtime unchanged. */
  readonly inputSchema: Readonly<Record<string, unknown>>
  /**
   * Run one call as the bound exact live teammate.
   * @param input - runtime-provided JSON object; identity fields are not read.
   * @param context - runtime cancellation for this call; an already-aborted signal throws before any domain work.
   * @returns compact JSON text of the canonical Team value, or throws for a failed call.
   */
  handler(
    input: Readonly<Record<string, unknown>>,
    context: { readonly signal: AbortSignal },
  ): Promise<string>
}

/**
 * Host-owned Lead-only native Team tools contributed by the plugin that owns
 * backend-alias dispatch.
 *
 * The capability is potentially unmounted: consumers read it with
 * `ctx.get('teamNativeLeadTools')` and treat absence as "no Lead-only native
 * tools". The provider owns the plain object and fences retained handlers to its
 * exact generation identity, so unloading or replacing the provider revokes
 * descriptors from an earlier generation.
 */
export interface TeamNativeLeadTools {
  /**
   * Project the Lead-only tools for one exact live Agent.
   * @param agent - exact live Agent whose Team role selects the tool subset.
   * @returns the Lead-only tools, or empty when the Agent is not a live Lead.
   */
  forAgent(agent: Agent): readonly TeamNativeTool[]
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host-owned native Lead tool contribution; potentially unmounted. */
    teamNativeLeadTools: TeamNativeLeadTools
  }
}

/** Common peer tool names served to every Team role in service order. */
export const TEAM_NATIVE_COMMON_TOOL_NAMES = [
  'send_message',
  'list_agents',
  'wait_agent',
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
] as const

/**
 * Common peer tool names served to a teammate.
 *
 * Kept as the historical member-facing name; a teammate receives exactly these
 * and never the Lead-only creation/interruption tools.
 */
export const TEAM_NATIVE_MEMBER_TOOL_NAMES = TEAM_NATIVE_COMMON_TOOL_NAMES

const DEFAULT_WAIT_MS = 30_000
const MIN_WAIT_MS = 10_000
const MAX_WAIT_MS = 3_600_000
const ACTIVE_WAIT_STATUSES: ReadonlySet<TeamMemberView['status']> = new Set(['running', 'provisioning'])
const NO_ACTIVE_PEER_MESSAGE = 'No other Team member is running or provisioning. wait_agent cannot make progress or wake inactive teammates. Re-list with list_agents and team_task_list, then use send_message to wake each required inactive teammate before waiting again.'
const TASK_ACTIONS: readonly TeamTaskAction[] = [
  'claim',
  'release',
  'edit',
  'set_dependencies',
  'complete',
  'reopen',
  'reassign',
  'delete',
]

/** One roster row as the model sees it: the durable name becomes the addressable target. */
interface TeamNativeMemberView {
  readonly target: string
  readonly role: 'lead' | 'teammate'
  readonly status: TeamMemberView['status']
  readonly description?: string
  readonly provider?: string
  readonly context?: 'fresh' | 'fork'
  readonly model?: string
  readonly diagnostics: string[]
}

/**
 * Project the member name as the model-facing target and drop durable ids.
 * @param member - runtime-enriched roster row.
 * @returns the row the model may address.
 */
function modelMember(member: TeamMemberView): TeamNativeMemberView {
  const { id: _id, name, ...details } = member
  return { target: name, ...details }
}

/**
 * Read one tool input as a plain object without trusting later field access.
 * @param input - runtime-provided input value.
 * @param toolName - tool name used in diagnostics.
 * @returns the input record.
 */
function inputRecord(input: Readonly<Record<string, unknown>>, toolName: string): Readonly<Record<string, unknown>> {
  // native runtime input crosses an MCP JSON boundary the static type cannot guarantee.
  // oxlint-disable-next-line typescript/no-unnecessary-condition
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new TeamError(`${toolName}: arguments must be a JSON object`, 'TEAM_INVALID_ARGUMENT')
  }
  return input
}

/**
 * Validate one required string argument.
 * @param input - validated input record.
 * @param toolName - tool name used in diagnostics.
 * @param key - argument name.
 * @returns the string value.
 */
function requiredString(
  input: Readonly<Record<string, unknown>>,
  toolName: string,
  key: string,
): string {
  const value = input[key]
  if (typeof value !== 'string') {
    throw new TeamError(`${toolName}: "${key}" must be a string`, 'TEAM_INVALID_ARGUMENT')
  }
  return value
}

/**
 * Validate one optional string argument.
 * @param input - validated input record.
 * @param toolName - tool name used in diagnostics.
 * @param key - argument name.
 * @returns the string value, or undefined when absent.
 */
function optionalString(
  input: Readonly<Record<string, unknown>>,
  toolName: string,
  key: string,
): string | undefined {
  const value = input[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    throw new TeamError(`${toolName}: "${key}" must be a string`, 'TEAM_INVALID_ARGUMENT')
  }
  return value
}

/**
 * Validate one required safe-integer argument.
 * @param input - validated input record.
 * @param toolName - tool name used in diagnostics.
 * @param key - argument name.
 * @returns the integer value.
 */
function requiredInteger(
  input: Readonly<Record<string, unknown>>,
  toolName: string,
  key: string,
): number {
  const value = input[key]
  if (!Number.isSafeInteger(value)) {
    throw new TeamError(`${toolName}: "${key}" must be a safe integer`, 'TEAM_INVALID_ARGUMENT')
  }
  return value as number
}

/**
 * Validate one optional safe-integer argument.
 * @param input - validated input record.
 * @param toolName - tool name used in diagnostics.
 * @param key - argument name.
 * @returns the integer value, or undefined when absent.
 */
function optionalInteger(
  input: Readonly<Record<string, unknown>>,
  toolName: string,
  key: string,
): number | undefined {
  const value = input[key]
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value)) {
    throw new TeamError(`${toolName}: "${key}" must be a safe integer`, 'TEAM_INVALID_ARGUMENT')
  }
  return value as number
}

/**
 * Validate one optional boolean argument.
 * @param input - validated input record.
 * @param toolName - tool name used in diagnostics.
 * @param key - argument name.
 * @returns the boolean value, or undefined when absent.
 */
function optionalBoolean(
  input: Readonly<Record<string, unknown>>,
  toolName: string,
  key: string,
): boolean | undefined {
  const value = input[key]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') {
    throw new TeamError(`${toolName}: "${key}" must be a boolean`, 'TEAM_INVALID_ARGUMENT')
  }
  return value
}

/**
 * Validate one optional string-array argument.
 * @param input - validated input record.
 * @param toolName - tool name used in diagnostics.
 * @param key - argument name.
 * @returns the detached string values, or undefined when absent.
 */
function optionalStringArray(
  input: Readonly<Record<string, unknown>>,
  toolName: string,
  key: string,
): string[] | undefined {
  const value = input[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.every(entry => typeof entry === 'string')) {
    throw new TeamError(`${toolName}: "${key}" must be an array of strings`, 'TEAM_INVALID_ARGUMENT')
  }
  return [...value]
}

/**
 * Validate one task mutation action.
 * @param input - validated input record.
 * @param toolName - tool name used in diagnostics.
 * @param key - argument name.
 * @returns the supported action.
 */
function requiredAction(
  input: Readonly<Record<string, unknown>>,
  toolName: string,
  key: string,
): TeamTaskAction {
  const value = input[key]
  if (typeof value !== 'string' || !TASK_ACTIONS.includes(value as TeamTaskAction)) {
    throw new TeamError(
      `${toolName}: "${key}" must be one of ${TASK_ACTIONS.join(', ')}`,
      'TEAM_INVALID_ARGUMENT',
    )
  }
  return value as TeamTaskAction
}

/**
 * Serialize one canonical value as the compact JSON text a native tool returns.
 * @param value - canonical Team value.
 * @returns compact JSON text.
 */
function jsonValue(value: unknown): string {
  return JSON.stringify(value)
}

/** Tool schemas, declared as object-rooted JSON Schema for the native runtime. */
const SEND_MESSAGE_INPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    target: { type: 'string', description: 'Member target returned by spawn_teammate or list_agents, including lead.' },
    message: { type: 'string', description: 'Self-contained message for the target.' },
  },
  required: ['target', 'message'],
} as const

const LIST_AGENTS_INPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {},
} as const

const WAIT_AGENT_INPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    timeout_ms: {
      type: 'integer',
      description: 'Wait duration in milliseconds, from 10000 through 3600000. Defaults to 30000.',
    },
  },
} as const

const TASK_VIEW_INPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    task_id: { type: 'string', description: 'Shared task id.' },
  },
  required: ['task_id'],
} as const

const TASK_CREATE_INPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    subject: { type: 'string', description: 'Concise task title.' },
    description: { type: 'string', description: 'Complete task details and acceptance criteria.' },
    blocked_by: { type: 'array', items: { type: 'string' }, description: 'Task ids that must complete first.' },
    write_scopes: {
      type: 'array',
      items: { type: 'string' },
      description: 'Advisory workspace-relative file or directory prefixes this task expects to modify.',
    },
  },
  required: ['subject', 'description'],
} as const

const TASK_LIST_INPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    status: {
      type: 'string',
      enum: ['pending', 'in_progress', 'completed'],
      description: 'Optional exact status filter.',
    },
    owner: {
      type: 'string',
      description: 'Optional member target from spawn_teammate or list_agents, matching ownerName; use unowned for tasks without an owner.',
    },
    ready: { type: 'boolean', description: 'Optional readiness filter.' },
    cursor: { type: 'integer', description: 'Zero-based result offset. Defaults to 0.' },
    limit: { type: 'integer', description: 'Number of rows, 1 through 100. Defaults to 50.' },
  },
} as const

/** Model-facing field text of the compare-and-set task mutation tool. */
const TASK_UPDATE_FIELDS = {
  taskId: 'Shared task id.',
  expectedRevision: 'Current task revision used as the CAS precondition.',
  action: 'Task transition to apply.',
  subject: 'Replacement title for edit.',
  description: 'Replacement details for edit.',
  blockedBy: 'Complete blocker list for set_dependencies.',
  writeScopes: 'Replacement advisory write scopes for edit.',
  owner: 'Member target from spawn_teammate or list_agents for Lead-only reassign; omit to unassign.',
} as const

const TASK_UPDATE_INPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    task_id: { type: 'string', description: TASK_UPDATE_FIELDS.taskId },
    expected_revision: { type: 'integer', description: TASK_UPDATE_FIELDS.expectedRevision },
    action: {
      type: 'string',
      enum: [...TASK_ACTIONS],
      description: TASK_UPDATE_FIELDS.action,
    },
    subject: { type: 'string', description: TASK_UPDATE_FIELDS.subject },
    description: { type: 'string', description: TASK_UPDATE_FIELDS.description },
    blocked_by: {
      type: 'array',
      items: { type: 'string' },
      description: TASK_UPDATE_FIELDS.blockedBy,
    },
    write_scopes: {
      type: 'array',
      items: { type: 'string' },
      description: TASK_UPDATE_FIELDS.writeScopes,
    },
    owner: { type: 'string', description: TASK_UPDATE_FIELDS.owner },
  },
  required: ['task_id', 'expected_revision', 'action'],
} as const

/** Create the seven member tools bound to one exact live teammate. */
function memberTools(ctx: Context, agent: Agent): TeamNativeTool[] {
  return [
    {
      name: 'send_message',
      description: 'Send one message to another Team member. A running target receives it at the nearest step boundary; an inactive target starts or resumes a turn.',
      inputSchema: SEND_MESSAGE_INPUT,
      async handler(input, { signal }) {
        signal.throwIfAborted()
        inputRecord(input, 'send_message')
        await ctx.agentTeams.sendMessage(agent, {
          target: requiredString(input, 'send_message', 'target'),
          content: [{ type: 'text', text: requiredString(input, 'send_message', 'message') }],
          signal,
        })
        return jsonValue({ sent: true })
      },
    },
    {
      name: 'list_agents',
      description: 'List the Lead and every durable teammate with an addressable target and current availability. inactive means no turn is executing, not a task result. provisioning and failed describe member creation.',
      inputSchema: LIST_AGENTS_INPUT,
      handler(input, { signal }) {
        return Promise.resolve().then(() => {
          signal.throwIfAborted()
          inputRecord(input, 'list_agents')
          return jsonValue(ctx.agentTeams.listMembers(agent).map(modelMember))
        })
      },
    },
    {
      name: 'wait_agent',
      description: 'Wait for the next teammate status, message, or shared-task change after this call starts. This never wakes inactive members and returns noProgress immediately when no other member is running or provisioning. Re-list after wakeup or timeout instead of polling.',
      inputSchema: WAIT_AGENT_INPUT,
      async handler(input, { signal }) {
        signal.throwIfAborted()
        inputRecord(input, 'wait_agent')
        const timeoutMs = optionalInteger(input, 'wait_agent', 'timeout_ms') ?? DEFAULT_WAIT_MS
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs < MIN_WAIT_MS || timeoutMs > MAX_WAIT_MS) {
          return jsonValue(await ctx.agentTeams.waitForChange(agent, timeoutMs, signal))
        }
        signal.throwIfAborted()
        const hasActivePeer = ctx.agentTeams.listMembers(agent).some(member =>
          member.id !== agent.id && ACTIVE_WAIT_STATUSES.has(member.status))
        if (!hasActivePeer) {
          return jsonValue({
            timedOut: false,
            noProgress: { reason: 'no-active-peer', message: NO_ACTIVE_PEER_MESSAGE },
          })
        }
        return jsonValue(await ctx.agentTeams.waitForChange(agent, timeoutMs, signal))
      },
    },
    {
      name: 'team_task_create',
      description: 'Create one unowned pending task on the shared Team task board.',
      inputSchema: TASK_CREATE_INPUT,
      async handler(input, { signal }) {
        signal.throwIfAborted()
        inputRecord(input, 'team_task_create')
        const blockedBy = optionalStringArray(input, 'team_task_create', 'blocked_by')
        const writeScopes = optionalStringArray(input, 'team_task_create', 'write_scopes')
        return jsonValue(await ctx.agentTeams.createTask(agent, {
          subject: requiredString(input, 'team_task_create', 'subject'),
          description: requiredString(input, 'team_task_create', 'description'),
          ...blockedBy === undefined ? {} : { blockedBy: blockedBy.map(TeamTaskId) },
          ...writeScopes === undefined ? {} : { writeScopes },
        }))
      },
    },
    {
      name: 'team_task_list',
      description: 'List shared tasks, including readiness, owner, revision, blockers, and write-scope warnings.',
      inputSchema: TASK_LIST_INPUT,
      handler(input, { signal }) {
        return Promise.resolve().then(() => {
          signal.throwIfAborted()
          inputRecord(input, 'team_task_list')
          const status = optionalString(input, 'team_task_list', 'status')
          if (status !== undefined && status !== 'pending' && status !== 'in_progress' && status !== 'completed') {
            throw new TeamError('team_task_list: "status" must be pending, in_progress, or completed', 'TEAM_INVALID_ARGUMENT')
          }
          const owner = optionalString(input, 'team_task_list', 'owner')
          const ready = optionalBoolean(input, 'team_task_list', 'ready')
          const filtered = ctx.agentTeams.listTasks(agent).filter(task =>
            (status === undefined || task.status === status)
            && (owner === undefined || (owner === 'unowned' ? task.ownerName === undefined : task.ownerName === owner))
            && (ready === undefined || task.ready === ready))
          const cursor = optionalInteger(input, 'team_task_list', 'cursor') ?? 0
          const limit = optionalInteger(input, 'team_task_list', 'limit') ?? 50
          if (!Number.isSafeInteger(cursor) || cursor < 0) {
            throw new TeamError('team_task_list: "cursor" must be a non-negative safe integer', 'TEAM_INVALID_ARGUMENT')
          }
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
            throw new TeamError('team_task_list: "limit" must be an integer from 1 through 100', 'TEAM_INVALID_ARGUMENT')
          }
          return jsonValue({
            tasks: filtered.slice(cursor, cursor + limit),
            ...cursor + limit < filtered.length ? { nextCursor: cursor + limit } : {},
          })
        })
      },
    },
    {
      name: 'team_task_get',
      description: 'Read the complete latest value of one shared task before changing or executing it.',
      inputSchema: TASK_VIEW_INPUT,
      handler(input, { signal }) {
        return Promise.resolve().then(() => {
          signal.throwIfAborted()
          inputRecord(input, 'team_task_get')
          return jsonValue(ctx.agentTeams.getTask(
            agent,
            TeamTaskId(requiredString(input, 'team_task_get', 'task_id')),
          ))
        })
      },
    },
    {
      name: 'team_task_update',
      description: 'Compare-and-set a shared task action using the latest revision from team_task_get or team_task_list.',
      inputSchema: TASK_UPDATE_INPUT,
      async handler(input, { signal }) {
        signal.throwIfAborted()
        inputRecord(input, 'team_task_update')
        const blockedBy = optionalStringArray(input, 'team_task_update', 'blocked_by')
        const writeScopes = optionalStringArray(input, 'team_task_update', 'write_scopes')
        const subject = optionalString(input, 'team_task_update', 'subject')
        const description = optionalString(input, 'team_task_update', 'description')
        const owner = optionalString(input, 'team_task_update', 'owner')
        return jsonValue(await ctx.agentTeams.updateTask(agent, {
          taskId: TeamTaskId(requiredString(input, 'team_task_update', 'task_id')),
          expectedRevision: requiredInteger(input, 'team_task_update', 'expected_revision'),
          action: requiredAction(input, 'team_task_update', 'action'),
          ...subject === undefined ? {} : { subject },
          ...description === undefined ? {} : { description },
          ...blockedBy === undefined ? {} : { blockedBy: blockedBy.map(TeamTaskId) },
          ...writeScopes === undefined ? {} : { writeScopes },
          ...owner === undefined ? {} : { owner },
        }))
      },
    },
  ]
}

/**
 * Resolve one exact Agent's live Team membership without throwing.
 * @param ctx - context carrying the Team service.
 * @param agent - candidate exact live Agent.
 * @returns membership, or undefined for non-Team and stale identities.
 */
function liveMembership(ctx: Context, agent: Agent): TeamMembership | undefined {
  return ctx.agentTeams.tryMembership(agent)
}

/**
 * Project the role-appropriate Team tools served to one exact live Agent over MCP.
 *
 * A teammate receives exactly the common peer tools. A Lead receives the same
 * common tools plus the host-plugin-contributed Lead tools (creation and
 * interruption), never raw provider/executable/account configuration. A
 * non-Team or stale Agent receives none, and member tools never include a
 * Lead-only tool.
 * @param ctx - context carrying the Team service.
 * @param agent - exact live Agent whose Team role selects the tool subset.
 * @returns the role-appropriate tools, empty when the Agent is not a live Team member.
 */
export function projectTeamNativeTools(ctx: Context, agent: Agent): readonly TeamNativeTool[] {
  const membership = liveMembership(ctx, agent)
  if (membership === undefined) return []
  const common = memberTools(ctx, agent)
  if (membership.role === 'teammate') return common
  const contribution = ctx.get('teamNativeLeadTools')
  return [...common, ...(contribution === undefined ? [] : contribution.forAgent(agent))]
}

/**
 * Model-facing tool-use guidance served as MCP `initialize.instructions`.
 *
 * The text states the shared-workspace rules the host tools also state, with
 * role-appropriate creation/interruption rules; it returns undefined for a
 * stale or non-Team Agent.
 * @param agent - exact live Team member whose guidance is described.
 * @returns the instructions, or undefined when the Agent is not a live Team member.
 */
export function teamNativeInstructions(agent: Agent): string | undefined {
  const membership = agent.ctx.get('agentTeams')?.tryMembership(agent)
  if (membership === undefined) return undefined
  const lead = membership.role === 'lead'
  return `Agent Teams is available in this session

The Team Lead and all teammates share the same working directory and filesystem. Edits are immediately visible to every member. Split write work into disjoint scopes, record expected write scopes on shared tasks, and use task dependencies when work must be ordered. Write-scope overlap is advisory, not a lock.

Read and edit files directly. If a file operation reports a stale version, read the current file, rebase the intended change onto it, and retry. Bash, formatters, code generators, and scripts are not fully protected by the filesystem version guard; coordinate them explicitly and let the Team Lead review the final diff and run the tests.

${lead
  ? 'You are the Team Lead named "lead". Only the Lead creates and interrupts teammates; the Lead-only tools are spawn_teammate and interrupt_agent. Members remain limited to the common peer tools.'
  : 'Your Team Lead is named "lead". Only the Lead creates and interrupts teammates. Use send_message to reach a peer by the target returned from list_agents.'} A running target receives a message at the nearest step boundary; an inactive target starts or resumes a turn. A successful send does not mean the recipient has processed it. Use the shared task board: team_task_create, team_task_list, team_task_get, then team_task_update with the current revision. Task readiness never starts an owner. Before wait_agent, use list_agents and make sure another required member is running or provisioning; use send_message first when the required member is inactive. wait_agent observes only changes after that call starts and never wakes a member.`
}

/**
 * Extra native system-prompt text carrying the exact Agent's Team identity.
 *
 * The identity and role come from the bound Agent, never from tool input; the
 * native executor recomputes and re-sends this on each activation and resume. A
 * stale or non-Team Agent receives undefined.
 * @param ctx - context carrying the Team service.
 * @param agent - exact live Agent whose identity is described.
 * @returns the role-appropriate prompt text, or undefined for a non-Team Agent.
 */
export function teamNativeSystemPrompt(ctx: Context, agent: Agent): string | undefined {
  const membership = liveMembership(ctx, agent)
  if (membership === undefined) return undefined
  if (membership.role === 'lead') {
    return `You are the Team Lead named "lead".
Only the Team Lead creates and interrupts teammates, using spawn_teammate and interrupt_agent.
Members cannot create or interrupt teammates; they message peers and share the task board.`
  }
  return `You are teammate "${membership.name}".
Your Team Lead is named "lead".
To message your Team Lead, use send_message with target "lead".`
}
