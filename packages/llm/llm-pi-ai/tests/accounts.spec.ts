import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AuthorizationService from '@deepseek-ai/dsh-authorization'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import type { Credential } from '@earendil-works/pi-ai'
import { accountRef, attemptId as toAttemptId, promptId as toPromptId } from '../src/account-ids.ts'
import type { AttemptId, PromptId } from '../src/account-ids.ts'
import { ModelAccounts } from '../src/accounts.ts'
import {
  authContextFrom, credentialStoreFrom, grantStateOf, recordForLogin, recordForLogout, recordKeyFor,
} from '../src/auth.ts'
import { resolveProfiles } from '../src/config.ts'

const login = vi.hoisted(() => vi.fn())

// Deterministic suffix control for generated account refs, plus an optional
// extra configured route the allocation test needs. Empty normally, so every
// other test keeps real random allocation and the base profile set.
const allocation = vi.hoisted(() => ({
  suffixes: [] as string[],
  customRoute: undefined as string | undefined,
}))

// The collection is the boundary worth observing: a real login would open a
// browser, while everything the account service decides happens around it.
vi.mock('../src/models.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/models.ts')>(),
  createModels: () => ({ setProvider: () => {}, login }),
}))

// Only the generated-ref suffix source is pinned; the rest of the derivation is
// the real implementation.
vi.mock('../src/account-identity.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/account-identity.ts')>()
  return {
    ...original,
    generatedAccountRef: (provider: string, suffix: string) => original.generatedAccountRef(
      provider, allocation.suffixes.shift() ?? suffix,
    ),
  }
})

const ACCOUNT = 'openai-codex'
/** The branded identity of the default account, as the wire surface addresses it. */
const ACCOUNT_REF = accountRef(ACCOUNT)
/** A canonical but never-issued attempt identity, for unknown-attempt refusals. */
const UNKNOWN_ATTEMPT = toAttemptId('00000000-0000-4000-8000-000000000000')
/** A canonical but never-issued prompt identity, for stale/unknown prompt refusals. */
const UNKNOWN_PROMPT = toPromptId('00000000-0000-4000-8000-000000000001')
const ACCOUNT_KEY = recordKeyFor(ACCOUNT)

/** A JWT-shaped access token whose payload carries the Codex identity claims. */
function accessToken(accountId: string, email?: string): string {
  const payload = Buffer.from(JSON.stringify({
    ...email === undefined ? {} : { email },
    'https://api.openai.com/auth': { chatgpt_account_id: accountId },
  })).toString('base64url')
  return `header.${payload}.signature`
}

const GRANT_A: Credential = {
  type: 'oauth', access: accessToken('vendor-a', 'user-a@example.com'), refresh: 'ra', expires: Date.now() + 3_600_000,
}
const GRANT_B: Credential = {
  type: 'oauth', access: accessToken('vendor-b', 'user-b@example.com'), refresh: 'rb', expires: Date.now() + 3_600_000,
}

const dirs: string[] = []

/** The profiles the account service reports route bindings for. */
function profiles(): ReturnType<typeof resolveProfiles> {
  const custom = allocation.customRoute === undefined
    ? {}
    : {
      [allocation.customRoute]: {
        api: 'openai-completions',
        baseURL: 'https://custom.example/v1',
        models: [{ id: 'custom-model' }],
      },
    }
  return resolveProfiles({
    'openai-codex': {},
    'openai-codex--fast': { account: 'openai-codex', catalogProvider: 'openai-codex' },
    ...custom,
  }, 'deferred')
}

interface Harness {
  readonly ctx: Context
  readonly accounts: ModelAccounts
  readonly path: string
}

