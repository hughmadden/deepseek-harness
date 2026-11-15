/**
 * Scripted OAR child runtime for the keyless native-execution SDK snapshot.
 *
 * Only the external CLI boundary is simulated: the executor is the production
 * `createOarClaudeExecutor` over OAR's scripted runtime, so DSH still owns the
 * child Agent, durable session, dispatch markers, MCP transport, and preset
 * composition, while the script drives the member's turns and calls the real
 * served Team tools over loopback MCP.
 * @module native-execution/fixtures/scripted-executor
 */
import type { Context } from '@deepseek-ai/cordis'
import type { AgentStepExecutionInput, AgentStepExecutionOutcome, AgentStepExecutor } from '@deepseek-ai/dsh-agent'
import { scriptedRuntime } from '../../../../packages/experimental/subagent-oar/node_modules/@botiverse/oar/dist/testing/index.js'
import { createOarClaudeExecutor } from '@deepseek-ai/dsh-experimental-subagent-oar/execution'
import { readEvidence, recordEvidence } from './evidence.ts'

const TASK_TITLE = process.env['DSH_NATIVE_FIXTURE_TASK'] ?? 'NATIVE_SDK_TASK'

/** One JSON-RPC result body from the loopback MCP endpoint. */
function parseServerBody(text: string): { result?: unknown, error?: { message?: string } } {
  const trimmed = text.trim()
  if (trimmed.startsWith('{')) return JSON.parse(trimmed) as { result?: unknown, error?: { message?: string } }
  const data = trimmed.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim())
  const last = data.at(-1)
  if (last === undefined) throw new Error(`native-execution MCP server returned no JSON body: ${trimmed.slice(0, 200)}`)
  return JSON.parse(last) as { result?: unknown, error?: { message?: string } }
}

/** A minimal MCP streamable-HTTP client bound to one served loopback endpoint. */
class McpClient {
  private sessionId: string | undefined
  private seq = 0
  private readonly url: string
  private readonly headers: Readonly<Record<string, string>>

  constructor(
    url: string,
    headers: Readonly<Record<string, string>>,
  ) {
    this.url = url
    this.headers = headers
  }

  /** Send one JSON-RPC request and return its result payload. */
  async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    this.seq += 1
    const response = await fetch(this.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...this.headers,
        ...this.sessionId === undefined ? {} : { 'mcp-session-id': this.sessionId },
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: this.seq, method, params }),
    })
    const assigned = response.headers.get('mcp-session-id')
    if (assigned !== null) this.sessionId = assigned
    const body = parseServerBody(await response.text())
    if (body.error !== undefined) throw new Error(`MCP ${method} failed: ${body.error.message ?? 'unknown'}`)
    return body.result
  }

  /** Perform the MCP handshake and return the advertised tool names. */
  async tools(): Promise<string[]> {
    await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'native-execution-fixture', version: '1.0.0' },
    })
    const result = await this.request('tools/list', {}) as { tools?: { name?: string }[] }
    return (result.tools ?? []).flatMap(tool => tool.name === undefined ? [] : [tool.name])
  }

  /** Call one served tool and return its text content. */
  async callTool(name: string, arguments_: Record<string, unknown>): Promise<string> {
    const result = await this.request('tools/call', { name, arguments: arguments_ }) as {
      content?: { type?: string, text?: string }[]
      isError?: boolean
    }
    const text = (result.content ?? []).flatMap(block => block.type === 'text' && block.text !== undefined ? [block.text] : []).join('\n')
    if (result.isError === true) throw new Error(`${name} failed: ${text}`)
    return text
  }
}

