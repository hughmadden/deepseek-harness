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
import {
  projectTeamNativeTools,
  TEAM_NATIVE_MEMBER_TOOL_NAMES,
  teamNativeInstructions,
  teamNativeSystemPrompt,
} from '../src/native-tools.ts'
import type { TeamNativeTool } from '../src/native-tools.ts'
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
  const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-native-tools-'))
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
  const lead = await ctx.agentLoop.create(SessionId('native-lead'), { provider: 'mock', model: 'mock' })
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

/** Parse one JSON text value without asserting a broad cast. */
function parseJson(text: string): unknown {
  return JSON.parse(text)
}

/** Invoke one projected tool and parse its JSON text result. */
async function call(tool: TeamNativeTool, input: Readonly<Record<string, unknown>> = {}): Promise<unknown> {
  return parseJson(await tool.handler(input, { signal: SIGNAL }))
}

/** Resolve one projected tool by name or fail loudly. */
function tool(tools: readonly TeamNativeTool[], name: string): TeamNativeTool {
  const found = tools.find(candidate => candidate.name === name)
  if (found === undefined) throw new Error(`projected tools have no "${name}"`)
  return found
}

async function waitNoAgent(ctx: Context, id: SessionId): Promise<void> {
  await vi.waitFor(() => { expect(ctx.agents.get(id)).toBeUndefined() }, { timeout: 5_000 })
}

