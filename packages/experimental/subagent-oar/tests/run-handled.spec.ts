/**
 * Regression for OAR's `handled` turn outcome: a native runtime that consumes an
 * input without a model turn must settle as an error, never a completed task.
 * Uses the existing external-runtime fake (OAR scripted runtime); only the
 * turn observation boundary is stubbed to produce the handled disposition.
 * @module dsh-experimental-subagent-oar/tests/run-handled
 */
import { Context } from '@deepseek-ai/cordis'
import { scriptedRuntime } from '@botiverse/oar/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ResolvedSubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import { externalTestParent } from '../../../subagent/subagent/tests/external-activation-helpers.ts'
import { startOarRun, type OarRunSpec } from '../src/run.ts'

vi.mock('@botiverse/oar/observe', async importOriginal => ({
  ...await importOriginal<typeof import('@botiverse/oar/observe')>(),
  awaitTurnEnd: async () => ({ kind: 'handled' as const }),
}))

afterEach(() => {
  vi.restoreAllMocks()
})

async function request(): Promise<ResolvedSubagentStartRequest> {
  const ctx = new Context()
  const parent = await externalTestParent(ctx, process.cwd())
  return {
    parent,
    cwd: process.cwd(),
    signal: new AbortController().signal,
    prompt: [{ type: 'text', text: 'Complete the task.' }],
  }
}

function spec(runtime: OarRunSpec['runtime']): OarRunSpec {
  return { runtime, env: {}, launchArgs: [], timeoutMs: 30_000 }
}

describe('OAR run handled outcome', () => {
  it('settles an input handled without a model turn as an error, never completed', async () => {
    const runtime = scriptedRuntime({ turn: (turn) => { turn.say('should not become the answer') } })
    const run = await startOarRun(await request(), spec(runtime))
    const result = await run.result
    expect(result.stopReason).toBe('error')
    expect(result.diagnostic).toBe('OAR reported a natively handled input without a model turn; the task did not run.')
    expect(result.stopReason).not.toBe('completed')
    await run.dispose()
  })
})
