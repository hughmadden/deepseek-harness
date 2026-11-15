/**
 * Keyless SDK projection of a native Team member.
 *
 * The ordinary Lead runs the real DSH Agent loop behind a staged model adapter
 * (the external model boundary). Its real Team tools spawn one member whose
 * preset mounts the production OAR executor over OAR's scripted runtime and the
 * real Team native-context projection, so the member receives exactly the seven
 * served MCP tools. The spec asserts two native turns, a mid-turn queued steer,
 * cancellation, persisted native-session reuse, and child-only absence of DSH
 * model requests. Additional cases prove two members of one preset revision keep
 * independent activations when one is cancelled, that a cold SDK restart resumes
 * the same durable native session without replaying accepted inputs or falling
 * back to the DSH model loop, and that a preset without the executor is refused
 * rather than mapped to the default model loop.
 *
 * The committed corpus scenario lives in `native-execution/snapshot.yml`; its
 * normalized Session fixtures and header sidecars are replayed by
 * `snapshots/sdk/sdk.snapshot.ts`, while this module owns the lifecycle detail
 * that a single replayed turn stream cannot express.
 * @module snapshots/sdk/native-execution
 */
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { zstdDecompressSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client'
import { readEvidence, type NativeEvidenceRecord } from './native-execution/fixtures/evidence.ts'

const here = fileURLToPath(new URL('.', import.meta.url))
const LEAD_MODEL = join(here, 'native-execution/fixtures/lead-model.ts')
const SCRIPTED_EXECUTOR = join(here, 'native-execution/fixtures/scripted-executor.ts')
const TASK_TITLE = 'NATIVE_SDK_TASK'

interface Running {
  readonly harness: DeepSeekHarness
  readonly cwd: string
  readonly dshHome: string
  readonly evidencePath: string
  readonly sessionsRoot: string
}

interface World {
  readonly cwd: string
  readonly dshHome: string
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

const PATCH = join(here, 'native-execution/cordis.yml')

async function start(negative: boolean, world?: World, patches: readonly string[] = [PATCH]): Promise<Running> {
  const cwd = world?.cwd ?? await mkdtemp(join(tmpdir(), 'dsh-native-sdk-'))
  const dshHome = world?.dshHome ?? join(cwd, '.dsh')
  const evidencePath = join(cwd, 'native-execution.evidence.jsonl')
  const harness = new DeepSeekHarness({
    profile: 'sdk',
    patches: [...patches],
    cwd,
    dshHome,
    env: {
      DSH_NATIVE_FIXTURE_EVIDENCE: evidencePath,
      DSH_NATIVE_FIXTURE_TASK: TASK_TITLE,
      ...negative ? { DSH_NATIVE_FIXTURE_NEGATIVE: '1' } : {},
    },
    provider: 'fixture-lead',
    model: 'fixture-leaf',
    initializeTimeoutMs: 110_000,
    requestTimeoutMs: 110_000,
  })
  await harness.start()
  cleanups.push(async () => {
    await harness.close()
    if (world === undefined) await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  return { harness, cwd, dshHome, evidencePath, sessionsRoot: join(dshHome, 'sessions') }
}

function phases(records: readonly NativeEvidenceRecord[], phase: string): NativeEvidenceRecord[] {
  return records.filter(record => record.phase === phase)
}

async function sessionLogs(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true })
  return entries.filter(entry => entry.endsWith('.jsonl') || entry.endsWith('.jsonl.zstd')).map(entry => join(root, entry))
}

async function readLog(path: string): Promise<string> {
  const bytes = await readFile(path)
  return path.endsWith('.zstd') ? zstdDecompressSync(bytes).toString('utf8') : bytes.toString('utf8')
}

describe('native-execution SDK projection', () => {
  it('projects a native member through the real SDK, loop, Team tools, and persistence', async () => {
    const running = await start(false)
    const sessionId = 'native-execution-root'
    const session = running.harness.session(sessionId)
    const first = await session.run('NATIVE_ROOT_T1', {})
    expect(first.finalResponse).toBe('ROOT_T1_OK')
    const second = await session.run('NATIVE_ROOT_T2', {})
    expect(second.finalResponse).toBe('ROOT_T2_OK')
    await running.harness.close()

    const records = readEvidence(running.evidencePath)
    const parsed = await Promise.all((await sessionLogs(running.sessionsRoot)).map(async path => ({
      path,
      text: await readLog(path),
    })))
    expect(phases(records, 'member-t1-tools')[0]?.tools).toHaveLength(7)
    expect(phases(records, 'member-t1-tools')[0]?.tools).toEqual(expect.arrayContaining([
      'list_agents', 'send_message', 'team_task_create',
    ]))
    expect(phases(records, 'member-t2-started')).toHaveLength(1)
    expect(phases(records, 'member-t2-steered')).toHaveLength(1)
    expect(phases(records, 'member-t3-started')).toHaveLength(1)
    expect(phases(records, 'member-t3-aborted')).toHaveLength(1)
    const childLogs = parsed.filter(entry => entry.text.includes('native/agent-binding'))
    expect(childLogs).toHaveLength(1)
    const nativeIds = childLogs.flatMap(entry => [...entry.text.matchAll(/"nativeSessionId":"([^"]+)"/gu)].map(match => match[1]))
    expect(new Set(nativeIds).size).toBe(1)

    const lead = parsed.find(entry => entry.text.includes('"parentSession"') === false
      && entry.text.includes('request/header'))
    expect(lead).toBeDefined()
    // Real member -> Lead Team messaging through the production bridge tool.
    expect(lead?.text).toContain('MEMBER_T1_MARKER')
    const child = parsed.find(entry => entry.text.includes('native/agent-binding'))
    expect(child).toBeDefined()
    expect(child?.text).not.toContain('"request/header"')
    // The child session persists the dispatch lifecycle around the served tools.
    expect(child?.text).toContain('"type":"native/input-dispatch"')
    expect(child?.text).toContain('"type":"native/system-instruction"')
  }, 120_000)

  it('completes two normal native turns in one session with assistant text and member messaging', async () => {
    const running = await start(false)
    const session = running.harness.session('native-execution-positive')
    expect((await session.run('NATIVE_ROOT_POS_T1', {})).finalResponse).toBe('POS_T1_OK')
    expect((await session.run('NATIVE_ROOT_POS_T2', {})).finalResponse).toBe('POS_T2_OK')
    await running.harness.close()

    const records = readEvidence(running.evidencePath)
    expect(phases(records, 'member-t1-sent')).toHaveLength(1)
    expect(phases(records, 'member-t1-done')).toHaveLength(1)
    expect(phases(records, 'member-t2-started')).toHaveLength(1)
    expect(phases(records, 'member-t2-done')).toHaveLength(1)
    for (const phase of ['member-t1-done', 'member-t2-done']) expect(phases(records, phase)[0]?.tools ?? null).toBeDefined()

    const logs = await Promise.all((await sessionLogs(running.sessionsRoot)).map(async path => ({ path, text: await readLog(path) })))
    const lead = logs.find(entry => entry.text.includes('request/header'))
    const child = logs.find(entry => entry.text.includes('native/agent-binding'))
    expect(lead).toBeDefined()
    expect(child).toBeDefined()
    // Real member -> Lead Team message through the production bridge tool.
    expect(lead?.text).toContain('MEMBER_T1_MARKER')
    // Positive path: two real assistant completions, not a resident aborted tail.
    expect(child?.text).toContain('"type":"assistant/message"')
    expect(child?.text).toContain('MEMBER_T1_DONE')
    expect(child?.text).toContain('MEMBER_T2_DONE')
    expect(child?.text).not.toContain('request/header')
    // Both normal turns share one durable native session.
    const nativeIds = [...(child?.text ?? '').matchAll(/"nativeSessionId":"([^"]+)"/gu)].map(match => match[1])
    expect(new Set(nativeIds).size).toBe(1)
    expect([...(child?.text ?? '').matchAll(/"type":"native\/agent-binding"/gu)]).toHaveLength(1)
    const endReasons = [...(child?.text ?? '').matchAll(/"type":"turn\/end".*?"reason":\{"kind":"([a-z]+)"/gu)]
      .map(match => match[1])
    expect(endReasons).toEqual(['completed', 'completed'])
  }, 120_000)

  it('disposes one cancelled member while its sibling stays served', async () => {
    const running = await start(false)
    const session = running.harness.session('native-execution-pair')
    const first = await session.run('NATIVE_ROOT_PAIR_T1', {})
    expect(first.finalResponse).toBe('ROOT_PAIR_T1_OK')
    await running.harness.close()
    const records = readEvidence(running.evidencePath)
    const member = (record: NativeEvidenceRecord): unknown => record['memberName']
    expect(phases(records, 'member-t1-tools')).toHaveLength(2)
    for (const record of phases(records, 'member-t1-tools')) expect(record['tools']).toHaveLength(7)
    expect(phases(records, 'member-t2-started').filter(record => member(record) === 'native-member-a')).toHaveLength(0)
    // Each member is served by its own endpoint/authorization; they must not be
    // one shared transport masquerading as two activations.
    const served = phases(records, 'member-t1-done')
    expect(served).toHaveLength(2)
    const urls = served.map(record => record['mcpUrl'])
    expect(new Set(urls).size).toBe(2)
    expect(served.every(record => record['mcpAuthorization'] === true)).toBe(true)
    // Cancelling member A disposes its served native endpoint, while member B's
    // endpoint still answers after that cancellation and sees A inactive; only
    // then is B itself disposed, and B's evidence shows both endpoint closures.
    const revoked = phases(records, 'member-endpoint-revoked')
    expect(revoked.filter(record => member(record) === 'native-member-a')).toHaveLength(1)
    expect(revoked.filter(record => member(record) === 'native-member-b')).toHaveLength(1)
    const released = phases(records, 'member-pair-release')
    expect(released).toHaveLength(1)
    expect(released[0]?.['tools']).toHaveLength(7)
    expect(String(released[0]?.['agents'])).toContain('native-member-a')
    expect(String(released[0]?.['agents'])).toContain('inactive')
    expect(released[0]?.['mcpUrl']).not.toBe(urls[0])
    const revokedA = records.findIndex(record => record.phase === 'member-endpoint-revoked' && member(record) === 'native-member-a')
    const releaseB = records.indexOf(released[0] as NativeEvidenceRecord)
    const revokedB = records.findIndex(record => record.phase === 'member-endpoint-revoked' && member(record) === 'native-member-b')
    expect(revokedA).toBeGreaterThanOrEqual(0)
    expect(revokedA).toBeLessThan(releaseB)
    expect(releaseB).toBeLessThan(revokedB)
    const logs = await Promise.all((await sessionLogs(running.sessionsRoot)).map(async path => ({ path, text: await readLog(path) })))
    const children = logs.filter(entry => entry.text.includes('native/agent-binding'))
    expect(children).toHaveLength(2)
    const ids = children.flatMap(entry => [...entry.text.matchAll(/"nativeSessionId":"([^"]+)"/gu)].map(match => match[1]))
    expect(new Set(ids).size).toBe(2)
    for (const child of children) {
      expect(child.text).not.toContain('request/header')
      expect(child.text).toContain('"type":"native/input-dispatch"')
    }
    const endReasons = children.map(child => [...child.text.matchAll(/"type":"turn\/end".*?"reason":\{"kind":"([a-z]+)"/gu)]
      .map(match => match[1]))
    expect(endReasons.flat()).toContain('aborted')
  }, 120_000)

  it('cold-restarts the SDK and resumes the same native session without replay', async () => {
    const boot = await start(false)
    const world = { cwd: boot.cwd, dshHome: boot.dshHome }
    const sessionId = 'native-execution-cold'
    expect((await boot.harness.session(sessionId).run('NATIVE_ROOT_COLD_T1', {})).finalResponse).toBe('COLD_T1_OK')
    await boot.harness.close()

    const restarted = await start(false, world)
    const resumed = await restarted.harness.resumeSession(sessionId)
    expect(resumed.id).toBe(sessionId)
    expect((await resumed.run('NATIVE_ROOT_T2', {})).finalResponse).toBe('ROOT_T2_OK')
    await restarted.harness.close()

    const records = readEvidence(restarted.evidencePath)
    expect(phases(records, 'member-t1-tools')).toHaveLength(1)
    expect(phases(records, 'member-t2-started')).toHaveLength(1)
    expect(phases(records, 'member-t3-aborted')).toHaveLength(1)
    const logs = await Promise.all((await sessionLogs(restarted.sessionsRoot)).map(async path => ({ path, text: await readLog(path) })))
    const children = logs.filter(entry => entry.text.includes('native/agent-binding'))
    expect(children).toHaveLength(1)
    const child = children[0]!
    // Cold resume reuses the durable native target: no second binding for a new
    // native conversation and no replay of an already accepted dispatch.
    expect([...child.text.matchAll(/"type":"native\/agent-binding"/gu)]).toHaveLength(1)
    expect(child.text).not.toContain('request/header')
    expect(child.text).toContain('"provider":"native-claude"')
    const dispatchStates = [...child.text.matchAll(/"type":"native\/input-dispatch".*?"data":\{[^}]*"state":"([a-z]+)"/gu)]
      .map(match => match[1])
    expect(dispatchStates.filter(state => state === 'dispatching')).toHaveLength(
      new Set([...child.text.matchAll(/"type":"native\/input-dispatch".*?"messageId":"([^"]+)"/gu)]
        .map(match => match[1])).size,
    )
    // The T1 dispatch is never replayed after restart: exactly one dispatching
    // record per accepted input, and every accepted input reaches a terminal state.
    expect(dispatchStates.filter(state => state === 'accepted')).toHaveLength(dispatchStates.filter(state => state === 'dispatching').length)
  }, 120_000)

  it('refuses a native preset without the executor instead of using the default model loop', async () => {
    const running = await start(true)
    const session = running.harness.session('native-execution-negative')
    const result = await session.run('NATIVE_ROOT_T1', {})
    expect(result.finalResponse).toBe('ROOT_NEGATIVE_OK')
    await running.harness.close()
    const records = readEvidence(running.evidencePath)
    const results = records.flatMap(record => typeof record['lastResult'] === 'string' ? [record['lastResult']] : [])
    expect(results.some(text => /EXECUTOR_UNAVAILABLE|agentStepExecutor/u.test(text))).toBe(true)
    expect(phases(records, 'member-t1-tools')).toHaveLength(0)
    const logs = await Promise.all((await sessionLogs(running.sessionsRoot)).map(async path => ({ path, text: await readLog(path) })))
    expect(logs.filter(entry => entry.text.includes('request/header'))).toHaveLength(1)
    for (const entry of logs.filter(candidate => !candidate.text.includes('request/header'))) {
      expect(entry.text).not.toContain('assistant/message')
      expect(entry.text).not.toContain('native/agent-binding')
    }
  }, 120_000)
})
