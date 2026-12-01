/**
 * Real-Loader driver for keyless composition and opt-in native AGY Team smoke
 * scenarios. Every process owns only its temporary DSH home and working
 * directory. Native credentials remain the selected agy CLI's private concern.
 * @module dsh-experimental-subagent-oar/tests/fixtures/agy-team-smoke/driver
 */
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { bootProductionProfile } from '../../../../../test-support/loader-smoke/tests/fixtures/production-profile.ts'

const SIGNAL = new AbortController().signal

function requiredEnv(name) {
  const value = process.env[name]
  if (value === undefined || value === '') throw new Error(`agy team smoke: ${name} is required`)
  return value
}

function content(text) {
  return [{ type: 'text', text }]
}

function presetSetup(ctx, agentPreset) {
  return async agentCtx => { await ctx.agentPresets.mount(agentCtx, agentPreset) }
}

async function createRoot(ctx, id, agentPreset) {
  return (await ctx.agents.create({
    sessionId: SessionId(id),
    agentOptions: { provider: 'fixture-member', model: 'fixture-hang' },
    meta: { cwd: process.cwd(), agentPreset },
    setup: presetSetup(ctx, agentPreset),
  })).agent
}

async function resumeRoot(ctx, id) {
  return (await ctx.agents.resume({
    resumeSessionId: SessionId(id),
    agentOptions: { provider: 'fixture-member', model: 'fixture-hang' },
    setup: presetSetup(ctx, 'smoke-root'),
  })).agent
}

async function readEvents(ctx, id) {
  const live = ctx.sessions.get(id)
  if (live !== undefined) return live.snapshotEvents()
  const handle = await ctx.sessionPersistence.open(id, 'read')
  try {
    return (await handle.read()).events
  } finally {
    await handle.close()
  }
}

async function bounded(operation, timeoutMs, label) {
  let timer
  try {
    return await Promise.race([
      operation,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => { reject(new Error(`agy team smoke: ${label} exceeded ${timeoutMs}ms`)) }, timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function waitInactive(ctx, root, memberId, timeoutMs = 270_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const member = ctx.agentTeams.listMembers(root).find(row => row.id === memberId)
    if (member === undefined) throw new Error('agy team smoke: teammate disappeared from the durable roster')
    if (member.status === 'failed') throw new Error(`agy team smoke: teammate failed: ${member.diagnostics.join('; ')}`)
    if (member.status === 'inactive') return
    await delay(100)
  }
  throw new Error(`agy team smoke: teammate ${memberId} did not become inactive`)
}

async function teamResult(ctx, root, memberId, scenario) {
  await ctx.sessions.flush(root.session)
  const memberSession = ctx.sessions.get(memberId)
  if (memberSession !== undefined) await ctx.sessions.flush(memberSession)
  return {
    scenario,
    rootId: root.id,
    memberId,
    rootEvents: await readEvents(ctx, root.id),
    memberEvents: await readEvents(ctx, memberId),
    members: ctx.agentTeams.listMembers(root),
    tasks: ctx.agentTeams.listTasks(root),
  }
}

async function composition(ctx) {
  const presets = await Promise.all(['native-agy-neon-member', 'native-agy-neon-lead'].map(async id => (await ctx.agentPresets.resolve(id)).id))
  const provider = ctx.subagents.getProvider('agy-native')
  if (provider === undefined) throw new Error('agy team smoke: agy-native provider is missing')
  return { scenario: 'composition', presets, provider: 'agy-native' }
}

async function memberStart(ctx) {
  const root = await createRoot(ctx, requiredEnv('DSH_AGY_TEAM_ROOT_ID'), 'smoke-root')
  const started = await ctx.agentTeams.spawnTeammate(root, {
    name: 'agy-member',
    description: 'Bounded real AGY High member smoke.',
    prompt: content(requiredEnv('DSH_AGY_TEAM_T1')),
    context: 'fresh',
    provider: 'agy-native',
    agentPreset: 'native-agy-neon-member',
    signal: SIGNAL,
  })
  const memberId = started.member.id
  await waitInactive(ctx, root, memberId)
  return await teamResult(ctx, root, memberId, 'member-start')
}

async function memberResume(ctx) {
  const root = await resumeRoot(ctx, requiredEnv('DSH_AGY_TEAM_ROOT_ID'))
  const memberId = requiredEnv('DSH_AGY_TEAM_MEMBER_ID')
  const member = ctx.agentTeams.listMembers(root).find(row => row.id === memberId)
  if (member === undefined) throw new Error('agy team smoke: stored member was not restored before cold resume')
  await ctx.agentTeams.sendMessage(root, {
    target: 'agy-member',
    content: content(requiredEnv('DSH_AGY_TEAM_T2')),
    signal: SIGNAL,
  })
  await waitInactive(ctx, root, memberId)
  return await teamResult(ctx, root, memberId, 'member-resume')
}

async function rootLead(ctx) {
  const root = await createRoot(ctx, requiredEnv('DSH_AGY_TEAM_ROOT_ID'), 'native-agy-neon-lead')
  root.followup(createUserMessage({
    content: content(requiredEnv('DSH_AGY_TEAM_ROOT_PROMPT')),
    source: { kind: 'user' },
  }))
  await bounded(root.whenIdle(), 270_000, 'native root turn')
  const member = ctx.agentTeams.listMembers(root).find(row => row.name === 'deterministic-member')
  if (member === undefined) throw new Error('agy team smoke: real root did not spawn deterministic-member')
  await waitInactive(ctx, root, member.id, 30_000)
  return await teamResult(ctx, root, member.id, 'root-lead')
}

const ctx = await bootProductionProfile({
  binName: 'agy-team-smoke',
  profile: 'headless',
  overlayPaths: [fileURLToPath(new URL('./composition.patch.yml', import.meta.url))],
  prepare: (host) => {
    // The direct Loader driver replaces only CLI argv; headless startup still
    // composes the production filesystem and sandbox dependency chain.
    host.provide('cmdlineArgs', { get: () => [] })
    host.provide('appExit', (code) => {
      throw new Error(`agy team smoke: unexpected headless appExit(${code})`)
    })
  },
})

let result
try {
  const scenario = requiredEnv('DSH_AGY_TEAM_SCENARIO')
  if (scenario === 'composition') result = await composition(ctx)
  else if (scenario === 'member-start') result = await memberStart(ctx)
  else if (scenario === 'member-resume') result = await memberResume(ctx)
  else if (scenario === 'root-lead') result = await rootLead(ctx)
  else throw new Error(`agy team smoke: unknown scenario ${scenario}`)
} finally {
  await ctx.fiber.dispose()
}

process.stdout.write(`${JSON.stringify(result)}\n`)
