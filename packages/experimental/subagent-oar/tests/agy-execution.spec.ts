/** Native Antigravity startup and shared dispatch lifecycle without a signed-in CLI. */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { scriptedRuntime } from '@botiverse/oar/testing'
import type { Runtime, SessionOptions, Session as OarSession } from '@botiverse/oar'
import { Config, createOarNativeExecutor, type AgyConfig } from '../src/execution.ts'

const CONFIG: AgyConfig = {
  runtime: 'antigravity', instance: 'agy-neon', executable: '/usr/local/bin/agy',
  permissionMode: 'dangerously-skip-permissions', model: 'gemini-4-neon', effort: 'high', timeoutMs: 2000,
}

async function harness() {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  const root = mkdtempSync(join(tmpdir(), 'dsh-agy-execution-'))
  await ctx.plugin(JsonlSessionPersistence, { root })
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('agy-execution'))
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  return { ctx, agent }
}

function fakeRuntime(options: {
  model?: string
  effort?: string
  resumeId?: string
  auth?: 'logged_in' | 'logged_out' | 'unknown'
  command?: string
  openError?: Error
  turn?: Parameters<typeof scriptedRuntime>[0]['turn']
} = {}) {
  const base = scriptedRuntime({ id: 'antigravity', model: options.model ?? CONFIG.model,
    turn: options.turn ?? ((turn) => { turn.say('native answer') }) })
  const opens: SessionOptions[] = []
  const sessions: OarSession[] = []
  const installation = vi.fn(async () => ({ kind: 'available' as const, via: 'executable' as const,
    command: options.command ?? CONFIG.executable, version: '1.5.6' }))
  const runtime: Runtime = Object.assign(Object.create(base) as Runtime, {
    installation,
    authStatus: async () => ({ kind: options.auth ?? 'logged_in', source: 'agy models' }),
    session: async (installed: Parameters<Runtime['session']>[0], spec: SessionOptions) => {
      opens.push(spec)
      if (options.openError !== undefined) throw options.openError
      const { effort: _effort, ...scriptOptions } = spec
      const session = await base.session(installed, scriptOptions)
      const wrapped: OarSession = {
        ...session,
        id: spec.resume === undefined ? session.id : options.resumeId ?? spec.resume,
        effort: () => ({ value: options.effort ?? spec.effort ?? null, seq: 0 }),
      }
      // Keep the record stream's session identity intact when testing ordinary opens.
      sessions.push(wrapped)
      return wrapped
    },
  })
  return { runtime, opens, installation, sessions }
}

function input() {
  const message = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
  return { turn: 1, step: 1, messages: [message], signal: new AbortController().signal,
    claimNextStep: () => ({ messages: [] }), onNextStep: (_callback: () => void) => () => {} }
}

function binding() {
  return { version: 1 as const, runtime: 'antigravity' as const, instance: CONFIG.instance,
    executable: CONFIG.executable, permissionMode: CONFIG.permissionMode, model: CONFIG.model,
    effort: CONFIG.effort, nativeSessionId: 'persisted-native' }
}

describe('Antigravity native configuration', () => {
  it('accepts only the explicit AGY policy and rejects runtime downgrade and Claude fields', () => {
    expect(Config(CONFIG)).toEqual(CONFIG)
    expect(Config({ ...CONFIG, effort: 'xhigh' })).toMatchObject({ effort: 'xhigh' })
    for (const change of [{ runtime: 'unknown' }, { model: 'other' }, { effort: 'low' },
      { permissionMode: 'dontAsk' }, { configDir: null }, { userConfiguration: 'include' },
      { allowAmbientCredentials: true }, { launchArgs: ['--model', 'other'] }]) {
      expect(() => Config({ ...CONFIG, ...change } as never)).toThrow()
    }
    expect(() => Config({ instance: 'claude', executable: '/bin/claude', runtime: 'unknown',
      configDir: null, userConfiguration: 'include', permissionMode: 'dontAsk' } as never)).toThrow()
  })

  it('rejects a substituted runtime and invalid direct factory policy', () => {
    expect(() => createOarNativeExecutor(new Context(), CONFIG, scriptedRuntime({ turn() {} }))).toThrow(/runtime/u)
    expect(() => createOarNativeExecutor(new Context(), { ...CONFIG, executable: 'agy' }, fakeRuntime().runtime)).toThrow()
  })
})

