/**
 * Opt-in live native smoke for one installed Claude CLI instance. Off by default;
 * requires `DSH_NATIVE_LIVE_SMOKE=1` plus explicit `DSH_LIVE_INSTANCE`,
 * `DSH_LIVE_CONFIG_DIR`, and `DSH_LIVE_EXECUTABLE`. No token is read or copied.
 *
 * The ordinary Lead is a staged keyless model that only issues Team tool calls;
 * the native member is the real production executor over OAR's Claude runtime,
 * with `permissionMode: dontAsk`, `userConfiguration: exclude`, a 120 s native
 * turn timeout, a temp cwd, and a temp DSH persistence root. Native Claude
 * transcript persistence stays enabled, so the login's own config directory
 * receives normal native session history; this is approved live-run behavior.
 * @module dsh-experimental-subagent-oar/tests/native-live-smoke
 */
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client'

const INSTANCE = process.env['DSH_LIVE_INSTANCE']
const CONFIG_DIR = process.env['DSH_LIVE_CONFIG_DIR']
const EXECUTABLE = process.env['DSH_LIVE_EXECUTABLE']
const ENABLED = process.env['DSH_NATIVE_LIVE_SMOKE'] === '1'
  && INSTANCE !== undefined && CONFIG_DIR !== undefined && EXECUTABLE !== undefined

const LLM_LIB = new URL('../../../../packages/llm/llm/lib/index.js', import.meta.url).href
const LIVE_EXECUTOR = '@deepseek-ai/dsh-experimental-subagent-oar/execution'
const PREFLIGHT_EXECUTOR = new URL('./fixtures/native-preflight-executor.js', import.meta.url).href
const LEAD_MODEL = String.raw`
import { LlmAdapter, ReasoningEffortId, ToolCallId } from '__LLM_LIB__'
import { appendFileSync } from 'node:fs'
const OFF = ReasoningEffortId('off')
const HIGH = ReasoningEffortId('high')
function prompt(options) {
  const texts = options.messages.flatMap(message => message.role === 'user'
    ? [message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')] : [])
  return texts.findLast(text => text.includes('LAUNCH_T1') || text.includes('LAUNCH_T2')) ?? ''
}
function results(options) {
  const mark = options.messages.findLastIndex(message => message.role === 'user'
    && /LAUNCH_T[12]/u.test(message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')))
  return options.messages.slice(mark + 1).flatMap(message => message.role === 'tool'
    ? [message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')] : [])
}
function record(phase, value) {
  const path = process.env['DSH_LIVE_EVIDENCE']
  if (path !== undefined) appendFileSync(path, JSON.stringify({ phase, value }) + '\n')
}
function memberStatus(last) {
  try {
    const list = JSON.parse(last)
    if (!Array.isArray(list)) return 'unknown'
    const member = list.find(entry => entry !== null && typeof entry === 'object'
      && (entry.target === 'native-member' || entry.name === 'native-member'))
    if (member === undefined) return 'unknown'
    if (member.status === 'running' || member.status === 'provisioning') return 'active'
    if (member.status === 'inactive') return 'inactive'
    if (member.status === 'failed') return 'failed'
    return 'unknown'
  } catch { return 'unknown' }
}
function parse(last) { try { return JSON.parse(last) } catch { return undefined } }
function isWaitResult(last) {
  const value = parse(last)
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && ('timedOut' in value || 'noProgress' in value)
}
function isTaskList(last) {
  const value = parse(last)
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.tasks)
}
class Lead extends LlmAdapter {
  async resolveModel(provider, model) {
    return { provider, id: model, name: model, reasoning: { efforts: [{ id: OFF, name: 'Off' }, { id: HIGH, name: 'High' }], defaultEffort: HIGH } }
  }
  async * stream(options) {
    const text = prompt(options)
    const seen = results(options)
    const last = seen.at(-1) ?? ''
    const turn = text.includes('LAUNCH_T2') ? 2 : 1
    const call = (name, args) => {
      record('call', { turn, name, args, calls: seen.length })
      const id = ToolCallId('live-' + name + '-' + seen.length)
      const json = JSON.stringify(args)
      return [
        { type: 'block-start', index: 0, blockType: 'tool-call' },
        { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: json },
        { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: json } },
        { type: 'usage', usage: { inputTokens: 9, outputTokens: 2 } },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ]
    }
    const finish = value => [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: value },
      { type: 'block-end', index: 0, block: { type: 'text', text: value } },
      { type: 'usage', usage: { inputTokens: 5, outputTokens: 3 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]
    if (seen.length >= 40) throw new Error('live smoke Lead staging exceeded its bounded 40-call budget')
    const waitAgent = () => call('wait_agent', { timeout_ms: 30_000 })
    if (text.includes('LAUNCH_T1')) {
      if (seen.length === 0) {
        yield* call('spawn_teammate', {
          name: 'native-member',
          description: 'Live native smoke member.',
          prompt: process.env['DSH_LIVE_T1'],
          context: 'fresh',
          backend: 'native',
        })
        return
      }
      if (seen.length === 1) { yield* call('list_agents', {}); return }
      if (isTaskList(last)) { record('team-task-list', last); yield* finish('LAUNCH_T1_OK'); return }
      if (isWaitResult(last)) {
        record('wait-result', { turn, result: parse(last) })
        yield* call('list_agents', {})
        return
      }
      const status = memberStatus(last)
      if (status === 'inactive') { yield* call('team_task_list', {}); return }
      if (status === 'active') { yield* waitAgent(); return }
      if (status === 'failed') throw new Error('live smoke T1 member failed: ' + last.slice(0, 600))
      throw new Error('live smoke T1 staging got an unexpected result: ' + last.slice(0, 600))
    }
    if (seen.length === 0) { yield* call('send_message', { target: 'native-member', message: process.env['DSH_LIVE_T2'] }); return }
    if (seen.length === 1) { yield* call('list_agents', {}); return }
    if (isWaitResult(last)) {
      record('wait-result', { turn, result: parse(last) })
      yield* call('list_agents', {})
      return
    }
    const status = memberStatus(last)
    if (status === 'inactive') { record('member-inactive-t2', last); yield* finish('LAUNCH_T2_OK'); return }
    if (status === 'active') { yield* waitAgent(); return }
    if (status === 'failed') throw new Error('live smoke T2 member failed: ' + last.slice(0, 600))
    throw new Error('live smoke T2 staging got an unexpected result: ' + last.slice(0, 600))
  }
}
export const name = 'live-smoke-lead-model'
export const inject = ['llm']
export function apply(ctx) { ctx.llm.registerAdapter(['fixture-lead'], new Lead()) }
`

