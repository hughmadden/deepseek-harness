/**
 * Keyless preflight fixture: the production OAR Claude step executor over
 * OAR's external scripted runtime. Only the external runtime is mocked; MCP
 * serving, native binding/dispatch logging, the Agent step contract, and the
 * real Lead/Team composition are production code.
 *
 * The scripted member stays resident until the staged Lead has issued real
 * `wait_agent` calls. It emits bounded real served-MCP task-change
 * notifications until the Lead's second wait has demonstrably completed (its
 * following re-list is recorded), so each preflight turn gets two event-driven
 * wait/re-list cycles without fixed-duration holds.
 * @module dsh-experimental-subagent-oar/tests/fixtures/native-preflight-executor
 */
import { appendFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createOarClaudeExecutor } from '../../lib/execution.js'
import { scriptedRuntime } from '../../node_modules/@botiverse/oar/dist/testing/index.js'

export const name = 'native-preflight-executor'

/** One JSON-RPC result body from the loopback MCP endpoint. */
function parseServerBody(text) {
  const trimmed = text.trim()
  if (trimmed.startsWith('{')) return JSON.parse(trimmed)
  const data = trimmed.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim())
  const last = data.at(-1)
  if (last === undefined) throw new Error(`preflight MCP returned no JSON body: ${trimmed.slice(0, 200)}`)
  return JSON.parse(last)
}

/** Minimal MCP streamable-HTTP client for the served Team tools. */
class McpClient {
  constructor(url, headers) {
    this.url = url
    this.headers = headers
    this.sessionId = undefined
    this.seq = 0
  }

  async request(method, params) {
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
    if (body.error !== undefined) throw new Error(`preflight MCP ${method} failed: ${body.error.message ?? 'unknown'}`)
    return body.result
  }

  async initialize() {
    await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'native-preflight', version: '1.0.0' },
    })
  }

  async callTool(name, arguments_) {
    const result = await this.request('tools/call', { name, arguments: arguments_ })
    const text = (result.content ?? []).flatMap(block => block.type === 'text' && block.text !== undefined ? [block.text] : []).join('\n')
    if (result.isError === true) throw new Error(`preflight ${name} failed: ${text}`)
    return text
  }
}

/** Append one preflight MCP barrier record to the scenario evidence log. */
function recordMcp(evidencePath, turn, tool, count) {
  appendFileSync(evidencePath, JSON.stringify({ phase: 'preflight-mcp', value: { turn, tool, count } }) + '\n')
}

/** Count committed staged Lead wait_agent calls for one preflight turn. */
async function waitCount(evidencePath, turn) {
  let text = ''
  try { text = await readFile(evidencePath, 'utf8') } catch { return 0 }
  return text.split('\n').filter(line => line.trim() !== '').flatMap((line) => {
    try { return [JSON.parse(line)] } catch { return [] }
  }).filter(record => record.phase === 'call' && record.value?.turn === turn && record.value?.name === 'wait_agent').length
}

/** Count committed staged Lead list_agents calls for one preflight turn. */
async function listCount(evidencePath, turn) {
  let text = ''
  try { text = await readFile(evidencePath, 'utf8') } catch { return 0 }
  return text.split('\n').filter(line => line.trim() !== '').flatMap((line) => {
    try { return [JSON.parse(line)] } catch { return [] }
  }).filter(record => record.phase === 'call' && record.value?.turn === turn && record.value?.name === 'list_agents').length
}

/** Poll the evidence barrier until the staged Lead has issued the requested wait call. */
async function waitForWaitCall(evidencePath, turn, target) {
  const deadline = Date.now() + 20_000
  while (Date.now() <= deadline) {
    if (await waitCount(evidencePath, turn) >= target) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`preflight member: Lead wait_agent #${String(target)} did not arrive for turn ${String(turn)}`)
}

export async function apply(ctx) {
  let memberTurns = 0
  const base = scriptedRuntime({
    id: 'preflight-scripted',
    model: 'preflight-model',
    turn: async turn => {
      const memberTurn = turn.options.mcpServers?.[0]
      if (memberTurn === undefined || !('url' in memberTurn)) throw new Error('preflight member: no served MCP endpoint')
      const evidencePath = process.env['DSH_LIVE_EVIDENCE']
      if (evidencePath === undefined) throw new Error('preflight member: evidence path missing')
      memberTurns += 1
      const turnNumber = memberTurns
      const client = new McpClient(memberTurn.url, memberTurn.headers ?? {})
      await client.initialize()
      await waitForWaitCall(evidencePath, turnNumber, 1)
      // The wait intent is recorded before the waiter registers, so keep emitting
      // real task-change notifications until the Lead's post-wait re-list proves
      // the second wait actually received one. Each RPC is an async yield; this
      // is bounded and has no fixed delay as a correctness condition.
      let notifications = 0
      let landed = false
      while (notifications < 20) {
        await client.callTool('team_task_create', {
          subject: `PREFLIGHT_WAKE_${String(turnNumber)}_${String(notifications)}`,
          description: 'preflight event barrier',
        })
        notifications += 1
        if (await waitCount(evidencePath, turnNumber) >= 2 && await listCount(evidencePath, turnNumber) >= 3) {
          landed = true
          break
        }
      }
      if (!landed) throw new Error(`preflight member: task-change barrier did not land for turn ${String(turnNumber)}`)
      recordMcp(evidencePath, turnNumber, 'team_task_create', notifications)
      await waitForWaitCall(evidencePath, turnNumber, 2)
      turn.say(`PREFLIGHT_DONE:${String(turnNumber)}`)
    },
  })
  const runtime = Object.assign(Object.create(base), {
    authStatus: async () => ({
      kind: 'logged_in',
      source: 'preflight',
      account: { credential: 'account', method: 'claude.ai', metering: 'plan' },
    }),
    session: async (...args) => await base.session(...args),
  })
  const executor = createOarClaudeExecutor(ctx, {
    instance: 'preflight',
    executable: '/usr/local/bin/claude',
    configDir: '/tmp/claude-preflight',
    permissionMode: 'dontAsk',
    userConfiguration: 'exclude',
  }, runtime)
  await executor.ready()
  ctx.provide('agentStepExecutor', executor)
  ctx.effect(() => () => executor.dispose(), 'native-preflight-executor.dispose()')
}
