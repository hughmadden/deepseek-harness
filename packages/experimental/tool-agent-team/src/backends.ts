/**
 * Host-configured teammate backends for the Team tools.
 *
 * An alias names one registered subagent provider plus optional child
 * composition, so a deployment can expose several teammate runtimes without
 * letting the model choose an executable, account, or configuration path. The
 * alias set is host configuration; the model sees only alias names.
 *
 * @module @deepseek-ai/dsh-experimental-tool-agent-team/backends
 */

import z from '@deepseek-ai/schemastery'
import { TeamError } from '@deepseek-ai/dsh-experimental-agent-team'
import type { SpawnAgentOptions } from '@deepseek-ai/dsh-experimental-agent-team'

/** One host-configured teammate backend selected by its alias. */
export interface TeamBackend {
  /** Registered `ctx.subagents` provider that starts the teammate. */
  readonly provider: string
  /** Agent Preset id selected for the child; omission inherits the Lead's composition. */
  readonly agentPreset?: string
  /** Context this alias starts. An explicit conflicting request is rejected, never silently overridden. */
  readonly context?: 'fresh' | 'fork'
  /** Host description shown in the creation tool's backend guidance. */
  readonly description?: string
  /**
   * Bound route for a real registered DSH provider/model. Omit for native
   * executor backends whose runtime owns its own session route.
   */
  readonly agentOptions?: Readonly<{
    /** Registered DSH provider route for the child Agent; paired with `model`. */
    readonly provider?: string
    /** Model id interpreted by the selected DSH provider adapter. */
    readonly model?: string
    /** Adapter-owned reasoning effort for the selected route. */
    readonly reasoningEffort?: string
    /** Maximum output tokens for each conversation-model request. */
    readonly maxTokens?: number
  }>
}

/** Resolved alias with its detached route ready for one spawn. */
export interface ResolvedTeamBackend {
  readonly alias: string
  readonly provider: string
  readonly agentPreset?: string
  readonly context?: 'fresh' | 'fork'
  readonly description?: string
  readonly agentOptions?: SpawnAgentOptions
}

/** Validated tool configuration used by every registration and spawn. */
export interface ResolvedConfig {
  readonly interrupt: boolean
  readonly freshProvider: string
  readonly forkProvider: string
  readonly backends: ReadonlyMap<string, ResolvedTeamBackend>
}

const BACKEND_ALIAS = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u
const CONFIG_KEYS = new Set(['interrupt', 'freshProvider', 'forkProvider', 'backends'])
const BACKEND_KEYS = new Set(['provider', 'agentPreset', 'context', 'description', 'agentOptions'])
const AGENT_OPTIONS_KEYS = new Set(['provider', 'model', 'reasoningEffort', 'maxTokens'])

/** Schemastery route schema for one backend's bound DSH provider/model. */
const AgentOptionsConfig = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  reasoningEffort: z.string().min(1),
  maxTokens: z.number().min(1),
})

/** Schemastery schema for one configured backend alias. */
export const TeamBackendConfig = z.object({
  provider: z.string().min(1).required(),
  agentPreset: z.string().min(1),
  context: z.union([z.const('fresh'), z.const('fork')]),
  description: z.string().min(1).max(200),
  agentOptions: AgentOptionsConfig,
})

/**
 * Reject an unknown configuration key so a mistaken executable, account, or
 * credential setting fails loud instead of being silently ignored.
 * @param value - configuration object being validated.
 * @param allowed - supported keys.
 * @param subject - diagnostic subject.
 */
function rejectUnknownKeys(
  value: Readonly<Record<string, unknown>>,
  allowed: ReadonlySet<string>,
  subject: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new TeamError(
        `${subject} does not accept "${key}"; supported fields are ${[...allowed].join(', ')}`,
        'TEAM_INVALID_CONFIG',
      )
    }
  }
}

/**
 * Validate one non-empty configured string.
 * @param value - raw configuration value.
 * @param subject - diagnostic subject.
 * @returns the trimmed value.
 */
function configuredText(value: unknown, subject: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TeamError(`${subject} must be a non-empty string`, 'TEAM_INVALID_CONFIG')
  }
  return value.trim()
}

/**
 * Validate and detach one backend alias.
 * @param alias - model-facing backend name.
 * @param raw - raw host configuration for the alias.
 * @returns the detached resolved backend.
 */
