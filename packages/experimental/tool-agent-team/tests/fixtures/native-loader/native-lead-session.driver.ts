#!/usr/bin/env node
/**
 * Real-Loader driver for a native Team Lead session. The ordinary root Agent is
 * created blank, mounted under a preset whose isolated group runs the production
 * OAR executor over the keyless scripted runtime, and then driven through one
 * real turn. The native Lead spawns a native member through the served Team
 * tools, observes the roster, and interrupts it. Prints one JSON line; the e2e
 * spec owns the expectation.
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-loop'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-scope'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-experimental-agent-team'
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ReactLoopAgent } from '../../../../../core/agent-loop/src/agent.ts'
import { bootProductionProfile } from '../../../../../test-support/loader-smoke/tests/fixtures/production-profile.ts'

const NAME = 'team-native-lead-session'

interface EvidenceRecord {
  readonly role?: string
  readonly phase?: string
  readonly [key: string]: unknown
}

/** Read the scenario evidence JSONL, tolerating a concurrent partial append. */
function readEvidence(path: string): EvidenceRecord[] {
  const text = readFileSync(path, 'utf8')
  return text.split('\n').filter(line => line.trim() !== '').map((line) => {
    try {
      return JSON.parse(line) as EvidenceRecord
    } catch {
      return {}
    }
  })
}

/** Resolve the next idle transition after a waking send. */
function waitForIdle(ctx: Context, agent: ReactLoopAgent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
}

const evidencePath = process.env['DSH_NATIVE_FIXTURE_EVIDENCE']
if (evidencePath === undefined || evidencePath === '') throw new Error(`${NAME}: missing evidence path`)

const ctx = await bootProductionProfile({
  binName: NAME,
  profile: 'headless',
  overlayPaths: [fileURLToPath(new URL('./native-lead-session.patch.yml', import.meta.url))],
})

try {
  const lead = await ctx.agentLoop.create(SessionId('loader-native-root'), {
    provider: 'fixture',
    model: 'fixture',
  }) as ReactLoopAgent
  // Public composition path: select a preset for the blank Agent, exactly as the
  // application's session composer does before a session starts its first turn.
  await ctx.agentPresets.select(lead, 'native-fixture-lead')
  const idle = waitForIdle(ctx, lead)
  lead.followup(createUserMessage({ content: [{ type: 'text', text: 'NATIVE_ROOT_LEAD' }], source: { kind: 'user' } }))
  await Promise.race([
    idle,
    new Promise((_, reject) => {
      setTimeout(() => { reject(new Error(`${NAME}: native Lead turn timed out`)) }, 30_000)
    }),
  ])

  const records = readEvidence(evidencePath)
  const phase = (name: string): EvidenceRecord | undefined => records.find(record => record.phase === name)
  const rootEvents = lead.session.snapshotEvents()
  const rootTypes = rootEvents.map(event => event.type)
  const selectedPreset = rootEvents.flatMap((event) => {
    if (event.type !== 'agent-preset/selected') return []
    return [(event.data as { agentPreset?: string }).agentPreset]
  }).at(-1)
  const assistantTexts = lead.session.snapshotEvents().flatMap((event) => {
    if (event.type !== 'assistant/message') return []
    return event.data.message.content.flatMap(block => block.type === 'text' ? [block.text] : [])
  })
  const members = ctx.agents.list().filter(agent => agent !== lead && agent.session.header.parentSession !== undefined)
  const member = members[0]
  const memberTypes = member?.session.snapshotEvents().map(event => event.type) ?? []
  const bindingCount = (types: readonly string[]): number => types.filter(type => type === 'native/agent-binding').length

  process.stdout.write(`${JSON.stringify({
    finalAssistantText: assistantTexts.at(-1),
    assistantTexts,
    rootHasRequestHeader: rootTypes.includes('request/header'),
    rootNativeBindings: bindingCount(rootTypes),
    selectedPreset,
    leadTools: phase('lead-native-tools')?.['tools'],
    spawnedTarget: phase('lead-native-spawned')?.['target'],
    rosterTargets: (phase('lead-native-roster')?.['rows'] as Array<{ target?: string }> | undefined)?.map(row => row.target),
    interrupted: phase('lead-native-interrupted')?.['previousStatus'],
    memberTools: phase('member-lead-tools')?.['tools'],
    memberAborted: phase('member-lead-aborted') !== undefined,
    memberCount: members.length,
    memberNativeBindings: bindingCount(memberTypes),
    memberHasRequestHeader: memberTypes.includes('request/header'),
  })}\n`)
} finally {
  await ctx.fiber.dispose()
}
