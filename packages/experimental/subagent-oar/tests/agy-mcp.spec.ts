/** Real OAR HTTP tools reached through the credential-free child stdio relay. */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { stat } from 'node:fs/promises'
import { connect } from 'node:net'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { describe, expect, it, onTestFinished } from 'vitest'
import { serveMcpTools, type McpServer } from '@botiverse/oar'
import { wrapAgyMcp } from '../src/agy-mcp.ts'

function relay(server: McpServer) {
  if (!('command' in server)) throw new Error('Expected stdio MCP')
  const child = spawn(server.command, [...server.args ?? []], { env: {}, stdio: 'pipe' })
  const exited = once(child, 'exit')
  onTestFinished(async () => { if (child.exitCode === null) child.kill(); await exited })
  const lines = createInterface({ input: child.stdout })
  const messages: object[] = []
  const waiters: ((message: object) => void)[] = []
  lines.on('line', (line) => {
    const message: unknown = JSON.parse(line)
    if (typeof message !== 'object' || message === null) throw new Error('Expected MCP message object')
    const waiter = waiters.shift()
    if (waiter) waiter(message)
    else messages.push(message)
  })
  return {
    child, exited,
    write(text: string) { child.stdin.write(text) },
    send(message: object) { child.stdin.write(`${JSON.stringify(message)}\n`) },
    next(): Promise<object> {
      const message = messages.shift()
      return message ? Promise.resolve(message) : new Promise((resolve) => { waiters.push(resolve) })
    },
  }
}

async function fixture(label = 'agent-a') {
  const calls: object[] = []
  const served = await serveMcpTools({ name: label, tools: [{
    name: 'identity', inputSchema: { type: 'object' },
    handler: async (args) => { calls.push(args); return label },
  }] })
  const bridge = await wrapAgyMcp(served.server)
  onTestFinished(async () => { await bridge.close(); await served.close() })
  return { served, bridge, calls }
}

const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
  protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' },
} }

describe.skipIf(process.platform === 'win32')('Antigravity private MCP', () => {
  it('roundtrips initialize, list, call, ping and unknown methods against real OAR', async () => {
    const { bridge, calls } = await fixture()
    const client = relay(bridge.server)
    client.send({ jsonrpc: '2.0', id: 0, method: 'server/discover' })
    expect(await client.next()).toMatchObject({ id: 0, error: { code: -32601 } })
    client.send(initialize)
    expect(await client.next()).toMatchObject({ id: 1, result: { serverInfo: { name: 'agent-a' } } })
    client.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    client.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    expect(await client.next()).toMatchObject({ id: 2, result: { tools: [{ name: 'identity' }] } })
    client.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'identity', arguments: { marker: 'hello' } } })
    expect(await client.next()).toMatchObject({ id: 3, result: { content: [{ text: 'agent-a' }] } })
    expect(calls).toEqual([{ marker: 'hello' }])
    client.send({ jsonrpc: '2.0', id: 4, method: 'ping' })
    expect(await client.next()).toEqual({ jsonrpc: '2.0', id: 4, result: {} })
    client.send({ jsonrpc: '2.0', id: 5, method: 'unsupported' })
    expect(await client.next()).toMatchObject({ id: 5, error: { code: -32601 } })
    client.send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'not_this_agents_tool' } })
    expect(await client.next()).toMatchObject({ id: 6, error: { code: -32602 } })
  })

  it('keeps credentials host-side, denies unauthenticated HTTP and uses owner-only paths', async () => {
    const { bridge, served } = await fixture()
    expect('command' in bridge.server).toBe(true)
    if (!('command' in bridge.server)) return
    const path = bridge.server.args?.at(-1)
    expect(path).toBeTypeOf('string')
    if (!path) throw new Error('Missing socket path')
    expect((await stat(dirname(path))).mode & 0o777).toBe(0o700)
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect(JSON.stringify(bridge.server)).not.toContain(served.server.url)
    expect(JSON.stringify(bridge.server)).not.toContain(served.server.headers?.Authorization)
    expect(bridge.server.env).toEqual({})
    expect((await fetch(served.server.url, { method: 'POST', body: JSON.stringify(initialize) })).status).toBe(401)
  })

  it('isolates activations and revokes existing relays and stale paths on concurrent close', async () => {
    const first = await fixture('first')
    const second = await fixture('second')
    expect(first.bridge.server).not.toEqual(second.bridge.server)
    const client = relay(first.bridge.server)
    client.send(initialize)
    await client.next()
    await Promise.all([first.bridge.close(), first.bridge.close()])
    await client.exited
    if (!('command' in first.bridge.server)) throw new Error('Expected stdio')
    const path = first.bridge.server.args?.at(-1)
    if (!path) throw new Error('Missing path')
    await expect(stat(dirname(path))).rejects.toMatchObject({ code: 'ENOENT' })
    const socket = connect(path)
    const errors: unknown[] = await once(socket, 'error')
    expect(errors[0]).toMatchObject({ code: 'ENOENT' })
    const stale = relay(first.bridge.server)
    expect((await stale.exited)[0]).toBe(1)
    const live = relay(second.bridge.server)
    live.send({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'identity' } })
    expect(await live.next()).toMatchObject({ result: { content: [{ text: 'second' }] } })
    expect(first.calls).toEqual([])
  })

  it('forwards tool-list change notifications', async () => {
    const { served, bridge } = await fixture()
    const client = relay(bridge.server)
    client.send(initialize)
    await client.next()
    served.setTools([])
    expect(await client.next()).toEqual({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
  })

  it('terminates malformed JSON and oversized unterminated messages without calling tools', async () => {
    const { bridge, calls } = await fixture()
    const malformed = relay(bridge.server)
    malformed.write('not json\n')
    await malformed.exited
    const oversized = relay(bridge.server)
    oversized.child.stdin.on('error', () => { /* Revocation can close a pending write. */ })
    oversized.write('x'.repeat(4 * 1024 * 1024 + 1))
    await oversized.exited
    expect(calls).toEqual([])
  })

  it.each(['notification', 'close'] as const)('aborts an active OAR call on %s', async (mode) => {
    const started = Promise.withResolvers<undefined>()
    const aborted = Promise.withResolvers<undefined>()
    const served = await serveMcpTools({ name: 'cancellation', tools: [{
      name: 'wait', inputSchema: { type: 'object' },
      handler: async (_args, { signal }) => {
        started.resolve(undefined)
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => { aborted.resolve(undefined); resolve() }, { once: true })
        })
        return 'cancelled'
      },
    }] })
    const bridge = await wrapAgyMcp(served.server)
    onTestFinished(async () => { await bridge.close(); await served.close() })
    const client = relay(bridge.server)
    client.send(initialize)
    await client.next()
    client.send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'wait' } })
    await started.promise
    if (mode === 'close') {
      await bridge.close()
      await client.exited
    } else {
      client.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } })
      expect(await client.next()).toMatchObject({ id: 7, result: { content: [{ text: 'cancelled' }] } })
    }
    await aborted.promise
  })

  it('fails closed when the upstream bearer is rejected', async () => {
    const { served, calls } = await fixture()
    const bridge = await wrapAgyMcp({ ...served.server, headers: { Authorization: 'Bearer invalid' } })
    onTestFinished(() => bridge.close())
    const client = relay(bridge.server)
    client.send({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'identity' } })
    await client.exited
    expect(calls).toEqual([])
  })

  it('refuses non-loopback endpoints before publishing a relay', async () => {
    await expect(wrapAgyMcp({ name: 'bad', type: 'http', url: 'http://example.com/mcp' })).rejects.toThrow('loopback')
  })
})
