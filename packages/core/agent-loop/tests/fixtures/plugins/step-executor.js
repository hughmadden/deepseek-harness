// Test step executor: provides the preset-scoped `agentStepExecutor` service.
// Deliberately import-free so the Loader can load it from any resolution base;
// the assistant settlement is constructed here because the test only needs a
// durable text message, not the LLM runtime's factory.
import { randomUUID } from 'node:crypto'

export const name = 'fake-step-executor'
export function apply(ctx, config) {
  ctx.provide('agentStepExecutor', {
    async execute(agent, input) {
      globalThis.__stepExecutorInput = input
      globalThis.__stepExecutorCalls = (globalThis.__stepExecutorCalls ?? 0) + 1
      const emit = () => {
        if (config.assistant === false) return
        const message = {
          id: randomUUID(),
          role: 'assistant',
          content: [{ type: 'text', text: config.text ?? 'native answer' }],
          source: { kind: 'model', provider: config.provider ?? 'native-claude', model: config.model ?? 'native-1' },
        }
        agent.session.append(
          'assistant/message',
          { turn: input.turn, step: input.step, message, stream: [] },
          { surfaceOp: 'append' },
        )
      }
      if (config.mode === 'claim-on-next') {
        const claimed = await new Promise((resolve) => {
          let settled = false
          const finish = (messages) => {
            if (settled) return
            settled = true
            resolve(messages)
          }
          input.onNextStep(() => {
            const batch = input.claimNextStep()
            if (batch.messages.length > 0) finish(batch.messages)
          })
          setTimeout(() => finish([]), 2_000).unref?.()
        })
        globalThis.__stepExecutorClaimed = claimed.map(message => message.id)
        emit()
        return { kind: 'completed' }
      }
      if (config.mode === 'wait-abort') {
        await new Promise((_resolve, reject) => {
          input.signal.addEventListener('abort', () => { reject(new Error('native step aborted')) }, { once: true })
        })
      }
      if (config.mode === 'throw') throw new Error(config.message ?? 'native step failed')
      emit()
      return { kind: config.outcome === 'max-tokens' ? 'max-tokens' : 'completed' }
    },
  })
}
