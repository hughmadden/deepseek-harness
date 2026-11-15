/**
 * Native execution acquisition failure: every stage after the served MCP
 * endpoint is acquired must close it (and any late native session) before the
 * failure surfaces, so a failed open never leaks a loopback tool endpoint or a
 * native process.
 * @module dsh-experimental-subagent-oar/tests/execution-acquisition
 */
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { scriptedRuntime } from '@botiverse/oar/testing'
import type { Runtime, Session as OarSession } from '@botiverse/oar'
import { createOarClaudeExecutor, type Config } from '../src/execution.ts'

const mocks = vi.hoisted(() => ({
  serveMcpTools: vi.fn(),
  closeEndpoint: vi.fn(async () => {}),
  setTools: vi.fn(),
}))

vi.mock('@botiverse/oar', async importOriginal => ({
  ...await importOriginal<typeof import('@botiverse/oar')>(),
  serveMcpTools: mocks.serveMcpTools,
}))

mocks.serveMcpTools.mockImplementation(async () => ({
  server: {
    name: 'dsh-team',
    type: 'http' as const,
    url: 'http://127.0.0.1:65535/mcp',
    headers: { Authorization: `Bearer ${'x'.repeat(32)}` },
  },
  setTools: mocks.setTools,
  close: mocks.closeEndpoint,
}))

const CONFIG = {
  instance: 'claude-work',
  executable: '/usr/local/bin/claude',
  configDir: '/home/tester/.claude',
  permissionMode: 'dontAsk',
  userConfiguration: 'exclude',
} satisfies Config

const FIRST_PARTY = {
  kind: 'logged_in' as const,
  source: 'test',
  account: { credential: 'account' as const, method: 'claude.ai', metering: 'plan' as const },
}

const API_KEY = {
  kind: 'logged_in' as const,
  source: 'test',
  account: { credential: 'api_key' as const, method: 'apiKey', metering: 'usage' as const },
}

const INSTALLED = { kind: 'available' as const, via: 'executable' as const, command: '/usr/local/bin/claude' }

/** One fake native session with observable disposal; used before a turn starts. */
function fakeSession(): {
  session: OarSession
  dispose: ReturnType<typeof vi.fn>
  prompt: ReturnType<typeof vi.fn>
  abort: ReturnType<typeof vi.fn>
} {
  const dispose = vi.fn(async () => {})
  const prompt = vi.fn(async () => ({ kind: 'accepted' as const, seq: 0, requestId: 'req' }))
  const abort = vi.fn(async () => ({ kind: 'rejected' as const }))
  const session = Object.assign(Object.create(null) as OarSession, {
    id: 'native-fake-session',
    model: () => ({ value: 'native-test' }),
    events: () => () => {},
    prompt,
    abort,
    dispose,
  })
  return { session, dispose, prompt, abort }
}

async function harness(options: { persistence?: boolean } = {}): Promise<{ ctx: Context; agent: Agent }> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  if (options.persistence !== false) {
    const root = mkdtempSync(join(tmpdir(), 'dsh-oar-acquisition-'))
    const fiber = await ctx.plugin(JsonlSessionPersistence, { root })
    onTestFinished(async () => {
      await fiber.dispose()
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    })
  }
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(SessionId('native-acquisition'))
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('nativeExecutionContext', {
    systemPrompt: () => 'system text',
    tools: () => [{
      name: 'identity',
      description: 'identity',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: async () => '[]',
    }],
  })
  return { ctx, agent }
}

function nativeInput() {
  return {
    turn: 1,
    step: 1,
    messages: [],
    signal: new AbortController().signal,
    claimNextStep: () => ({ messages: [] }),
    onNextStep: () => () => {},
  }
}

function fakeRuntime(options: {
  installation?: Runtime['installation']
  authStatus?: Runtime['authStatus']
  session?: Runtime['session']
}): Runtime {
  return Object.assign(Object.create(null) as Runtime, {
    id: 'fake-claude',
    installation: options.installation,
    authStatus: options.authStatus,
    session: options.session ?? (async () => { throw new Error('unexpected session open') }),
  })
}

function clearMocks(): void {
  mocks.serveMcpTools.mockClear()
  mocks.closeEndpoint.mockClear()
  mocks.setTools.mockClear()
}

