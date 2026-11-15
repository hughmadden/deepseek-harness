/**
 * Team contributions for Agent presets that mount the OAR native executor.
 *
 * A native executor row and this adapter share one isolated preset group: the
 * executor resolves `nativeExecutionContext` from the same realm and serves the
 * returned descriptors to the unmodified agent CLI. The contribution is scoped
 * to one exact live Agent and fails closed for a stale or non-Team identity: a
 * native Lead receives the common peer tools plus the host-contributed creation
 * and interruption tools, while a native teammate receives only the common
 * peer tools, so a native runtime never receives Team authority beyond its role.
 *
 * @module @deepseek-ai/dsh-experimental-agent-team/native-context
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-experimental-subagent-oar/execution'
import { projectTeamNativeTools, teamNativeInstructions, teamNativeSystemPrompt } from './native-tools.ts'

/** Cordis plugin name. */
export const name = 'agent-team-native-context'

/** Services this contribution reads; the native executor resolves it in the same group. */
export const inject = ['agentTeams']

/**
 * Provide the role-appropriate Team contribution in the current preset scope.
 *
 * Mount this row beside the native executor row inside one `cordis:group` with
 * `isolate: { agentStepExecutor: true, nativeExecutionContext: true }`. The
 * provided methods delegate to the exact live Agent: a Lead receives the common
 * peer tools plus the host-contributed creation/interruption tools, a teammate
 * receives the common peer tools only. The executor owns process launch, MCP
 * transport, and dropping the projection when the Agent or session is disposed.
 * Nothing here caches a tool list across Agents or activations.
 * @param ctx - the isolated preset-group scope shared with the executor row.
 */
export function apply(ctx: Context): void {
  ctx.provide('nativeExecutionContext', {
    tools: (agent: Agent) => projectTeamNativeTools(ctx, agent),
    instructions: (agent: Agent) => teamNativeInstructions(agent),
    systemPrompt: (agent: Agent) => teamNativeSystemPrompt(ctx, agent),
  })
}