/** A context holding the store, the authorization seam, and the account service. */
async function harness(existingPath?: string): Promise<Harness> {
  const dir = existingPath === undefined ? await mkdtemp(join(tmpdir(), 'dsh-pi-accounts-')) : undefined
  const path = existingPath ?? join(dir!, '.credentials.yaml')
  const ctx = new Context()
  await ctx.plugin(LocalCredentialProvider, { path, watch: false })
  await ctx.plugin(AuthorizationService)
  await ctx.plugin(ModelAccounts, {
    auth: { credentials: credentialStoreFrom(ctx), authContext: authContextFrom(ctx) },
    profiles,
  })
  return { ctx, accounts: ctx.modelAccounts, path }
}

afterEach(async () => {
  login.mockReset()
  allocation.suffixes.length = 0
  allocation.customRoute = undefined
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

/** Queue the credentials successive login calls return. */
function queueLogins(...credentials: Credential[]): void {
  const pending = [...credentials]
  login.mockImplementation(async () => {
    const next = pending.shift()
    if (next === undefined) throw new Error('unexpected login call')
    return next
  })
}

/** Follow one attempt to its terminal view. */
async function settle(accounts: ModelAccounts, id: AttemptId): Promise<Awaited<ReturnType<ModelAccounts['startLogin']>>> {
  const controller = new AbortController()
  try {
    for await (const view of accounts.watchAttempt(id, controller.signal)) {
      if (view.phase === 'succeeded' || view.phase === 'failed' || view.phase === 'cancelled') return view
    }
  } finally {
    controller.abort()
  }
  throw new Error('attempt stream ended before a terminal phase')
}

/** Advance an attempt stream until the view carries a prompt. */
async function untilPrompt(
  accounts: ModelAccounts,
  id: AttemptId,
): Promise<{ view: Awaited<ReturnType<ModelAccounts['startLogin']>>; promptId: PromptId }> {
  const controller = new AbortController()
  try {
    for await (const view of accounts.watchAttempt(id, controller.signal)) {
      if (view.prompt !== undefined) return { view, promptId: view.prompt.id }
      if (view.phase === 'failed' || view.phase === 'cancelled' || view.phase === 'succeeded') {
        throw new Error(`attempt settled without a prompt (${view.phase}): ${JSON.stringify(view.error)}`)
      }
    }
  } finally {
    controller.abort()
  }
  throw new Error('no prompt')
}

describe('model account service', () => {
  it('lists each installed provider default account as signed out, with its bound routes', async () => {
    const { accounts } = await harness()

    const views = await accounts.list()

    const codex = views.find(view => view.accountRef === ACCOUNT_REF && view.catalogProvider === ACCOUNT)
    expect(codex).toMatchObject({
      status: 'missing',
      routeId: ACCOUNT,
      boundRoutes: [ACCOUNT, 'openai-codex--fast'],
    })
    expect(codex?.accountRef).toBe(ACCOUNT)
    // No credential material is observable on the wire vocabulary.
    expect(JSON.stringify(views)).not.toContain('access')
  })

  it('adds an account through the native login and lists it redacted', async () => {
    const { ctx, accounts } = await harness()
    queueLogins(GRANT_A)

    const started = await accounts.startLogin({ catalogProvider: ACCOUNT })
    expect(started.phase).toBe('starting')
    const settled = await settle(accounts, started.attemptId)

    expect(settled.phase).toBe('succeeded')
    const view = (await accounts.list()).find(account => account.accountRef === ACCOUNT_REF)
    expect(view).toMatchObject({
      status: 'authorized',
      displayLabel: 'u***@example.com',
      canRefresh: true,
      boundRoutes: [ACCOUNT, 'openai-codex--fast'],
    })
    await expect(credentialStoreFrom(ctx).read(ACCOUNT)).resolves.toEqual(GRANT_A)
  })

  it('joins the attempt already running for one account instead of starting a second', async () => {
    const { accounts } = await harness()
    let release: (credential: Credential) => void = () => {}
    login.mockImplementation(() => new Promise<Credential>((resolve) => { release = resolve }))

    const first = await accounts.startLogin({ catalogProvider: ACCOUNT })
    const second = await accounts.startLogin({ catalogProvider: ACCOUNT })

    expect(second.attemptId).toBe(first.attemptId)
    release(GRANT_A)
    await settle(accounts, first.attemptId)
  })

  it('keeps two accounts of one provider independent, each on its own record', async () => {
    const { ctx, accounts } = await harness()
    queueLogins(GRANT_A, GRANT_B)

    const defaultLogin = await accounts.startLogin({ catalogProvider: ACCOUNT })
    await settle(accounts, defaultLogin.attemptId)
    // With the default account signed in, an unspecified add creates a
    // generated additional account instead of re-binding the default.
    const added = await accounts.startLogin({ catalogProvider: ACCOUNT })
    expect(added.accountRef).toMatch(/^openai-codex-[0-9a-f]{8}$/)
    await settle(accounts, added.attemptId)

    const views = await accounts.list()
    expect(views.filter(view => view.catalogProvider === ACCOUNT).map(view => view.status))
      .toEqual(['authorized', 'authorized'])
    await expect(credentialStoreFrom(ctx).read(ACCOUNT)).resolves.toEqual(GRANT_A)
    await expect(credentialStoreFrom(ctx).read(added.accountRef)).resolves.toEqual(GRANT_B)
  })

  it('runs two accounts of one provider concurrently without cross-talk', async () => {
    const { ctx, accounts } = await harness()
    queueLogins(GRANT_A, GRANT_B)
    await settle(accounts, (await accounts.startLogin({ catalogProvider: ACCOUNT })).attemptId)
    const added = await accounts.startLogin({ catalogProvider: ACCOUNT })
    await settle(accounts, added.attemptId)

    // Re-authenticate both accounts at the same time; each login call gets the
    // credential for its own account, released in start order.
    const pending: Array<(credential: Credential) => void> = []
    login.mockImplementation(() => new Promise<Credential>((resolve) => { pending.push(resolve) }))
    const reAuthDefault = await accounts.startLogin({ catalogProvider: ACCOUNT, accountRef: accountRef(ACCOUNT) })
    const reAuthAdded = await accounts.startLogin({ catalogProvider: ACCOUNT, accountRef: added.accountRef })
    expect(reAuthDefault.attemptId).not.toBe(reAuthAdded.attemptId)
    pending[0]?.(GRANT_A)
    pending[1]?.(GRANT_B)
    expect((await settle(accounts, reAuthDefault.attemptId)).phase).toBe('succeeded')
    expect((await settle(accounts, reAuthAdded.attemptId)).phase).toBe('succeeded')

    await expect(credentialStoreFrom(ctx).read(ACCOUNT)).resolves.toEqual(GRANT_A)
    await expect(credentialStoreFrom(ctx).read(added.accountRef)).resolves.toEqual(GRANT_B)
    const views = (await accounts.list()).filter(view => view.catalogProvider === ACCOUNT)
    expect(views.map(view => view.status)).toEqual(['authorized', 'authorized'])
  })

  it('refuses a re-authentication that landed on a different vendor account', async () => {
    const { ctx, accounts } = await harness()
    queueLogins(GRANT_A)
    await settle(accounts, (await accounts.startLogin({ catalogProvider: ACCOUNT })).attemptId)

    queueLogins(GRANT_B)
    const reauth = await accounts.startLogin({ catalogProvider: ACCOUNT, accountRef: ACCOUNT_REF })
    const settled = await settle(accounts, reauth.attemptId)

    expect(settled.phase).toBe('failed')
    expect(settled.error?.code).toBe('ACCOUNT_IDENTITY_MISMATCH')
    await expect(credentialStoreFrom(ctx).read(ACCOUNT)).resolves.toEqual(GRANT_A)
  })

  it('answers a login prompt through the attempt surface', async () => {
    const { accounts } = await harness()
    login.mockImplementation(async (_providerId: string, _type: string, interaction: {
      prompt: (prompt: unknown) => Promise<string>
      notify: (event: unknown) => void
    }) => {
      const choice = await interaction.prompt({
        type: 'select', message: 'Which login?', options: [{ id: 'browser', label: 'Browser' }],
      })
      interaction.notify({ type: 'info', message: `using ${choice}` })
      return GRANT_A
    })

    const started = await accounts.startLogin({ catalogProvider: ACCOUNT })
    const seen = await untilPrompt(accounts, started.attemptId)
    expect(seen.view.prompt).toMatchObject({ kind: 'select', message: 'Which login?' })
    await accounts.answerPrompt(started.attemptId, seen.promptId, 'browser')

    const settled = await settle(accounts, started.attemptId)
    expect(settled.phase).toBe('succeeded')
    expect(settled.notices.map(notice => notice.message)).toContain('using browser')
  })

  it('rejects a stale prompt answer', async () => {
    const { accounts } = await harness()
    login.mockImplementation(async (_providerId: string, _type: string, interaction: {
      prompt: (prompt: unknown) => Promise<string>
    }) => ({
      type: 'oauth',
      access: await interaction.prompt({ type: 'text', message: 'Code?' }),
      refresh: 'r',
      expires: Date.now() + 3_600_000,
      accountId: 'vendor-a',
    }))

    const started = await accounts.startLogin({ catalogProvider: ACCOUNT })
    const seen = await untilPrompt(accounts, started.attemptId)
    await accounts.answerPrompt(started.attemptId, seen.promptId, 'code')
    await expect(accounts.answerPrompt(started.attemptId, seen.promptId, 'again'))
      .rejects.toThrow(/no pending prompt/)
    await settle(accounts, started.attemptId)
  })

  it('cancels a running attempt and keeps the account signed out', async () => {
    const { accounts } = await harness()
    login.mockImplementation(() => new Promise<Credential>(() => {}))

    const started = await accounts.startLogin({ catalogProvider: ACCOUNT })
    await accounts.cancelLogin(started.attemptId)

    const settled = await settle(accounts, started.attemptId)
    expect(settled.phase).toBe('cancelled')
    expect((await accounts.list()).find(view => view.accountRef === ACCOUNT_REF)?.status).toBe('missing')
  })

  it('signs out locally with a tombstone that keeps the identity', async () => {
    const { ctx, accounts } = await harness()
    queueLogins(GRANT_A)
    await settle(accounts, (await accounts.startLogin({ catalogProvider: ACCOUNT })).attemptId)

    await accounts.logout(ACCOUNT_REF)

    await expect(credentialStoreFrom(ctx).read(ACCOUNT)).resolves.toBeUndefined()
    const view = (await accounts.list()).find(account => account.accountRef === ACCOUNT_REF)
    expect(view).toMatchObject({ status: 'missing', displayLabel: 'u***@example.com' })
    expect(view?.canRefresh).toBeUndefined()
  })

  it('refuses logout while a login for the account is running', async () => {
    const { accounts } = await harness()
    login.mockImplementation(() => new Promise<Credential>(() => {}))
    const started = await accounts.startLogin({ catalogProvider: ACCOUNT })

    await expect(accounts.logout(ACCOUNT_REF)).rejects.toThrow(/in progress/)
    await accounts.cancelLogin(started.attemptId)
    await settle(accounts, started.attemptId)
  })

  it('refuses a login staged before the account was signed out elsewhere', async () => {
    const { ctx, accounts } = await harness()
    queueLogins(GRANT_A)
    await settle(accounts, (await accounts.startLogin({ catalogProvider: ACCOUNT })).attemptId)
    login.mockImplementation(async () => {
      // Another process signs the account out while this re-authentication is
      // staging, which advances the record's generation.
      await ctx.credentials.modifyRecord(ACCOUNT_KEY, async current => recordForLogout(current, ACCOUNT))
      return GRANT_A
    })

    const started = await accounts.startLogin({ catalogProvider: ACCOUNT, accountRef: ACCOUNT_REF })
    const settled = await settle(accounts, started.attemptId)

    expect(settled.phase).toBe('failed')
    expect(settled.error?.code).toBe('ACCOUNT_CHANGED')
    await expect(credentialStoreFrom(ctx).read(ACCOUNT)).resolves.toBeUndefined()
  })

  it('keeps the identity binding across a restart so another vendor account cannot take it over', async () => {
    const first = await harness()
    queueLogins(GRANT_A)
    await settle(first.accounts, (await first.accounts.startLogin({ catalogProvider: ACCOUNT })).attemptId)
    await first.accounts.logout(ACCOUNT_REF)
    const path = first.path
    await first.ctx.fiber.dispose()

    // A fresh process: only the tombstone remains on disk.
    const second = await harness(path)
    queueLogins(GRANT_B)
    const takeover = await second.accounts.startLogin({ catalogProvider: ACCOUNT, accountRef: ACCOUNT_REF })
    const refused = await settle(second.accounts, takeover.attemptId)
    expect(refused.phase).toBe('failed')
    expect(refused.error?.code).toBe('ACCOUNT_IDENTITY_MISMATCH')

    queueLogins(GRANT_A)
    const again = await second.accounts.startLogin({ catalogProvider: ACCOUNT, accountRef: ACCOUNT_REF })
    expect((await settle(second.accounts, again.attemptId)).phase).toBe('succeeded')
  })

  it('requires an identifiable vendor account for an additional account but not for a default one', async () => {
    const { accounts } = await harness()
    const anonymous: Credential = { type: 'oauth', access: 'opaque', refresh: 'r', expires: Date.now() + 3_600_000 }
    // The provider's default account keeps today's generic sign-in behavior.
    queueLogins(anonymous)
    await settle(accounts, (await accounts.startLogin({ catalogProvider: ACCOUNT })).attemptId)
    expect((await accounts.list()).find(view => view.accountRef === ACCOUNT_REF)?.status).toBe('authorized')

    // An additional account needs a verifiable identity, so an identity-less
    // grant is refused instead of creating an unbound managed account.
    queueLogins({ ...anonymous, accountId: undefined })
    const added = await accounts.startLogin({ catalogProvider: ACCOUNT })
    const refused = await settle(accounts, added.attemptId)
    expect(refused.phase).toBe('failed')
    expect(refused.error?.code).toBe('ACCOUNT_IDENTITY_UNAVAILABLE')
  })

  it('offers only the default account for providers without a verifiable identity', async () => {
    const { accounts } = await harness()
    queueLogins({ type: 'oauth', access: 'opaque', refresh: 'r', expires: Date.now() + 3_600_000 })
    await settle(accounts, (await accounts.startLogin({ catalogProvider: 'anthropic' })).attemptId)

    await expect(accounts.startLogin({ catalogProvider: 'anthropic' }))
      .rejects.toThrow(/does not expose a verifiable account identity/)
  })

  it('fails the account list closed for a malformed managed envelope', async () => {
    const { ctx, accounts } = await harness()
    await ctx.credentials.modifyRecord(ACCOUNT_KEY, () => Promise.resolve({
      kind: 'grant',
      payload: { dshAccountGrant: 1, generation: 1, credential: { type: 'oauth' } },
    }))

    await expect(accounts.list()).rejects.toThrow(/corrupt/)
  })

  it('reports a corrupt stored record as a corruption failure, not a generic rejection', async () => {
    const { ctx, accounts } = await harness()
    await ctx.credentials.modifyRecord(ACCOUNT_KEY, () =>
      Promise.resolve({ kind: 'grant', payload: { type: 'oauth' } }))
    queueLogins(GRANT_A)

    // Re-authenticate the corrupted default account explicitly: an unspecified
    // sign-in would create a fresh additional account instead.
    const started = await accounts.startLogin({ catalogProvider: ACCOUNT, accountRef: ACCOUNT_REF })
    const settled = await settle(accounts, started.attemptId)

    expect(settled.phase).toBe('failed')
    expect(settled.error?.code).toBe('ACCOUNT_RECORD_CORRUPT')
    expect(settled.error?.message).toMatch(/corrupt/)
  })

  it('fails closed when an identityless managed record is replaced by an api-key sign-in, keeping fencing', async () => {
    const { ctx, accounts } = await harness()
    const identityless: Credential = { type: 'oauth', access: 'opaque', refresh: 'r', expires: Date.now() + 3_600_000 }
    const managed = recordForLogin(undefined, ACCOUNT, identityless, { hadRecord: false })
    const generation = managed.kind === 'grant'
      ? (managed.payload as { generation: number }).generation
      : 0
    const replaced = recordForLogin(managed, ACCOUNT, { type: 'api_key', key: 'k-envelope' }, {
      hadRecord: true, generation,
    })
    await ctx.credentials.modifyRecord(ACCOUNT_KEY, () => Promise.resolve(replaced))

    // The account list reports the api-key credential as signed in and
    // refresh-less, and the envelope (generation, no structural downgrade) is
    // still what logout tombstones.
    const view = (await accounts.list()).find(account => account.accountRef === ACCOUNT_REF)
    expect(view?.status).toBe('authorized')
    expect(view?.canRefresh).toBeUndefined()
    const state = grantStateOf(await ctx.credentials.readRecord(ACCOUNT_KEY))
    expect(state?.legacy).toBe(false)
    await accounts.logout(ACCOUNT_REF)
    expect(grantStateOf(await ctx.credentials.readRecord(ACCOUNT_KEY))?.generation).toBe(generation + 2)
    expect((await accounts.list()).find(account => account.accountRef === ACCOUNT_REF)?.status).toBe('missing')
  })

  it('never relays upstream provider or store text in an attempt view', async () => {
    const { accounts } = await harness()
    const sentinel = 'sk-SENTINEL-DO-NOT-LEAK'
    login.mockImplementation(async () => {
      // Both the message and the machine code are attacker/provider text; the
      // code must not be copied through either.
      throw Object.assign(new Error(`provider login exploded with ${sentinel}`), { code: sentinel })
    })

    const started = await accounts.startLogin({ catalogProvider: ACCOUNT })
    const settled = await settle(accounts, started.attemptId)

    expect(settled.phase).toBe('failed')
    expect(settled.error?.code).toBe('REJECTED')
    expect(JSON.stringify(settled)).not.toContain(sentinel)
    expect(JSON.stringify(await accounts.list())).not.toContain(sentinel)
  })

  it('refuses to commit a login cancelled while its exclusive write is waiting', async () => {
    const { ctx, accounts } = await harness()
    queueLogins(GRANT_A)
    const realModify = ctx.credentials.modifyRecord.bind(ctx.credentials)
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    let blocked = false
    vi.spyOn(ctx.credentials, 'modifyRecord').mockImplementation(async (key, mutate) => {
      if (!blocked && String(key).endsWith('/openai-codex')) {
        blocked = true
        await gate
      }
      return realModify(key, mutate)
    })

    const started = await accounts.startLogin({ catalogProvider: ACCOUNT })
    await vi.waitFor(() => { expect(blocked).toBe(true) }, { timeout: 5000 })
    await accounts.cancelLogin(started.attemptId)
    release()

    const settled = await settle(accounts, started.attemptId)
    expect(settled.phase).toBe('cancelled')
    await expect(credentialStoreFrom(ctx).read(ACCOUNT)).resolves.toBeUndefined()
  })

  it('ignores a tampered binding label instead of relaying it', async () => {
    const { ctx, accounts } = await harness()
    const managed = recordForLogin(undefined, ACCOUNT, GRANT_A, { hadRecord: false })
    if (managed.kind !== 'grant') throw new Error('expected a grant record')
    const payload = managed.payload
    if (typeof payload !== 'object' || payload === null) throw new Error('expected an envelope payload')
    const tampered = {
      ...managed,
      payload: { ...payload, binding: { digest: 'a'.repeat(64), label: 'user@example.com' } },
    }
    await ctx.credentials.modifyRecord(ACCOUNT_KEY, () => Promise.resolve(tampered))

    const view = (await accounts.list()).find(account => account.accountRef === ACCOUNT_REF)

    expect(view?.displayLabel).not.toBe('user@example.com')
    expect(view?.displayLabel).not.toContain('user@example.com')
    expect(view?.displayLabel).toBe('u***@example.com')
  })

  it('never allocates a generated account reference that an existing route id already occupies', async () => {
    // A custom route whose id happens to have the generated account form. Its
    // endpoint and models are the operator's, so a generated account must not
    // land on it; the allocation skips to the next candidate.
    allocation.customRoute = 'openai-codex-deadbeef'
    allocation.suffixes.push('deadbeef', 'cafebabe')
    const { ctx, accounts } = await harness()
    queueLogins(GRANT_A)
    // Preserve default first-account semantics: the default account signs in
    // before an additional account is allocated.
    await settle(accounts, (await accounts.startLogin({ catalogProvider: ACCOUNT })).attemptId)
    queueLogins(GRANT_B)
    const added = await accounts.startLogin({ catalogProvider: ACCOUNT })
    await settle(accounts, added.attemptId)

    expect(added.accountRef).toBe('openai-codex-cafebabe')
    // The occupied id gained no account flow, no record, and its custom
    // profile was never rewritten.
    expect(ctx.authorization.describe(recordKeyFor('openai-codex-deadbeef'))).toBeUndefined()
    await expect(ctx.credentials.readRecord(recordKeyFor('openai-codex-deadbeef'))).resolves.toBeUndefined()
    const occupied = profiles().get('openai-codex-deadbeef')
    expect(occupied?.catalogProvider).toBeUndefined()
    expect(occupied?.account).toBeUndefined()
    expect(occupied?.piProvider?.getModels().map(model => model.id)).toEqual(['custom-model'])
  })

  it('rejects unknown accounts, unknown attempts, and unknown providers', async () => {
    const { accounts } = await harness()

    await expect(accounts.startLogin({ catalogProvider: 'not-a-provider' })).rejects.toThrow(/not an installed provider/)
    // Unknown ids still cross as wire identities: the branded parser accepts
    // their grammar, and the service refuses them for not naming an account or
    // attempt.
    const unknownAccount = accountRef('openai-codex-deadbeef')
    await expect(accounts.startLogin({ catalogProvider: ACCOUNT, accountRef: unknownAccount }))
      .rejects.toThrow(/no account/)
    await expect(accounts.logout(unknownAccount)).rejects.toThrow(/no account/)
    await expect(accounts.cancelLogin(UNKNOWN_ATTEMPT)).rejects.toThrow(/no login attempt/)
    await expect(accounts.answerPrompt(UNKNOWN_ATTEMPT, UNKNOWN_PROMPT, 'a')).rejects.toThrow(/no login attempt/)
  })

  it('publishes account-list changes to a watcher and ends it on disposal', async () => {
    const { ctx, accounts } = await harness()
    queueLogins(GRANT_A)
    await settle(accounts, (await accounts.startLogin({ catalogProvider: ACCOUNT })).attemptId)

    const controller = new AbortController()
    const iterator = accounts.watch(controller.signal)[Symbol.asyncIterator]()
    const initial = await iterator.next()
    if (initial.done === true) throw new Error('account stream ended before its first snapshot')
    expect(initial.value.find(view => view.accountRef === ACCOUNT_REF)?.status).toBe('authorized')

    await accounts.logout(ACCOUNT_REF)
    const changed = await iterator.next()
    if (changed.done === true) throw new Error('account stream ended before the logout snapshot')
    expect(changed.value.find(view => view.accountRef === ACCOUNT_REF)?.status).toBe('missing')

    await ctx.fiber.dispose()
    const ended = await iterator.next()
    expect(ended.done).toBe(true)
  })

  it('withdraws its authorization flows when the plugin is disposed', async () => {
    const { ctx } = await harness()
    const authorization = ctx.authorization
    expect(authorization.list().length).toBeGreaterThan(0)

    await ctx.fiber.dispose()

    expect(authorization.list()).toEqual([])
  })
})
