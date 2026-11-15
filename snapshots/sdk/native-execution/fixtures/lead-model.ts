/**
 * Keyless scripted model boundary for the ordinary DSH Lead.
 *
 * This adapter replaces the vendor model transport only. The Lead still runs the
 * real DSH Agent loop, tool registry (Team spawn/send/interrupt), Team service,
 * persistence, Loader, and SDK control protocol. Its staged tool calls spawn and
 * coordinate the native child; the child's own executor is the scripted OAR
 * runtime fixture in `scripted-executor.ts`.
 * @module native-execution/fixtures/lead-model
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  ToolCallId,
  LlmAdapter,
  ReasoningEffortId,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { existsSync, readFileSync } from 'node:fs'
import { recordEvidence } from './evidence.ts'

const HIGH = ReasoningEffortId('high')
const OFF = ReasoningEffortId('off')
const EVIDENCE = process.env['DSH_NATIVE_FIXTURE_EVIDENCE'] ?? ''
const NEGATIVE = process.env['DSH_NATIVE_FIXTURE_NEGATIVE'] === '1'

/** Last user text of the current turn. */
function userText(options: GenerateOptions): string {
  for (const message of [...options.messages].reverse()) {
    if (message.role !== 'user') continue
    const text = message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
    if (/NATIVE_ROOT_(?:PAIR_)?T/u.test(text)) return text
  }
  return ''
}

/** Tool result text since the turn's own user prompt, ignoring loop-injected notices. */
function toolResults(options: GenerateOptions): string[] {
  const indices = options.messages.flatMap((message, index) => {
    if (message.role !== 'user') return []
    const text = message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
    return /NATIVE_ROOT_(?:(?:PAIR|POS|COLD)_)?T/u.test(text) ? [index] : []
  })
  const mark = indices.at(-1) ?? -1
  return options.messages.slice(mark + 1).flatMap(message => message.role === 'tool'
    ? [message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')]
    : [])
}

/** Poll the child fixture's evidence file for one phase, optionally per member. */
async function waitForPhase(phase: string, memberName?: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(EVIDENCE)) {
      const lines = readFileSync(EVIDENCE, 'utf8').split('\n').filter(line => line.trim() !== '')
      if (lines.some((line) => {
        try {
          const record = JSON.parse(line) as { phase?: string; memberName?: string }
          return record.phase === phase
            && (memberName === undefined || record.memberName === memberName)
        } catch { return false }
      })) return
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`native-execution lead fixture: child phase ${phase} did not appear`)
}

