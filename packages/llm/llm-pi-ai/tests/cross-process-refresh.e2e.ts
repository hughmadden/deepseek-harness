/**
 * Cross-process shared-store refresh contention.
 *
 * Two real Node children load the built public provider path and share one
 * isolated credential file. Each serves a distinct alias route over the same
 * expired account, so their concurrent requests contend for the account's
 * refresh under the credentials store's cross-process lock. The parent owns the
 * fake OAuth and Codex endpoints, releases both children with one stdio gate,
 * and asserts exactly one refresh exchange and both expected native headers.
 *
 * Runs in the e2e lane (`*.e2e.ts`) because the children consume built `lib/`
 * artifacts; it self-skips when those artifacts are absent, like the other
 * built-artifact smokes. It validates the BUILT tree, so it must be run after
 * `build:artifacts` on the exact source tree being approved.
 */

import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import { recordForLogin, recordKeyFor } from '../src/auth.ts'

const packageDir = fileURLToPath(new URL('..', import.meta.url))
const root = resolve(packageDir, '../../..')
const fixture = join(packageDir, 'tests/fixtures/cross-process-refresh-child.mjs')

/** Published artifacts the children load; the smoke self-skips without them. */
const requiredArtifacts = [
  'vendor/cordis/lib/index.js',
  'packages/llm/llm/lib/index.js',
  'packages/credentials/credentials-local/lib/index.js',
  'packages/llm/llm-pi-ai/lib/index.js',
].every(relative => existsSync(join(root, relative)))

/** A JWT-shaped Codex access token carrying one ChatGPT account id. */
function accessToken(accountId: string, marker: string): string {
  const payload = Buffer.from(JSON.stringify({
    'https://api.openai.com/auth': { chatgpt_account_id: accountId },
    marker,
  })).toString('base64')
  return `header.${payload}.signature`
}

const REFRESHED_TOKEN = accessToken('acct-A', 'refreshed-token-a')

interface FakeOAuth {
  readonly url: string
  readonly refreshBodies: string[]
  readonly chatHeaders: IncomingMessage['headers'][]
  readonly close: () => Promise<void>
}

/** Parent-owned fake OAuth token endpoint plus Codex chat endpoint. */
async function fakeOAuth(): Promise<FakeOAuth> {
  const refreshBodies: string[] = []
  const chatHeaders: IncomingMessage['headers'][] = []
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      if (request.url === '/oauth/token') {
        refreshBodies.push(body)
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({
          access_token: REFRESHED_TOKEN,
          refresh_token: 'refresh-a2',
          expires_in: 3_600,
          token_type: 'Bearer',
        }))
        return
      }
      chatHeaders.push(request.headers)
      // The parent asserts the request headers; the stream itself only needs to
      // end promptly, so both children settle without external inference.
      response.writeHead(500, { 'content-type': 'application/json' })
      response.end('{}')
    })
  })
  await new Promise<void>((resolveListen) => { server.listen(0, '127.0.0.1', resolveListen) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('fake OAuth server has no port')
  return {
    url: `http://127.0.0.1:${address.port}`,
    refreshBodies,
    chatHeaders,
    close: async () => {
      await new Promise<void>((resolveClose) => {
        server.close(() => { resolveClose() })
        server.closeAllConnections()
      })
    },
  }
}

const children: ChildProcessWithoutNullStreams[] = []
const tempDirs: string[] = []

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await new Promise<void>((resolveExit) => {
      if (child.exitCode !== null || child.signalCode !== null) resolveExit()
      else child.once('exit', () => { resolveExit() })
    })
  }
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

/** Wait for one exact marker on a child's stdout, failing on early exit. */
function waitForMarker(child: ChildProcessWithoutNullStreams, marker: string): Promise<void> {
  return new Promise((resolveMarker, rejectMarker) => {
    const lines = createInterface({ input: child.stdout })
    const timer = setTimeout(() => { rejectMarker(new Error(`child did not print ${marker}`)) }, 30_000)
    lines.on('line', (line) => {
      if (!line.startsWith(marker)) return
      clearTimeout(timer)
      resolveMarker()
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      rejectMarker(new Error(`child exited ${String(code)} before ${marker}`))
    })
  })
}

/** Boot one child against the shared credential file. */
function bootChild(provider: string, credentialPath: string, parentUrl: string): ChildProcessWithoutNullStreams {
  const child = spawn(process.execPath, [fixture], {
    cwd: root,
    env: {
      ...process.env,
      DSH_ROOT: root,
      PARENT_URL: parentUrl,
      CREDENTIAL_PATH: credentialPath,
      PROVIDER: provider,
      PROVIDERS_JSON: JSON.stringify({
        [provider]: {
          account: 'openai-codex',
          catalogProvider: 'openai-codex',
          baseURL: parentUrl,
          transport: 'sse',
        },
      }),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  children.push(child)
  return child
}

describe.skipIf(!requiredArtifacts)('cross-process account refresh contention', () => {
  it('refreshes one shared account once and both alias routes use the rotated token', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-pi-cross-process-'))
    tempDirs.push(dir)
    const credentialPath = join(dir, '.credentials.yaml')

    // Seed the shared expired account through the real store the children read.
    const seed = new Context()
    await seed.plugin(LocalCredentialProvider, { path: credentialPath, watch: false })
    await seed.credentials.modifyRecord(recordKeyFor('openai-codex'), () => Promise.resolve(recordForLogin(
      undefined,
      'openai-codex',
      { type: 'oauth', access: accessToken('acct-A', 'token-a'), refresh: 'refresh-a', expires: Date.now() - 60_000 },
      { hadRecord: false },
    )))
    await seed.fiber.dispose()

    const oauth = await fakeOAuth()
    try {
      const first = bootChild('openai-codex--fast', credentialPath, oauth.url)
      const second = bootChild('openai-codex--thorough', credentialPath, oauth.url)
      await Promise.all([waitForMarker(first, 'READY'), waitForMarker(second, 'READY')])

      // One gate releases both requests together; no sleeps participate in the
      // ordering.
      first.stdin.write('go\n')
      second.stdin.write('go\n')
      await Promise.all([waitForMarker(first, 'DONE'), waitForMarker(second, 'DONE')])

      // The cross-process lock admits exactly one token exchange for the one
      // shared account, and it is the account's own refresh token.
      expect(oauth.refreshBodies).toHaveLength(1)
      const body = new URLSearchParams(oauth.refreshBodies[0])
      expect(body.get('grant_type')).toBe('refresh_token')
      expect(body.get('refresh_token')).toBe('refresh-a')
      // Both alias routes then carry the rotated token and account id.
      expect(oauth.chatHeaders).toHaveLength(2)
      expect(new Set(oauth.chatHeaders.map(headers =>
        `${String(headers.authorization)} ${String(headers['chatgpt-account-id'])}`)))
        .toEqual(new Set([`Bearer ${REFRESHED_TOKEN} acct-A`]))
    } finally {
      await oauth.close()
    }
  })
})