async function overlay(
  cwd: string,
  sessions: string,
  instance: string,
  configDir: string,
  executable: string,
  executor: string,
): Promise<string> {
  const leadModel = join(cwd, 'lead-model.mjs')
  await writeFile(leadModel, LEAD_MODEL.replaceAll('__LLM_LIB__', LLM_LIB))
  const path = join(cwd, 'live-smoke.patch.yml')
  await writeFile(path, `- insert:
    - id: live-smoke-lead-model
      name: '${leadModel}'
    - id: live-smoke-registry
      name: '@deepseek-ai/dsh-agent-preset-registry'
      config:
        default: live-smoke-standard
    - id: live-smoke-standard
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: live-smoke-standard
        plugins: []
    - id: live-smoke-preset
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: live-smoke-claude
        plugins:
          - id: live-smoke-group
            name: 'cordis:group'
            group: true
            isolate:
              agentStepExecutor: true
              nativeExecutionContext: true
            config:
              - id: live-smoke-executor
                name: '${executor}'
${executor === LIVE_EXECUTOR ? `                config:
                  instance: ${instance}
                  executable: ${executable}
                  configDir: ${configDir}
                  permissionMode: dontAsk
                  userConfiguration: exclude
                  timeoutMs: 120000` : ''}
              - id: live-smoke-context
                name: '@deepseek-ai/dsh-experimental-agent-team/native-context'
    - id: live-smoke-spawn
      name: '@deepseek-ai/dsh-subagent-spawn-in-process'
      config:
        providerName: spawn-native
        inheritsParentAgentRoute: false
        requiresAgentStepExecutor: true
    - id: live-smoke-team
      name: '@deepseek-ai/dsh-experimental-agent-team'
    - id: live-smoke-team-tools
      name: '@deepseek-ai/dsh-experimental-tool-agent-team'
      config:
        interrupt: true
        backends:
          native:
            provider: spawn-native
            agentPreset: live-smoke-claude
            context: fresh
- id: session-persistence-jsonl
  config:
    root: ${sessions}
    compression: none
`)
  return path
}

