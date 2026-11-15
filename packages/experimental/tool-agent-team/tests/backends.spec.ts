import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import SubagentService from '@deepseek-ai/dsh-subagent'
import * as SubagentFork from '@deepseek-ai/dsh-subagent-fork-in-process'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { MockAdapter } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { mountWorkingDirectoryFixture } from '../../../subagent/subagent/tests/working-directory-fixture.ts'
import TeamService from '../../agent-team/src/index.ts'
import { resolveConfig } from '../src/backends.ts'
import * as toolTeam from '../src/index.ts'
import type { Config } from '../src/index.ts'

const SIGNAL = new AbortController().signal

class TestSessionQuery extends SessionQueryEngine {
  override searchSessions(): Promise<never> {
    return Promise.reject(new Error('session search is not configured in this test'))
  }

  override searchEvents(): Promise<never> {
    return Promise.reject(new Error('event search is not configured in this test'))
  }
}

const roots: string[] = []
const contexts: Context[] = []
let callNumber = 0

afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function setup(script: ConstructorParameters<typeof MockAdapter>[0], config: Config = {}) {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await mountWorkingDirectoryFixture(ctx)
  const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-team-backends-'))
  roots.push(storageRoot)
  await ctx.plugin(JsonlSessionPersistence, { root: storageRoot })
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentService)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  await ctx.plugin(SubagentFork, { providerName: 'fork' })
  await ctx.plugin(TeamService)
  await ctx.plugin(toolTeam, config)
  const adapter = new MockAdapter(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  const lead = await ctx.agentLoop.create(SessionId('backend-lead'), { provider: 'mock', model: 'mock' })
  return { ctx, lead }
}

function execute(ctx: Context, agent: Agent | undefined, name: string, args: unknown) {
  return executeToolFixture(ctx, {
    callId: ToolCallId(`backend-call-${++callNumber}`),
    name,
    arguments: args,
    signal: SIGNAL,
    ...agent === undefined ? {} : { agent },
  })
}

function text(result: Awaited<ReturnType<typeof execute>>): string {
  return result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
}

/** Read the model-facing spawn parameter map from the Lead's scoped registry. */
function spawnProperties(ctx: Context, lead: Agent): Record<string, unknown> {
  const definition = ctx.tools.get('spawn_teammate', scopeOf(lead.ctx))
  const parameters = (definition?.parameters ?? {}) as { readonly properties?: Record<string, unknown> }
  return parameters.properties ?? {}
}

