import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentService from '@deepseek-ai/dsh-subagent'
import * as SubagentFork from '@deepseek-ai/dsh-subagent-fork-in-process'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { MockAdapter } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { mountWorkingDirectoryFixture } from '../../../subagent/subagent/tests/working-directory-fixture.ts'
import TeamService from '../src/index.ts'
import * as nativeContext from '../src/native-context.ts'
import { TEAM_NATIVE_MEMBER_TOOL_NAMES } from '../src/native-tools.ts'
import { TestSessionQuery } from './test-session-query.ts'

const SIGNAL = new AbortController().signal
const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function setup(script: ConstructorParameters<typeof MockAdapter>[0] = []) {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await mountWorkingDirectoryFixture(ctx)
  const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-native-context-'))
  roots.push(storageRoot)
  await ctx.plugin(JsonlSessionPersistence, { root: storageRoot })
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentService)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  await ctx.plugin(SubagentFork, { providerName: 'fork' })
  await ctx.plugin(TeamService)
  const adapter = new MockAdapter(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  const lead = await ctx.agentLoop.create(SessionId('native-context-lead'), { provider: 'mock', model: 'mock' })
  return { ctx, lead }
}

function content(text: string) {
  return [{ type: 'text' as const, text }]
}

async function spawnMember(ctx: Context, lead: Agent, name: string): Promise<Agent> {
  const result = await ctx.agentTeams.spawnTeammate(lead, {
    name,
    description: `${name} responsibility`,
    prompt: content(`${name} initial`),
    context: 'fresh',
    provider: 'spawn',
    signal: SIGNAL,
  })
  return vi.waitFor(() => {
    const agent = ctx.agents.get(result.member.id)
    expect(agent?.status).toBe('running')
    return agent!
  }, { timeout: 5_000 })
}

describe('native Team contribution adapter', () => {
  it('provides teammate-only tools and identity text for the exact live Agent', async () => {
    const { ctx, lead } = await setup(['hang'])
    const member = await spawnMember(ctx, lead, 'reviewer')
    const realm = ctx.isolate('nativeExecutionContext')
    await realm.plugin(nativeContext)

    const contribution = realm.get('nativeExecutionContext')
    expect(contribution).toBeDefined()
    if (contribution === undefined) throw new Error('nativeExecutionContext was not provided')
    expect(contribution.tools?.(member).map(tool => tool.name)).toEqual([...TEAM_NATIVE_MEMBER_TOOL_NAMES])
    expect(contribution.instructions?.(member)).toContain('Only the Lead creates and interrupts teammates')
    expect(contribution.systemPrompt?.(member)).toContain('You are teammate "reviewer".')

    // A native Lead receives the common peer tools plus role-appropriate Lead
    // guidance; the host-owned Lead tools arrive through the service contribution.
    expect(contribution.tools?.(lead).map(tool => tool.name)).toEqual([...TEAM_NATIVE_MEMBER_TOOL_NAMES])
    expect(contribution.instructions?.(lead)).toContain('You are the Team Lead named "lead"')
    expect(contribution.systemPrompt?.(lead)).toContain('You are the Team Lead named "lead"')

    // A registered host contribution is projected to the Lead and never to a member.
    ctx.provide('teamNativeLeadTools', {
      forAgent: (agent: Agent) => ctx.agentTeams.tryMembership(agent)?.role === 'lead'
        ? [{
          name: 'spawn_teammate',
          description: 'Create one named, durable teammate. Only the Team Lead may call this tool.',
          inputSchema: { type: 'object', additionalProperties: false, properties: {} },
          handler: () => Promise.resolve('{}'),
        }]
        : [],
    })
    expect(contribution.tools?.(lead).map(tool => tool.name)).toEqual([...TEAM_NATIVE_MEMBER_TOOL_NAMES, 'spawn_teammate'])
    expect(contribution.tools?.(member).map(tool => tool.name)).toEqual([...TEAM_NATIVE_MEMBER_TOOL_NAMES])

    // A provider-owned child outside the durable roster receives no Team tools.
    const started = await ctx.subagents.startActivation({
      delivery: 'caller',
      provider: 'spawn',
      label: 'ordinary child',
      request: { prompt: content('standalone task'), parent: lead },
      signal: SIGNAL,
    })
    const orphan = await vi.waitFor(() => {
      const agent = ctx.agents.get(started.childId)
      expect(agent).toBeDefined()
      return agent!
    }, { timeout: 5_000 })
    expect(contribution.tools?.(orphan)).toEqual([])
    expect(contribution.instructions?.(orphan)).toBeUndefined()
    expect(contribution.systemPrompt?.(orphan)).toBeUndefined()
  })

  it('withdraws the service with its preset scope', async () => {
    const { ctx, lead } = await setup(['hang'])
    const member = await spawnMember(ctx, lead, 'reviewer')
    const realm = ctx.isolate('nativeExecutionContext')
    await realm.plugin(nativeContext)
    const contribution = realm.get('nativeExecutionContext')
    expect(contribution).toBeDefined()
    if (contribution === undefined) throw new Error('nativeExecutionContext was not provided')
    expect(contribution.tools?.(member)).toHaveLength(TEAM_NATIVE_MEMBER_TOOL_NAMES.length)

    await realm.fiber.dispose()
    expect(realm.get('nativeExecutionContext')).toBeUndefined()
  })
})
