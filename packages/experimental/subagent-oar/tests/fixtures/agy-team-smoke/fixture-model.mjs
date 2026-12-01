/**
 * Keyless deterministic DSH teammate used by the native AGY Lead smoke. Its
 * first turn stays in flight until the real Lead interrupts it; it never reads
 * credentials, calls tools, or contacts a model provider.
 * @module dsh-experimental-subagent-oar/tests/fixtures/agy-team-smoke/fixture-model
 */
import { LlmAdapter } from '@deepseek-ai/dsh-llm'

class HangingAdapter extends LlmAdapter {
  calls = 0

  async * stream(options) {
    this.calls += 1
    yield { type: 'block-start', index: 0, blockType: 'text' }
    const text = this.calls === 1 ? 'waiting for interrupt' : 'interrupt follow-up received'
    yield { type: 'text-delta', index: 0, text }
    if (this.calls > 1) {
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 3 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    await new Promise((_resolve, reject) => {
      const aborted = () => { reject(new Error('deterministic teammate interrupted')) }
      if (options.signal?.aborted) { aborted(); return }
      options.signal?.addEventListener('abort', aborted, { once: true })
    })
  }
}

export const name = 'agy-team-smoke-fixture-model'
export const inject = ['llm']

/** Register the bounded hanging route selected by the deterministic backend. */
export function apply(ctx) {
  ctx.llm.registerAdapter(['fixture-member'], new HangingAdapter())
}
