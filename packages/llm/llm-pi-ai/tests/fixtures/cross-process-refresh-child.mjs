/**
 * One child of the cross-process shared-store fixture.
 *
 * Loads the built public provider path under plain Node (the published
 * artifact, not tsx) with a shared temp credential file. It announces READY,
 * waits for the parent's stdio gate, then starts exactly one native Codex
 * request through an alias route over the shared expired account. The OAuth
 * token endpoint is redirected to the parent-owned fake server; the chat
 * request goes to the parent-owned fake SSE endpoint. Request failure is
 * reported, not fatal: the parent asserts the wire observations.
 */

import { pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'

const root = process.env.DSH_ROOT
if (root === undefined || root.length === 0) throw new Error('DSH_ROOT is required')

/** Import one built artifact by repository-relative path. */
const load = relative => import(pathToFileURL(`${root}/${relative}`).href)

const [{ Context }, { default: LlmRuntime, createUserMessage }, credentialsModule, LlmPiAi] = await Promise.all([
  load('vendor/cordis/lib/index.js'),
  load('packages/llm/llm/lib/index.js'),
  load('packages/credentials/credentials-local/lib/index.js'),
  load('packages/llm/llm-pi-ai/lib/index.js'),
])

// The token endpoint is a provider constant; redirect exactly that origin to
// the parent's fake OAuth server. Chat requests already point at the parent's
// endpoint through the route's baseURL.
const realFetch = globalThis.fetch
globalThis.fetch = (input, init) => {
  const url = String(input)
  if (url.startsWith('https://auth.openai.com/oauth/token')) {
    return realFetch(`${process.env.PARENT_URL}/oauth/token`, init)
  }
  return realFetch(input, init)
}

const ctx = new Context()
await ctx.plugin(LlmRuntime)
await ctx.plugin(credentialsModule.default, { path: process.env.CREDENTIAL_PATH, watch: false })
await ctx.plugin(LlmPiAi, { providers: JSON.parse(process.env.PROVIDERS_JSON) })

process.stdout.write('READY\n')

// The stdio gate: the parent releases both children together, so both requests
// race on the shared record instead of starting apart.
await new Promise((resolve, reject) => {
  const lines = createInterface({ input: process.stdin })
  lines.once('line', line => {
    if (line.trim() === 'go') resolve(undefined)
    else reject(new Error(`unexpected gate line: ${line}`))
  })
})

let ok = false
let error
try {
  const stream = ctx.llm.stream({
    provider: process.env.PROVIDER,
    model: 'gpt-5.5',
    messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
  })
  for await (const _chunk of stream) { /* the parent asserts wire observations */ }
  ok = true
} catch (failure) {
  error = failure instanceof Error ? failure.message : String(failure)
}

try {
  await ctx.fiber.dispose()
} catch {
  // The request outcome is already captured; teardown failure must not hide it.
}

process.stdout.write(`DONE ${JSON.stringify({ ok, ...error === undefined ? {} : { error } })}\n`)
process.exitCode = 0
