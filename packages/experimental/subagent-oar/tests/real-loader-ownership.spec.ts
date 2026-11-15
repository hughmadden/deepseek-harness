/**
 * Real Loader + Agent Preset Registry ownership test.
 *
 * Two production Agents select one preset whose isolated group mounts the
 * production OAR executor service. Disposing one `ctx.agents.create` handle must
 * revoke only that Agent's native session through the per-Agent map and
 * `agent.ctx.effect`; the sibling keeps its activation and executes another turn.
 * A test fixture replaces only the external OAR runtime with OAR's scripted one.
 * @module dsh-experimental-subagent-oar/tests/real-loader-ownership
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Group from '@deepseek-ai/cordis-plugin-group'
import type { Agent, AgentStepExecutionInput } from '@deepseek-ai/dsh-agent'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'

const EXECUTOR_ROW = new URL('./fixtures/real-loader-native-executor.js', import.meta.url).href

declare global {
  var __realLoaderOwnership: OwnershipEvidence | undefined
}

interface OwnershipEvidence {
  readonly sessions: string[]
  readonly disposed: string[]
}

function evidence(): OwnershipEvidence {
  globalThis.__realLoaderOwnership ??= { sessions: [], disposed: [] }
  return globalThis.__realLoaderOwnership
}

async function harness(): Promise<Context> {
  const ctx = new Context()
  ctx.baseUrl = new URL('./fixtures/', import.meta.url).href
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  const root = await mkdtemp(join(tmpdir(), 'dsh-real-loader-ownership-'))
  const persistence = await ctx.plugin(JsonlSessionPersistence, { root })
  onTestFinished(async () => {
    await persistence.dispose()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  await ctx.plugin(Loader)
  ctx.loader.builtins.group = Group
  await ctx.plugin(AgentPresetRegistry, { default: 'native' })
  await ctx.plugin({
    inject: ['agentPresets'],
    async* apply(child: Context) {
      yield await child.agentPresets.register({
        id: 'native',
        plugins: [{
          id: 'native-executor-group',
          name: 'cordis:group',
          group: true,
          isolate: { agentStepExecutor: true },
          config: [{ id: 'native-executor', name: EXECUTOR_ROW }],
        }],
      })
    },
  })
  await mountAgentLoopTestHarness(ctx)
  onTestFinished(() => ctx.fiber.dispose())
  return ctx
}

function input(): AgentStepExecutionInput {
  return {
    turn: 1,
    step: 1,
    messages: [],
    signal: new AbortController().signal,
    claimNextStep: () => ({ messages: [] }),
    onNextStep: () => () => {},
  }
}

async function run(ctx: Context, agent: Agent, text: string): Promise<void> {
  const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
  agent.session.append('user/message', message, { surfaceOp: 'append' })
  const executor = ctx.get('agentPresets')?.serviceFor(agent, 'agentStepExecutor')
  if (executor === undefined) throw new Error('preset did not resolve agentStepExecutor')
  await executor.execute(agent, input())
}

function bindingOf(agent: Agent): string | undefined {
  const binding = agent.session.snapshotEvents().find(event => event.type === 'native/agent-binding')
  return binding?.type === 'native/agent-binding' ? binding.data.nativeSessionId : undefined
}

describe('real Loader preset ownership', () => {
  it('disposes one Agent handle without disturbing its sibling', async () => {
    const ctx = await harness()
    const create = (id: string) => ctx.agents.create({
      sessionId: SessionId(id),
      setup: async (agentCtx: Context) => { await ctx.agentPresets.mount(agentCtx, 'native') },
    })
    const handleA = await create('real-loader-a')
    const handleB = await create('real-loader-b')
    await run(ctx, handleA.agent, 'a1')
    await run(ctx, handleB.agent, 'b1')
    const idA = bindingOf(handleA.agent)
    const idB = bindingOf(handleB.agent)
    expect(idA).toBeDefined()
    expect(idB).toBeDefined()
    expect(idA).not.toBe(idB)
    expect(evidence().sessions).toContain(idA)
    expect(evidence().sessions).toContain(idB)

    await handleA.dispose()
    expect(evidence().disposed).toContain(idA)
    expect(evidence().disposed).not.toContain(idB)

    await run(ctx, handleB.agent, 'b2')
    expect(bindingOf(handleB.agent)).toBe(idB)
    const assistant = handleB.agent.session.snapshotEvents().filter(event => event.type === 'assistant/message')
    expect(assistant).toHaveLength(2)
    await handleB.dispose()
    expect(evidence().disposed).toContain(idB)
  })
})
