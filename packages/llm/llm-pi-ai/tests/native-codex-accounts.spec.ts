/**
 * Native routing evidence for account-bound Codex routes: two configured
 * routes must reach pi-ai's real `openai-codex-responses` API with their own
 * account's Authorization and chatgpt-account-id headers, and aliases over one
 * account must share that account's single refresh. Fake network only; no live
 * grant or external inference is involved.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import type { Credential } from '@earendil-works/pi-ai'
import { grantStateOf, recordForLogin, recordKeyFor } from '../src/auth.ts'
import { assemble } from './assemble.ts'
import { closeMockServers, mockServer } from './mock-server.ts'

const dirs: string[] = []

afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
  await closeMockServers()
})

/** A JWT-shaped Codex access token carrying one ChatGPT account id. */
function accessToken(accountId: string, marker: string): string {
  const payload = Buffer.from(JSON.stringify({
    'https://api.openai.com/auth': { chatgpt_account_id: accountId },
    marker,
  })).toString('base64')
  return `header.${payload}.signature`
}

const TOKEN_A = accessToken('acct-A', 'token-a')
const TOKEN_B = accessToken('acct-B', 'token-b')
const REFRESHED_TOKEN_A = accessToken('acct-A', 'refreshed-token-a')

/** One stored grant for an account, as a completed sign-in writes it. */
function grant(access: string, refresh: string, expires: number): Credential {
  return { type: 'oauth', access, refresh, expires }
}

const MESSAGES = [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })]

/** Boot the real adapter over the real credential seam with fake HTTP. */
async function harness(providers: Record<string, Record<string, unknown>>): Promise<Context> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pi-native-codex-'))
  dirs.push(dir)
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(LocalCredentialProvider, { path: join(dir, '.credentials.yaml'), watch: false })
  await ctx.plugin(LlmPiAi, { providers })
  return ctx
}

/** Seed one account record as a deliberate sign-in would, preserving binding. */
async function seedAccount(ctx: Context, accountRef: string, credential: Credential): Promise<void> {
  await ctx.credentials.modifyRecord(recordKeyFor(accountRef), () =>
    Promise.resolve(recordForLogin(undefined, accountRef, credential, { hadRecord: false })))
}

/** The account pairs one fake endpoint actually observed. */
function observedAccounts(server: Awaited<ReturnType<typeof mockServer>>): Set<string> {
  return new Set(server.headers.map(headers =>
    `${String(headers.authorization)} ${String(headers['chatgpt-account-id'])}`))
}

describe('native Codex request routing over account-bound routes', () => {
  it('sends two concurrent routes each account\'s own Authorization and chatgpt-account-id', async () => {
    const server = await mockServer([{ status: 500, body: '{}' }, { status: 500, body: '{}' }])
    const ctx = await harness({
      // The default account route keeps its legacy route id.
      'openai-codex': { baseURL: server.url, transport: 'sse' },
      // The additional account's deterministic route id, with its guards.
      'openai-codex-1a2b3c4d': {
        account: 'openai-codex-1a2b3c4d',
        catalogProvider: 'openai-codex',
        baseURL: server.url,
        transport: 'sse',
      },
    })
    await seedAccount(ctx, 'openai-codex', grant(TOKEN_A, 'refresh-a', Date.now() + 3_600_000))
    await seedAccount(ctx, 'openai-codex-1a2b3c4d', grant(TOKEN_B, 'refresh-b', Date.now() + 3_600_000))

    await Promise.all([
      assemble(ctx, { provider: 'openai-codex', model: 'gpt-5.5', messages: MESSAGES }),
      assemble(ctx, { provider: 'openai-codex-1a2b3c4d', model: 'gpt-5.5', messages: MESSAGES }),
    ])

    expect(server.paths).toEqual(['/codex/responses', '/codex/responses'])
    expect(observedAccounts(server)).toEqual(new Set([
      `Bearer ${TOKEN_A} acct-A`,
      `Bearer ${TOKEN_B} acct-B`,
    ]))
  })

  it('refuses a bound route missing its credential before any ambient fallback', async () => {
    // anthropic ships both OAuth and api-key auth, so a missing bound credential
    // is the case where pi-ai could otherwise resolve the provider's ambient
    // environment. The explicit account route must fail closed instead.
    const server = await mockServer([])
    const ctx = await harness({
      'anthropic-1a2b3c4d': {
        account: 'anthropic-1a2b3c4d',
        catalogProvider: 'anthropic',
        baseURL: server.url,
      },
    })
    vi.stubEnv('ANTHROPIC_API_KEY', 'ambient-other-account')

    const result = await assemble(ctx, { provider: 'anthropic-1a2b3c4d', model: 'claude-sonnet-4-5', messages: MESSAGES })

    expect(result.finish).toMatchObject({ kind: 'error', failure: { code: 'ACCOUNT_SIGNED_OUT' } })
    expect(server.requests).toHaveLength(0)
    expect(server.headers).toHaveLength(0)
  })

  it('refreshes one account once for concurrent aliases and reuses the rotated token on both', async () => {
    const server = await mockServer([{ status: 500, body: '{}' }, { status: 500, body: '{}' }])
    const ctx = await harness({
      'openai-codex--fast': {
        account: 'openai-codex', catalogProvider: 'openai-codex', baseURL: server.url, transport: 'sse',
      },
      'openai-codex--thorough': {
        account: 'openai-codex', catalogProvider: 'openai-codex', baseURL: server.url, transport: 'sse',
      },
    })
    // Expired on purpose: the first request must rotate it under the store lock.
    await seedAccount(ctx, 'openai-codex', grant(TOKEN_A, 'refresh-a', Date.now() - 60_000))

    const realFetch = globalThis.fetch
    const refreshCalls: string[] = []
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input
      if (url.startsWith('https://auth.openai.com/oauth/token')) {
        // The exchange must be for the account's own grant: a scoped stub that
        // ignored the body could hide a route refreshing some other token.
        const rawBody = init?.body
        const body = rawBody instanceof URLSearchParams
          ? rawBody
          : new URLSearchParams(typeof rawBody === 'string' ? rawBody : '')
        expect(body.get('grant_type')).toBe('refresh_token')
        expect(body.get('refresh_token')).toBe('refresh-a')
        refreshCalls.push(url)
        return new Response(JSON.stringify({
          access_token: REFRESHED_TOKEN_A,
          refresh_token: 'refresh-a2',
          expires_in: 3_600,
          token_type: 'Bearer',
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return realFetch(input, init)
    })

    await Promise.all([
      assemble(ctx, { provider: 'openai-codex--fast', model: 'gpt-5.5', messages: MESSAGES }),
      assemble(ctx, { provider: 'openai-codex--thorough', model: 'gpt-5.5', messages: MESSAGES }),
    ])

    // One account record, one cross-process-locked refresh, two routes.
    expect(refreshCalls).toHaveLength(1)
    expect(observedAccounts(server)).toEqual(new Set([`Bearer ${REFRESHED_TOKEN_A} acct-A`]))
    const state = grantStateOf(await ctx.credentials.readRecord(recordKeyFor('openai-codex')))
    expect(state?.credential).toMatchObject({ access: REFRESHED_TOKEN_A, refresh: 'refresh-a2' })
    expect(state?.generation).toBe(1)
    expect(state?.binding?.label).toBeDefined()
  })
})
