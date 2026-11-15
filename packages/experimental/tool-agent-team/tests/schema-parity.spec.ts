import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentService from '@deepseek-ai/dsh-subagent'
import * as SubagentFork from '@deepseek-ai/dsh-subagent-fork-in-process'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { MockAdapter } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { mountWorkingDirectoryFixture } from '../../../subagent/subagent/tests/working-directory-fixture.ts'
import TeamService from '../../agent-team/src/index.ts'
import {
  projectTeamNativeTools,
  TEAM_NATIVE_COMMON_TOOL_NAMES,
  TEAM_NATIVE_MEMBER_TOOL_NAMES,
} from '../../agent-team/src/native-tools.ts'
import * as toolTeam from '../src/index.ts'

const SIGNAL = new AbortController().signal
const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function content(text: string) {
  return [{ type: 'text' as const, text }]
}

interface HostProperty {
  readonly type?: string
  readonly enum?: readonly unknown[]
  readonly description?: string
  readonly required?: true
}

/** Normalize one host parameter map to the facts the native schema must match. */
function hostFields(definition: { readonly parameters: Record<string, unknown> }): Map<string, {
  readonly type?: string
  readonly enum?: readonly unknown[]
  readonly description?: string
}> {
  const properties = (definition.parameters as { readonly properties?: Record<string, HostProperty> })
    .properties ?? {}
  return new Map(Object.entries(properties).map(([name, spec]) => [
    name,
    {
      ...spec.type === undefined ? {} : { type: spec.type },
      ...spec.enum === undefined ? {} : { enum: spec.enum },
      ...spec.description === undefined ? {} : { description: spec.description },
    },
  ]))
}

/** Normalize one native JSON input schema to the same facts. */
function nativeFields(schema: Readonly<Record<string, unknown>>): Map<string, {
  readonly type?: string
  readonly enum?: readonly unknown[]
  readonly description?: string
}> {
  const properties = (schema as { readonly properties?: Record<string, HostProperty> }).properties ?? {}
  return new Map(Object.entries(properties).map(([name, spec]) => [
    name,
    {
      ...spec.type === undefined ? {} : { type: spec.type },
      ...spec.enum === undefined ? {} : { enum: spec.enum },
      ...spec.description === undefined ? {} : { description: spec.description },
    },
  ]))
}

function requiredHostFields(definition: { readonly parameters: Record<string, unknown> }): string[] {
  return [...((definition.parameters as { readonly required?: readonly string[] }).required ?? [])]
}

describe('native and host schema parity', () => {
  it('keeps the seven native member schemas in lockstep with the host definitions', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    await mountWorkingDirectoryFixture(ctx)
    const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-team-parity-'))
    roots.push(storageRoot)
    await ctx.plugin(JsonlSessionPersistence, { root: storageRoot })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(SubagentService)
    await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
    await ctx.plugin(SubagentFork, { providerName: 'fork' })
    await ctx.plugin(TeamService)
    await ctx.plugin(toolTeam)
    const adapter = new MockAdapter(['hang'])
    ctx.llm.registerAdapter(['mock'], adapter)
    const lead = await ctx.agentLoop.create(SessionId('parity-lead'), { provider: 'mock', model: 'mock' })

    const spawned = await ctx.agentTeams.spawnTeammate(lead, {
      name: 'parity-worker',
      description: 'parity check',
      prompt: content('stay available'),
      context: 'fresh',
      provider: 'spawn',
      signal: SIGNAL,
    })
    const member = await vi.waitFor(() => {
      const agent: Agent | undefined = ctx.agents.get(spawned.member.id)
      expect(agent?.status).toBe('running')
      return agent!
    }, { timeout: 5_000 })

    const native = new Map(projectTeamNativeTools(ctx, member).map(tool => [tool.name, tool]))
    expect([...native.keys()]).toEqual([...TEAM_NATIVE_MEMBER_TOOL_NAMES])
    // Lead-only tools stay host-only; the native bridge never serves them.
    expect(native.has('spawn_teammate')).toBe(false)
    expect(native.has('interrupt_agent')).toBe(false)

    for (const [name, tool] of native) {
      const definition = ctx.tools.get(name, scopeOf(member.ctx))
      if (definition === undefined) throw new Error(`host registry has no "${name}"`)
      // Field names, types, enums, and the model-facing descriptions stay identical.
      expect(nativeFields(tool.inputSchema)).toEqual(hostFields(definition))
      expect((tool.inputSchema as { readonly required?: readonly string[] }).required ?? [])
        .toEqual(requiredHostFields(definition))
    }
  })

  it('keeps native Lead creation and interruption schemas in lockstep with the host definitions', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    await mountWorkingDirectoryFixture(ctx)
    const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-team-lead-parity-'))
    roots.push(storageRoot)
    await ctx.plugin(JsonlSessionPersistence, { root: storageRoot })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(SubagentService)
    await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
    await ctx.plugin(SubagentFork, { providerName: 'fork' })
    await ctx.plugin(TeamService)
    await ctx.plugin(toolTeam)
    const adapter = new MockAdapter(['hang'])
    ctx.llm.registerAdapter(['mock'], adapter)
    const lead = await ctx.agentLoop.create(SessionId('parity-native-lead'), { provider: 'mock', model: 'mock' })

    const native = new Map(projectTeamNativeTools(ctx, lead).map(tool => [tool.name, tool]))
    expect([...native.keys()]).toEqual([...TEAM_NATIVE_COMMON_TOOL_NAMES, 'spawn_teammate', 'interrupt_agent'])
    for (const name of ['spawn_teammate', 'interrupt_agent']) {
      const definition = ctx.tools.get(name, scopeOf(lead.ctx))
      if (definition === undefined) throw new Error(`host registry has no "${name}"`)
      const nativeTool = native.get(name)
      if (nativeTool === undefined) throw new Error(`native projection has no "${name}"`)
      expect(nativeFields(nativeTool.inputSchema)).toEqual(hostFields(definition))
      expect((nativeTool.inputSchema as { readonly required?: readonly string[] }).required ?? [])
        .toEqual(requiredHostFields(definition))
      expect(nativeTool.description).toBe(definition.description)
    }

    // Members keep the common peer set and can never reach the Lead-only tools.
    const spawned = await ctx.agentTeams.spawnTeammate(lead, {
      name: 'parity-lead-worker',
      description: 'parity check',
      prompt: content('stay available'),
      context: 'fresh',
      provider: 'spawn',
      signal: SIGNAL,
    })
    const member: Agent = await vi.waitFor(() => {
      const agent = ctx.agents.get(spawned.member.id)
      expect(agent?.status).toBe('running')
      return agent!
    }, { timeout: 5_000 })
    expect(projectTeamNativeTools(ctx, member).map(tool => tool.name)).toEqual([...TEAM_NATIVE_MEMBER_TOOL_NAMES])
  })
})