describe('native execution acquisition cleanup', () => {
  it('touches no served endpoint when the installation probe fails', async () => {
    const { ctx, agent } = await harness()
    clearMocks()
    const runtime = fakeRuntime({ installation: async () => ({ kind: 'not_found' }), authStatus: async () => FIRST_PARTY })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    await expect(executor.execute(agent, nativeInput())).rejects.toMatchObject({ stage: 'installation', category: 'not-found' })
    expect(mocks.serveMcpTools).not.toHaveBeenCalled()
  })

  it('touches no served endpoint when the auth guard refuses', async () => {
    const { ctx, agent } = await harness()
    clearMocks()
    const runtime = fakeRuntime({ installation: async () => INSTALLED, authStatus: async () => API_KEY })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    await expect(executor.execute(agent, nativeInput())).rejects.toMatchObject({ stage: 'installation', category: 'non-first-party-credential' })
    expect(mocks.serveMcpTools).not.toHaveBeenCalled()
  })

  it('closes the served endpoint when the native session open fails', async () => {
    const { ctx, agent } = await harness()
    clearMocks()
    const runtime = fakeRuntime({
      installation: async () => INSTALLED,
      authStatus: async () => FIRST_PARTY,
      session: async () => { throw new Error('spawn refused') },
    })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    await expect(executor.execute(agent, nativeInput())).rejects.toMatchObject({ stage: 'startup', category: 'session-open-failed' })
    expect(mocks.serveMcpTools).toHaveBeenCalledTimes(1)
    expect(mocks.closeEndpoint).toHaveBeenCalledTimes(1)
  })

  it('disposes a late native session and the endpoint when binding persistence does not participate', async () => {
    const { ctx, agent } = await harness({ persistence: false })
    clearMocks()
    const { session, dispose, prompt } = fakeSession()
    const runtime = fakeRuntime({
      installation: async () => INSTALLED,
      authStatus: async () => FIRST_PARTY,
      session: async () => session,
    })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'run' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    await expect(executor.execute(agent, nativeInput())).rejects.toMatchObject({
      stage: 'dispatch',
      category: 'persistence-unavailable',
    })
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(mocks.closeEndpoint).toHaveBeenCalledTimes(1)
    expect(prompt).not.toHaveBeenCalled()
    expect(agent.session.snapshotEvents().some(event => event.type === 'assistant/message')).toBe(false)
  })

  it('observes cancellation during a gated native open and reaps the late session', async () => {
    const { ctx, agent } = await harness()
    clearMocks()
    let release!: (value: OarSession) => void
    const gated = new Promise<OarSession>((resolve) => { release = resolve })
    const { session, dispose, prompt } = fakeSession()
    const runtime = fakeRuntime({
      installation: async () => INSTALLED,
      authStatus: async () => FIRST_PARTY,
      session: () => gated,
    })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    const controller = new AbortController()
    const running = executor.execute(agent, { ...nativeInput(), signal: controller.signal })
    await vi.waitFor(() => { expect(mocks.serveMcpTools).toHaveBeenCalledTimes(1) })
    controller.abort()
    release(session)
    await expect(running).rejects.toMatchObject({ name: 'AbortError' })
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(mocks.closeEndpoint).toHaveBeenCalledTimes(1)
    expect(prompt).not.toHaveBeenCalled()
  })

  it('observes executor disposal during a gated native open without leaking the session', async () => {
    const { ctx, agent } = await harness()
    clearMocks()
    let release!: (value: OarSession) => void
    const gated = new Promise<OarSession>((resolve) => { release = resolve })
    const { session, dispose, prompt } = fakeSession()
    const runtime = fakeRuntime({
      installation: async () => INSTALLED,
      authStatus: async () => FIRST_PARTY,
      session: () => gated,
    })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    const running = executor.execute(agent, nativeInput())
    await vi.waitFor(() => { expect(mocks.serveMcpTools).toHaveBeenCalledTimes(1) })
    await executor.dispose()
    release(session)
    await expect(running).rejects.toMatchObject({ name: 'AbortError' })
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(prompt).not.toHaveBeenCalled()
    expect(mocks.closeEndpoint).toHaveBeenCalledTimes(1)
  })

  it('times out a hanging native prompt without waiting for runtime cooperation', async () => {
    const { ctx, agent } = await harness()
    clearMocks()
    const { session, abort, dispose } = fakeSession()
    Object.assign(session, { prompt: () => new Promise<never>(() => {}) })
    const runtime = fakeRuntime({
      installation: async () => INSTALLED,
      authStatus: async () => FIRST_PARTY,
      session: async () => session,
    })
    const executor = createOarClaudeExecutor(ctx, { ...CONFIG, timeoutMs: 50 }, runtime)
    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'run' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    await expect(executor.execute(agent, nativeInput())).rejects.toMatchObject({
      name: 'NativeExecutionError',
      stage: 'timeout',
      category: 'turn-timeout',
    })
    await vi.waitFor(() => { expect(abort).toHaveBeenCalled() })
    await vi.waitFor(() => { expect(dispose).toHaveBeenCalled() })
  })

  it('records an unknown prompt handoff as ambiguous and revokes the activation', async () => {
    const { ctx, agent } = await harness()
    clearMocks()
    const { session, dispose } = fakeSession()
    Object.assign(session, { prompt: async () => { throw new Error('transport lost') } })
    const runtime = fakeRuntime({ installation: async () => INSTALLED, authStatus: async () => FIRST_PARTY, session: async () => session })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    const message = createUserMessage({ content: [{ type: 'text', text: 'run' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    await expect(executor.execute(agent, nativeInput())).rejects.toMatchObject({ name: 'NativeExecutionError', stage: 'dispatch' })
    const markers = agent.session.snapshotEvents().filter(event => event.type === 'native/input-dispatch'
      && event.data.messageId === message.id)
    expect(markers.at(-1)).toMatchObject({ data: { state: 'ambiguous' } })
    await vi.waitFor(() => { expect(dispose).toHaveBeenCalledTimes(1) })
    expect(mocks.closeEndpoint).toHaveBeenCalledTimes(1)
  })

  it('marks an admitted prompt ambiguous when cancellation lands before its markers', async () => {
    const { ctx, agent } = await harness()
    clearMocks()
    const { session, dispose } = fakeSession()
    const controller = new AbortController()
    Object.assign(session, { prompt: async () => {
      controller.abort()
      return { kind: 'accepted', seq: 0, requestId: 'req' }
    } })
    const runtime = fakeRuntime({ installation: async () => INSTALLED, authStatus: async () => FIRST_PARTY, session: async () => session })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    const message = createUserMessage({ content: [{ type: 'text', text: 'run' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    await expect(executor.execute(agent, { ...nativeInput(), signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
    const markers = agent.session.snapshotEvents().filter(event => event.type === 'native/input-dispatch'
      && event.data.messageId === message.id)
    expect(markers.map(event => event.type === 'native/input-dispatch' ? event.data.state : undefined))
      .toEqual(['dispatching', 'ambiguous'])
    await vi.waitFor(() => { expect(dispose).toHaveBeenCalled() })
    expect(mocks.closeEndpoint).toHaveBeenCalledTimes(1)
  })

  it('records ambiguity and revokes when cancellation lands during the accepted flush', async () => {
    const { ctx, agent } = await harness()
    clearMocks()
    const { session, dispose } = fakeSession()
    const runtime = fakeRuntime({ installation: async () => INSTALLED, authStatus: async () => FIRST_PARTY, session: async () => session })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    const controller = new AbortController()
    let flushes = 0
    ctx.on('session/flush', () => {
      flushes += 1
      if (flushes === 3) controller.abort()
    })
    const message = createUserMessage({ content: [{ type: 'text', text: 'run' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    await expect(executor.execute(agent, { ...nativeInput(), signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
    const markers = agent.session.snapshotEvents().filter(event => event.type === 'native/input-dispatch'
      && event.data.messageId === message.id)
    expect(markers.at(-1)).toMatchObject({ data: { state: 'ambiguous' } })
    await vi.waitFor(() => { expect(dispose).toHaveBeenCalled() })
    expect(mocks.closeEndpoint).toHaveBeenCalledTimes(1)
  })

  it('revokes the activation when accepted-marker persistence fails', async () => {
    const { ctx, agent } = await harness()
    clearMocks()
    const { session, dispose } = fakeSession()
    const runtime = fakeRuntime({ installation: async () => INSTALLED, authStatus: async () => FIRST_PARTY, session: async () => session })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    let flushes = 0
    ctx.on('session/flush', () => {
      flushes += 1
      if (flushes === 3) throw new Error('disk full')
    })
    const message = createUserMessage({ content: [{ type: 'text', text: 'run' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    await expect(executor.execute(agent, nativeInput())).rejects.toMatchObject({ name: 'NativeExecutionError', category: 'persistence-failed' })
    await vi.waitFor(() => { expect(dispose).toHaveBeenCalledTimes(1) })
    expect(mocks.closeEndpoint).toHaveBeenCalledTimes(1)
  })

  it('revokes a late served endpoint before reporting a cancelled acquisition', async () => {
    const { ctx, agent } = await harness()
    clearMocks()
    let release!: (value: unknown) => void
    const gated = new Promise((resolve) => { release = resolve })
    mocks.serveMcpTools.mockImplementationOnce(async () => gated)
    const runtime = fakeRuntime({ installation: async () => INSTALLED, authStatus: async () => FIRST_PARTY })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    const controller = new AbortController()
    const running = executor.execute(agent, { ...nativeInput(), signal: controller.signal })
    await vi.waitFor(() => { expect(mocks.serveMcpTools).toHaveBeenCalledTimes(1) })
    controller.abort()
    release({
      server: {
        name: 'dsh-team', type: 'http' as const, url: 'http://127.0.0.1:65535/mcp',
        headers: { Authorization: `Bearer ${'x'.repeat(32)}` },
      },
      setTools: mocks.setTools,
      close: mocks.closeEndpoint,
    })
    await expect(running).rejects.toMatchObject({ name: 'AbortError' })
    expect(mocks.closeEndpoint).toHaveBeenCalledTimes(1)
  })

  it('bounds open-failure teardown even when close and dispose never settle', async () => {
    const { ctx, agent } = await harness({ persistence: false })
    clearMocks()
    mocks.serveMcpTools.mockImplementationOnce(async () => ({
      server: {
        name: 'dsh-team', type: 'http' as const, url: 'http://127.0.0.1:65535/mcp',
        headers: { Authorization: `Bearer ${'x'.repeat(32)}` },
      },
      setTools: mocks.setTools,
      close: () => new Promise(() => {}),
    }))
    const { session } = fakeSession()
    Object.assign(session, { dispose: () => new Promise(() => {}) })
    const runtime = fakeRuntime({ installation: async () => INSTALLED, authStatus: async () => FIRST_PARTY, session: async () => session })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    const started = Date.now()
    await expect(executor.execute(agent, nativeInput())).rejects.toMatchObject({
      name: 'NativeExecutionError',
      category: 'persistence-unavailable',
    })
    expect(Date.now() - started).toBeLessThan(6_000)
  }, 10_000)

  it('pre-approves exactly the served native Team tools', async () => {
    const { ctx, agent } = await harness()
    clearMocks()
    const opened: unknown[] = []
    const base = scriptedRuntime({ turn: () => {} })
    const runtime = fakeRuntime({
      installation: async () => INSTALLED,
      authStatus: async () => FIRST_PARTY,
      session: async (installation, options) => {
        opened.push(options)
        return await base.session(installation, options)
      },
    })
    const executor = createOarClaudeExecutor(ctx, { ...CONFIG, timeoutMs: 2_000 }, runtime)
    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'run' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    await expect(executor.execute(agent, nativeInput())).resolves.toEqual({ kind: 'completed' })
    const launchArgs = (opened[0] as { launchArgs?: string[] }).launchArgs ?? []
    expect(launchArgs).toContain('--allowedTools')
    const allowed = launchArgs[launchArgs.indexOf('--allowedTools') + 1]
    expect(allowed).toBe('mcp__dsh-team__identity')
    expect(allowed).not.toContain('*')
    expect(launchArgs).not.toContain('--dangerously-skip-permissions')
  })

  it('keeps the served endpoint until disposal after a successful step, then revokes it', async () => {
    const { ctx, agent } = await harness()
    clearMocks()
    const base = scriptedRuntime({ turn: (turn) => { turn.say('native answer') } })
    const runtime = Object.assign(Object.create(base) as Runtime, {
      installation: async () => INSTALLED,
      authStatus: async () => FIRST_PARTY,
    })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'run' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    await expect(executor.execute(agent, nativeInput())).resolves.toEqual({ kind: 'completed' })
    expect(mocks.closeEndpoint).not.toHaveBeenCalled()
    await executor.dispose()
    expect(mocks.closeEndpoint).toHaveBeenCalledTimes(1)
  })
})