describe('native Team tool projection', () => {
  it('serves the seven member tools and never a Lead-only tool', async () => {
    const { ctx, lead } = await setup(['hang'])
    const member = await spawnMember(ctx, lead, 'reviewer')

    const tools = projectTeamNativeTools(ctx, member)
    expect(tools.map(entry => entry.name)).toEqual([...TEAM_NATIVE_MEMBER_TOOL_NAMES])
    expect(tools.map(entry => entry.name)).not.toContain('spawn_teammate')
    expect(tools.map(entry => entry.name)).not.toContain('interrupt_agent')

    for (const entry of tools) {
      expect(entry.description.length).toBeGreaterThan(0)
      expect(entry.inputSchema).toMatchObject({ type: 'object', additionalProperties: false })
      const properties = (entry.inputSchema as { properties: Record<string, unknown> }).properties
      // Identity is derived from the bound Agent, so no tool accepts an identity argument.
      for (const forbidden of ['agent', 'sender', 'senderId', 'memberId', 'sessionId', 'agentPreset', 'agentOptions', 'backend']) {
        expect(properties).not.toHaveProperty(forbidden)
      }
    }
  })

  it('serves role-appropriate Lead tools and Lead guidance', async () => {
    const { ctx, lead } = await setup(['hang'])
    const contributed: TeamNativeTool = {
      name: 'spawn_teammate',
      description: 'Create one named, durable teammate. Only the Team Lead may call this tool.',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      handler: () => Promise.resolve('{}'),
    }
    // Without the host plugin's contribution a native Lead still gets the common
    // peer tools; the Lead-only tools arrive through the optional contribution.
    expect(projectTeamNativeTools(ctx, lead).map(entry => entry.name)).toEqual([...TEAM_NATIVE_MEMBER_TOOL_NAMES])
    ctx.provide('teamNativeLeadTools', {
      forAgent: (agent: Agent) =>
        ctx.agentTeams.tryMembership(agent)?.role === 'lead' ? [contributed] : [],
    })

    expect(projectTeamNativeTools(ctx, lead).map(entry => entry.name))
      .toEqual([...TEAM_NATIVE_MEMBER_TOOL_NAMES, 'spawn_teammate'])
    expect(teamNativeInstructions(lead)).toContain('You are the Team Lead named "lead"')
    expect(teamNativeInstructions(lead)).toContain('spawn_teammate and interrupt_agent')
    expect(teamNativeSystemPrompt(ctx, lead)).toContain('You are the Team Lead named "lead"')
    expect(teamNativeSystemPrompt(ctx, lead)).toContain('Only the Team Lead creates and interrupts teammates')

    // Members retain the common peer set only; the contribution never widens them.
    const member = await spawnMember(ctx, lead, 'reviewer')
    expect(projectTeamNativeTools(ctx, member).map(entry => entry.name))
      .toEqual([...TEAM_NATIVE_MEMBER_TOOL_NAMES])
    expect(teamNativeInstructions(member)).not.toContain('spawn_teammate')
    expect(teamNativeSystemPrompt(ctx, member)).not.toContain('Team Lead named')

    // The contribution is consulted per call, never cached across Agents.
    expect(projectTeamNativeTools(ctx, member).map(entry => entry.name)).toEqual([...TEAM_NATIVE_MEMBER_TOOL_NAMES])
  })

  it('derives identity from the exact bound Agent and ignores spoofed identity arguments', async () => {
    const { ctx, lead } = await setup(['hang', 'hang'])
    const reviewer = await spawnMember(ctx, lead, 'reviewer')
    const analyst = await spawnMember(ctx, lead, 'analyst')
    const tools = projectTeamNativeTools(ctx, analyst)

    await call(tool(tools, 'send_message'), {
      target: 'reviewer',
      message: 'review the change',
      // Identity spoofing fields: the projection must never read them.
      agent: lead.id,
      senderId: lead.id,
      sender: 'lead',
    })
    const accepted = reviewer.inbox.nextStep.find(message =>
      message.content.some(block => block.type === 'text' && block.text === 'review the change'))
    expect(accepted?.source).toMatchObject({ kind: 'agent-message', senderSessionId: analyst.id })

    const rows = await call(tool(tools, 'list_agents'), { agent: lead.id }) as Array<{ target: string }>
    expect(rows.map(row => row.target)).toEqual(['lead', 'reviewer', 'analyst'])
  })

  it('runs the shared task board with the member identity and current revisions', async () => {
    const { ctx, lead } = await setup(['hang'])
    const member = await spawnMember(ctx, lead, 'reviewer')
    const tools = projectTeamNativeTools(ctx, member)

    const created = await call(tool(tools, 'team_task_create'), {
      subject: 'review change',
      description: 'read the diff',
      write_scopes: ['packages/example'],
      owner: 'lead',
    }) as { id: string; revision: number; status: string; ownerName?: string }
    expect(created).toMatchObject({ revision: 1, status: 'pending' })
    expect(created.ownerName).toBeUndefined()

    const claimed = await call(tool(tools, 'team_task_update'), {
      task_id: created.id,
      expected_revision: created.revision,
      action: 'claim',
    }) as { revision: number; status: string; ownerName: string }
    expect(claimed).toMatchObject({ revision: 2, status: 'in_progress', ownerName: 'reviewer' })

    const read = await call(tool(tools, 'team_task_get'), { task_id: created.id })
    expect(read).toMatchObject({ id: created.id, revision: 2, ownerName: 'reviewer' })

    const listed = await call(tool(tools, 'team_task_list'), { owner: 'reviewer' }) as {
      tasks: Array<{ id: string }>
    }
    expect(listed.tasks.map(task => task.id)).toEqual([created.id])

    const completed = await call(tool(tools, 'team_task_update'), {
      task_id: created.id,
      expected_revision: claimed.revision,
      action: 'complete',
    }) as { status: string }
    expect(completed.status).toBe('completed')
  })

  it('rejects an already-aborted wait before the no-progress shortcut', async () => {
    const { ctx, lead } = await setup(['hang'])
    const member = await spawnMember(ctx, lead, 'reviewer')
    const tools = projectTeamNativeTools(ctx, member)

    await expect(tool(tools, 'wait_agent').handler(
      { timeout_ms: 10_000 },
      { signal: AbortSignal.abort() },
    )).rejects.toThrow()
  })

  it('reports no progress instead of waiting when no other member can run', async () => {
    const { ctx, lead } = await setup(['hang'])
    const member = await spawnMember(ctx, lead, 'reviewer')
    const result = await call(tool(projectTeamNativeTools(ctx, member), 'wait_agent'), { timeout_ms: 10_000 })
    expect(result).toMatchObject({ timedOut: false, noProgress: { reason: 'no-active-peer' } })
  })

  it('fails closed for stale and non-Team Agents, including retained handlers', async () => {
    const { ctx, lead } = await setup(['hang'])
    const member = await spawnMember(ctx, lead, 'reviewer')
    const retained = tool(projectTeamNativeTools(ctx, member), 'list_agents')
    expect(projectTeamNativeTools(ctx, member)).toHaveLength(TEAM_NATIVE_MEMBER_TOOL_NAMES.length)

    await ctx.subagents.drainChildren(lead, [member.id])
    await waitNoAgent(ctx, member.id)
    expect(projectTeamNativeTools(ctx, member)).toEqual([])
    expect(teamNativeInstructions(member)).toBeUndefined()
    expect(teamNativeSystemPrompt(ctx, member)).toBeUndefined()
    // A handler retained by a stale native session cannot keep working.
    await expect(retained.handler({}, { signal: SIGNAL })).rejects.toThrow('not a member')

    // A provider-owned child outside the durable roster is not a Team member.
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
    expect(projectTeamNativeTools(ctx, orphan)).toEqual([])
    expect(teamNativeInstructions(orphan)).toBeUndefined()
    await ctx.subagents.drainChildren(lead, [started.childId])
    await waitNoAgent(ctx, started.childId)
  })

  it('surfaces domain and cancellation failures to the native runtime', async () => {
    const { ctx, lead } = await setup(['hang'])
    const member = await spawnMember(ctx, lead, 'reviewer')
    const tools = projectTeamNativeTools(ctx, member)

    await expect(tool(tools, 'send_message').handler(
      { target: 'nobody', message: 'hello' },
      { signal: SIGNAL },
    )).rejects.toThrow('active teammate "nobody" not found')

    await expect(tool(tools, 'wait_agent').handler({ timeout_ms: 1 }, { signal: SIGNAL }))
      .rejects.toThrow()

    await expect(tool(tools, 'team_task_update').handler(
      { task_id: 'task-1', expected_revision: 9, action: 'complete' },
      { signal: SIGNAL },
    )).rejects.toThrow()

    await expect((async () => tool(tools, 'team_task_list').handler(
      { status: 'deleted' },
      { signal: SIGNAL },
    ))).rejects.toThrow('"status" must be pending, in_progress, or completed')

    await expect(tool(tools, 'send_message').handler(
      { target: 'lead', message: 'too late' },
      { signal: AbortSignal.abort() },
    )).rejects.toThrow()
  })

  it('gives the member role-aware instructions and identity', async () => {
    const { ctx, lead } = await setup(['hang'])
    const member = await spawnMember(ctx, lead, 'reviewer')

    const instructions = teamNativeInstructions(member)
    expect(instructions).toContain('Only the Lead creates and interrupts teammates')
    expect(instructions).toContain('stale version')
    expect(teamNativeSystemPrompt(ctx, member)).toBe([
      'You are teammate "reviewer".',
      'Your Team Lead is named "lead".',
      'To message your Team Lead, use send_message with target "lead".',
    ].join('\n'))
  })
})
