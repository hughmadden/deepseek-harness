/** Credential-free stdio access to one activation's host-owned OAR tools. */
import { randomUUID } from 'node:crypto'
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { request, type ClientRequest } from 'node:http'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { McpServer, ServedMcpTools } from '@botiverse/oar'

// Fixed code, not generated from tool input. Only the revocable socket path crosses
// into the child; the authenticated HTTP endpoint remains in this host process.
const RELAY = `const net=require('node:net');
const socket=net.connect(process.argv[1]);
socket.on('error',()=>process.exit(1));
socket.on('close',()=>process.exit(0));
process.stdin.on('error',()=>socket.destroy());
process.stdout.on('error',()=>socket.destroy());
process.stdin.pipe(socket);socket.pipe(process.stdout);`
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024

/**
 * Wrap an exact Agent's served tools in an activation-private Unix/stdio channel.
 * The owning uid can access the socket; this does not isolate same-uid processes.
 * Closing revokes existing connections and the old path, but does not close OAR.
 * Malformed traffic, upstream failures, or messages/buffered output above 4 MiB
 * terminate that relay without exposing upstream configuration in diagnostics.
 * @param server The live OAR bearer-protected loopback tool endpoint.
 * @returns Credential-free MCP configuration and an idempotent, awaited disposer.
 */
export async function wrapAgyMcp(server: ServedMcpTools['server']): Promise<{
  server: McpServer
  close(): Promise<void>
}> {
  if (process.platform === 'win32') throw new Error('Antigravity tool transport requires Unix sockets')
  const endpoint = new URL(server.url)
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1'
    || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('Antigravity tool transport requires an OAR loopback endpoint')
  }
  const directory = await mkdtemp(join(tmpdir(), 'dsh-agy-'))
  const path = join(directory, 'mcp.sock')
  const sockets = new Set<Socket>()
  const requests = new Set<ClientRequest>()
  let closing: Promise<void> | undefined
  const listener = createServer((socket) => {
    if (closing) { socket.destroy(); return }
    sockets.add(socket)
    socket.pause()
    const owned = new Set<ClientRequest>()
    let session: string = randomUUID()
    let input = Buffer.alloc(0)
    const stop = () => { socket.destroy() }
    const send = (text: string) => {
      if (socket.destroyed) return
      if (socket.writableLength + Buffer.byteLength(text) + 1 > MAX_MESSAGE_BYTES) { stop(); return }
      if (!socket.write(`${text}\n`)) socket.pause()
    }
    socket.on('drain', () => { socket.resume() })
    socket.on('error', stop)
    socket.once('close', () => {
      sockets.delete(socket)
      for (const pending of owned) pending.destroy()
    })
    const open = (method: 'POST' | 'GET', body?: string) => {
      const outgoing = request(endpoint, {
        method,
        headers: {
          ...server.headers,
          'content-type': 'application/json',
          accept: method === 'GET' ? 'text/event-stream' : 'application/json',
          'mcp-session-id': session,
        },
      })
      owned.add(outgoing)
      requests.add(outgoing)
      outgoing.once('close', () => { owned.delete(outgoing); requests.delete(outgoing) })
      outgoing.on('error', stop)
      outgoing.on('response', (response) => {
        if (response.statusCode !== 200 && response.statusCode !== 202) {
          response.destroy()
          stop()
          return
        }
        // Subscribe before admitting requests, so list changes cannot overtake startup.
        if (method === 'GET') socket.resume()
        const nextSession = response.headers['mcp-session-id']
        if (method === 'POST' && typeof nextSession === 'string') session = nextSession
        let pending = ''
        response.setEncoding('utf8')
        response.on('error', stop)
        response.on('data', (chunk: string) => {
          pending += chunk
          if (Buffer.byteLength(pending) > MAX_MESSAGE_BYTES) { stop(); return }
          if (method === 'GET') {
            let end: number
            while ((end = pending.indexOf('\n\n')) >= 0) {
              const event = pending.slice(0, end)
              pending = pending.slice(end + 2)
              // Pinned OAR emits one JSON data line per event; comments are keepalives.
              for (const line of event.split('\n')) {
                if (line.startsWith('data: ')) send(line.slice(6))
              }
            }
          }
        })
        response.on('end', () => {
          if (method === 'POST') {
            if (pending) send(pending)
          } else stop()
        })
      })
      outgoing.end(body)
    }
    open('GET')
    socket.on('data', (chunk: Buffer) => {
      input = Buffer.concat([input, chunk])
      let end: number
      while ((end = input.indexOf(10)) >= 0) {
        if (end > MAX_MESSAGE_BYTES) { stop(); return }
        const line = input.subarray(0, end).toString('utf8')
        input = input.subarray(end + 1)
        if (line.trim()) open('POST', line)
      }
      if (input.length > MAX_MESSAGE_BYTES) stop()
    })
  })
  const close = () => closing ??= (async () => {
    const stopped = new Promise<void>((resolve, reject) => {
      listener.close((error) => {
        if (error && (!('code' in error) || error.code !== 'ERR_SERVER_NOT_RUNNING')) reject(error)
        else resolve()
      })
    })
    const drained = [...requests].map(pending => new Promise<void>((resolve) => {
      pending.once('close', resolve)
      pending.destroy()
    }))
    for (const socket of sockets) socket.destroy()
    await Promise.all([stopped, ...drained])
    // This is the exact private directory created above, never a caller path.
    await rm(directory, { recursive: true, force: true })
  })()
  try {
    await chmod(directory, 0o700)
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject)
      listener.listen(path, () => { listener.removeListener('error', reject); resolve() })
    })
    await chmod(path, 0o600)
  } catch (error) {
    await close()
    throw error
  }
  return {
    server: { name: server.name, command: process.execPath, args: ['-e', RELAY, path], env: {} },
    close,
  }
}
