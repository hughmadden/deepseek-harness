/**
 * External step-executor seam: a preset-scoped executor runs one claimed step
 * while the loop keeps turn/step boundaries, the durable inbox, status,
 * cancellation, and teardown. The default model loop must never run for an
 * Agent whose preset provides the executor.
 * @module dsh-agent-loop/tests/step-executor
 */
import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Group from '@deepseek-ai/cordis-plugin-group'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import AgentPresetRegistry, { type PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'

const EXECUTOR_ROW = new URL('./fixtures/plugins/step-executor.js', import.meta.url).href

/** Mount the loop with one preset whose isolated group provides a step executor. */
async function harness(config: Record<string, unknown> | null): Promise<Context> {
  const ctx = new Context()
  ctx.baseUrl = new URL('./fixtures/', import.meta.url).href
  await ctx.plugin(Loader)
  ctx.loader.builtins.group = Group
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentPresetRegistry, { default: 'native' })
  const plugins: PresetDefinition['plugins'] = config === null
    ? []
    : [{ name: 'cordis:group', group: true, isolate: { agentStepExecutor: true }, config: [
      { id: 'native-executor', name: EXECUTOR_ROW, config },
    ] }]
  await ctx.plugin({
    inject: ['agentPresets'],
    async* apply(child: Context) {
      yield await child.agentPresets.register({ id: 'native', plugins })
    },
  })
  await ctx.plugin(AgentLoop, { agents: [] })
  onTestFinished(() => ctx.fiber.dispose())
  return ctx
}

async function nativeAgent(ctx: Context, id: string): Promise<Agent> {
  const handle = await ctx.agents.create({
    sessionId: SessionId(id),
    setup: async (agentCtx: Context) => { await ctx.agentPresets.mount(agentCtx, 'native') },
  })
  return handle.agent
}

function send(agent: Agent, text: string): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

function texts(agent: Agent, type: 'user/message' | 'assistant/message'): string[] {
  const result: string[] = []
  for (const event of agent.session.snapshotEvents()) {
    if (type === 'user/message' && event.type === 'user/message') {
      result.push(...event.data.content.flatMap(block => block.type === 'text' ? [block.text] : []))
    }
    if (type === 'assistant/message' && event.type === 'assistant/message') {
      result.push(...event.data.message.content.flatMap(block => block.type === 'text' ? [block.text] : []))
    }
  }
  return result
}

function outcomes(agent: Agent): unknown[] {
  return agent.session.snapshotEvents()
    .filter(event => event.type === 'turn/end')
    .map(event => event.type === 'turn/end' ? event.data.reason : undefined)
}

/** Resolve after the next recorded event of one type. */
function onceEvent(agent: Agent, type: string): Promise<void> {
  return new Promise((resolve) => {
    const stop = agent.ctx.on('session/event', (session, event) => {
      if (session !== agent.session || event.type !== type) return
      stop()
      resolve()
    })
    if (agent.session.snapshotEvents().some(event => event.type === type)) {
      stop()
      resolve()
    }
  })
}

declare global {
  var __stepExecutorCalls: number | undefined
  var __stepExecutorInput: import('@deepseek-ai/dsh-agent').AgentStepExecutionInput | undefined
  var __stepExecutorClaimed: string[] | undefined
}

describe('preset-scoped step executor', () => {
  it('runs the native step without a DSH model request and records surface settlement', async () => {
    globalThis.__stepExecutorCalls = undefined
    globalThis.__stepExecutorInput = undefined
    const ctx = await harness({ text: 'from the native runtime' })
    const agent = await nativeAgent(ctx, 'native-step')
    send(agent, 'first task')
    await agent.whenIdle()
    expect(globalThis.__stepExecutorCalls).toBe(1)
    expect(texts(agent, 'user/message')).toEqual(['first task'])
    expect(texts(agent, 'assistant/message')).toEqual(['from the native runtime'])
    const assistant = agent.session.snapshotEvents().find(event => event.type === 'assistant/message')
    expect(assistant?.type).toBe('assistant/message')
    if (assistant?.type === 'assistant/message') {
      expect(assistant.data.message.source).toMatchObject({ provider: 'native-claude', model: 'native-1' })
      expect(assistant.data.stream).toEqual([])
    }
    expect(agent.session.snapshotEvents().some(event => event.type === 'request/header')).toBe(false)
    expect(outcomes(agent)).toEqual([{ kind: 'completed' }])
  })

  it('claims mid-step next-step input through the loop and admits it on the surface', async () => {
    globalThis.__stepExecutorClaimed = undefined
    const ctx = await harness({ mode: 'claim-on-next' })
    const agent = await nativeAgent(ctx, 'native-claim')
    send(agent, 'start native work')
    await onceEvent(agent, 'step/start')
    const steered = createUserMessage({ content: [{ type: 'text', text: 'steer now' }], source: { kind: 'user' } })
    agent.steer(steered)
    await agent.whenIdle()
    expect(texts(agent, 'user/message')).toEqual(['start native work', 'steer now'])
    expect(globalThis.__stepExecutorClaimed).toEqual([steered.id])
    expect(agent.inbox.nextStep).toHaveLength(0)
    expect(outcomes(agent)).toEqual([{ kind: 'completed' }])
    // The claim capability is scoped to the exact execute call.
    const retained = globalThis.__stepExecutorInput
    if (retained === undefined) throw new Error('missing retained executor input')
    expect(() => retained.claimNextStep()).toThrow(/outside its external step/u)
  })

  it('maps a native max-tokens step to the sticky turn ending', async () => {
    const ctx = await harness({ outcome: 'max-tokens' })
    const agent = await nativeAgent(ctx, 'native-max-tokens')
    send(agent, 'task')
    await agent.whenIdle()
    expect(outcomes(agent)).toEqual([{ kind: 'max-tokens' }])
  })

  it('records an executor failure as a structured turn error', async () => {
    const ctx = await harness({ mode: 'throw', message: 'native blew up' })
    const agent = await nativeAgent(ctx, 'native-failure')
    const errors: unknown[] = []
    ctx.on('agent/error', ({ error }) => { errors.push(error) })
    send(agent, 'task')
    await agent.whenIdle()
    expect(outcomes(agent)).toEqual([{ kind: 'error', error: { message: 'native blew up', code: 'UNKNOWN' } }])
    expect(errors).toHaveLength(1)
  })

  it('records an aborted native step as an aborted turn', async () => {
    const ctx = await harness({ mode: 'wait-abort' })
    const agent = await nativeAgent(ctx, 'native-abort')
    send(agent, 'long task')
    await onceEvent(agent, 'step/start')
    agent.cancel({ kind: 'user' })
    await agent.whenIdle()
    expect(outcomes(agent)).toEqual([{ kind: 'aborted', reason: { kind: 'user' } }])
  })

  it('does not attach a host-realm service named agentStepExecutor', async () => {
    const ctx = await harness(null)
    let hostCalls = 0
    ctx.provide('agentStepExecutor', {
      execute: async () => {
        hostCalls += 1
        return { kind: 'completed' as const }
      },
    })
    const agent = await nativeAgent(ctx, 'native-unscoped')
    send(agent, 'task')
    await agent.whenIdle()
    expect(hostCalls).toBe(0)
    // Without a preset-scoped executor or model route the model loop fails
    // loudly instead of silently running another Agent's executor.
    expect(outcomes(agent)).toEqual([{
      kind: 'error',
      error: { message: 'agent "native-unscoped" has no provider/model: set AgentOptions.provider and AgentOptions.model or record a model selection', code: 'UNKNOWN' },
    }])
  })
})
