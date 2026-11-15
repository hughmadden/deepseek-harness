/**
 * The per-Agent step-execution extension: a preset-supplied executor performs
 * one claimed step while the default loop keeps identity, turn and step
 * boundaries, the durable inbox, status, cancellation, and teardown.
 *
 * An Agent preset mounts one executor inside its isolated composition; the
 * loop resolves it for the bound Agent only. This module declares the
 * extension types; drivers live in their owning plugins.
 *
 * @module @deepseek-ai/dsh-agent/execution
 */

import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { Agent } from './types.ts'

/**
 * One claimed batch of mid-step input that the loop removed from the durable
 * next-step inbox. The loop owns the splice, the model-visible `user/message`
 * admission, and the `agent/inbox/claimed` notification; an executor only
 * forwards the returned content to its runtime.
 */
export interface ClaimedNextStep {
  /** Claimed messages in inbox order, already recorded on the surface. */
  readonly messages: readonly UserMessage[]
}

/** Inputs for one claimed step handed to the Agent's step executor. */
export interface AgentStepExecutionInput {
  /** Open turn number that owns this step. */
  readonly turn: number
  /** Step number within the turn. */
  readonly step: number
  /**
   * Messages the loop claimed for this step, in inbox order. The loop has not
   * added assembled runtime context; the executor decides what its own runtime
   * receives.
   */
  readonly messages: readonly UserMessage[]
  /**
   * Turn cancellation signal. The executor must stop its native work, settle
   * its step, and reject when it fires; the loop records the aborted turn.
   */
  readonly signal: AbortSignal
  /**
   * Claim input that arrived for the nearest step boundary while this step
   * runs. The loop durably splices the next-step inbox, appends each claimed
   * message to the model-visible surface, and emits `agent/inbox/claimed`
   * before returning it. Only valid during this `execute` call: a retained or
   * later call throws. Returns an empty batch when nothing is pending.
   */
  claimNextStep(): ClaimedNextStep
  /**
   * Observe new next-step input while this step runs. The loop coalesces
   * notifications and invokes the listener after the durable inbox change and
   * `agent/inbox/inserted` publication. Listeners must not throw; the returned
   * function unsubscribes and runs when the step returns.
   * @param listener - callback for one coalesced insertion notification.
   * @returns the loop-owned unsubscribe.
   */
  onNextStep(listener: () => void): () => void
}

/**
 * How one external step ended. `completed` closes the step normally;
 * `max-tokens` is the native output-token ceiling and makes the turn ending
 * sticky at `max-tokens`. A failure or cancellation rejects instead.
 */
export type AgentStepExecutionOutcome =
  | { readonly kind: 'completed' }
  | { readonly kind: 'max-tokens' }

/**
 * Per-Agent step executor supplied by an Agent preset's isolated composition.
 * The loop keeps `turn/start`, `step/start`, `user/message`, `step/end`,
 * `turn/end`, `agent/turn-stopping`, inbox ownership, status, cancellation,
 * and teardown; the executor performs only the step's work and appends its own
 * surface settlement. An absent executor preserves the default model loop.
 */
export interface AgentStepExecutor {
  /**
   * Execute one claimed step to settlement.
   * @param agent - the exact Agent whose step is running.
   * @param input - claimed messages, cancellation, and the loop-owned mid-step claim capability.
   * @returns the step outcome; reject with the native failure or cancellation.
   */
  execute(agent: Agent, input: AgentStepExecutionInput): Promise<AgentStepExecutionOutcome>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /**
     * Per-Agent step executor contributed by an Agent preset's isolated
     * composition. Never registered in the host realm; the loop resolves it
     * through `ctx.agentPresets.serviceFor(agent, 'agentStepExecutor')` for
     * the bound Agent only.
     */
    agentStepExecutor: AgentStepExecutor
  }
}