/** Poll the scenario evidence log until one phase appears. */
async function waitForEvidence(phase: string): Promise<void> {
  const path = process.env['DSH_NATIVE_FIXTURE_EVIDENCE']
  if (path === undefined || path === '') throw new Error(`native-execution: evidence path missing for ${phase}`)
  const deadline = Date.now() + 20_000
  while (Date.now() <= deadline) {
    try {
      if (readEvidence(path).some(record => record.phase === phase)) return
    } catch {
      // A concurrent append can expose a partial line; retry the read.
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`native-execution: evidence phase ${phase} did not appear`)
}

/**
 * The member's scripted conversation, synchronized only by explicit barriers:
 * task creation, an inline next-task handoff on the Lead's steer, a mid-turn
 * steer, and a final cancellation. No fixed-duration hold is used; the turn
 * stays resident because it is waiting for named inputs, not because of timing.
 */
async function runMemberTurn(turn: Parameters<Parameters<typeof scriptedRuntime>[0]['turn']>[0]): Promise<void> {
  const memberName = /teammate "([^"]+)"/u.exec(turn.options.appendSystemPrompt ?? '')?.[1] ?? 'native-member'
  const nativeSessionId = undefined
  const mcp = turn.options.mcpServers?.[0]
  if (mcp === undefined || !('url' in mcp)) throw new Error('native-execution member: no served MCP endpoint')
  const client = new McpClient(mcp.url, mcp.headers ?? {})
  const input = turn.input
  if (input.includes('NATIVE_ROOT_LEAD')) {
    // Native Team Lead: bootstrap the ordinary Team through the served tools,
    // create one native member, observe the roster, and interrupt its turn.
    const tools = await client.tools()
    recordEvidence({ role: 'lead', phase: 'lead-native-tools', tools })
    const spawned = JSON.parse(await client.callTool('spawn_teammate', {
      name: 'native-worker',
      description: 'native member created by a native Team Lead',
      prompt: 'NATIVE_MEMBER_LEAD_TASK',
      context: 'fresh',
      backend: 'native',
    })) as { member?: { target?: string } }
    recordEvidence({ role: 'lead', phase: 'lead-native-spawned', target: spawned.member?.target })
    const rows = JSON.parse(await client.callTool('list_agents', {})) as Array<{ target?: string, role?: string, status?: string }>
    recordEvidence({ role: 'lead', phase: 'lead-native-roster', rows })
    await waitForEvidence('member-lead-started')
    const interrupted = JSON.parse(await client.callTool('interrupt_agent', { target: 'native-worker' })) as { previousStatus?: string }
    recordEvidence({ role: 'lead', phase: 'lead-native-interrupted', previousStatus: interrupted.previousStatus })
    await waitForEvidence('member-lead-aborted')
    turn.say('NATIVE_LEAD_DONE')
    return
  }
  if (input.includes('NATIVE_MEMBER_LEAD_TASK')) {
    const tools = await client.tools()
    recordEvidence({ role: 'member', memberName, phase: 'member-lead-tools', tools })
    recordEvidence({ role: 'member', memberName, phase: 'member-lead-started', tools })
    await new Promise<void>((resolve) => { turn.signal.addEventListener('abort', () => resolve(), { once: true }) })
    recordEvidence({ role: 'member', memberName, phase: 'member-lead-aborted' })
    return
  }
  if (input.includes('NATIVE_MEMBER_T1_ONCE')) {
    const tools = await client.tools()
    recordEvidence({ role: 'member', memberName, phase: 'member-t1-tools', tools, nativeSessionId })
    recordEvidence({ role: 'member', memberName, phase: 'member-t1-done', nativeSessionId })
    turn.say('MEMBER_T1_DONE')
    return
  }
  if (input.includes('NATIVE_MEMBER_T1_POS')) {
    // Positive normal completion: one real assistant turn, real member -> Lead
    // messaging, and a normal turn end (no resident barrier, no cancellation).
    const tools = await client.tools()
    recordEvidence({ role: 'member', memberName, phase: 'member-t1-tools', tools, nativeSessionId })
    await client.callTool('team_task_create', { subject: `${TASK_TITLE}:${memberName}`, description: 'positive-path shared task' })
    await client.callTool('send_message', { target: 'lead', message: 'MEMBER_T1_MARKER' })
    recordEvidence({ role: 'member', memberName, phase: 'member-t1-sent', nativeSessionId })
    turn.say('MEMBER_T1_DONE')
    recordEvidence({ role: 'member', memberName, phase: 'member-t1-done', nativeSessionId })
    return
  }
  if (input.includes('NATIVE_MEMBER_T2_POS')) {
    // Normal continuation in the same native session with its own assistant text.
    recordEvidence({ role: 'member', memberName, phase: 'member-t2-started', nativeSessionId })
    const tools = await client.tools()
    recordEvidence({ role: 'member', memberName, phase: 'member-t2-tools', tools, nativeSessionId })
    await client.callTool('team_task_list', {})
    turn.say('MEMBER_T2_DONE')
    recordEvidence({ role: 'member', memberName, phase: 'member-t2-done', nativeSessionId })
    return
  }
  if (input.includes('NATIVE_MEMBER_T1')) {
    const tools = await client.tools()
    recordEvidence({ role: 'member', memberName, phase: 'member-t1-tools', tools, nativeSessionId })
    if (tools.length !== 7) throw new Error(`native-execution member expected 7 MCP tools, got ${String(tools.length)}`)
    await client.callTool('team_task_create', { subject: `${TASK_TITLE}:${memberName}`, description: 'natively created shared task' })
    // Real member -> Lead Team messaging through the production send_message
    // tool. The Lead waits for this evidence before ending its turn, so the
    // injected inbox message lands at a deterministic boundary.
    await client.callTool('send_message', { target: 'lead', message: 'MEMBER_T1_MARKER' })
    recordEvidence({ role: 'member', memberName, phase: 'member-t1-sent', nativeSessionId })
    recordEvidence({
      role: 'member',
      memberName,
      phase: 'member-t1-done',
      mcpUrl: mcp.url,
      mcpAuthorization: Object.keys(mcp.headers ?? {}).some(key => key.toLowerCase() === 'authorization'),
      nativeSessionId,
    })
    // Explicit barrier: this first turn remains resident until the Lead's next
    // staged steer (or the pair-isolation release) arrives.
    const firstSteer = await waitForSteer(turn, ['NATIVE_MEMBER_T2', 'NATIVE_PAIR_RELEASE'], 'next-task steer')
    if (firstSteer === '' && turn.signal.aborted) {
      // The Lead cancelled this activation: observe the served native endpoint
      // close rather than closing the whole process.
      const revoked = await waitForEndpointRevoked(client)
      recordEvidence({ role: 'member', memberName, phase: revoked ? 'member-endpoint-revoked' : 'member-endpoint-open', nativeSessionId })
      return
    }
    if (firstSteer.includes('NATIVE_PAIR_RELEASE')) {
      const agents = await client.callTool('list_agents', {})
      const tools = await client.tools()
      recordEvidence({ role: 'member', memberName, phase: 'member-pair-release', agents, tools, mcpUrl: mcp.url, nativeSessionId })
      // Stay resident and served until the Lead disposes this sibling too; the
      // release evidence above proves the endpoint answered after A was disposed.
      const secondSteer = await waitForSteer(turn, ['NATIVE_PAIR_CANCEL_B'], 'sibling cancellation')
      if (secondSteer === '' && turn.signal.aborted) {
        const revoked = await waitForEndpointRevoked(client)
        recordEvidence({ role: 'member', memberName, phase: revoked ? 'member-endpoint-revoked' : 'member-endpoint-open', nativeSessionId })
      }
      return
    }
    await runInlineNextTask(turn, client, memberName, nativeSessionId)
    return
  }
  if (input.includes('NATIVE_MEMBER_T2')) {
    await runInlineNextTask(turn, client, memberName, nativeSessionId)
    return
  }
  if (input.includes('NATIVE_MEMBER_LONG')) {
    recordEvidence({ role: 'member', memberName, phase: 'member-t3-started', nativeSessionId })
    await new Promise<void>((resolve) => { turn.signal.addEventListener('abort', () => resolve(), { once: true }) })
    recordEvidence({ role: 'member', memberName, phase: 'member-t3-aborted', nativeSessionId })
    return
  }
  recordEvidence({ role: 'member', memberName, phase: 'member-unexpected-input', input })
  turn.say('MEMBER_UNEXPECTED')
}

