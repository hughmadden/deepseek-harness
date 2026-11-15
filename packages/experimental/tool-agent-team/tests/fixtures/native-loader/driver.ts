#!/usr/bin/env node
/**
 * Real-Loader driver for the configured-backend creation schema and the native
 * Team tool projection. Prints one JSON line; the e2e spec owns the expected
 * value, so this file carries no expectation.
 */

import { fileURLToPath } from 'node:url'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-loop'
import type {} from '@deepseek-ai/dsh-scope'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-experimental-agent-team'
import { SessionId } from '@deepseek-ai/dsh-session'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { bootProductionProfile } from '../../../../../test-support/loader-smoke/tests/fixtures/production-profile.ts'
import { projectTeamNativeTools } from '../../../../agent-team/src/native-tools.ts'

const NAME = 'team-native-loader'

interface BackendParameter {
  readonly enum?: readonly string[]
  readonly description?: string
}

const ctx = await bootProductionProfile({
  binName: NAME,
  profile: 'headless',
  overlayPaths: [fileURLToPath(new URL('./composition.patch.yml', import.meta.url))],
})

try {
  const lead = await ctx.agentLoop.create(SessionId('loader-native-lead'), {
    provider: 'fixture',
    model: 'fixture',
  })

  // Host surface: the Lead's model-visible creation schema carries the alias enum.
  const definition = ctx.tools.get('spawn_teammate', scopeOf(lead.ctx))
  const parameters = (definition?.parameters ?? {}) as {
    readonly properties?: Record<string, BackendParameter>
  }
  const backend = parameters.properties?.backend

  // Native surface: a real spawned teammate is the only supported native context.
  const spawned = await ctx.agentTeams.spawnTeammate(lead, {
    name: 'native-worker',
    description: 'native fixture member',
    prompt: [{ type: 'text', text: 'stay available' }],
    context: 'fresh',
    provider: 'spawn',
    signal: new AbortController().signal,
  })
  const member = ctx.agents.get(spawned.member.id)
  if (member === undefined) throw new Error(`${NAME}: spawned teammate is not live`)
  const tools = projectTeamNativeTools(ctx, member)
  const signal = new AbortController().signal
  const memberRows = await tools.find(tool => tool.name === 'list_agents')!
    .handler({}, { signal })
  const created = await tools.find(tool => tool.name === 'team_task_create')!
    .handler({ subject: 'loader evidence', description: 'proves real composition' }, { signal })
  const taskView = JSON.parse(created) as { id: string; revision: number; status: string }

  process.stdout.write(`${JSON.stringify({
    backend: {
      enum: backend?.enum,
      describesFixture: backend?.description?.includes('claude-native (fixture native backend)'),
    },
    nativeToolNames: tools.map(tool => tool.name),
    memberTargets: (JSON.parse(memberRows) as Array<{ target: string }>).map(row => row.target),
    task: { id: taskView.id, revision: taskView.revision, status: taskView.status },
  })}\n`)
} finally {
  await ctx.fiber.dispose()
}
