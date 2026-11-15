/**
 * Provider-level native execution contract: no inherited DSH model route, no
 * structured output, and a required preset step executor that fails child
 * creation loudly instead of falling back to the default model loop.
 * @module dsh-subagent/tests/native-provider
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Group from '@deepseek-ai/cordis-plugin-group'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import SubagentRuntime from '../src/index.ts'
import { mountWorkingDirectoryFixture } from './working-directory-fixture.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  const failures: unknown[] = []
  for (const cleanup of cleanups.splice(0)) {
    try { await cleanup() } catch (error) { failures.push(error) }
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, 'native-provider test cleanup failed')
})

interface Harness {
  readonly ctx: Context
  readonly parent: Agent
  readonly childId: SessionId
}

async function harness(options: { preset?: Record<string, unknown> } = {}): Promise<Harness> {
  const ctx = new Context()
  ctx.baseUrl = new URL('./', import.meta.url).href
  await ctx.plugin(Loader)
  ctx.loader.builtins.group = Group
  await mountAgentLoopTestDependencies(ctx)
  const root = mkdtempSync(join(tmpdir(), 'dsh-subagent-native-'))
  const fiber = await ctx.plugin(JsonlSessionPersistence, { root })
  cleanups.push(async () => {
    await fiber.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  await ctx.plugin(AgentLoop, { agents: [] })
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(AgentPresetRegistry, { default: 'native' })
  await ctx.plugin({
    inject: ['agentPresets'],
    async* apply(child: Context) {
      yield await child.agentPresets.register({
        id: 'native',
        plugins: [],
        ...options.preset ?? {},
      })
    },
  })
  await ctx.plugin(SubagentRuntime)
  const parent = await ctx.agentLoop.create(SessionId('native-parent'), { provider: 'mock', model: 'mock' })
  return { ctx, parent, childId: SessionId('native-child') }
}

function start(harness: Harness, provider: string, agentPreset = 'native') {
  return harness.ctx.subagents.startActivation({
    provider,
    label: 'native teammate',
    childId: harness.childId,
    request: {
      prompt: [{ type: 'text', text: 'do the native task' }],
      parent: harness.parent,
      agentPreset,
    },
    signal: new AbortController().signal,
    delivery: 'parent',
  })
}

describe('native execution provider contract', () => {
  it('rejects a no-inherit provider that advertises agentOptions', async () => {
    const { ctx } = await harness()
    expect(() => ctx.subagents.registerProvider({
      name: 'bad-native',
      capabilities: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true },
      inheritsParentContext: false,
      inheritsParentAgentRoute: false,
      prepareContinuable: () => Promise.resolve({}),
    })).toThrow(/cannot accept agentOptions/u)
  })

  it('rejects a step-executor requirement without local child creation', async () => {
    const { ctx } = await harness()
    expect(() => ctx.subagents.registerProvider({
      name: 'bad-external',
      capabilities: { agentOptions: false, agentPreset: true, outputSchema: false, depthLimit: true },
      inheritsParentContext: false,
      requiresAgentStepExecutor: true,
      start: () => Promise.reject(new Error('never called')),
    })).toThrow(/does not create local children/u)
  })

  it('keeps the native child route-free with no structured output', async () => {
    const { ctx, parent, childId } = await harness()
    await ctx.plugin(SubagentSpawn, {
      providerName: 'spawn-native-route',
      inheritsParentAgentRoute: false,
      requiresAgentStepExecutor: false,
    })
    const provider = ctx.subagents.getProvider('spawn-native-route')
    // A route-free provider that does not require an external executor may be a
    // legitimate preset-owned DSH route, so structured output remains truthful.
    expect(provider?.capabilities).toMatchObject({ agentOptions: false, outputSchema: true })
    const activation = await ctx.subagents.startActivation({
      provider: 'spawn-native-route',
      label: 'route-free child',
      childId,
      request: {
        prompt: [{ type: 'text', text: 'route-free task' }],
        parent,
        agentPreset: 'native',
      },
      signal: new AbortController().signal,
      delivery: 'parent',
    })
    const child = ctx.agents.get(childId)
    expect(child).toBeDefined()
    expect(child?.options.provider).toBeUndefined()
    expect(child?.options.model).toBeUndefined()
    const descriptor = child?.session.snapshotEvents().find(event => event.type === 'subagent/descriptor')
    expect(descriptor?.type).toBe('subagent/descriptor')
    if (descriptor?.type === 'subagent/descriptor') {
      expect(descriptor.data).not.toHaveProperty('agentProvider')
      expect(descriptor.data).not.toHaveProperty('agentModel')
    }
    await activation.dispose()
  })

  it('fails child creation when the required preset executor is absent', async () => {
    const state = await harness()
    await state.ctx.plugin(SubagentSpawn, {
      providerName: 'spawn-native',
      inheritsParentAgentRoute: false,
      requiresAgentStepExecutor: true,
    })
    expect(state.ctx.subagents.getProvider('spawn-native')?.capabilities)
      .toMatchObject({ agentOptions: false, outputSchema: false })
    await expect(start(state, 'spawn-native')).rejects.toThrow(/EXECUTOR_UNAVAILABLE|provide agentStepExecutor/u)
    expect(state.ctx.agents.get(state.childId)).toBeUndefined()
  })
})