export function resolveBackend(alias: string, raw: Readonly<Record<string, unknown>>): ResolvedTeamBackend {
  rejectUnknownKeys(raw, BACKEND_KEYS, `backend "${alias}"`)
  const provider = configuredText(raw.provider, `backend "${alias}" provider`)
  const agentPreset = raw.agentPreset === undefined
    ? undefined
    : configuredText(raw.agentPreset, `backend "${alias}" agentPreset`)
  let context: 'fresh' | 'fork' | undefined
  if (raw.context !== undefined) {
    if (raw.context !== 'fresh' && raw.context !== 'fork') {
      throw new TeamError(`backend "${alias}" context must be fresh or fork`, 'TEAM_INVALID_CONFIG')
    }
    context = raw.context
  }
  let description: string | undefined
  if (raw.description !== undefined) {
    description = configuredText(raw.description, `backend "${alias}" description`)
    if (description.length > 200) {
      throw new TeamError(`backend "${alias}" description exceeds 200 characters`, 'TEAM_INVALID_CONFIG')
    }
  }
  const agentOptions = raw.agentOptions === undefined ? undefined : resolveAgentOptions(alias, raw.agentOptions)
  return {
    alias,
    provider,
    ...agentPreset === undefined ? {} : { agentPreset },
    ...context === undefined ? {} : { context },
    ...description === undefined ? {} : { description },
    ...agentOptions === undefined ? {} : { agentOptions },
  }
}

/**
 * Validate one backend's bound DSH route. A route is either fully named by
 * provider and model or absent; partial or empty routes are rejected because
 * they would silently inherit half of the Lead's route.
 * @param alias - backend alias used in diagnostics.
 * @param raw - raw route configuration.
 * @returns the detached Agent route overrides.
 */
function resolveAgentOptions(alias: string, raw: unknown): SpawnAgentOptions | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new TeamError(`backend "${alias}" agentOptions must be an object`, 'TEAM_INVALID_CONFIG')
  }
  const record = raw as Readonly<Record<string, unknown>>
  rejectUnknownKeys(record, AGENT_OPTIONS_KEYS, `backend "${alias}" agentOptions`)
  // Schemastery normalizes an omitted nested object schema to `{}`; treat that
  // as an omitted route rather than a partial one.
  if (Object.keys(record).length === 0) return undefined
  if (record.provider === undefined || record.model === undefined) {
    throw new TeamError(
      `backend "${alias}" agentOptions must name both provider and model, or be omitted`,
      'TEAM_INVALID_CONFIG',
    )
  }
  const provider = configuredText(record.provider, `backend "${alias}" agentOptions provider`)
  const model = configuredText(record.model, `backend "${alias}" agentOptions model`)
  const reasoningEffort = record.reasoningEffort === undefined
    ? undefined
    : configuredText(record.reasoningEffort, `backend "${alias}" agentOptions reasoningEffort`)
  let maxTokens: number | undefined
  if (record.maxTokens !== undefined) {
    if (!Number.isSafeInteger(record.maxTokens) || (record.maxTokens as number) < 1) {
      throw new TeamError(
        `backend "${alias}" agentOptions maxTokens must be a positive safe integer`,
        'TEAM_INVALID_CONFIG',
      )
    }
    maxTokens = record.maxTokens as number
  }
  return {
    provider,
    model,
    ...reasoningEffort === undefined ? {} : { reasoningEffort },
    ...maxTokens === undefined ? {} : { maxTokens },
  }
}

/**
 * Validate host tool configuration and resolve every backend alias.
 *
 * Shape and ownership rules fail loud here; registered-provider and preset
 * availability are checked for each spawn, because those services may mount
 * after this plugin in another composition layer.
 * @param config - raw plugin configuration, normalized or direct.
 * @returns the resolved tool configuration.
 */
