/**
 * OAR native executor conformance against OAR's scripted runtime: durable
 * binding, dispatch markers, streamed text settlement, system-instruction
 * evidence, resume with the persisted native id, and fail-closed ambiguous or
 * missing resume state. No native binary, login, or provider is involved.
 * @module dsh-experimental-subagent-oar/tests/execution
 */
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { scriptedRuntime } from '@botiverse/oar/testing'
import { claudeRuntime } from '@botiverse/oar/runtimes/claude'
import type { Runtime, SessionOptions } from '@botiverse/oar'
import { nativeOarProjectionDefinition } from '../src/native-events.ts'
import {
  Config as ConfigSchema,
  createOarClaudeExecutor,
  NativeExecutionError,
  type Config,
} from '../src/execution.ts'

const CONFIG = {
  instance: 'claude-work',
  executable: '/usr/local/bin/claude',
  configDir: '/home/tester/.claude',
  permissionMode: 'dontAsk',
  userConfiguration: 'exclude',
} satisfies Config

/** Capture every session open option while delegating to a scripted runtime. */
function capturingRuntime(script: Parameters<typeof scriptedRuntime>[0]['turn']): {
  readonly runtime: Runtime
  readonly opens: SessionOptions[]
  readonly turns: () => number
} {
  let turns = 0
  const base = scriptedRuntime({ turn: (turnContext) => { turns += 1; return script(turnContext) } })
  const opens: SessionOptions[] = []
  const runtime = Object.assign(Object.create(base) as Runtime, {
    authStatus: async () => ({
      kind: 'logged_in' as const,
      source: 'test',
      account: { credential: 'account' as const, method: 'claude.ai', metering: 'plan' as const },
    }),
    session: async (installation: Parameters<Runtime['session']>[0], options: SessionOptions) => {
      opens.push(options)
      return await base.session(installation, options)
    },
  })
  return { runtime, opens, turns: () => turns }
}

async function harness(options: { persistence?: boolean } = {}): Promise<{
  ctx: Context
  agent: Agent
  create: (id: SessionId) => Promise<Agent>
}> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  if (options.persistence !== false) {
    const root = mkdtempSync(join(tmpdir(), 'dsh-oar-execution-'))
    const fiber = await ctx.plugin(JsonlSessionPersistence, { root })
    onTestFinished(async () => {
      await fiber.dispose()
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    })
  }
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(SessionId('native-execution'))
  onTestFinished(() => ctx.fiber.dispose())
  return { ctx, agent, create: id => harness.create(id) }
}

/** First session MCP entry when it is the loopback HTTP transport. */
function httpServer(servers: SessionOptions['mcpServers'] | undefined) {
  const server = servers?.[0]
  return server !== undefined && 'type' in server && server.type === 'http' ? server : undefined
}

function input(messages: readonly ReturnType<typeof createUserMessage>[], signal = new AbortController().signal) {
  return {
    turn: 1,
    step: 1,
    messages,
    signal,
    claimNextStep: () => ({ messages: [] }),
    onNextStep: () => () => {},
  }
}

function eventTypes(agent: Agent): string[] {
  return agent.session.snapshotEvents().map(event => event.type)
}

describe('native executor configuration', () => {
  it('requires a config directory choice and accepts explicit native defaults', () => {
    expect(ConfigSchema({ ...CONFIG, configDir: null })).toMatchObject({ configDir: null })
    const { configDir: _configDir, ...omitted } = CONFIG
    expect(() => { Reflect.apply(ConfigSchema, undefined, [omitted]) }).toThrow(/configDir/u)
    expect(() => ConfigSchema({ ...CONFIG, configDir: '' })).toThrow(/configDir/u)
    expect(() => ConfigSchema({ ...CONFIG, configDir: 42 } as never)).toThrow(/configDir/u)
    const { runtime } = capturingRuntime((turn) => { turn.say('unused') })
    expect(() => createOarClaudeExecutor(new Context(), { ...CONFIG, configDir: 'relative' }, runtime)).toThrow(/absolute/u)
  })

  it('requires an explicit user-configuration choice', () => {
    const invalid = {
      instance: 'claude-work',
      executable: '/usr/local/bin/claude',
      configDir: '/home/tester/.claude',
      permissionMode: 'dontAsk',
    }
    expect(() => ConfigSchema(invalid as Config)).toThrow(/userConfiguration/u)
    expect(ConfigSchema({ ...invalid, userConfiguration: 'exclude' } as Config)).toMatchObject({ userConfiguration: 'exclude' })
    expect(() => ConfigSchema({ ...invalid, userConfiguration: 'exclude', permissionMode: 'default' as Config['permissionMode'] })).toThrow(/permissionMode/u)
    expect(() => ConfigSchema({ ...invalid, userConfiguration: 'exclude', nativeToolAllowlist: 'Read' } as never)).toThrow(/nativeToolAllowlist/u)
    expect(() => ConfigSchema({ ...invalid, userConfiguration: 'exclude', nativeToolAllowlist: [1] } as never)).toThrow(/nativeToolAllowlist/u)
  })
})

