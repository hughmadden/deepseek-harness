/**
 * Native step executor regression: OAR may consume an input without a model
 * turn (`handled`). That is never a completed step; it must settle as a safe
 * `turn/handled-without-model-turn` error and record no assistant settlement.
 * @module dsh-experimental-subagent-oar/tests/execution-handled
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { scriptedRuntime } from '@botiverse/oar/testing'
import type { Runtime } from '@botiverse/oar'
import { createOarClaudeExecutor, type Config } from '../src/execution.ts'

vi.mock('@botiverse/oar/observe', async importOriginal => ({
  ...await importOriginal<typeof import('@botiverse/oar/observe')>(),
  awaitTurnEnd: async () => ({ kind: 'handled' as const }),
}))

const CONFIG: Config = {
  instance: 'claude-work',
  executable: '/usr/local/bin/claude',
  configDir: '/home/tester/.claude',
  permissionMode: 'dontAsk',
  userConfiguration: 'exclude',
}

async function harness(): Promise<{ ctx: Context; agent: Agent }> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  const root = await mkdtemp(join(tmpdir(), 'dsh-oar-handled-'))
  const persistence = await ctx.plugin(JsonlSessionPersistence, { root })
  onTestFinished(async () => {
    await persistence.dispose()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('native-handled'))
  onTestFinished(() => ctx.fiber.dispose())
  return { ctx, agent }
}

function runtime(): Runtime {
  const base = scriptedRuntime({ turn: (turn) => { turn.say('must not settle') } })
  return Object.assign(Object.create(base) as Runtime, {
    authStatus: async () => ({
      kind: 'logged_in' as const,
      source: 'test',
      account: { credential: 'account' as const, method: 'claude.ai', metering: 'plan' as const },
    }),
  })
}

describe('native executor handled outcome', () => {
  it('rejects a handled input without recording a completed assistant turn', async () => {
    const { ctx, agent } = await harness()
    const executor = createOarClaudeExecutor(ctx, CONFIG, runtime())
    const message = createUserMessage({ content: [{ type: 'text', text: 'run' }], source: { kind: 'user' } })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    await expect(executor.execute(agent, {
      turn: 1,
      step: 1,
      messages: [],
      signal: new AbortController().signal,
      claimNextStep: () => ({ messages: [] }),
      onNextStep: () => () => {},
    })).rejects.toMatchObject({
      name: 'NativeExecutionError',
      stage: 'turn',
      category: 'handled-without-model-turn',
    })
    expect(agent.session.snapshotEvents().some(event => event.type === 'assistant/message')).toBe(false)
  })
})