export function resolveConfig(config: object): ResolvedConfig {
  const record = config as Readonly<Record<string, unknown>>
  rejectUnknownKeys(record, CONFIG_KEYS, 'tool-agent-team config')
  const rawBackends = record.backends
  if (rawBackends !== undefined && (typeof rawBackends !== 'object' || rawBackends === null || Array.isArray(rawBackends))) {
    throw new TeamError('tool-agent-team config backends must be an object keyed by alias', 'TEAM_INVALID_CONFIG')
  }
  const backends = new Map<string, ResolvedTeamBackend>()
  for (const [alias, raw] of Object.entries((rawBackends ?? {}) as Record<string, unknown>)) {
    if (!BACKEND_ALIAS.test(alias) || alias.length > 64) {
      throw new TeamError(
        `backend alias "${alias}" must be lower-kebab-case and at most 64 characters`,
        'TEAM_INVALID_CONFIG',
      )
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new TeamError(`backend "${alias}" must be a configuration object`, 'TEAM_INVALID_CONFIG')
    }
    backends.set(alias, resolveBackend(alias, raw as Readonly<Record<string, unknown>>))
  }
  let interrupt = true
  if (record.interrupt !== undefined) {
    if (typeof record.interrupt !== 'boolean') {
      throw new TeamError('tool-agent-team config interrupt must be a boolean', 'TEAM_INVALID_CONFIG')
    }
    interrupt = record.interrupt
  }
  return {
    interrupt,
    freshProvider: record.freshProvider === undefined ? 'spawn' : configuredText(record.freshProvider, 'freshProvider'),
    forkProvider: record.forkProvider === undefined ? 'fork' : configuredText(record.forkProvider, 'forkProvider'),
    backends,
  }
}

/**
 * Resolve the context for one creation request without silently overriding an
 * explicit model choice.
 * @param requested - context explicitly requested by the tool caller.
 * @param backend - resolved backend, or undefined for the default providers.
 * @returns the effective context.
 */
export function resolveSpawnContext(
  requested: 'fresh' | 'fork' | undefined,
  backend: ResolvedTeamBackend | undefined,
): 'fresh' | 'fork' {
  if (backend === undefined) return requested ?? 'fresh'
  const effective = requested ?? backend.context ?? 'fresh'
  if (requested !== undefined && backend.context !== undefined && requested !== backend.context) {
    throw new TeamError(
      `backend "${backend.alias}" starts ${backend.context} teammates; the request asked for ${requested}`,
      'TEAM_BACKEND_CONTEXT_CONFLICT',
    )
  }
  return effective
}

/**
 * Fail one spawn loud when an alias cannot be honored by the live runtime.
 *
 * The subagent service enforces the same capabilities, but this check names the
 * backend alias the host configured instead of only the provider.
 * @param registry - subagent provider registry used to resolve the alias provider.
 * @param backend - resolved backend selected for this spawn.
 * @param context - effective context for this spawn.
 */
export function assertBackendAvailable(
  registry: {
    getProvider(name: string): {
      readonly capabilities: { readonly agentOptions: boolean; readonly agentPreset: boolean }
      readonly inheritsParentContext: boolean
    } | undefined
  },
  backend: ResolvedTeamBackend,
  context: 'fresh' | 'fork',
): void {
  const provider = registry.getProvider(backend.provider)
  if (provider === undefined) {
    throw new TeamError(
      `backend "${backend.alias}" names unregistered subagent provider "${backend.provider}"`,
      'TEAM_INVALID_CONFIG',
    )
  }
  if (backend.agentPreset !== undefined
    && (!provider.capabilities.agentPreset || provider.inheritsParentContext)) {
    throw new TeamError(
      `backend "${backend.alias}" provider "${backend.provider}" cannot select an independent Agent Preset`,
      'TEAM_INVALID_CONFIG',
    )
  }
  if (backend.agentOptions !== undefined && !provider.capabilities.agentOptions) {
    throw new TeamError(
      `backend "${backend.alias}" provider "${backend.provider}" does not accept agent route overrides`,
      'TEAM_INVALID_CONFIG',
    )
  }
  if (context === 'fork' && !provider.inheritsParentContext) {
    throw new TeamError(
      `backend "${backend.alias}" providers a fresh child; it cannot start a fork teammate`,
      'TEAM_BACKEND_CONTEXT_CONFLICT',
    )
  }
}

/**
 * Render the model-facing guidance for the optional `backend` argument.
 * @param backends - configured aliases in definition order.
 * @returns one sentence naming every alias and its host description.
 */
export function backendGuidance(backends: ReadonlyMap<string, ResolvedTeamBackend>): string {
  const rows = [...backends.values()].map(backend =>
    backend.description === undefined ? backend.alias : `${backend.alias} (${backend.description})`)
  return `Optional host-configured teammate backend: ${rows.join(', ')}. Omit to use the default fresh or fork provider.`
}