describe('Antigravity shared native lifecycle', () => {
  it('binds confirmed selection, appends instructions, streams uncorrelated ACP-style terminal events and isolates environment', async () => {
    const { ctx, agent } = await harness()
    vi.stubEnv('DSH_PRIVATE_TOKEN', 'must-not-reach-native')
    vi.stubEnv('GOOGLE_GENAI_USE_ENTERPRISE', 'true')
    vi.stubEnv('GOOGLE_GENAI_USE_AGENT_PLATFORM', 'true')
    onTestFinished(() => { vi.unstubAllEnvs() })
    ctx.provide('nativeExecutionContext', { systemPrompt: () => 'Native instructions.' })
    const fake = fakeRuntime()
    const executor = createOarNativeExecutor(ctx, CONFIG, fake.runtime)
    onTestFinished(() => executor.dispose())
    const step = input()
    agent.session.append('user/message', step.messages[0]!, { surfaceOp: 'append' })
    await expect(executor.execute(agent, step)).resolves.toEqual({ kind: 'completed' })
    expect(fake.installation).toHaveBeenCalledWith(expect.objectContaining({
      env: expect.objectContaining({ OAR_ANTIGRAVITY_BIN: CONFIG.executable }) as Record<string, unknown>,
    }))
    expect(fake.opens[0]).toMatchObject({ model: CONFIG.model, effort: CONFIG.effort, appendSystemPrompt: 'Native instructions.',
      env: { DSH_PRIVATE_TOKEN: null, GOOGLE_GENAI_USE_ENTERPRISE: null, GOOGLE_GENAI_USE_AGENT_PLATFORM: null } })
    expect(fake.opens[0]).not.toHaveProperty('launchArgs')
    expect(fake.opens[0]).not.toHaveProperty('userConfiguration')
    const events = agent.session.snapshotEvents()
    expect(events.find(e => e.type === 'native/agent-binding')?.data).toMatchObject({ ...binding(), nativeSessionId: expect.any(String) as string })
    expect(events.find(e => e.type === 'native/agent-binding')?.data).not.toHaveProperty('configDir')
    const assistant = events.find(e => e.type === 'assistant/message')
    expect(assistant?.type === 'assistant/message' && assistant.data.message.content).toEqual([{ type: 'text', text: 'native answer' }])
    expect(events.some(e => e.type === 'request/header')).toBe(false)
    const terminal = fake.sessions[0]?.records().flatMap(record => record.kind === 'frame' ? record.body.events : []).find(e => e.kind === 'turn_ended')
    expect(terminal).not.toHaveProperty('inputId')
  })

  it.each([{ model: 'substitute' }, { effort: 'low' }, { auth: 'logged_out' as const },
    { auth: 'unknown' as const }, { command: '/different/agy' }])('refuses unverified installation or selection %j before dispatch', async (change) => {
    const { ctx, agent } = await harness()
    const turn = vi.fn()
    const executor = createOarNativeExecutor(ctx, CONFIG, fakeRuntime({ ...change, turn }).runtime)
    onTestFinished(() => executor.dispose())
    await expect(executor.execute(agent, input())).rejects.toMatchObject({
      category: 'command' in change ? 'executable-mismatch' : 'auth' in change ? 'not-logged-in' : 'native-selection-mismatch',
    })
    expect(turn).not.toHaveBeenCalled()
    expect(agent.session.snapshotEvents().some(e => e.type === 'native/agent-binding')).toBe(false)
  })

  it.each([{ effort: 'xhigh' as const }, { executable: '/different/agy' }, { instance: 'other' }])('refuses changed durable binding %j without opening a session', async (change) => {
    const { ctx, agent } = await harness()
    agent.session.append('native/agent-binding', { ...binding(), ...change })
    const fake = fakeRuntime()
    const executor = createOarNativeExecutor(ctx, CONFIG, fake.runtime)
    onTestFinished(() => executor.dispose())
    await expect(executor.execute(agent, input())).rejects.toMatchObject({ category: 'instance-mismatch' })
    expect(fake.opens).toHaveLength(0)
  })

  it('passes the exact persisted resume id and refuses a replacement native conversation', async () => {
    const { ctx, agent } = await harness()
    agent.session.append('native/agent-binding', binding())
    const fake = fakeRuntime({ resumeId: 'replacement' })
    const executor = createOarNativeExecutor(ctx, CONFIG, fake.runtime)
    onTestFinished(() => executor.dispose())
    await expect(executor.execute(agent, input())).rejects.toMatchObject({ category: 'native-session-mismatch' })
    expect(fake.opens[0]?.resume).toBe('persisted-native')
    expect(fake.opens).toHaveLength(1)
  })

  it.each(['SessionNotFoundError', 'SessionUnavailableError'])('never creates another conversation after native resume fails with %s', async (name) => {
    const { ctx, agent } = await harness()
    agent.session.append('native/agent-binding', binding())
    const error = new Error('private native diagnostics')
    error.name = name
    const fake = fakeRuntime({ openError: error })
    const executor = createOarNativeExecutor(ctx, CONFIG, fake.runtime)
    onTestFinished(() => executor.dispose())
    await expect(executor.execute(agent, input())).rejects.toMatchObject({ stage: 'resume',
      category: name === 'SessionNotFoundError' ? 'missing' : 'unavailable' })
    expect(fake.opens).toHaveLength(1)
    expect(fake.opens[0]?.resume).toBe('persisted-native')
  })

  it('resumes the exact native conversation without changing the durable binding', async () => {
    const { ctx, agent } = await harness()
    agent.session.append('native/agent-binding', binding())
    const fake = fakeRuntime()
    const executor = createOarNativeExecutor(ctx, CONFIG, fake.runtime)
    onTestFinished(() => executor.dispose())
    await expect(executor.execute(agent, input())).resolves.toEqual({ kind: 'completed' })
    expect(fake.opens[0]?.resume).toBe('persisted-native')
    expect(agent.session.snapshotEvents().filter(e => e.type === 'native/agent-binding')).toHaveLength(1)
  })

  it('attaches credential-free stdio tools and revokes their socket on executor disposal', async () => {
    const { ctx, agent } = await harness()
    ctx.provide('nativeExecutionContext', { tools: () => [{ name: 'list_agents', description: 'List peers',
      inputSchema: { type: 'object' }, handler: async () => '[]' }] })
    const fake = fakeRuntime()
    const executor = createOarNativeExecutor(ctx, CONFIG, fake.runtime)
    onTestFinished(() => executor.dispose())
    await executor.execute(agent, input())
    const server = fake.opens[0]?.mcpServers?.[0]
    expect(server).toBeDefined()
    if (server === undefined || !('command' in server)) throw new Error('stdio server expected')
    expect(server).not.toHaveProperty('headers')
    expect(server.env).toEqual({})
    expect(server).not.toHaveProperty('url')
    const socket = server.args?.at(-1)
    if (socket === undefined) throw new Error('socket path expected')
    expect(existsSync(socket)).toBe(true)
    await executor.dispose()
    expect(existsSync(socket)).toBe(false)
  })

  it('leaves concurrent input in the durable next-step inbox instead of superseding the ACP prompt', async () => {
    const { ctx, agent } = await harness()
    const begun = Promise.withResolvers<undefined>()
    const finish = Promise.withResolvers<undefined>()
    const fake = fakeRuntime({ turn: async (turn) => { begun.resolve(undefined); await finish.promise; turn.say('finished') } })
    const executor = createOarNativeExecutor(ctx, CONFIG, fake.runtime)
    onTestFinished(() => executor.dispose())
    const claim = vi.fn(() => ({ messages: input().messages }))
    let notify = () => {}
    const running = executor.execute(agent, { ...input(), claimNextStep: claim,
      onNextStep: (callback) => { notify = callback; return () => {} } })
    await begun.promise
    notify()
    finish.resolve(undefined)
    await expect(running).resolves.toEqual({ kind: 'completed' })
    expect(claim).not.toHaveBeenCalled()
    expect(fake.sessions[0]?.records().some(record => record.kind === 'request' && record.body.kind === 'steer')).toBe(false)
  })
})