/** Run the second and third tasks inside the resident native turn, barrier by barrier. */
async function runInlineNextTask(
  turn: Parameters<Parameters<typeof scriptedRuntime>[0]['turn']>[0],
  client: McpClient,
  memberName: string,
  nativeSessionId: string | undefined,
): Promise<void> {
  recordEvidence({ role: 'member', memberName, phase: 'member-t2-started', nativeSessionId })
  const tools = await client.tools()
  recordEvidence({ role: 'member', memberName, phase: 'member-t2-tools', tools, nativeSessionId })
  await client.callTool('team_task_list', {})
  await waitForSteer(turn, ['NATIVE_MEMBER_MIDTURN'], 'mid-turn steer')
  recordEvidence({ role: 'member', memberName, phase: 'member-t2-steered', steered: turn.steered, nativeSessionId })
  recordEvidence({ role: 'member', memberName, phase: 'member-t2-done', nativeSessionId })
  await waitForSteer(turn, ['NATIVE_MEMBER_LONG'], 'cancellation steer')
  recordEvidence({ role: 'member', memberName, phase: 'member-t3-started', nativeSessionId })
  await new Promise<void>((resolve) => { turn.signal.addEventListener('abort', () => resolve(), { once: true }) })
  recordEvidence({ role: 'member', memberName, phase: 'member-t3-aborted', nativeSessionId })
}

