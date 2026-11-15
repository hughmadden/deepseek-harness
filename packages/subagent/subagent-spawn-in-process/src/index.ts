/**
 * The in-process SPAWN subagent backend: registers a {@link SubagentProvider} on
 * `ctx.subagents` that runs each child as a fresh child {@link Agent} on the same cordis
 * context (its own session, own system prompt, zero parent context). The cheapest transport,
 * reusing the agent factory's quiescent teardown.
 * @module @deepseek-ai/dsh-subagent-spawn-in-process
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {
  ContinuableCreateSpec,
  SubagentCapabilities,
  SubagentProvider,
} from '@deepseek-ai/dsh-subagent'

export const name = 'subagent-spawn-in-process'
// `tools` is deliberately not injected: the child factory already provides it during setup,
// and adding it here would unnecessarily change this provider's apply timing.
export const inject = ['subagents']

/** Config: the registry name and the child execution contract for this instance. */
export interface Config {
  /** Provider name on `ctx.subagents` (default `spawn`). */
  providerName: string
  /**
   * Whether a child inherits the parent's DSH provider/model route. Defaults
   * to true. A native-execution child sets false and receives its execution
   * from its Agent preset; it then accepts no `agentOptions`.
   */
  inheritsParentAgentRoute?: boolean
  /**
   * Whether every child requires its Agent preset to mount an
   * `agentStepExecutor` before the initial prompt is admitted. Defaults to
   * false. A provider that sets true also refuses structured output, which the
   * native step executor cannot satisfy.
   */
  requiresAgentStepExecutor?: boolean
}

export const Config: z<Config> = z.object({
  providerName: z.string().default('spawn'),
  inheritsParentAgentRoute: z.boolean().default(true),
  requiresAgentStepExecutor: z.boolean().default(false),
})

/**
 * The spawn provider. A routable instance supports every start-time
 * capability: `depthLimit` (it constructs the child, so it can enforce a
 * recursion cap), `outputSchema` (the scoped structured runtime), and
 * `agentOptions` (merged over the parent route). A native-execution instance
 * declares no inherited route and no structured output because its preset's
 * step executor owns the turn.
 */
class SpawnInProcessProvider implements SubagentProvider {
  readonly capabilities: SubagentCapabilities
  /** Context contract: a spawned child starts fresh — it never sees the parent conversation. */
  readonly inheritsParentContext = false
  readonly inheritsParentAgentRoute: boolean
  readonly requiresAgentStepExecutor: boolean

  constructor(readonly name: string, config: Omit<Config, 'providerName'>) {
    const inheritsParentAgentRoute = config.inheritsParentAgentRoute ?? true
    const requiresAgentStepExecutor = config.requiresAgentStepExecutor ?? false
    this.inheritsParentAgentRoute = inheritsParentAgentRoute
    this.requiresAgentStepExecutor = requiresAgentStepExecutor
    this.capabilities = {
      agentOptions: inheritsParentAgentRoute,
      agentPreset: true,
      outputSchema: !requiresAgentStepExecutor,
      depthLimit: true,
    }
  }

  prepareContinuable(): Promise<ContinuableCreateSpec> {
    // A spawned child starts fresh, so it contributes no seed; the continuation
    // manager owns every later operation on it.
    return Promise.resolve({})
  }
}

export function apply(ctx: Context, config: Config): void {
  ctx.subagents.registerProvider(new SpawnInProcessProvider(config.providerName, {
    inheritsParentAgentRoute: config.inheritsParentAgentRoute ?? true,
    requiresAgentStepExecutor: config.requiresAgentStepExecutor ?? false,
  }))
}
