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
import { foldSubagentDescriptor } from '@deepseek-ai/dsh-subagent'
import * as SubagentFork from '@deepseek-ai/dsh-subagent-fork-in-process'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { MockAdapter } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { mountWorkingDirectoryFixture } from '../../../subagent/subagent/tests/working-directory-fixture.ts'
import TeamService from '../src/index.ts'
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
  const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-team-composition-'))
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
  const lead = await ctx.agentLoop.create(SessionId('composition-lead'), { provider: 'mock', model: 'mock' })
  return { ctx, lead }
}

function content(text: string) {
  return [{ type: 'text' as const, text }]
}

async function waitRunning(ctx: Context, id: SessionId): Promise<Agent> {
  return vi.waitFor(() => {
    const agent = ctx.agents.get(id)
    expect(agent?.status).toBe('running')
    return agent!
  }, { timeout: 5_000 })
}

describe('Team spawn composition forwarding', () => {
  it('forwards child agentOptions through activation and records them durably', async () => {
    const { ctx, lead } = await setup(['hang'])
    const result = await ctx.agentTeams.spawnTeammate(lead, {
      name: 'alt-route',
      description: 'alternative route',
      prompt: content('stay available'),
      context: 'fresh',
      provider: 'spawn',
      agentOptions: { provider: 'mock', model: 'mock-alt' },
      signal: SIGNAL,
    })
    const child = await waitRunning(ctx, result.member.id)
    expect(child.options.model).toBe('mock-alt')
    expect(ctx.agentTeams.listMembers(lead).find(row => row.name === 'alt-route')).toMatchObject({
      model: 'mock-alt',
    })

    const handle = await ctx.sessionPersistence.open(result.member.id, 'read')
    try {
      const { events } = await handle.read()
      const descriptor = foldSubagentDescriptor(events)
      expect(descriptor).toMatchObject({ mode: 'continuable', provider: 'spawn', agentModel: 'mock-alt' })
    } finally {
      await handle.close()
    }
  })

  it('forwards child agentPreset and fails loud when no preset roster is composed', async () => {
    const { ctx, lead } = await setup()
    await expect(ctx.agentTeams.spawnTeammate(lead, {
      name: 'native-worker',
      description: 'native teammate',
      prompt: content('run'),
      context: 'fresh',
      provider: 'spawn',
      agentPreset: 'native-claude',
      signal: SIGNAL,
    })).rejects.toThrow('agent-presets service')
    expect(ctx.agentTeams.listMembers(lead).find(row => row.name === 'native-worker'))
      .toMatchObject({ status: 'failed' })
  })

  it('rejects an independent preset on a fork-context provider through the subagent capability gate', async () => {
    const { ctx, lead } = await setup()
    await expect(ctx.agentTeams.spawnTeammate(lead, {
      name: 'forked-native',
      description: 'invalid composition',
      prompt: content('run'),
      context: 'fork',
      provider: 'fork',
      agentPreset: 'native-claude',
      signal: SIGNAL,
    })).rejects.toThrow('does not support independent agent preset selection')
    expect(ctx.agentTeams.listMembers(lead).find(row => row.name === 'forked-native'))
      .toMatchObject({ status: 'failed' })
  })
})