/** Wait until the evidence log holds at least `count` records for one phase. */
async function waitForPhaseCount(phase: string, count: number): Promise<void> {
  const deadline = Date.now() + 20_000
  while (Date.now() <= deadline) {
    if (existsSync(EVIDENCE)) {
      const matched = readFileSync(EVIDENCE, 'utf8').split('\n').filter((line) => {
        if (line.trim() === '') return false
        try { return (JSON.parse(line) as { phase?: string }).phase === phase } catch { return false }
      })
      if (matched.length >= count) return
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`native-execution lead fixture: child phase ${phase} x${String(count)} did not appear`)
}

/** One staged tool-call turn at the model boundary. */
class LeadModelAdapter extends LlmAdapter {
  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return {
      provider,
      id: model,
      name: model,
      reasoning: { efforts: [{ id: OFF, name: 'Off' }, { id: HIGH, name: 'High' }], defaultEffort: HIGH },
    }
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const currentInput = userText(options)
    // Queued settlement notices can trail the new prompt in the same request, so
    // stage selection scans every user message rather than only the last one.
    const stagedInput = options.messages.flatMap(message => message.role === 'user'
      ? message.content.flatMap(block => block.type === 'text' ? [block.text] : [])
      : []).join('\n')
    const lastDirective = [...stagedInput.split('\n')].reverse()
      .find(text => text.includes('NATIVE_ROOT_')) ?? currentInput
    const pair = lastDirective.includes('NATIVE_ROOT_PAIR_')
    const pairCancel = lastDirective.includes('NATIVE_ROOT_PAIR_CANCEL')
    const cold = lastDirective.includes('NATIVE_ROOT_COLD_T1')
    const positive = lastDirective.includes('NATIVE_ROOT_POS_')
    const pairTurn = lastDirective.includes('NATIVE_ROOT_PAIR_T2') ? 2 : 1
    const turn = lastDirective.includes('NATIVE_ROOT_T2') ? 2 : 1
    const results = toolResults(options)
    recordEvidence({
      role: 'lead',
      phase: `call-turn${String(turn)}-${String(results.length)}`,
      lastResult: results.at(-1)?.slice(0, 240) ?? '',
    })
    const call = (name: string, args: Record<string, unknown>): StreamChunk[] => {
      const id = ToolCallId(`lead-${String(turn)}-${String(results.length)}-${name}`)
      const json = JSON.stringify(args)
      return [
        { type: 'block-start', index: 0, blockType: 'tool-call' },
        { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: json },
        { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: json } },
        { type: 'usage', usage: { inputTokens: 9, outputTokens: 2 } },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ]
    }
    const finish = (text: string): StreamChunk[] => [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text },
      { type: 'block-end', index: 0, block: { type: 'text', text } },
      { type: 'usage', usage: { inputTokens: 5, outputTokens: 3 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]
    if (positive) {
      if (lastDirective.includes('NATIVE_ROOT_POS_T1')) {
        if (results.length === 0) {
          yield* call('spawn_teammate', {
            name: 'native-member',
            description: 'Native member for the positive-completion snapshot.',
            prompt: 'NATIVE_MEMBER_T1_POS',
            context: 'fresh',
            backend: 'native',
          })
          return
        }
        await waitForPhase('member-t1-done')
        yield* finish('POS_T1_OK')
        return
      }
      if (results.length === 0) {
        yield* call('send_message', { target: 'native-member', message: 'NATIVE_MEMBER_T2_POS' })
        return
      }
      // One barrier step observes both normal-continuation phases, then emits
      // the final text in this same step (an empty stream would end the turn).
      await waitForPhase('member-t2-started')
      await waitForPhase('member-t2-done')
      yield* finish('POS_T2_OK')
    }
    if (cold) {
      if (results.length === 0) {
        yield* call('spawn_teammate', {
          name: 'native-member',
          description: 'Native member for the keyless cold-restart snapshot.',
          prompt: 'NATIVE_MEMBER_T1_ONCE',
          context: 'fresh',
          backend: 'native',
        })
        return
      }
      yield* finish('COLD_T1_OK')
      return
    }
    if (pairCancel) {
      switch (results.length) {
        case 0:
          // Cancel one member while both share the same preset-owned executor
          // service; the sibling must keep its own native activation.
          yield* call('interrupt_agent', { target: 'native-member-a' })
          return
        case 1:
          yield* call('send_message', { target: 'native-member-b', message: 'NATIVE_MEMBER_T2' })
          return
        case 2:
          await waitForPhase('member-t2-started')
          yield* call('send_message', { target: 'native-member-b', message: 'NATIVE_MEMBER_MIDTURN' })
          return
        case 3:
          await waitForPhase('member-t2-done')
          yield* call('send_message', { target: 'native-member-b', message: 'NATIVE_MEMBER_LONG' })
          return
        case 4:
          await waitForPhase('member-t3-started')
          yield* call('interrupt_agent', { target: 'native-member-b' })
          return
        default:
          yield* finish('ROOT_PAIR_CANCEL_OK')
      }
    }
    if (pair) {
      if (results.length === 0) {
        yield* call('spawn_teammate', {
          name: 'native-member-a', description: 'Native pair member A.', prompt: 'NATIVE_MEMBER_T1', context: 'fresh', backend: 'native',
        })
        return
      }
      if (results.length === 1) {
        yield* call('spawn_teammate', {
          name: 'native-member-b', description: 'Native pair member B.', prompt: 'NATIVE_MEMBER_T1', context: 'fresh', backend: 'native',
        })
        return
      }
      if (results.length === 2) {
        // Barrier: wait until both members have reported their served tools, so
        // cancellation can never land before A's native turn is live.
        await waitForPhaseCount('member-t1-tools', 2)
        yield* call('interrupt_agent', { target: 'native-member-a' })
        return
      }
      if (results.length === 3) {
        // Barrier: A's own process must observe its served endpoint closure
        // before B is released, so the release evidence cannot race A's
        // asynchronous disposal or report a still-live A as inactive.
        await waitForPhase('member-endpoint-revoked', 'native-member-a')
        // Explicit release barrier: B only finishes its first task after A has
        // been disposed, and reports the observed roster/tools to the log.
        yield* call('send_message', { target: 'native-member-b', message: 'NATIVE_PAIR_RELEASE' })
        return
      }
      if (results.length === 4) {
        await waitForPhase('member-pair-release')
        // Dispose the sibling through the same cancellation surface only after
        // its release evidence proves it stayed served while A was gone.
        yield* call('interrupt_agent', { target: 'native-member-b' })
        return
      }
      if (results.length === 5) {
        await waitForPhaseCount('member-endpoint-revoked', 2)
        yield* finish('ROOT_PAIR_T1_OK')
        return
      }
    }
    if (turn === 1) {
      if (results.length === 0) {
        yield* call('spawn_teammate', {
          name: 'native-member',
          description: 'Native member for the keyless SDK snapshot.',
          prompt: 'NATIVE_MEMBER_T1',
          context: 'fresh',
          backend: NEGATIVE ? 'native-broken' : 'native',
        })
        return
      }
      // The member's first turn stays resident on an explicit steer barrier and
      // sends its real member -> Lead message; wait for that explicit protocol
      // evidence before ending the turn so the inbox splice is deterministic.
      if (!NEGATIVE) await waitForPhase('member-t1-sent')
      yield* finish(NEGATIVE ? 'ROOT_NEGATIVE_OK' : 'ROOT_T1_OK')
      return
    }
    switch (results.length) {
      case 0:
        yield* call('send_message', { target: 'native-member', message: 'NATIVE_MEMBER_T2' })
        return
      case 1:
        await waitForPhase('member-t2-started')
        yield* call('send_message', { target: 'native-member', message: 'NATIVE_MEMBER_MIDTURN' })
        return
      case 2:
        await waitForPhase('member-t2-done')
        yield* call('send_message', { target: 'native-member', message: 'NATIVE_MEMBER_LONG' })
        return
      case 3:
        await waitForPhase('member-t3-started')
        yield* call('interrupt_agent', { target: 'native-member' })
        return
      default:
        yield* finish('ROOT_T2_OK')
    }
  }
}

export const name = 'native-execution-lead-model'
export const inject = ['llm']

/** Register the staged keyless Lead adapter under its own provider route. */
export function apply(ctx: Context): void {
  ctx.llm.registerAdapter(['fixture-lead'], new LeadModelAdapter())
}