describe('configured Team backends', () => {
  it('resolves host defaults and two aliases with a bound DSH route', () => {
    const resolved = resolveConfig({
      backends: {
        'in-process': { provider: 'spawn', context: 'fresh', description: 'same-process DSH child' },
        'codex-native': {
          provider: 'spawn',
          agentPreset: 'codex-native',
          context: 'fresh',
          description: 'native Codex teammate',
          agentOptions: { provider: 'codex-native', model: 'gpt-6-codex', reasoningEffort: 'high', maxTokens: 8192 },
        },
      },
    })
    expect(resolved.interrupt).toBe(true)
    expect(resolved.freshProvider).toBe('spawn')
    expect(resolved.forkProvider).toBe('fork')
    expect([...resolved.backends.keys()]).toEqual(['in-process', 'codex-native'])
    expect(resolved.backends.get('in-process')).toEqual({
      alias: 'in-process',
      provider: 'spawn',
      context: 'fresh',
      description: 'same-process DSH child',
    })
    expect(resolved.backends.get('codex-native')).toMatchObject({
      alias: 'codex-native',
      provider: 'spawn',
      agentPreset: 'codex-native',
      context: 'fresh',
      agentOptions: {
        provider: 'codex-native',
        model: 'gpt-6-codex',
        reasoningEffort: 'high',
        maxTokens: 8192,
      },
    })
  })

  it('rejects malformed aliases, raw runtime settings, and partial routes', () => {
    expect(() => resolveConfig({ backends: { 'Bad Alias': { provider: 'spawn' } } }))
      .toThrow('must be lower-kebab-case')
    expect(() => resolveConfig({ backends: { native: { provider: 'spawn', executable: '/usr/bin/claude' } } }))
      .toThrow('does not accept "executable"')
    expect(() => resolveConfig({ backends: { native: { provider: 'spawn', configDir: '/home/user/.claude' } } }))
      .toThrow('does not accept "configDir"')
    expect(() => resolveConfig({ executable: '/usr/bin/claude' }))
      .toThrow('tool-agent-team config does not accept "executable"')
    expect(() => resolveConfig({ backends: { native: { context: 'fresh' } } }))
      .toThrow('must be a non-empty string')
    expect(() => resolveConfig({ backends: { native: { provider: 'spawn', context: 'attached' } } }))
      .toThrow('context must be fresh or fork')
    expect(() => resolveConfig({ backends: { native: { provider: 'spawn', agentOptions: { provider: 'route' } } } }))
      .toThrow('must name both provider and model')
    expect(() => resolveConfig({ backends: { native: { provider: 'spawn', agentOptions: { provider: 'r', model: 'm', account: 'first' } } } }))
      .toThrow('does not accept "account"')
    expect(() => resolveConfig({ backends: { native: { provider: 'spawn', agentOptions: { provider: 'r', model: 'm', maxTokens: 0 } } } }))
      .toThrow('maxTokens must be a positive safe integer')
    const rawInterrupt: object = { interrupt: 'false' }
    expect(() => resolveConfig(rawInterrupt)).toThrow('interrupt must be a boolean')
  })

  it('exposes configured alias names only through the creation tool schema', async () => {
    const config: Config = {
      backends: {
        'in-process': { provider: 'spawn', description: 'same-process DSH child' },
        'fork-backend': { provider: 'fork', context: 'fork', description: 'forked DSH child' },
      },
    }
    const { ctx, lead } = await setup([], config)
    const properties = spawnProperties(ctx, lead)
    const backend = properties.backend as { enum?: readonly string[]; description?: string } | undefined
    expect(backend?.enum).toEqual(['in-process', 'fork-backend'])
    expect(backend?.description).toContain('in-process (same-process DSH child)')
    // No configured backend can be replaced by a raw runtime setting.
    expect(backend?.description).not.toContain('/usr/bin')
    expect(properties).not.toHaveProperty('executable')
    expect(properties).not.toHaveProperty('agentPreset')
  })

  it('keeps the original creation schema when no backend is configured', async () => {
    const { ctx, lead } = await setup([])
    expect(spawnProperties(ctx, lead)).not.toHaveProperty('backend')
  })

  it('starts two distinct configured instances by alias and keeps default semantics when omitted', async () => {
    const config: Config = {
      backends: {
        'in-process': { provider: 'spawn', context: 'fresh', description: 'same-process DSH child' },
        'fork-backend': { provider: 'fork', context: 'fork', description: 'forked DSH child' },
      },
    }
    const { ctx, lead } = await setup(['hang', 'hang', 'hang'], config)

    const fresh = await execute(ctx, lead, 'spawn_teammate', {
      name: 'fresh-worker',
      description: 'fresh teammate',
      prompt: 'stay available',
      backend: 'in-process',
    })
    expect(fresh.isError, text(fresh)).toBe(false)
    const forked = await execute(ctx, lead, 'spawn_teammate', {
      name: 'fork-worker',
      description: 'forked teammate',
      prompt: 'stay available',
      backend: 'fork-backend',
    })
    expect(forked.isError, text(forked)).toBe(false)
    const rows = ctx.agentTeams.listMembers(lead)
    expect(rows.find(row => row.name === 'fresh-worker')).toMatchObject({ provider: 'spawn', context: 'fresh' })
    expect(rows.find(row => row.name === 'fork-worker')).toMatchObject({ provider: 'fork', context: 'fork' })

    const legacy = await execute(ctx, lead, 'spawn_teammate', {
      name: 'legacy-worker',
      description: 'omitted backend',
      prompt: 'stay available',
      context: 'fork',
    })
    expect(legacy.isError, text(legacy)).toBe(false)
    expect(ctx.agentTeams.listMembers(lead).find(row => row.name === 'legacy-worker'))
      .toMatchObject({ provider: 'fork', context: 'fork' })
  })

  it('rejects a fork request against a fresh-only backend before creating a child', async () => {
    const config: Config = {
      backends: {
        native: { provider: 'spawn', agentPreset: 'native-claude', context: 'fresh', description: 'native teammate' },
      },
    }
    const { ctx, lead } = await setup([], config)
    const rejected = await execute(ctx, lead, 'spawn_teammate', {
      name: 'contradiction',
      description: 'must not start',
      prompt: 'no run',
      backend: 'native',
      context: 'fork',
    })
    expect(rejected.isError).toBe(true)
    expect(text(rejected)).toContain('starts fresh teammates; the request asked for fork')
    expect(ctx.agentTeams.listMembers(lead).map(row => row.name)).toEqual(['lead'])
  })

  it('fails loud for an alias whose provider is not registered', async () => {
    const config: Config = {
      backends: { native: { provider: 'spawn-native', agentPreset: 'native-claude', context: 'fresh' } },
    }
    const { ctx, lead } = await setup([], config)
    const rejected = await execute(ctx, lead, 'spawn_teammate', {
      name: 'native-worker',
      description: 'native teammate',
      prompt: 'run',
      backend: 'native',
    })
    expect(rejected.isError).toBe(true)
    expect(text(rejected)).toContain('names unregistered subagent provider "spawn-native"')
  })

  it('forwards the alias preset to child activation, which fails loud without the preset service', async () => {
    const config: Config = {
      backends: { native: { provider: 'spawn', agentPreset: 'native-claude', context: 'fresh' } },
    }
    const { ctx, lead } = await setup([], config)
    const rejected = await execute(ctx, lead, 'spawn_teammate', {
      name: 'native-worker',
      description: 'native teammate',
      prompt: 'run',
      backend: 'native',
    })
    expect(rejected.isError).toBe(true)
    expect(text(rejected)).toContain('agent-presets service')
    const failed = ctx.agentTeams.listMembers(lead).find(row => row.name === 'native-worker')
    expect(failed?.status).toBe('failed')
    expect(failed?.diagnostics.join(' ')).toContain('agent-presets service')
  })

  it('keeps creation Lead-only when a backend is selected', async () => {
    const config: Config = {
      backends: {
        'in-process': { provider: 'spawn', context: 'fresh' },
        'unregistered-provider': { provider: 'spawn-native', context: 'fresh' },
      },
    }
    const { ctx, lead } = await setup(['hang', 'hang'], config)
    const spawned = await execute(ctx, lead, 'spawn_teammate', {
      name: 'worker',
      description: 'delegated work',
      prompt: 'stay available',
    })
    expect(spawned.isError, text(spawned)).toBe(false)
    const childId = ctx.agentTeams.listMembers(lead).find(row => row.name === 'worker')!.id
    const child = await vi.waitFor(() => {
      const agent = ctx.agents.get(childId)
      expect(agent?.status).toBe('running')
      return agent!
    }, { timeout: 5_000 })
    const denied = await execute(ctx, child, 'spawn_teammate', {
      name: 'nested',
      description: 'not allowed',
      prompt: 'no',
      backend: 'in-process',
    })
    expect(denied.isError).toBe(true)
    expect(text(denied)).toContain('only the Team Lead')

    // Authority is decided before host backend configuration is consulted: an
    // unknown alias must not let a non-Lead probe configured backends.
    const probe = await execute(ctx, child, 'spawn_teammate', {
      name: 'probe',
      description: 'not allowed',
      prompt: 'no',
      backend: 'unregistered-provider',
    })
    expect(probe.isError).toBe(true)
    expect(text(probe)).toContain('only the Team Lead')
    expect(text(probe)).not.toContain('unknown teammate backend')
  })
})