function nativeProcesses(configDir: string): number[] {
  const pids: number[] = []
  for (const entry of readdirSync('/proc', { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\d+$/u.test(entry.name)) continue
    try {
      const environ = readFileSync(`/proc/${entry.name}/environ`, 'utf8')
      if (environ.split('\0').includes(`CLAUDE_CONFIG_DIR=${configDir}`)) pids.push(Number(entry.name))
    } catch { /* process exited between listing and reading */ }
  }
  return pids
}

interface InstanceResult {
  readonly cwd: string
  readonly marker: string
  readonly finalT1: string
  readonly finalT2: string
  readonly evidence: { phase: string; value: unknown }[]
  readonly childLog: string
  readonly leadLog: string
  readonly cleanup: { readonly before: number[]; readonly after: number[] }
}

function readSessionLogs(sessionsRoot: string): Map<string, string> {
  const logs = new Map<string, string>()
  for (const entry of readdirSync(sessionsRoot, { recursive: true })) {
    const path = join(sessionsRoot, String(entry))
    if (!path.endsWith('.jsonl')) continue
    logs.set(path.split('/').at(-2) ?? path, readFileSync(path, 'utf8'))
  }
  return logs
}

function assistantText(log: string): string {
  return log.split('\n').filter(line => line.trim() !== '').flatMap((line) => {
    try {
      const record = JSON.parse(line) as { type?: string; data?: { message?: { content?: { type?: string; text?: string }[] } } }
      if (record.type !== 'assistant/message') return []
      return (record.data?.message?.content ?? []).flatMap(block => block.type === 'text' && block.text !== undefined ? [block.text] : [])
    } catch { return [] }
  }).join('\n')
}

function relayLanded(leadLog: string, childId: string, marker: string): boolean {
  for (const line of leadLog.split('\n')) {
    if (line.trim() === '') continue
    let record: { type?: string; data?: { content?: unknown; source?: { kind?: string; form?: string; senderSessionId?: string } } }
    try { record = JSON.parse(line) as typeof record } catch { continue }
    if (record.type !== 'user/message') continue
    const source = record.data?.source
    if (source?.kind !== 'agent-message' || source.form !== 'relay' || source.senderSessionId !== childId) continue
    if (!Array.isArray(record.data?.content)) continue
    const texts = record.data.content.flatMap(block => block !== null && typeof block === 'object'
      && (block as { type?: string }).type === 'text' && typeof (block as { text?: unknown }).text === 'string'
      ? [(block as { text: string }).text] : [])
    if (texts.length === 2 && texts[0] === 'Team message from native-member:' && texts[1] === marker) return true
  }
  return false
}

async function removeLiveDir(dir: string): Promise<void> {
  const target = resolve(dir)
  const root = resolve(tmpdir())
  if (dirname(target) !== root || !basename(target).startsWith('dsh-live-')) {
    throw new Error(`refusing to remove a non-live-smoke temp directory: ${target}`)
  }
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

function assertLiveResult(result: InstanceResult): void {
  expect(result.finalT1).toBe('LAUNCH_T1_OK')
  expect(result.finalT2).toBe('LAUNCH_T2_OK')
  const texts = assistantText(result.childLog)
  const marker = result.marker
  const markerLine = texts.split('\n').find(line => line.startsWith('T1_DONE '))
  expect(markerLine).toContain(marker)
  const t2Text = texts.split('\n').filter(line => line.includes('T2_DONE')).join('\n')
  expect(t2Text).toContain(marker)
  expect(result.childLog).not.toContain('"type":"request/header"')
  expect(result.leadLog).toContain(marker)
  const turnReasons = result.childLog.split('\n').filter(line => line.includes('"type":"turn/end"'))
    .map(line => (JSON.parse(line) as { data?: { reason?: { kind?: string } } }).data?.reason?.kind)
  expect(turnReasons).toEqual(['completed', 'completed'])
  const bindings = result.childLog.match(/"type":"native\/agent-binding"/gu)?.length ?? 0
  const nativeIds = new Set([...result.childLog.matchAll(/"nativeSessionId":"([^"]+)"/gu)].map(match => match[1]))
  expect(bindings).toBe(1)
  expect(nativeIds.size).toBe(1)
  expect(result.cleanup.after).toEqual(result.cleanup.before)
}

async function runInstance(instance: string, configDir: string, executable: string): Promise<InstanceResult> {
  const cwd = await mkdtemp(join(tmpdir(), `dsh-live-${instance}-`))
  const dshHome = join(cwd, '.dsh')
  const evidencePath = join(cwd, 'lead.evidence.jsonl')
  const nonce = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
  const subject = `NATIVE_SMOKE_${instance}_${nonce}`
  // Independent unpredictable recall marker; deliberately absent from task fields and the T2 prompt.
  const marker = `NATIVE_T1_MARKER_${randomUUID()}`
  const task1 = `You are the live native smoke member. Use list_agents, then call team_task_create with subject "${subject}" and description "live native smoke ${nonce}", then call send_message with target "lead" and message "${marker}". Remember the marker; you must recall it in your next turn. Reply with exactly: T1_DONE ${subject} ${marker}`
  const task2 = `Continue the same native session. Use team_task_list and team_task_get for the task you created earlier. Recall the marker from your first turn and reply with exactly: T2_DONE ${subject} <that marker>`
  if (task2.includes(marker)) throw new Error('live smoke T2 prompt must not contain the recall marker')
  const patch = await overlay(cwd, join(dshHome, 'sessions'), instance, configDir, executable, LIVE_EXECUTOR)
  const before = nativeProcesses(configDir)
  const harness = new DeepSeekHarness({
    profile: 'sdk',
    patches: [patch],
    cwd,
    dshHome,
    env: { DSH_LIVE_EVIDENCE: evidencePath, DSH_LIVE_T1: task1, DSH_LIVE_T2: task2, DSH_TELEMETRY_DISABLED: '1' },
    provider: 'fixture-lead',
    model: 'fixture-leaf',
    initializeTimeoutMs: 120_000,
    requestTimeoutMs: 120_000,
  })
  let data: Omit<InstanceResult, 'cleanup' | 'cwd'> | undefined
  let bodyError: unknown
  let closeError: unknown
  try {
    await harness.start()
    const session = harness.session(`native-smoke-${instance}-${nonce}`)
    const finalT1 = (await session.run('LAUNCH_T1', {})).finalResponse
    if (finalT1 !== 'LAUNCH_T1_OK') throw new Error(`live smoke ${instance}: T1 Lead response ${finalT1}`)
    const logsAfterT1 = readSessionLogs(join(dshHome, 'sessions'))
    const parentId = `native-smoke-${instance}-${nonce}`
    const childEntry = [...logsAfterT1].find(([id]) => id !== parentId)
    const childId = childEntry?.[0]
    const childAfterT1 = childEntry?.[1] ?? ''
    const leadAfterT1 = logsAfterT1.get(parentId) ?? ''
    const evidenceAfterT1 = (await readFile(evidencePath, 'utf8')).split('\n').filter(line => line.trim() !== '')
    const taskList = evidenceAfterT1.map(line => JSON.parse(line) as { phase?: string; value?: unknown })
      .filter(record => record.phase === 'team-task-list').at(-1)?.value
    if (typeof taskList !== 'string') throw new Error(`live smoke ${instance}: no parsed team_task_list evidence`)
    const tasks = (JSON.parse(taskList) as { tasks?: { subject?: string }[] }).tasks ?? []
    const memberTask = tasks.find(task => task.subject === subject)
    if (memberTask === undefined) {
      throw new Error(`live smoke ${instance}: real Team task list has no ${subject}: ${taskList.slice(0, 800)}`)
    }
    if (taskList.includes(marker)) {
      throw new Error(`live smoke ${instance}: T1 task list payload leaked the recall marker`)
    }
    if (subject.includes(marker) || marker.includes(nonce)) {
      throw new Error(`live smoke ${instance}: recall marker is not independent of the task identifiers`)
    }
    if (!assistantText(childAfterT1).includes(`T1_DONE ${subject} ${marker}`)) {
      throw new Error(`live smoke ${instance}: T1 child has no assistant settlement: ${assistantText(childAfterT1).slice(-800)}`)
    }
    if (childId === undefined || !relayLanded(leadAfterT1, childId, marker)) {
      throw new Error(`live smoke ${instance}: T1 Lead inbox has no real relay from ${childId ?? 'unknown child'} with exact marker text`)
    }
    const finalT2 = (await session.run('LAUNCH_T2', {})).finalResponse
    if (finalT2 !== 'LAUNCH_T2_OK') throw new Error(`live smoke ${instance}: T2 Lead response ${finalT2}`)
    const logs = readSessionLogs(join(dshHome, 'sessions'))
    const childLog = [...logs].find(([id]) => id !== `native-smoke-${instance}-${nonce}`)?.[1] ?? ''
    if (childLog === '') throw new Error('live smoke: no child session log')
    const t2Inputs = childLog.split('\n').filter(line => line.trim() !== '').flatMap((line) => {
      try {
        const record = JSON.parse(line) as { type?: string; data?: { content?: { type?: string; text?: string }[] } }
        if (record.type !== 'user/message') return []
        return (record.data?.content ?? []).flatMap(block => block.type === 'text' && block.text !== undefined ? [block.text] : [])
      } catch { return [] }
    })
    const t2Input = t2Inputs.find(text => text.includes('Continue the same native session'))
    if (t2Input === undefined) throw new Error(`live smoke ${instance}: T2 member input was not recorded`)
    if (t2Input.includes(marker)) throw new Error(`live smoke ${instance}: T2 supplied input contains the recall marker`)
    data = {
      marker,
      finalT1,
      finalT2,
      evidence: evidenceAfterT1.map(line => JSON.parse(line) as { phase: string; value: unknown }),
      childLog,
      leadLog: logs.get(`native-smoke-${instance}-${nonce}`) ?? '',
    }
  } catch (error: unknown) {
    bodyError = error
  } finally {
    try {
      await harness.close()
    } catch (error: unknown) {
      closeError = error
    }
    // Keep the ORIGINAL temp directory for post-run semantic and cleanup assertions.
    // A failure preserves it and reports the path; only a fully passing run removes it.
  }
  const after = nativeProcesses(configDir)
  const cleanup = { before, after }
  const preserved = `live smoke diagnostics preserved at ${cwd}`
  const secondary: Error[] = []
  if (closeError !== undefined) secondary.push(new Error(`live smoke ${instance}: harness close failed: ${closeError instanceof Error ? closeError.message : 'non-Error rejection'}`))
  if (JSON.stringify(after) !== JSON.stringify(before)) {
    secondary.push(new Error(`live smoke ${instance}: native process baseline changed: before=[${before.join(',')}] after=[${after.join(',')}]`))
  }
  if (bodyError !== undefined) {
    const primary = bodyError instanceof Error
      ? new Error(`${bodyError.message}; ${preserved}`, { cause: bodyError })
      : new Error(`non-Error live failure; ${preserved}`, { cause: bodyError })
    if (secondary.length > 0) throw new AggregateError([primary, ...secondary], `live smoke ${instance} failed with cleanup findings; ${preserved}`)
    throw primary
  }
  if (secondary.length > 0) throw new AggregateError(secondary, `live smoke ${instance} cleanup findings; ${preserved}`)
  if (data === undefined) throw new Error(`live smoke produced no result; ${preserved}`)
  const result: InstanceResult = { ...data, cwd, cleanup }
  try {
    assertLiveResult(result)
  } catch (error: unknown) {
    throw new Error(`live smoke ${instance} semantic assertions failed; ${preserved}`, { cause: error })
  }
  return result
}

async function runPreflight(): Promise<void> {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-live-preflight-'))
  const dshHome = join(cwd, '.dsh')
  const evidencePath = join(cwd, 'lead.evidence.jsonl')
  const patch = await overlay(cwd, join(dshHome, 'sessions'), 'preflight', '/nonexistent/claude-config', '/nonexistent/claude', PREFLIGHT_EXECUTOR)
  const harness = new DeepSeekHarness({
    profile: 'sdk',
    patches: [patch],
    cwd,
    dshHome,
    env: { DSH_LIVE_EVIDENCE: evidencePath, DSH_LIVE_T1: 'preflight member T1', DSH_LIVE_T2: 'preflight member T2', DSH_TELEMETRY_DISABLED: '1' },
    provider: 'fixture-lead',
    model: 'fixture-leaf',
    initializeTimeoutMs: 60_000,
    requestTimeoutMs: 60_000,
  })
  let passed = false
  try {
    await harness.start()
    const session = harness.session('native-preflight')
    const finalT1 = (await session.run('LAUNCH_T1', {})).finalResponse
    const finalT2 = (await session.run('LAUNCH_T2', {})).finalResponse
    if (finalT1 !== 'LAUNCH_T1_OK' || finalT2 !== 'LAUNCH_T2_OK') {
      const tail = (await readFile(evidencePath, 'utf8')).split('\n').filter(line => line.trim() !== '').slice(-12).join('\n')
      throw new Error(`live staging preflight responses: ${JSON.stringify([finalT1, finalT2])}; evidence:\n${tail}`)
    }
    const records = (await readFile(evidencePath, 'utf8')).split('\n').filter(line => line.trim() !== '')
      .map(line => JSON.parse(line) as { phase?: string; value?: unknown })
    if (!records.some(record => record.phase === 'team-task-list')) {
      throw new Error('live staging preflight never reached the parsed team_task_list stage')
    }
    const calls = records.filter(record => record.phase === 'call')
      .map(record => record.value as { turn?: number; name?: string; args?: unknown })
    const t1 = calls.filter(call => call.turn === 1)
    const t2 = calls.filter(call => call.turn === 2)
    const names = (callsOfTurn: typeof calls): string[] => callsOfTurn.map(call => call.name ?? '')
    const count = (callsOfTurn: typeof calls, name: string): number => names(callsOfTurn).filter(entry => entry === name).length
    expect(names(t1).slice(0, 4)).toEqual(['spawn_teammate', 'list_agents', 'wait_agent', 'list_agents'])
    expect(names(t2).slice(0, 4)).toEqual(['send_message', 'list_agents', 'wait_agent', 'list_agents'])
    expect(count(t1, 'wait_agent')).toBeGreaterThanOrEqual(2)
    expect(count(t1, 'list_agents')).toBeGreaterThanOrEqual(2)
    expect(count(t2, 'wait_agent')).toBeGreaterThanOrEqual(2)
    expect(count(t2, 'list_agents')).toBeGreaterThanOrEqual(2)
    expect(names(t1).at(-1)).toBe('team_task_list')
    expect(names(t2).at(-1)).toBe('list_agents')
    expect(names(t2)).not.toContain('team_task_list')
    const waitResults = records.filter(record => record.phase === 'wait-result')
      .map(record => record.value as { turn?: number; result?: { timedOut?: unknown; noProgress?: unknown } })
    for (const turn of [1, 2]) {
      const firstTwo = waitResults.filter(entry => entry.turn === turn).slice(0, 2)
      expect(firstTwo).toHaveLength(2)
      for (const entry of firstTwo) {
        expect(entry.result?.timedOut).toBe(false)
        expect(entry.result).not.toHaveProperty('noProgress')
      }
    }
    for (const call of calls) {
      expect(['spawn_teammate', 'send_message', 'wait_agent', 'list_agents', 'team_task_list', 'team_task_create']).toContain(call.name)
      if (call.name === 'wait_agent') {
        const args = call.args as { timeout_ms?: unknown; target?: unknown }
        expect(Number.isSafeInteger(args.timeout_ms)).toBe(true)
        expect(args.timeout_ms).toBeGreaterThanOrEqual(10_000)
        expect(args.timeout_ms).toBeLessThanOrEqual(3_600_000)
        expect(args).not.toHaveProperty('target')
      }
    }
    const mcpBarriers = records.filter(record => record.phase === 'preflight-mcp')
      .map(record => record.value as { turn?: number; tool?: string; count?: number })
    expect(mcpBarriers.map(barrier => [barrier.turn, barrier.tool])).toEqual([
      [1, 'team_task_create'],
      [2, 'team_task_create'],
    ])
    expect(mcpBarriers.every(barrier => (barrier.count ?? 0) >= 1 && (barrier.count ?? 0) <= 20)).toBe(true)
    const logs = readSessionLogs(join(dshHome, 'sessions'))
    const child = [...logs].find(([id]) => id !== 'native-preflight')?.[1] ?? ''
    if (!assistantText(child).includes('PREFLIGHT_DONE:')) {
      throw new Error('live staging preflight child has no production-executor assistant settlement')
    }
    passed = true
  } catch (error: unknown) {
    throw new Error(`live stage preflight failed; diagnostics preserved at ${cwd}`, { cause: error })
  } finally {
    await harness.close()
    if (passed) await removeLiveDir(cwd)
  }
}

describe('native live staging preflight', () => {
  it('drives the live Lead staging through the production executor and external scripted OAR runtime', { timeout: 120_000, retry: 0 }, async () => {
    await runPreflight()
  })
})

describe.skipIf(!ENABLED)('native live smoke', () => {
  it('runs two turns on one explicitly selected login', { timeout: 600_000, retry: 0 }, async () => {
    const result = await runInstance(INSTANCE as string, CONFIG_DIR as string, EXECUTABLE as string)
    await removeLiveDir(result.cwd)
  })
})
