#!/usr/bin/env node
/**
 * Real-Loader driver for role-appropriate native Team parity. A native Lead
 * projects the common peer tools plus the host-contributed creation and
 * interruption tools, spawns through the configured backend alias, coordinates
 * through list_agents, interrupts the teammate, and proves a teammate cannot
 * reach the Lead-only surface. Prints one JSON line; the e2e spec owns the
 * expectation.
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
import { TeamError } from '@deepseek-ai/dsh-experimental-agent-team'
import { bootProductionProfile } from '../../../../../test-support/loader-smoke/tests/fixtures/production-profile.ts'
import { projectTeamNativeTools } from '../../../../agent-team/src/native-tools.ts'

const NAME = 'team-native-lead-loader'

interface ParameterSpec {
  readonly type?: string
  readonly enum?: readonly unknown[]
  readonly description?: string
}

interface NormalizedParameter {
  readonly type?: string
  readonly enum?: readonly unknown[]
  readonly description?: string
  readonly required?: boolean
}

/** Normalize one host `defineTool` parameter map to comparable fields. */
function normalizeHost(definition: { readonly parameters?: Record<string, unknown> } | undefined): Record<string, NormalizedParameter> {
  const parameters = (definition?.parameters ?? {}) as {
    readonly properties?: Record<string, ParameterSpec>
    readonly required?: readonly string[]
  }
  const required = new Set(parameters.required ?? [])
  return Object.fromEntries(Object.entries(parameters.properties ?? {}).map(([name, spec]) => [name, {
    ...spec.type === undefined ? {} : { type: spec.type },
    ...spec.enum === undefined ? {} : { enum: spec.enum },
    ...spec.description === undefined ? {} : { description: spec.description },
    required: required.has(name),
  }]))
}

/** Normalize one native JSON input schema to the same fields. */
function normalizeNative(schema: Readonly<Record<string, unknown>>): Record<string, NormalizedParameter> {
  const properties = (schema as { readonly properties?: Record<string, ParameterSpec> }).properties ?? {}
  const required = new Set((schema as { readonly required?: readonly string[] }).required ?? [])
  return Object.fromEntries(Object.entries(properties).map(([name, spec]) => [name, {
    ...spec.type === undefined ? {} : { type: spec.type },
    ...spec.enum === undefined ? {} : { enum: spec.enum },
    ...spec.description === undefined ? {} : { description: spec.description },
    required: required.has(name),
  }]))
}

/** Compare two normalized parameter maps and report a single parity fact. */
function sameFacts(
  left: Record<string, NormalizedParameter>,
  right: Record<string, NormalizedParameter>,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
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
  const leadTools = new Map(projectTeamNativeTools(ctx, lead).map(tool => [tool.name, tool]))
  const signal = new AbortController().signal
  const hostSpawn = ctx.tools.get('spawn_teammate', scopeOf(lead.ctx))
  const hostInterrupt = ctx.tools.get('interrupt_agent', scopeOf(lead.ctx))
  if (hostSpawn === undefined || hostInterrupt === undefined) throw new Error(`${NAME}: missing host Lead tools`)
  const nativeSpawn = leadTools.get('spawn_teammate')
  const nativeInterrupt = leadTools.get('interrupt_agent')
  if (nativeSpawn === undefined || nativeInterrupt === undefined) throw new Error(`${NAME}: missing native Lead tools`)

  const hostBackend = ((hostSpawn.parameters as { properties?: Record<string, { enum?: readonly string[] }> })
    .properties?.backend)?.enum
  const nativeBackend = ((nativeSpawn.inputSchema as { properties?: Record<string, { enum?: readonly string[] }> })
    .properties?.backend)?.enum

  const spawned = JSON.parse(await nativeSpawn.handler({
    name: 'native-lead-worker',
    description: 'native Lead-created fixture member',
    prompt: 'stay available',
    context: 'fresh',
    backend: 'claude-native',
  }, { signal })) as { member: { target: string } }
  const rows = JSON.parse(await leadTools.get('list_agents')!.handler({}, { signal })) as Array<{ target: string; status: string }>
  const interrupted = JSON.parse(await nativeInterrupt.handler({
    target: spawned.member.target,
  }, { signal })) as { previousStatus: string }

  const worker = ctx.agents.list().find(agent => agent !== lead && agent.session.header.parentSession !== undefined)
  if (worker === undefined) throw new Error(`${NAME}: spawned teammate is not live`)
  const memberTools = projectTeamNativeTools(ctx, worker)
  let memberDenied = false
  try {
    await ctx.agentTeams.spawnTeammate(worker, {
      name: 'forbidden-child',
      description: 'must fail',
      prompt: [{ type: 'text', text: 'never' }],
      context: 'fresh',
      provider: 'spawn',
      signal,
    })
  } catch (error: unknown) {
    memberDenied = error instanceof TeamError && error.code === 'TEAM_LEAD_REQUIRED'
  }

  process.stdout.write(`${JSON.stringify({
    leadToolNames: [...leadTools.keys()],
    hostBackend,
    nativeBackend,
    spawnParity: sameFacts(normalizeHost(hostSpawn), normalizeNative(nativeSpawn.inputSchema)),
    interruptParity: sameFacts(normalizeHost(hostInterrupt), normalizeNative(nativeInterrupt.inputSchema)),
    spawnDescriptionMatches: nativeSpawn.description === hostSpawn.description,
    interruptDescriptionMatches: nativeInterrupt.description === hostInterrupt.description,
    spawnedTarget: spawned.member.target,
    memberTargets: rows.map(row => row.target),
    listedTargetStatus: rows.find(row => row.target === spawned.member.target)?.status,
    interrupted: interrupted.previousStatus,
    memberToolNames: memberTools.map(tool => tool.name),
    memberDenied,
  })}\n`)
} finally {
  await ctx.fiber.dispose()
}