describe('OAR native execution executor', () => {
  it.each([null, '/home/tester/.claude-alt'])('serves Team tools and logs the native binding with configDir %s', async (configDir) => {
    const { ctx, agent } = await harness()
    ctx.provide('nativeExecutionContext', {
      systemPrompt: () => 'You are teammate native.',
      instructions: () => 'Team tools are available.',
      tools: () => [{
        name: 'list_agents',
        description: 'List teammates.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        handler: async () => '[]',
      }],
    })
    const { runtime, opens } = capturingRuntime((turn) => { turn.say('native answer') })
    const executor = createOarClaudeExecutor(ctx, { ...CONFIG, configDir }, runtime)
    onTestFinished(() => executor.dispose())
    const message = createUserMessage({ content: [{ type: 'text', text: 'do it' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    await expect(executor.execute(agent, input([message]))).resolves.toEqual({ kind: 'completed' })
    const events = agent.session.snapshotEvents()
    const binding = events.find(event => event.type === 'native/agent-binding')
    expect(binding?.type).toBe('native/agent-binding')
    if (binding?.type === 'native/agent-binding') {
      expect(binding.data).toMatchObject({
        runtime: 'claude',
        instance: 'claude-work',
        configDir,
        nativeSessionId: expect.any(String) as string,
        permissionMode: 'dontAsk',
        userConfiguration: 'exclude',
      })
    }
    const dispatch = events.filter(event => event.type === 'native/input-dispatch').at(-1)
    expect(dispatch?.type).toBe('native/input-dispatch')
    if (dispatch?.type === 'native/input-dispatch') expect(dispatch.data.state).toBe('accepted')
    const assistant = events.find(event => event.type === 'assistant/message')
    expect(assistant?.type).toBe('assistant/message')
    if (assistant?.type === 'assistant/message') {
      expect(assistant.data.message.content).toEqual([{ type: 'text', text: 'native answer' }])
      expect(assistant.data.message.source).toEqual({ kind: 'model', provider: 'native-claude', model: expect.any(String) as string })
      expect(assistant.data.stream).toEqual([])
    }
    const instruction = events.find(event => event.type === 'native/system-instruction')
    expect(instruction?.type).toBe('native/system-instruction')
    if (instruction?.type === 'native/system-instruction') {
      expect(instruction.data.systemPrompt).toBe('You are teammate native.')
      expect(instruction.data.instructions).toBe('Team tools are available.')
    }
    expect(eventTypes(agent)).not.toContain('request/header')
    expect(opens).toHaveLength(1)
    expect(opens[0]).toMatchObject({
      env: { CLAUDE_CONFIG_DIR: configDir },
      launchArgs: ['--permission-mode', 'dontAsk', '--allowedTools', 'mcp__dsh-team__list_agents'],
      appendSystemPrompt: 'You are teammate native.',
    })
    expect(opens[0]?.mcpServers).toHaveLength(1)
    await executor.dispose()
  })

  it.each([null, '/home/tester/.claude-alt'])('applies configDir %s to real probe, auth, and session processes', async (configDir) => {
    const root = mkdtempSync(join(tmpdir(), 'native-config-'))
    onTestFinished(() => { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) })
    const script = fileURLToPath(new URL('./fixtures/environment-probe.mjs', import.meta.url))
    const executable = join(root, process.platform === 'win32' ? 'claude.cmd' : 'claude')
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
    writeFileSync(executable, process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`)
    if (process.platform !== 'win32') chmodSync(executable, 0o700)
    const capture = join(root, 'observations.jsonl')
    onTestFinished(() => { vi.unstubAllEnvs() })
    vi.stubEnv('OAR_CAPTURE_PATH', capture)
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/inherited/wrong-account')
    vi.stubEnv('ANTHROPIC_API_KEY', 'fixture-key-must-not-reach-child')
    const { ctx, agent } = await harness()
    const executor = createOarClaudeExecutor(ctx, { ...CONFIG, executable, configDir }, claudeRuntime)
    onTestFinished(() => executor.dispose())
    const message = createUserMessage({ content: [{ type: 'text', text: 'check environment' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    await expect(executor.execute(agent, input([message]))).resolves.toEqual({ kind: 'completed' })
    await executor.dispose()
    const observations = readFileSync(capture, 'utf8').trim().split('\n').map(line => JSON.parse(line) as {
      kind: string
      environment: Record<string, string | null>
    })
    expect(observations.map(entry => entry.kind)).toEqual(['probe', 'auth', 'session'])
    for (const observation of observations) {
      expect(observation.environment.CLAUDE_CONFIG_DIR).toBe(configDir)
      expect(observation.environment.ANTHROPIC_API_KEY).toBeNull()
    }
    expect(process.env.CLAUDE_CONFIG_DIR).toBe('/inherited/wrong-account')
  })

  it.each([null, '/home/tester/.claude-alt'])('resumes the persisted native session with configDir %s', async (configDir) => {
    const config = { ...CONFIG, configDir }
    const { ctx, agent } = await harness()
    const { runtime, opens } = capturingRuntime((turn) => { turn.say('first') })
    const first = createOarClaudeExecutor(ctx, config, runtime)
    const message = createUserMessage({ content: [{ type: 'text', text: 'one' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    await first.execute(agent, input([message]))
    const binding = agent.session.snapshotEvents().find(event => event.type === 'native/agent-binding')
    expect(binding).toBeDefined()
    await first.dispose()

    const second = createOarClaudeExecutor(ctx, config, runtime)
    const next = createUserMessage({ content: [{ type: 'text', text: 'two' }], source: { kind: 'user' } })
    agent.session.append('user/message', next, { surfaceOp: 'append' })
    await second.execute(agent, input([next]))
    expect(opens).toHaveLength(2)
    const opened = agent.session.snapshotEvents().find(event => event.type === 'native/agent-binding')
    if (opened?.type === 'native/agent-binding') expect(opens[1]?.resume).toBe(opened.data.nativeSessionId)
    expect(opens[0]?.userConfiguration).toBe('exclude')
    expect(opens.map(open => open.env?.CLAUDE_CONFIG_DIR)).toEqual([configDir, configDir])
    expect(binding?.data).toMatchObject({ configDir })
    await second.dispose()
  })

  it.each([
    [null, '/home/tester/.claude-alt'],
    ['/home/tester/.claude-alt', null],
    ['/home/tester/.claude', null],
  ])('rejects an account-directory switch from %s to %s before any native I/O', async (previous, configDir) => {
    const { ctx, agent } = await harness()
    agent.session.append('native/agent-binding', {
      ...CONFIG, version: 1, runtime: 'claude', nativeSessionId: 'bound-native', configDir: previous,
    })
    const { runtime, opens } = capturingRuntime((turn) => { turn.say('must not run') })
    const installation = vi.spyOn(runtime, 'installation')
    const auth = vi.spyOn(runtime, 'authStatus')
    const executor = createOarClaudeExecutor(ctx, { ...CONFIG, configDir }, runtime)
    onTestFinished(() => executor.dispose())
    const message = createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    await expect(executor.execute(agent, input([message]))).rejects.toMatchObject({
      stage: 'resume', category: 'instance-mismatch',
    })
    expect(installation).not.toHaveBeenCalled()
    expect(auth).not.toHaveBeenCalled()
    expect(opens).toHaveLength(0)
  })

  it('refuses an ambiguous previous dispatch instead of replaying it', async () => {
    const { ctx, agent } = await harness()
    const message = createUserMessage({ content: [{ type: 'text', text: 'unknown outcome' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    agent.session.append('native/input-dispatch', {
      version: 1,
      messageId: message.id,
      state: 'dispatching',
    })
    const { runtime } = capturingRuntime((turn) => { turn.say('should not run') })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    await expect(executor.execute(agent, input([message]))).rejects.toMatchObject({
      name: 'NativeExecutionError',
      stage: 'ambiguous',
    })
    const events = agent.session.snapshotEvents().filter(event => event.type === 'native/input-dispatch')
    expect(events.at(-1)?.type === 'native/input-dispatch' && events.at(-1)?.data.state).toBe('ambiguous')
  })

  it('fails closed on malformed persisted dispatch records', async () => {
    const { agent } = await harness()
    const valid = agent.session.append('native/input-dispatch', {
      version: 1,
      messageId: 'message-1' as never,
      state: 'accepted',
    })
    const state = nativeOarProjectionDefinition.init(agent.session.header, SessionLogOffset(0))
    const malformed = [
      { ...valid, data: { ...valid.data, messageId: '' } },
      { ...valid, data: { ...valid.data, state: ['accepted'] } },
      { ...valid, data: { ...valid.data, nativeInputId: 7 } },
      { ...valid, data: { ...valid.data, failure: '' } },
    ]
    for (const event of malformed) {
      expect(() => {
        Reflect.apply(nativeOarProjectionDefinition.apply, nativeOarProjectionDefinition, [state, event])
      }).toThrow(/malformed/u)
    }
  })

  it('rejects omitted, empty, and nonstring config directories in persisted bindings and checkpoints', async () => {
    const { agent } = await harness()
    const valid = agent.session.append('native/agent-binding', {
      ...CONFIG, version: 1, runtime: 'claude', nativeSessionId: 'bound-native',
    })
    const state = nativeOarProjectionDefinition.init(agent.session.header, SessionLogOffset(0))
    if (valid.data.runtime !== 'claude') throw new Error('expected Claude binding')
    const { configDir: _configDir, ...withoutDirectory } = valid.data
    for (const data of [withoutDirectory, { ...valid.data, configDir: '' }, { ...valid.data, configDir: 42 }]) {
      expect(() => {
        Reflect.apply(nativeOarProjectionDefinition.apply, undefined, [state, { ...valid, data }])
      }).toThrow(/malformed/u)
      expect(nativeOarProjectionDefinition.stateSchema.safeParse({ ...state, binding: data }).success).toBe(false)
    }
  })

  it.each([null, '/home/tester/.claude-alt'])('reads configDir %s through the projection registry after cold restore', async (configDir) => {
    const { ctx, agent } = await harness()
    const message = createUserMessage({ content: [{ type: 'text', text: 'restored prompt' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    agent.session.append('native/agent-binding', {
      version: 1,
      runtime: 'claude',
      instance: 'claude-work',
      nativeSessionId: 'native-cold',
      executable: '/usr/local/bin/claude',
      configDir,
      permissionMode: 'dontAsk',
      userConfiguration: 'exclude',
    })
    agent.session.append('native/input-dispatch', { version: 1, messageId: message.id, state: 'accepted' })
    const restoredId = SessionId('cold-restored')
    const restored = Session.fromRestore(
      restoredId,
      agent.session.snapshotEvents(),
      { ...agent.session.header, id: restoredId },
      SessionLogOffset(0),
      'shared-frozen',
    )
    const projections = ctx.get('sessionProjections')
    if (projections === undefined) throw new Error('test composition has no session projections')
    const handle = await projections.register(nativeOarProjectionDefinition)
    try {
      const state = handle.stateOf(restored)
      expect(state.binding?.nativeSessionId).toBe('native-cold')
      if (state.binding?.runtime !== 'claude') throw new Error('expected Claude binding')
      expect(state.binding.configDir).toBe(configDir)
      expect(state.dispatches).toHaveLength(1)
      expect(state.userMessages.map(entry => entry.id)).toEqual([message.id])
    } finally {
      await handle.dispose()
    }
  })

  it('restores a missing native binding as null and excludes inherited records', async () => {
    const { ctx, agent } = await harness()
    agent.session.append('native/agent-binding', {
      version: 1,
      runtime: 'claude',
      instance: 'claude-work',
      nativeSessionId: 'inherited-native',
      executable: '/usr/local/bin/claude',
      configDir: '/home/tester/.claude',
      permissionMode: 'dontAsk',
      userConfiguration: 'exclude',
    })
    const message = createUserMessage({ content: [{ type: 'text', text: 'restored prompt' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    const inheritedId = SessionId('inherited-restored')
    const inherited = Session.fromRestore(
      inheritedId,
      agent.session.snapshotEvents(),
      { ...agent.session.header, id: inheritedId, isSeeded: true },
      SessionLogOffset(1),
      'shared-frozen',
    )
    const projections = ctx.get('sessionProjections')
    if (projections === undefined) throw new Error('test composition has no session projections')
    const handle = await projections.register(nativeOarProjectionDefinition)
    try {
      const state = handle.stateOf(inherited)
      expect(state.binding).toBeNull()
      expect(state.userMessages).toHaveLength(1)
    } finally {
      await handle.dispose()
    }
  })

  it.each([null, '/home/tester/.claude-alt'])('restores cached configDir %s and rejects a truncated tail', async (configDir) => {
    const { ctx, agent } = await harness()
    const message = createUserMessage({ content: [{ type: 'text', text: 'checkpoint prompt' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    agent.session.append('native/agent-binding', {
      version: 1,
      runtime: 'claude',
      instance: 'claude-work',
      nativeSessionId: 'native-checkpoint',
      executable: '/usr/local/bin/claude',
      configDir,
      permissionMode: 'dontAsk',
      userConfiguration: 'exclude',
    })
    agent.session.append('native/input-dispatch', { version: 1, messageId: message.id, state: 'accepted' })
    const projections = ctx.get('sessionProjections')
    if (projections === undefined) throw new Error('test composition has no session projections')
    const handle = await projections.register(nativeOarProjectionDefinition)
    try {
      const checkpoint = projections.checkpoint(agent.session)
      const cachedRow = checkpoint['nativeOarExecution']
      if (cachedRow === undefined) throw new Error('checkpoint row missing')
      const stale = { ...checkpoint, nativeOarExecution: { ...cachedRow, ver: 1 } }
      expect(projections.restoreFloor(stale)).toBe(0)
      const rebuilt = projections.restore(
        stale, agent.session.snapshotEvents(), SessionLogOffset(0), agent.session.header, SessionLogOffset(0),
      )
      expect(rebuilt.checkpoint['nativeOarExecution']).toEqual(cachedRow)
      const floor = projections.restoreFloor(checkpoint)
      expect(floor).toBeDefined()
      const events = agent.session.snapshotEvents()
      const restored = projections.restore(
        checkpoint,
        events.slice(2),
        SessionLogOffset(2),
        agent.session.header,
        SessionLogOffset(0),
      )
      const row = restored.checkpoint['nativeOarExecution']
      expect(row).toBeDefined()
      const state = row === undefined ? undefined : nativeOarProjectionDefinition.stateSchema.parse(row.val)
      expect(state?.binding?.nativeSessionId).toBe('native-checkpoint')
      if (state?.binding?.runtime !== 'claude') throw new Error('expected Claude binding')
      expect(state.binding.configDir).toBe(configDir)
      expect(state?.dispatches).toHaveLength(1)
      expect(() => projections.restore(checkpoint, [], SessionLogOffset(2), agent.session.header, SessionLogOffset(0)))
        .toThrow(/re-read from seq 0/u)
      expect(nativeOarProjectionDefinition.stateSchema.safeParse({
        foldFrom: 0,
        binding: null,
        dispatches: [{ version: 1, messageId: 'm', state: ['accepted'] }],
        userMessages: [],
      }).success).toBe(false)
    } finally {
      await handle.dispose()
    }
  })

  it('rejects malformed cached user-message content during projection restore', async () => {
    const { ctx, agent } = await harness()
    const message = createUserMessage({ content: [{ type: 'text', text: 'cached' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    const projections = ctx.get('sessionProjections')
    if (projections === undefined) throw new Error('test composition has no session projections')
    const handle = await projections.register(nativeOarProjectionDefinition)
    try {
      const checkpoint = projections.checkpoint(agent.session)
      const row = checkpoint['nativeOarExecution']
      if (row === undefined) throw new Error('checkpoint row missing')
      const badCheckpoint = structuredClone(checkpoint)
      badCheckpoint['nativeOarExecution'] = {
        ver: row.ver,
        seq: SessionSeq(0),
        val: { foldFrom: 0, binding: null, dispatches: [], userMessages: [{ id: '', content: [{ type: 'text' }] }] },
      }
      expect(() => projections.restore(
        badCheckpoint,
        agent.session.snapshotEvents().slice(0, 1),
        SessionLogOffset(0),
        agent.session.header,
        SessionLogOffset(0),
      )).toThrow()
      for (const userMessages of [
        [{ id: 'm', content: [42] }],
        [{ id: 'm', content: [{ type: 'text', text: 7 }] }],
        [{ id: 'm', content: [null] }],
        [{ id: 'm', content: [{ type: 'tool-addition', toolName: 'Read' }] }],
        [{ id: 'm', content: [{ type: 'image', attachment: { attachmentId: 'a', mediaType: 'image/svg+xml', bytes: 1, width: 1, height: 1 } }] }],
      ]) {
        expect(nativeOarProjectionDefinition.stateSchema.safeParse({
          foldFrom: 0,
          binding: null,
          dispatches: [],
          userMessages,
        }).success).toBe(false)
      }
      expect(nativeOarProjectionDefinition.stateSchema.safeParse({
        foldFrom: 0,
        binding: null,
        dispatches: [],
        userMessages: [{ id: 'm', content: [{ type: 'image', attachment: { attachmentId: 'a', mediaType: 'image/png', bytes: 1, width: 1, height: 1 } }] }],
      }).success).toBe(true)
      for (const binding of [
        { version: 1, runtime: 'claude', instance: 'i', nativeSessionId: 'n', executable: '/c', configDir: '/d', permissionMode: 'dontAsk', userConfiguration: 'exclude', nativeToolAllowlist: null },
        { version: 1, runtime: 'claude', instance: 'i', nativeSessionId: 'n', executable: '/c', configDir: '/d', permissionMode: 'dontAsk', userConfiguration: 'exclude', model: '' },
        { version: 1, runtime: 'claude', instance: 'i', nativeSessionId: 'n', executable: '/c', configDir: '/d', permissionMode: 'dontAsk', userConfiguration: 'exclude', nativeToolAllowlist: ['Read', 7] },
      ]) {
        expect(nativeOarProjectionDefinition.stateSchema.safeParse({
          foldFrom: 0,
          binding,
          dispatches: [],
          userMessages: [],
        }).success).toBe(false)
      }
    } finally {
      await handle.dispose()
    }
  })

  it('restores a partial checkpoint tail read from real persistence', async () => {
    const { ctx, agent } = await harness()
    const message = createUserMessage({ content: [{ type: 'text', text: 'partial prompt' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    agent.session.append('native/agent-binding', {
      version: 1,
      runtime: 'claude',
      instance: 'claude-work',
      nativeSessionId: 'native-partial',
      executable: '/usr/local/bin/claude',
      configDir: '/home/tester/.claude',
      permissionMode: 'dontAsk',
      userConfiguration: 'exclude',
    })
    agent.session.append('native/input-dispatch', { version: 1, messageId: message.id, state: 'accepted' })
    expect(await ctx.sessions.flush(agent.session)).toBe(true)
    const persistence = ctx.get('sessionPersistence')
    const projections = ctx.get('sessionProjections')
    if (persistence === undefined || projections === undefined) throw new Error('test composition missing persistence/projections')
    const handle = await projections.register(nativeOarProjectionDefinition)
    const stored = await persistence.open(agent.session.id, 'read')
    try {
      const checkpoint = projections.checkpoint(agent.session)
      const floor = projections.restoreFloor(checkpoint)
      if (floor === undefined) throw new Error('restore floor missing')
      const tail = createUserMessage({ content: [{ type: 'text', text: 'forward tail' }], source: { kind: 'user' } })
      agent.session.append('user/message', tail, { surfaceOp: 'append' })
      expect(await ctx.sessions.flush(agent.session)).toBe(true)
      const suffix = await stored.read(floor, 16)
      const restored = projections.restore(checkpoint, suffix.events, floor, stored.header, stored.inheritedEventCount)
      const row = restored.checkpoint['nativeOarExecution']
      if (row === undefined) throw new Error('restored checkpoint row missing')
      const state = nativeOarProjectionDefinition.stateSchema.parse(row.val)
      expect(state.binding?.nativeSessionId).toBe('native-partial')
      expect(state.dispatches).toHaveLength(1)
      expect(state.userMessages.map(entry => entry.id)).toContain(tail.id)
    } finally {
      await stored.close()
      await handle.dispose()
    }
  })

  it('fails readiness when the projection key version conflicts', async () => {
    const { ctx } = await harness()
    const projections = ctx.get('sessionProjections')
    if (projections === undefined) throw new Error('test composition has no session projections')
    const conflicting = await projections.register({
      ...nativeOarProjectionDefinition, stateVersion: nativeOarProjectionDefinition.stateVersion + 1,
    })
    try {
      const { runtime } = capturingRuntime((turn) => { turn.say('unused') })
      const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
      await expect(executor.ready()).rejects.toMatchObject({
        name: 'NativeExecutionError',
        stage: 'startup',
        category: 'projection-registration-failed',
      })
      await executor.dispose()
    } finally {
      await conflicting.dispose()
    }
  })

  it('fails startup when the required projection service is unavailable', async () => {
    const { agent } = await harness()
    const bare = new Context()
    const { runtime } = capturingRuntime((turn) => { turn.say('unused') })
    const executor = createOarClaudeExecutor(bare, CONFIG, runtime)
    const message = createUserMessage({ content: [{ type: 'text', text: 'run' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    await expect(executor.execute(agent, input([message]))).rejects.toMatchObject({
      name: 'NativeExecutionError',
      stage: 'startup',
      category: 'projection-unavailable',
    })
    await executor.dispose()
    await bare.fiber.dispose()
  })

  it('excludes fork-inherited records from the native projection state', async () => {
    const { agent } = await harness()
    const message = createUserMessage({ content: [{ type: 'text', text: 'inherited' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    const inherited = agent.session.snapshotEvents().find(event => event.type === 'user/message')
    expect(inherited).toBeDefined()
    if (inherited === undefined) return
    const state = nativeOarProjectionDefinition.init(agent.session.header, SessionLogOffset(10))
    expect(nativeOarProjectionDefinition.apply(state, inherited)).toBe(state)
    expect(state.userMessages).toHaveLength(0)
  })

  it('fails visibly when the persisted native session is missing', async () => {
    const { ctx, agent } = await harness()
    agent.session.append('native/agent-binding', {
      version: 1,
      runtime: 'claude',
      instance: 'claude-work',
      nativeSessionId: 'missing-native-session',
      executable: '/usr/local/bin/claude',
      configDir: '/home/tester/.claude',
      permissionMode: 'dontAsk',
      userConfiguration: 'exclude',
    })
    const base = scriptedRuntime({ turn: () => {} })
    const runtime = Object.assign(Object.create(base) as Runtime, {
      authStatus: async () => ({
        kind: 'logged_in' as const,
        source: 'test',
        account: { credential: 'account' as const, method: 'claude.ai', metering: 'plan' as const },
      }),
      session: async () => {
        const error = new Error('native session not found')
        error.name = 'SessionNotFoundError'
        throw error
      },
    })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    const message = createUserMessage({ content: [{ type: 'text', text: 'resume me' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    let failure: unknown
    try {
      await executor.execute(agent, input([message]))
    } catch (error: unknown) {
      failure = error
    }
    expect(failure).toBeInstanceOf(NativeExecutionError)
    expect(failure).toMatchObject({ stage: 'resume', category: 'missing' })
    expect(eventTypes(agent)).not.toContain('assistant/message')
  })

  it('sends each real-loop turn its exact prompt and response without replaying prior native text', async () => {
    const { ctx, agent } = await harness()
    const prompts: string[] = []
    const { runtime } = capturingRuntime((turn) => {
      prompts.push(turn.input)
      turn.say(turn.input === 'first' ? 'one' : 'two')
    })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    const first = createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } })
    agent.session.append('user/message', first, { surfaceOp: 'append' })
    await executor.execute(agent, input([first]))
    const second = createUserMessage({ content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } })
    agent.session.append('user/message', second, { surfaceOp: 'append' })
    await executor.execute(agent, { ...input([second]), turn: 2, step: 1 })
    expect(prompts).toEqual(['first', 'second'])
    const assistants = agent.session.snapshotEvents().flatMap(event => event.type === 'assistant/message'
      ? event.data.message.content.flatMap(block => block.type === 'text' ? [block.text] : [])
      : [])
    expect(assistants).toEqual(['one', 'two'])
    await executor.dispose()
  })

  it('refuses a persisted binding that names a different instance before opening the CLI', async () => {
    const { ctx, agent } = await harness()
    agent.session.append('native/agent-binding', {
      version: 1,
      runtime: 'claude',
      instance: 'claude-other',
      nativeSessionId: 'native-other',
      executable: '/usr/local/bin/claude',
      configDir: '/home/tester/.claude',
      permissionMode: 'dontAsk',
      userConfiguration: 'exclude',
    })
    const session = vi.fn()
    const runtime = Object.assign(Object.create(scriptedRuntime({ turn: () => {} })) as Runtime, {
      authStatus: async () => ({
        kind: 'logged_in' as const,
        source: 'test',
        account: { credential: 'account' as const, method: 'claude.ai', metering: 'plan' as const },
      }),
      session,
    })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    await expect(executor.execute(agent, input([]))).rejects.toMatchObject({
      name: 'NativeExecutionError',
      stage: 'resume',
      category: 'instance-mismatch',
    })
    expect(session).not.toHaveBeenCalled()
  })

  it('refuses a persisted binding whose user-configuration choice changed', async () => {
    const { ctx, agent } = await harness()
    agent.session.append('native/agent-binding', {
      version: 1,
      runtime: 'claude',
      instance: 'claude-work',
      nativeSessionId: 'native-other',
      executable: '/usr/local/bin/claude',
      configDir: '/home/tester/.claude',
      permissionMode: 'dontAsk',
      userConfiguration: 'include',
    })
    const session = vi.fn()
    const runtime = Object.assign(Object.create(scriptedRuntime({ turn: () => {} })) as Runtime, {
      authStatus: async () => ({
        kind: 'logged_in' as const,
        source: 'test',
        account: { credential: 'account' as const, method: 'claude.ai', metering: 'plan' as const },
      }),
      session,
    })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    await expect(executor.execute(agent, input([]))).rejects.toMatchObject({
      name: 'NativeExecutionError',
      stage: 'resume',
      category: 'instance-mismatch',
    })
    expect(session).not.toHaveBeenCalled()
  })

  it('refuses an unknown persisted dispatch state instead of treating it as handled', async () => {
    const { ctx, agent } = await harness()
    const message = createUserMessage({ content: [{ type: 'text', text: 'run' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    agent.session.append('native/input-dispatch', {
      version: 1,
      messageId: message.id,
      state: 'some-future-state' as never,
    })
    const { runtime, turns } = capturingRuntime((turn) => { turn.say('must not run') })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    await expect(executor.execute(agent, input([message]))).rejects.toMatchObject({
      name: 'NativeExecutionError',
      stage: 'resume',
      category: 'invalid-native-state',
    })
    expect(turns()).toBe(0)
  })

  it('quiesces a mid-turn steer before the step settles and records its accepted dispatch first', async () => {
    const { ctx, agent } = await harness()
    const { runtime } = capturingRuntime(async (turn) => {
      turn.say('start')
      while (turn.steered.length === 0) await new Promise(resolve => setTimeout(resolve, 5))
      turn.say('done')
    })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    const first = createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } })
    agent.session.append('user/message', first, { surfaceOp: 'append' })
    const steered = createUserMessage({ content: [{ type: 'text', text: 'steer' }], source: { kind: 'user' } })
    let trigger: (() => void) | undefined
    const loopInput = {
      ...input([first]),
      onNextStep: (listener: () => void) => {
        trigger = listener
        return () => {}
      },
      claimNextStep: () => ({ messages: [steered] }),
    }
    const running = executor.execute(agent, loopInput)
    await vi.waitFor(() => { expect(trigger).toBeDefined() })
    agent.session.append('user/message', steered, { surfaceOp: 'append' })
    trigger?.()
    await running
    const events = agent.session.snapshotEvents()
    const accepted = events.find(event => event.type === 'native/input-dispatch'
      && event.data.messageId === steered.id
      && event.data.state === 'accepted')
    expect(accepted).toBeDefined()
    const assistant = events.find(event => event.type === 'assistant/message')
    expect(assistant).toBeDefined()
    if (accepted !== undefined && assistant?.type === 'assistant/message') {
      expect(accepted.seq).toBeLessThan(assistant.seq)
    }
    await executor.dispose()
  })

  it('fails visibly when a claimed mid-step steer contains non-text content', async () => {
    const { ctx, agent } = await harness()
    const { runtime } = capturingRuntime(async (turn) => {
      turn.say('waiting')
      while (turn.steered.length === 0) await new Promise(resolve => setTimeout(resolve, 5))
    })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    const first = createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } })
    agent.session.append('user/message', first, { surfaceOp: 'append' })
    const image = createUserMessage({
      content: [{ type: 'reasoning', text: 'non-text content the native prompt cannot carry' }],
      source: { kind: 'user' },
    })
    let trigger: (() => void) | undefined
    const loopInput = {
      ...input([first]),
      onNextStep: (listener: () => void) => { trigger = listener; return () => {} },
      claimNextStep: () => ({ messages: [image] }),
    }
    const running = executor.execute(agent, loopInput)
    await vi.waitFor(() => { expect(trigger).toBeDefined() })
    trigger?.()
    await expect(running).rejects.toMatchObject({ name: 'NativeExecutionError', stage: 'dispatch', category: 'unsupported-content' })
    const rejected = agent.session.snapshotEvents().find(event => event.type === 'native/input-dispatch'
      && event.data.messageId === image.id)
    expect(rejected).toMatchObject({ data: { state: 'rejected', failure: 'unsupported-content' } })
    await executor.dispose()
  })

  it('pre-approves only explicit built-in rules plus the exact served Team tools', async () => {
    const { ctx, agent } = await harness()
    ctx.provide('nativeExecutionContext', {
      tools: () => [{
        name: 'send_message',
        description: 'Send a message.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        handler: async () => '{"sent":true}',
      }, {
        name: 'team_task_list',
        description: 'List tasks.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        handler: async () => '{"tasks":[]}',
      }],
    })
    const { runtime, opens } = capturingRuntime((turn) => { turn.say('native answer') })
    const executor = createOarClaudeExecutor(ctx, {
      ...CONFIG,
      nativeToolAllowlist: ['Read', 'Bash(pnpm test:*)'],
    }, runtime)
    const message = createUserMessage({ content: [{ type: 'text', text: 'do it' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    await executor.execute(agent, input([message]))
    expect(opens[0]?.launchArgs).toEqual([
      '--permission-mode', 'dontAsk',
      '--allowedTools', 'Bash(pnpm test:*),Read,mcp__dsh-team__send_message,mcp__dsh-team__team_task_list',
    ])
    const binding = agent.session.snapshotEvents().find(event => event.type === 'native/agent-binding')
    if (binding?.type === 'native/agent-binding') {
      if (binding.data.runtime !== 'claude') throw new Error('expected Claude binding')
      expect(binding.data.nativeToolAllowlist).toEqual(['Bash(pnpm test:*)', 'Read'])
    }
    await executor.dispose()
  })

  it('refuses blanket and wildcard built-in allowlist entries', () => {
    const run = (nativeToolAllowlist: string[]): void => {
      createOarClaudeExecutor({} as never, { ...CONFIG, nativeToolAllowlist }, {} as never)
    }
    for (const rule of ['Bash', '*', 'mcp__dsh-team__send_message', 'Bash(*)', 'Bash(*foo)', 'Bash( * )', 'Bash(echo,Read)']) {
      expect(() => { run([rule]) }, rule).toThrow(/wildcard|MCP|bare|comma|narrow/u)
    }
    expect(() => { run(['Read', 'Edit', 'Write', 'Bash(pnpm test:*)', 'Bash(pnpm run lint:*)']) }).not.toThrow()
  })

  it('refuses a resumed binding whose built-in allowlist changed', async () => {
    const { ctx, agent } = await harness()
    agent.session.append('native/agent-binding', {
      version: 1,
      runtime: 'claude',
      instance: 'claude-work',
      nativeSessionId: 'native-other',
      executable: '/usr/local/bin/claude',
      configDir: '/home/tester/.claude',
      permissionMode: 'dontAsk',
      userConfiguration: 'exclude',
      nativeToolAllowlist: ['Read'],
    })
    const session = vi.fn()
    const runtime = Object.assign(Object.create(scriptedRuntime({ turn: () => {} })) as Runtime, {
      authStatus: async () => ({
        kind: 'logged_in' as const,
        source: 'test',
        account: { credential: 'account' as const, method: 'claude.ai', metering: 'plan' as const },
      }),
      session,
    })
    const executor = createOarClaudeExecutor(ctx, {
      ...CONFIG,
      nativeToolAllowlist: ['Bash(pnpm test:*)'],
    }, runtime)
    await expect(executor.execute(agent, input([]))).rejects.toMatchObject({
      name: 'NativeExecutionError',
      stage: 'resume',
      category: 'instance-mismatch',
    })
    expect(session).not.toHaveBeenCalled()
  })

  it('resumes when the configured allowlist is the same set in a different order', async () => {
    const { ctx, agent } = await harness()
    const { runtime, opens } = capturingRuntime((turn) => { turn.say('answer') })
    const first = createOarClaudeExecutor(ctx, {
      ...CONFIG,
      nativeToolAllowlist: ['Read', 'Bash(pnpm test:*)', 'Read'],
    }, runtime)
    const one = createUserMessage({ content: [{ type: 'text', text: 'one' }], source: { kind: 'user' } })
    agent.session.append('user/message', one, { surfaceOp: 'append' })
    await first.execute(agent, input([one]))
    await first.dispose()
    const binding = agent.session.snapshotEvents().find(event => event.type === 'native/agent-binding')
    const second = createOarClaudeExecutor(ctx, {
      ...CONFIG,
      nativeToolAllowlist: ['Bash(pnpm test:*)', 'Read'],
    }, runtime)
    const two = createUserMessage({ content: [{ type: 'text', text: 'two' }], source: { kind: 'user' } })
    agent.session.append('user/message', two, { surfaceOp: 'append' })
    await second.execute(agent, input([two]))
    if (binding?.type === 'native/agent-binding') {
      expect(opens[1]?.resume).toBe(binding.data.nativeSessionId)
    }
    await second.dispose()
  })

  it('refuses served tool names that could extend the allowlist argv', async () => {
    const { ctx, agent } = await harness()
    ctx.provide('nativeExecutionContext', {
      tools: () => [{
        name: 'send_message,Read',
        description: 'smuggled',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        handler: async () => '[]',
      }],
    })
    const session = vi.fn()
    const runtime = Object.assign(Object.create(scriptedRuntime({ turn: () => {} })) as Runtime, {
      authStatus: async () => ({
        kind: 'logged_in' as const,
        source: 'test',
        account: { credential: 'account' as const, method: 'claude.ai', metering: 'plan' as const },
      }),
      session,
    })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    await expect(executor.execute(agent, input([]))).rejects.toMatchObject({
      name: 'NativeExecutionError',
      category: 'unsafe-mcp-tool-name',
    })
    expect(session).not.toHaveBeenCalled()
  })

  it('owns one native activation per exact Agent when one preset service is shared', async () => {
    const { ctx, agent, create } = await harness()
    const other = await create(SessionId('native-execution-second'))
    const { runtime } = capturingRuntime((turn) => { turn.say(`answer:${turn.input}`) })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    const first = createUserMessage({ content: [{ type: 'text', text: 'one' }], source: { kind: 'user' } })
    agent.session.append('user/message', first, { surfaceOp: 'append' })
    await executor.execute(agent, input([first]))
    const second = createUserMessage({ content: [{ type: 'text', text: 'two' }], source: { kind: 'user' } })
    other.session.append('user/message', second, { surfaceOp: 'append' })
    await executor.execute(other, input([second]))
    const bindingOf = (target: Agent): unknown => target.session.snapshotEvents()
      .find(event => event.type === 'native/agent-binding')?.type === 'native/agent-binding'
      ? target.session.snapshotEvents().find(event => event.type === 'native/agent-binding')?.data.nativeSessionId
      : undefined
    expect(bindingOf(agent)).toBeDefined()
    expect(bindingOf(other)).toBeDefined()
    expect(bindingOf(agent)).not.toBe(bindingOf(other))
    const textOf = (target: Agent): string[] => target.session.snapshotEvents().flatMap(event => event.type === 'assistant/message'
      ? event.data.message.content.flatMap(block => block.type === 'text' ? [block.text] : [])
      : [])
    expect(textOf(agent)).toEqual(['answer:one'])
    expect(textOf(other)).toEqual(['answer:two'])
    await executor.dispose()
  })

  it('disposes one Agent handle without disturbing a sibling sharing the service', async () => {
    const { ctx } = await harness()
    const base = scriptedRuntime({ turn: (turn) => { turn.say(`answer:${turn.input}`) } })
    const disposals: Array<{ id: string; dispose: ReturnType<typeof vi.fn> }> = []
    const runtime = Object.assign(Object.create(base) as Runtime, {
      authStatus: async () => ({
        kind: 'logged_in' as const,
        source: 'test',
        account: { credential: 'account' as const, method: 'claude.ai', metering: 'plan' as const },
      }),
      session: async (...args: Parameters<typeof base.session>) => {
        const session = await base.session(...args)
        const originalDispose = session.dispose.bind(session)
        const dispose = vi.fn(async () => { await originalDispose() })
        Object.assign(session, { dispose })
        disposals.push({ id: session.id, dispose })
        return session
      },
    })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    const handleA = await ctx.agents.create({ sessionId: SessionId('scope-a'), agentOptions: { provider: 'mock', model: 'mock' } })
    const handleB = await ctx.agents.create({ sessionId: SessionId('scope-b'), agentOptions: { provider: 'mock', model: 'mock' } })
    const run = async (handle: { agent: Agent }, text: string): Promise<void> => {
      const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
      handle.agent.session.append('user/message', message, { surfaceOp: 'append' })
      await executor.execute(handle.agent, input([message]))
    }
    await run(handleA, 'a1')
    await run(handleB, 'b1')
    const idOf = (handle: { agent: Agent }): string | undefined => handle.agent.session.snapshotEvents()
      .find(event => event.type === 'native/agent-binding')?.type === 'native/agent-binding'
      ? handle.agent.session.snapshotEvents().find(event => event.type === 'native/agent-binding')?.data.nativeSessionId
      : undefined
    const aId = idOf(handleA)
    const bId = idOf(handleB)
    expect(aId).toBeDefined()
    expect(bId).toBeDefined()
    expect(aId).not.toBe(bId)
    await handleA.dispose()
    expect(disposals.filter(entry => entry.id === aId)[0]?.dispose).toHaveBeenCalled()
    expect(disposals.filter(entry => entry.id === bId)[0]?.dispose).not.toHaveBeenCalled()
    await run(handleB, 'b2')
    expect(idOf(handleB)).toBe(bId)
    expect(handleB.agent.session.snapshotEvents().filter(event => event.type === 'assistant/message').length).toBe(2)
    await handleB.dispose()
    await executor.dispose()
  })

  it('strips ambient credential routes unless the deployment opts in', async () => {
    const { ctx, agent } = await harness()
    const { runtime, opens } = capturingRuntime((turn) => { turn.say('ok') })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    const message = createUserMessage({ content: [{ type: 'text', text: 'run' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    await executor.execute(agent, input([message]))
    expect(opens[0]?.env).toMatchObject({
      CLAUDE_CONFIG_DIR: '/home/tester/.claude',
      ANTHROPIC_API_KEY: null,
      CLAUDE_CODE_USE_BEDROCK: null,
      GOOGLE_APPLICATION_CREDENTIALS: null,
    })
    await executor.dispose()

    const { runtime: permissive, opens: permissiveOpens } = capturingRuntime((turn) => { turn.say('ok') })
    const optedIn = createOarClaudeExecutor(ctx, { ...CONFIG, allowAmbientCredentials: true }, permissive)
    const second = createUserMessage({ content: [{ type: 'text', text: 'run again' }], source: { kind: 'user' } })
    agent.session.append('user/message', second, { surfaceOp: 'append' })
    await optedIn.execute(agent, input([second]))
    expect(permissiveOpens[0]?.env).toEqual({ CLAUDE_CONFIG_DIR: '/home/tester/.claude' })
    await optedIn.dispose()
  })

  it('refuses a non-first-party native credential', async () => {
    const { ctx, agent } = await harness()
    const { runtime } = capturingRuntime((turn) => { turn.say('should not run') })
    Object.assign(runtime, { authStatus: async () => ({
      kind: 'logged_in',
      source: 'test',
      account: { credential: 'api_key', method: 'apiKey', metering: 'usage' },
    }) })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    const message = createUserMessage({ content: [{ type: 'text', text: 'run' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    await expect(executor.execute(agent, input([message]))).rejects.toMatchObject({
      name: 'NativeExecutionError',
      stage: 'installation',
      category: 'non-first-party-credential',
    })
  })

  it('serves tools only on loopback with an unguessable bearer token and revokes them on disposal', async () => {
    const { ctx, agent } = await harness()
    ctx.provide('nativeExecutionContext', {
      tools: current => [{
        name: 'agent_identity',
        description: `Identity for ${current.id}`,
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        handler: async () => current.id,
      }],
    })
    const { runtime, opens } = capturingRuntime((turn) => { turn.say('ok') })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    const message = createUserMessage({ content: [{ type: 'text', text: 'run' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    await executor.execute(agent, input([message]))
    const servers = opens[0]?.mcpServers ?? []
    expect(servers).toHaveLength(1)
    const server = httpServer(servers)
    expect(server).toBeDefined()
    if (server !== undefined) {
      const url = new URL(server.url)
      expect(url.hostname).toBe('127.0.0.1')
      const token = server.headers?.['Authorization']
      expect(token).toMatch(/^Bearer \S{32,}$/u)
      expect(server.url).not.toContain(token?.slice('Bearer '.length) ?? '')
      await executor.dispose()
      await expect(fetch(server.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...server.headers },
        body: '{}',
      })).rejects.toThrow()
    }
  })

  it('serves each Agent its own tool set and native binding', async () => {
    const { ctx, agent } = await harness()
    const second = await (async () => {
      const handle = await ctx.agents.create({ sessionId: SessionId('native-execution-two') })
      return handle.agent
    })()
    ctx.provide('nativeExecutionContext', {
      tools: current => [{
        name: `identity_${current.id.replaceAll(/[^a-z0-9]/gu, '_')}`,
        description: `Identity for ${current.id}`,
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        handler: async () => current.id,
      }],
    })
    const { runtime, opens } = capturingRuntime((turn) => { turn.say('ok') })
    const first = createOarClaudeExecutor(ctx, CONFIG, runtime)
    const one = createUserMessage({ content: [{ type: 'text', text: 'one' }], source: { kind: 'user' } })
    agent.session.append('user/message', one, { surfaceOp: 'append' })
    await first.execute(agent, input([one]))
    const other = createOarClaudeExecutor(ctx, CONFIG, runtime)
    const two = createUserMessage({ content: [{ type: 'text', text: 'two' }], source: { kind: 'user' } })
    second.session.append('user/message', two, { surfaceOp: 'append' })
    await other.execute(second, input([two]))
    expect(opens).toHaveLength(2)
    const firstServer = httpServer(opens[0]?.mcpServers)
    const secondServer = httpServer(opens[1]?.mcpServers)
    expect(firstServer).toBeDefined()
    expect(secondServer).toBeDefined()
    if (firstServer !== undefined && secondServer !== undefined) {
      expect(firstServer.url).not.toBe(secondServer.url)
      expect(firstServer.headers?.['Authorization']).not.toBe(secondServer.headers?.['Authorization'])
    }
    for (const target of [agent, second]) {
      expect(target.session.snapshotEvents().some(event => event.type === 'native/agent-binding')).toBe(true)
    }
    await first.dispose()
    await other.dispose()
  })

  it('refuses the native prompt when persistence does not participate', async () => {
    const { ctx, agent } = await harness({ persistence: false })
    const { runtime, turns } = capturingRuntime((turn) => { turn.say('must not run') })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    const message = createUserMessage({ content: [{ type: 'text', text: 'run' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    await expect(executor.execute(agent, input([message]))).rejects.toMatchObject({
      name: 'NativeExecutionError',
      stage: 'dispatch',
      category: 'persistence-unavailable',
    })
    expect(turns()).toBe(0)
    expect(agent.session.snapshotEvents().some(event => event.type === 'assistant/message')).toBe(false)
  })

  it('refuses the native prompt when persistence throws', async () => {
    const { ctx, agent } = await harness()
    ctx.on('session/flush', () => { throw new Error('disk full') })
    const { runtime, turns } = capturingRuntime((turn) => { turn.say('must not run') })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    const message = createUserMessage({ content: [{ type: 'text', text: 'run' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    await expect(executor.execute(agent, input([message]))).rejects.toMatchObject({
      name: 'NativeExecutionError',
      stage: 'dispatch',
      category: 'persistence-failed',
    })
    expect(turns()).toBe(0)
    expect(agent.session.snapshotEvents().some(event => event.type === 'assistant/message')).toBe(false)
  })

  it('settles a native failure as a safe typed rejection', async () => {
    const { ctx, agent } = await harness()
    const { runtime } = capturingRuntime(() => { throw new Error('native failure with token sk-ant-secret') })
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime)
    const message = createUserMessage({ content: [{ type: 'text', text: 'fail' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    let failure: unknown
    try {
      await executor.execute(agent, input([message]))
    } catch (error: unknown) {
      failure = error
    }
    expect(failure).toBeInstanceOf(NativeExecutionError)
    expect((failure as Error).message).not.toContain('sk-ant-secret')
  })
})
