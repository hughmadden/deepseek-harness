/**
 * Keyless Loader composition plus opt-in live AGY Team seats. Live runs require
 * `DSH_AGY_TEAM_LIVE=1` and explicit instance/executable environment values.
 * They use only temporary DSH homes and working directories, never the running
 * production Harness, credential files, account resets, or non-Team actions.
 * @module dsh-experimental-subagent-oar/tests/agy-team-live
 */
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '../src/native-events.ts'
import type {} from '../../agent-team/src/types.ts'

const DRIVER = fileURLToPath(new URL('./fixtures/agy-team-smoke/driver.mjs', import.meta.url))
const PATCH = fileURLToPath(new URL('./fixtures/agy-team-smoke/composition.patch.yml', import.meta.url))
const TSCONFIG = fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url))
const OPT_IN = process.env['DSH_AGY_TEAM_LIVE'] === '1'
const MODEL = 'gemini-4-neon'
const LIVE_PROCESS_TIMEOUT_MS = 330_000

interface CompositionResult {
  readonly scenario: 'composition'
  readonly presets: string[]
  readonly provider: string
}

interface TeamResult {
  readonly scenario: 'member-start' | 'member-resume' | 'root-lead'
  readonly rootId: string
  readonly memberId: string
  readonly rootEvents: SessionEvent[]
  readonly memberEvents: SessionEvent[]
}

interface DriverOutput<Result> {
  readonly result: Result
  readonly stderr: string
}

function requiredEnv(name: string): string {
  const value = process.env[name]
  if (value === undefined || value === '') throw new Error(`${name} is required when DSH_AGY_TEAM_LIVE=1`)
  return value
}

function liveConfig(): { instance: string; executable: string } {
  const executable = requiredEnv('DSH_AGY_TEAM_EXECUTABLE')
  if (!executable.startsWith('/')) throw new Error('DSH_AGY_TEAM_EXECUTABLE must be an absolute path')
  return { instance: requiredEnv('DSH_AGY_TEAM_INSTANCE'), executable }
}

async function runDriver<Result>(options: {
  readonly label: string
  readonly scenario: string
  readonly cwd?: string
  readonly env: NodeJS.ProcessEnv
  readonly processTimeoutMs?: number
}): Promise<DriverOutput<Result>> {
  const location = options.cwd === undefined ? { tempDirPrefix: 'dsh-agy-team-compose-' } : { cwd: options.cwd }
  const output = await runLoaderSmoke({
    ...location,
    label: options.label,
    binScript: DRIVER,
    libBinScript: DRIVER,
    configPath: PATCH,
    tsconfigPath: TSCONFIG,
    sourceImport: 'tsx/esm',
    processTimeoutMs: options.processTimeoutMs ?? 75_000,
    env: {
      DSH_TELEMETRY_DISABLED: '1',
      ...options.env,
      DSH_AGY_TEAM_SCENARIO: options.scenario,
    },
  })
  return { result: JSON.parse(output.stdout) as Result, stderr: output.stderr }
}