/** Await one of the named steered inputs inside the current scripted turn. */
async function waitForSteer(
  turn: Parameters<Parameters<typeof scriptedRuntime>[0]['turn']>[0],
  markers: readonly string[],
  label: string,
): Promise<string> {
  const deadline = Date.now() + 20_000
  while (true) {
    const matched = turn.steered.find(text => markers.some(marker => text.includes(marker)))
    if (matched !== undefined) return matched
    if (Date.now() > deadline) throw new Error(`native-execution member: ${label} did not arrive`)
    if (turn.signal.aborted) return ''
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** Poll the served native endpoint until it is revoked, or report it stayed open. */
async function waitForEndpointRevoked(client: McpClient): Promise<boolean> {
  const deadline = Date.now() + 5_000
  while (Date.now() <= deadline) {
    try {
      await client.tools()
    } catch {
      return true
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return false
}

/** OAR scripted runtime with the first-party projection the production guard requires. */
function memberRuntime(): ReturnType<typeof scriptedRuntime> {
  const base = scriptedRuntime({
    id: 'dsh-native-fixture',
    model: 'native-fixture-model',
    turn: turn => runMemberTurn(turn),
  })
  return Object.assign(Object.create(base) as typeof base, {
    authStatus: async () => ({
      kind: 'logged_in' as const,
      source: 'native-execution-fixture',
      account: { credential: 'account' as const, method: 'claude.ai', metering: 'plan' as const },
    }),
  })
}

export const name = 'native-execution-scripted-executor'

/**
 * Provide the production preset-owned OAR executor over the scripted runtime.
 *
 * Registration mirrors the production plugin: await the factory's readiness so
 * the native projection is registered before any cold-restore or first turn can
 * read it, then publish the executor and own its disposal.
 */
export async function apply(ctx: Context): Promise<void> {
  const service = createOarClaudeExecutor(ctx, {
    instance: 'native-fixture',
    executable: '/native-fixture/scripted-oar',
    configDir: '/native-fixture/.claude',
    permissionMode: 'dontAsk',
    userConfiguration: 'exclude',
  }, memberRuntime())
  await service.ready()
  ctx.provide('agentStepExecutor', service)
  ctx.effect(() => () => service.dispose())
}