function processesInCwd(cwd: string): { pid: number; comm: string }[] {
  if (process.platform !== 'linux') return []
  const processes: { pid: number; comm: string }[] = []
  for (const entry of readdirSync('/proc', { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\d+$/u.test(entry.name)) continue
    try {
      if (readlinkSync(`/proc/${entry.name}/cwd`) !== cwd) continue
      const comm = readFileSync(`/proc/${entry.name}/comm`, 'utf8').trim()
      processes.push({ pid: Number(entry.name), comm })
    } catch (_error) { /* Process exited or its restricted process metadata could not be read. */ }
  }
  return processes
}

async function runLive(
  cwd: string,
  scenario: TeamResult['scenario'],
  env: NodeJS.ProcessEnv,
): Promise<DriverOutput<TeamResult>> {
  const before = processesInCwd(cwd)
  expect(before).toEqual([])
  try {
    return await runDriver<TeamResult>({
      label: `native AGY Team ${scenario}`,
      cwd,
      scenario,
      processTimeoutMs: LIVE_PROCESS_TIMEOUT_MS,
      env,
    })
  } finally {
    expect(processesInCwd(cwd)).toEqual(before)
  }
}

async function removeLiveDir(dir: string): Promise<void> {
  const target = resolve(dir)
  if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith('dsh-agy-team-')) {
    throw new Error(`refusing to remove a non-AGY-smoke temp directory: ${target}`)
  }
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

async function withLiveDir(body: (cwd: string) => Promise<void>): Promise<void> {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-agy-team-'))
  let passed = false
  try {
    await body(cwd)
    passed = true
  } catch (error: unknown) {
    throw new Error(`native AGY Team diagnostics preserved at ${cwd}`, { cause: error })
  } finally {
    if (passed) await removeLiveDir(cwd)
  }
}

function bindings(events: readonly SessionEvent[]) {
  return events.flatMap(event => event.type === 'native/agent-binding' ? [event.data] : [])
}

function binding(events: readonly SessionEvent[], effort: 'high' | 'xhigh') {
  const records = bindings(events)
  expect(records).toHaveLength(1)
  const record = records[0]
  if (record === undefined) throw new Error('native AGY binding is missing')
  expect(record).toMatchObject({
    runtime: 'antigravity',
    instance: liveConfig().instance,
    executable: liveConfig().executable,
    permissionMode: 'dangerously-skip-permissions',
    model: MODEL,
    effort,
  })
  expect(record.nativeSessionId).not.toBe('')
  return record
}

function assistants(events: readonly SessionEvent[]): { text: string; model: string }[] {
  return events.flatMap(event => event.type === 'assistant/message'
    ? event.data.message.content.flatMap(block => block.type === 'text'
      ? [{
        text: block.text,
        model: event.data.message.source.kind === 'model' ? event.data.message.source.model : 'unknown',
      }]
      : [])
    : [])
}

function turnReasons(events: readonly SessionEvent[]): string[] {
  return events.flatMap(event => event.type === 'turn/end' ? [event.data.reason.kind] : [])
}

function relayTexts(events: readonly SessionEvent[], senderId: string): string[] {
  return events.flatMap((event) => {
    if (event.type !== 'user/message') return []
    const source = event.data.source
    if (source.kind !== 'agent-message' || source.form !== 'relay' || source.senderSessionId !== senderId) return []
    return [event.data.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')]
  })
}

function admittedRelayTexts(events: readonly SessionEvent[], senderId: string): string[] {
  return events.flatMap((event) => {
    if (event.type !== 'agent/inbox/spliced' || event.data.target !== 'next-step') return []
    return event.data.inserted.flatMap((message) => {
      const source = message.source
      if (source.kind !== 'agent-message' || source.form !== 'relay' || source.senderSessionId !== senderId) return []
      return [message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')]
    })
  })
}

function taskHistory(events: readonly SessionEvent[], subject: string) {
  return events.flatMap(event => event.type === 'team/task' && event.data.task.subject === subject
    ? [event.data.task]
    : [])
}

function nativeInstructions(events: readonly SessionEvent[]): string {
  return events.flatMap(event => event.type === 'native/system-instruction'
    ? [event.data.systemPrompt ?? '', event.data.instructions ?? '']
    : []).join('\n')
}

function dispatchStates(events: readonly SessionEvent[]): string[] {
  return events.flatMap(event => event.type === 'native/input-dispatch' ? [event.data.state] : [])
}

function expectNoDshModelRequest(events: readonly SessionEvent[]): void {
  expect(events.some(event => event.type === 'request/header')).toBe(false)
}

describe('AGY Team Loader composition', () => {
  it('loads member and root presets without probing or starting AGY', { timeout: 90_000, retry: 0 }, async () => {
    const { result, stderr } = await runDriver<CompositionResult>({
      label: 'AGY Team preset composition',
      scenario: 'composition',
      env: {
        DSH_AGY_TEAM_INSTANCE: 'preflight',
        DSH_AGY_TEAM_EXECUTABLE: '/nonexistent/agy-team-smoke',
      },
    })
    expect(stderr).toBe('')
    expect(result).toEqual({
      scenario: 'composition',
      presets: ['native-agy-neon-member', 'native-agy-neon-lead'],
      provider: 'agy-native',
    })
  })
})

describe.skipIf(!OPT_IN)('native AGY Team live smoke', () => {
  it('runs a High member through Team MCP and cold-resumes it after full DSH teardown', {
    timeout: 750_000,
    retry: 0,
  }, async () => {
    const config = liveConfig()
    const rootId = 'agy-member-lead'
    const nonce = randomUUID()
    const subject = `AGY_TEAM_TASK_${nonce}`
    const marker = `AGY_TEAM_MARKER_${randomUUID()}`
    const task1 = `You are agy-member in a bounded smoke test in an empty temporary directory. Use only the native Team MCP tools named here; do not use shell, file, web, or other tools. First call team_task_create with subject "${subject}" and description "bounded native Team smoke". Call team_task_get for the returned id, then team_task_update with action "claim" and that creation revision. Call team_task_get again and complete the task with action "complete" and the new current revision. Call send_message with target "lead" and message exactly "AGY_MEMBER_RELAY ${marker}". Reply exactly "AGY_MEMBER_T1_DONE ${subject} ${marker} <task-id>", replacing <task-id> with the actual id. Remember the marker and task id for your next turn.`
    const task2 = `Continue the same native AGY conversation after a full DSH process restart. Use only team_task_list and team_task_get to find the completed task whose subject is "${subject}". Do not create another task and do not use any other tools. Recall the independent marker from your first turn, then reply exactly "AGY_MEMBER_T2_DONE <marker> <task-id>" using that recalled marker and the stored task id.`
    expect(task2).not.toContain(marker)
    await withLiveDir(async (cwd) => {
      const common = {
        DSH_AGY_TEAM_INSTANCE: config.instance,
        DSH_AGY_TEAM_EXECUTABLE: config.executable,
        DSH_AGY_TEAM_ROOT_ID: rootId,
      }
      const first = (await runLive(cwd, 'member-start', { ...common, DSH_AGY_TEAM_T1: task1 })).result
      expect(first.rootId).toBe(rootId)
      const firstBinding = binding(first.memberEvents, 'high')
      expectNoDshModelRequest(first.memberEvents)
      expect(nativeInstructions(first.memberEvents)).toContain('teammate "agy-member"')
      expect(turnReasons(first.memberEvents)).toEqual(['completed'])
      const firstAssistants = assistants(first.memberEvents)
      expect(firstAssistants).toHaveLength(1)
      expect(firstAssistants[0]?.model).toBe(MODEL)
      const history = taskHistory(first.rootEvents, subject)
      expect(history.map(task => ({ revision: task.revision, status: task.status }))).toEqual([
        { revision: 1, status: 'pending' },
        { revision: 2, status: 'in_progress' },
        { revision: 3, status: 'completed' },
      ])
      expect(JSON.stringify(history)).not.toContain(marker)
      const task = history.at(-1)
      if (task === undefined) throw new Error('native member task is missing')
      expect(task.ownerId).toBe(first.memberId)
      expect(firstAssistants[0]?.text).toContain(`AGY_MEMBER_T1_DONE ${subject} ${marker} ${task.id}`)
      expect(relayTexts(first.rootEvents, first.memberId)).toContain(`Team message from agy-member:\nAGY_MEMBER_RELAY ${marker}`)

      const second = (await runLive(cwd, 'member-resume', {
        ...common,
        DSH_AGY_TEAM_MEMBER_ID: first.memberId,
        DSH_AGY_TEAM_T2: task2,
      })).result
      expect(second.memberId).toBe(first.memberId)
      expect(binding(second.memberEvents, 'high').nativeSessionId).toBe(firstBinding.nativeSessionId)
      expect(bindings(second.memberEvents)).toHaveLength(1)
      expectNoDshModelRequest(second.memberEvents)
      expect(turnReasons(second.memberEvents)).toEqual(['completed', 'completed'])
      const secondAssistants = assistants(second.memberEvents)
      expect(secondAssistants).toHaveLength(2)
      expect(secondAssistants.map(assistant => assistant.model)).toEqual([MODEL, MODEL])
      expect(secondAssistants[1]?.text).toContain(`AGY_MEMBER_T2_DONE ${marker} ${task.id}`)
      const resumedInput = relayTexts(second.memberEvents, rootId).find(text => text.includes('full DSH process restart'))
      expect(resumedInput).toBeDefined()
      expect(resumedInput).not.toContain(marker)
      expect(dispatchStates(second.memberEvents)).not.toContain('ambiguous')
      expect(dispatchStates(second.memberEvents)).not.toContain('rejected')
      expect(dispatchStates(second.memberEvents).filter(state => state === 'accepted').length).toBeGreaterThanOrEqual(2)
      expect(taskHistory(second.rootEvents, subject).at(-1)).toMatchObject({ revision: 3, status: 'completed' })
    })
  })

  it('runs an XHigh root Lead that spawns, messages, and interrupts a deterministic non-AGY teammate', {
    timeout: 420_000,
    retry: 0,
  }, async () => {
    const config = liveConfig()
    const rootId = 'agy-native-root'
    const marker = `AGY_ROOT_MESSAGE_${randomUUID()}`
    const prompt = `You are the native AGY root Team Lead in a bounded smoke test in an empty temporary directory. Use only the Team tools named here and do not call wait_agent, shell, file, web, or other tools. First call spawn_teammate with name "deterministic-member", description "Scripted hanging non-AGY teammate", prompt "Remain available without tools", context "fresh", and backend "deterministic". Then call send_message with target "deterministic-member" and message exactly "${marker}". Then call interrupt_agent with target "deterministic-member". Finish by replying exactly "AGY_ROOT_DONE ${marker}". Do not create any Team tasks.`
    await withLiveDir(async (cwd) => {
      const { result } = await runLive(cwd, 'root-lead', {
        DSH_AGY_TEAM_INSTANCE: config.instance,
        DSH_AGY_TEAM_EXECUTABLE: config.executable,
        DSH_AGY_TEAM_ROOT_ID: rootId,
        DSH_AGY_TEAM_ROOT_PROMPT: prompt,
      })
      expect(result.rootId).toBe(rootId)
      binding(result.rootEvents, 'xhigh')
      expectNoDshModelRequest(result.rootEvents)
      expect(nativeInstructions(result.rootEvents)).toContain('Team Lead named "lead"')
      expect(nativeInstructions(result.rootEvents)).toContain('spawn_teammate')
      expect(turnReasons(result.rootEvents)).toEqual(['completed'])
      const rootAssistants = assistants(result.rootEvents)
      expect(rootAssistants).toHaveLength(1)
      expect(rootAssistants[0]).toMatchObject({ model: MODEL, text: `AGY_ROOT_DONE ${marker}` })
      expect(result.rootEvents.some(event => event.type === 'team/task')).toBe(false)
      expect(result.rootEvents.some(event => event.type === 'team/member'
        && event.data.member.name === 'deterministic-member' && event.data.member.provider === 'spawn')).toBe(true)

      expect(admittedRelayTexts(result.memberEvents, rootId)).toEqual([`Team message from lead:\n${marker}`])
      expect(turnReasons(result.memberEvents)).toEqual(['aborted'])
      const abortCauses = result.memberEvents.flatMap(event => event.type === 'turn/end' && event.data.reason.kind === 'aborted'
        ? [event.data.reason.reason.kind]
        : [])
      expect(abortCauses).toEqual(['parent'])
      expect(result.memberEvents.some(event => event.type === 'assistant/message' && event.data.interrupted === true
        && event.data.message.content.some(block => block.type === 'text' && block.text === 'waiting for interrupt'))).toBe(true)
      const requestConfigs = result.memberEvents.flatMap(event => event.type === 'request/header'
        ? [event.data.header.config]
        : [])
      expect(requestConfigs.length).toBeGreaterThan(0)
      expect(requestConfigs).toContainEqual(expect.objectContaining({ provider: 'fixture-member', model: 'fixture-hang' }))
      expect(bindings(result.memberEvents)).toEqual([])
    })
  })
})
