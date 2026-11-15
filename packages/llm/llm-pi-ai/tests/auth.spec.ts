import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import { credentialKey, credentialRef } from '@deepseek-ai/dsh-credentials'
import { createLaunchEnvironmentSnapshot, DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment'
import {
  authContextFrom, credentialIdentity, credentialStoreFrom, grantStateOf, maskedIdentityLabel, recordForLogin,
  recordForLogout, recordForRefresh, recordKeyFor,
} from '../src/auth.ts'
import { catalogProvider } from '../src/catalog.ts'
import { createModels } from '../src/models.ts'

const home = vi.hoisted(() => ({ unavailable: false }))

// libuv throws when HOME is unset and the process UID has no passwd entry.
vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>()
  return {
    ...os,
    homedir: () => {
      if (home.unavailable) throw new Error('uv_os_homedir returned ENOENT')
      return os.homedir()
    },
  }
})

const CODEX = recordKeyFor('openai-codex')

const dirs: string[] = []

/** A context whose credential records live in a throwaway `$DSH_HOME`. */
async function stored(
  layers?: Parameters<typeof createLaunchEnvironmentSnapshot>[0],
  initialRefs?: Record<string, string>,
): Promise<Context> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pi-auth-'))
  dirs.push(dir)
  const ctx = new Context()
  if (layers !== undefined) ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot(layers))
  const path = join(dir, '.credentials.yaml')
  if (initialRefs !== undefined) {
    const refs = Object.entries(initialRefs).map(([name, value]) => `  ${name}: ${value}`).join('\n')
    await writeFile(path, `version: 1\nrefs:\n${refs}\n`, { mode: 0o600 })
  }
  await ctx.plugin(LocalCredentialProvider, { path, watch: false })
  return ctx
}

afterEach(async () => {
  vi.unstubAllEnvs()
  home.unavailable = false
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('pi-ai credential store over harness records', () => {
  it('reads nothing for a provider with no record', async () => {
    const store = credentialStoreFrom(await stored())

    await expect(store.read('openai-codex')).resolves.toBeUndefined()
  })

  it('round-trips an api-key credential field by field', async () => {
    const ctx = await stored()
    const store = credentialStoreFrom(ctx)

    await store.modify('cloudflare', () =>
      Promise.resolve({ type: 'api_key', key: 'sk-live', env: { ACCOUNT_ID: 'acct-1' } }))

    await expect(store.read('cloudflare'))
      .resolves.toEqual({ type: 'api_key', key: 'sk-live', env: { ACCOUNT_ID: 'acct-1' } })
    await expect(ctx.credentials.readRecord(recordKeyFor('cloudflare')))
      .resolves.toEqual({ kind: 'api-key', key: 'sk-live', env: { ACCOUNT_ID: 'acct-1' } })
  })

  it('stores an api-key credential carrying neither a key nor env', async () => {
    const store = credentialStoreFrom(await stored())

    await store.modify('bedrock', () => Promise.resolve({ type: 'api_key' }))

    await expect(store.read('bedrock')).resolves.toEqual({ type: 'api_key' })
  })

  it('keeps an OAuth credential verbatim, refresh fields and all', async () => {
    const ctx = await stored()
    const store = credentialStoreFrom(ctx)
    const granted = { type: 'oauth' as const, access: 'at', refresh: 'rt', expires: 42, accountId: 'acc' }

    await store.modify('openai-codex', () => Promise.resolve(granted))

    await expect(store.read('openai-codex')).resolves.toEqual(granted)
    // A refresh on a record that predates the envelope keeps the bare grant,
    // so an older process sharing the store still reads it; a deliberate
    // sign-in is what upgrades and binds the reference.
    await expect(ctx.credentials.readRecord(CODEX)).resolves.toEqual({ kind: 'grant', payload: granted })
  })

  it('stores the JSON image of a grant, dropping explicitly-undefined members', async () => {
    const ctx = await stored()
    const store = credentialStoreFrom(ctx)
    // The github.com Copilot shape: pi-ai sets optional members to explicit
    // undefined, which the strict record validator refuses verbatim.
    const granted = {
      type: 'oauth' as const,
      access: 'at',
      refresh: 'rt',
      expires: 42,
      enterpriseUrl: undefined,
      nested: { keep: 'x', drop: undefined },
      list: ['a', undefined, 'b'],
    }

    await store.modify('github-copilot', () => Promise.resolve(granted))

    await expect(ctx.credentials.readRecord(recordKeyFor('github-copilot'))).resolves.toEqual({
      kind: 'grant',
      payload: {
        type: 'oauth',
        access: 'at',
        refresh: 'rt',
        expires: 42,
        nested: { keep: 'x' },
        list: ['a', null, 'b'],
      },
    })
  })

  it('passes a genuinely unstorable grant value through to the store\'s loud refusal', async () => {
    const ctx = await stored()
    const store = credentialStoreFrom(ctx)
    // A foreign-prototype member is not the undefined idiom: the image leaves
    // it untouched and the record validator still refuses the write.
    const granted = { type: 'oauth' as const, access: 'at', refresh: 'rt', expires: 42, issued: new Date(0) }

    await expect(store.modify('github-copilot', () => Promise.resolve(granted)))
      .rejects.toThrow(/JSON cannot represent/)
  })

  it('shows the mutation the current credential and leaves it alone when declined', async () => {
    const store = credentialStoreFrom(await stored())
    await store.modify('openai-codex', () =>
      Promise.resolve({ type: 'oauth', access: 'first', refresh: 'r', expires: 1 }))
    const seen: unknown[] = []

    const unchanged = await store.modify('openai-codex', (current) => {
      seen.push(current)
      return Promise.resolve(undefined)
    })

    expect(seen).toEqual([{ type: 'oauth', access: 'first', refresh: 'r', expires: 1 }])
    expect(unchanged).toEqual({ type: 'oauth', access: 'first', refresh: 'r', expires: 1 })
  })

  it('lists only the records this adapter family owns', async () => {
    const ctx = await stored()
    const store = credentialStoreFrom(ctx)
    await store.modify('openai-codex', () =>
      Promise.resolve({ type: 'oauth', access: 'at', refresh: 'rt', expires: 1 }))
    await store.modify('cloudflare', () => Promise.resolve({ type: 'api_key', key: 'k' }))
    // Another plugin's record for a provider name this one also serves: its
    // payload is written in a format pi-ai never agreed to.
    await ctx.credentials.modifyRecord(credentialKey('llm-kimi', 'openai-codex'), () =>
      Promise.resolve({ kind: 'grant', payload: { theirs: true } }))

    await expect(store.list()).resolves.toEqual([
      { providerId: 'openai-codex', type: 'oauth' },
      { providerId: 'cloudflare', type: 'api_key' },
    ])
  })

  it('forgets a credential on delete, and stays quiet when there was none', async () => {
    const store = credentialStoreFrom(await stored())
    await store.modify('openai-codex', () =>
      Promise.resolve({ type: 'oauth', access: 'at', refresh: 'rt', expires: 1 }))

    await store.delete('openai-codex')
    await store.delete('openai-codex')

    await expect(store.read('openai-codex')).resolves.toBeUndefined()
  })

  it('reads empty but refuses to write without a credentials service', async () => {
    const store = credentialStoreFrom(new Context())

    await expect(store.read('openai-codex')).resolves.toBeUndefined()
    await expect(store.list()).resolves.toEqual([])
    await expect(store.modify('openai-codex', () => Promise.resolve({ type: 'api_key', key: 'k' })))
      .rejects.toThrow(/mounts no credentials service/)
    await expect(store.delete('openai-codex')).rejects.toThrow(/mounts no credentials service/)
  })

  it('treats a provider id outside the record grammar as holding nothing', async () => {
    const store = credentialStoreFrom(await stored())

    // A hand-declared route key is an arbitrary settings dict key, and pi-ai
    // reads it during auth resolution: the answer is "not signed in", never a
    // thrown address error…
    await expect(store.read('My_Proxy')).resolves.toBeUndefined()
    // …nothing can ever be stored under it, so a logout has nothing to remove…
    await expect(store.delete('My_Proxy')).resolves.toBeUndefined()
    // …while a write that cannot land must refuse rather than report success.
    await expect(store.modify('My_Proxy', () => Promise.resolve({ type: 'api_key', key: 'k' })))
      .rejects.toThrow(/cannot address a stored credential record/)
  })
})

describe('pi-ai ambient auth context', () => {
  beforeEach(() => {
    vi.stubEnv('PI_AUTH_AMBIENT', 'from-environment')
  })

  it('answers an environment name from the credential seam first', async () => {
    const ctx = await stored()
    await ctx.credentials.set(credentialRef('PI_AUTH_SEAM'), 'from-seam')

    await expect(authContextFrom(ctx).env('PI_AUTH_SEAM')).resolves.toBe('from-seam')
  })

  it('gives a stored credential priority over every launch layer', async () => {
    const ctx = await stored([
      { source: 'process', values: { OPENAI_API_KEY: 'from-launch' } },
      { source: 'project-env', path: '/work/.env', values: { OPENAI_API_KEY: 'from-project' } },
      { source: 'user-env', path: '/home/.dsh/.env', values: { OPENAI_API_KEY: 'from-home' } },
    ], { OPENAI_API_KEY: 'from-credentials' })

    await expect(authContextFrom(ctx).env('OPENAI_API_KEY')).resolves.toBe('from-credentials')
  })

  it('falls back to the launch environment when nothing is stored', async () => {
    await expect(authContextFrom(await stored()).env('PI_AUTH_AMBIENT')).resolves.toBe('from-environment')
  })

  it('answers "not set" for a name no reference could ever address', async () => {
    // pi-ai asks about provider-declared names; one outside the reference
    // grammar has no reference to miss, and must not throw.
    await expect(authContextFrom(await stored()).env('not a var')).resolves.toBeUndefined()
  })

  it('answers about the host filesystem, expanding a leading ~', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-pi-home-'))
    dirs.push(dir)
    await writeFile(join(dir, 'creds'), 'x')
    // Both spellings of "home": os.homedir() reads HOME on POSIX and
    // USERPROFILE on Windows, and the expansion under test goes through it.
    vi.stubEnv('HOME', dir)
    vi.stubEnv('USERPROFILE', dir)
    const context = authContextFrom(await stored())

    await expect(context.fileExists('~/creds')).resolves.toBe(true)
    await expect(context.fileExists('~/missing')).resolves.toBe(false)
    await expect(context.fileExists(join(dir, 'creds'))).resolves.toBe(true)
    await expect(context.fileExists('~')).resolves.toBe(true)
  })

  it('checks an absolute path without reading the home directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-pi-home-'))
    dirs.push(dir)
    await writeFile(join(dir, 'creds'), 'x')
    const context = authContextFrom(await stored())
    vi.stubEnv('HOME', undefined)
    vi.stubEnv('USERPROFILE', undefined)
    home.unavailable = true

    await expect(context.fileExists(join(dir, 'creds'))).resolves.toBe(true)
  })
})

/** A JWT-shaped access token whose payload carries the Codex identity claims. */
function accessToken(accountId: string, email?: string): string {
  const payload = Buffer.from(JSON.stringify({
    ...email === undefined ? {} : { email },
    'https://api.openai.com/auth': { chatgpt_account_id: accountId },
  })).toString('base64url')
  return `header.${payload}.signature`
}

const GRANT_A = { type: 'oauth' as const, access: accessToken('vendor-a', 'user-a@example.com'), refresh: 'ra', expires: 10 }
const GRANT_A_ROTATED = { ...GRANT_A, access: accessToken('vendor-a', 'user-a@example.com'), refresh: 'ra2', expires: 20 }
const GRANT_B = { type: 'oauth' as const, access: accessToken('vendor-b', 'user-b@example.com'), refresh: 'rb', expires: 10 }

describe('store boundary: aborted waits and sign-out', () => {
  /** Gate the real credentials seam's exclusive write without replacing it. */
  function gateExclusiveWrite(ctx: Context): { release: () => void; blocked: () => boolean; restore: () => void } {
    const real = ctx.credentials.modifyRecord.bind(ctx.credentials)
    let release: () => void = () => {}
    let unlocked = false
    const gate = new Promise<void>((resolve) => { release = resolve })
    const spy = vi.spyOn(ctx.credentials, 'modifyRecord').mockImplementation(async (key, mutate) => {
      if (!unlocked) {
        unlocked = true
        await gate
      }
      return real(key, mutate)
    })
    return { release, blocked: () => unlocked, restore: () => { spy.mockRestore() } }
  }

  it('refuses a refresh whose waiter was aborted before the exclusive callback ran', async () => {
    const ctx = await stored()
    const store = credentialStoreFrom(ctx)
    await store.modify('openai-codex', () => Promise.resolve(GRANT_A))
    const exclusive = gateExclusiveWrite(ctx)
    const controller = new AbortController()
    try {
      const pending = store.modify('openai-codex', () => Promise.resolve(GRANT_A_ROTATED), {
        signal: controller.signal,
      })
      await vi.waitFor(() => { expect(exclusive.blocked()).toBe(true) }, { timeout: 5000 })
      controller.abort()
      exclusive.release()
      await expect(pending).rejects.toThrow(/abort/i)
    } finally {
      exclusive.restore()
    }
    expect(grantStateOf(await ctx.credentials.readRecord(CODEX))?.credential).toEqual(GRANT_A)
  })

  it('refuses a refresh aborted during the async mutation, before the record is returned', async () => {
    const ctx = await stored()
    const store = credentialStoreFrom(ctx)
    await store.modify('openai-codex', () => Promise.resolve(GRANT_A))
    const controller = new AbortController()
    let releaseMutate: () => void = () => {}
    const mutateGate = new Promise<void>((resolve) => { releaseMutate = resolve })

    const pending = store.modify('openai-codex', async () => {
      await mutateGate
      return GRANT_A_ROTATED
    }, { signal: controller.signal })
    controller.abort()
    releaseMutate()

    await expect(pending).rejects.toThrow(/abort/i)
    expect(grantStateOf(await ctx.credentials.readRecord(CODEX))?.credential).toEqual(GRANT_A)
  })

  it('preserves a managed record when the mutation declines (undefined), instead of losing its identity', async () => {
    const ctx = await stored()
    const store = credentialStoreFrom(ctx)
    const managed = recordForLogin(undefined, 'openai-codex', GRANT_A, { hadRecord: false })
    await ctx.credentials.modifyRecord(CODEX, () => Promise.resolve(managed))
    const before = await ctx.credentials.readRecord(CODEX)
    let updates = 0
    ctx.on('credentials/record-updated', () => { updates += 1 })

    await expect(store.modify('openai-codex', () => Promise.resolve(undefined))).resolves
      .toEqual(GRANT_A)

    // A declined mutation is a no-op for the seam: no write, no notification.
    expect(updates).toBe(0)
    expect(await ctx.credentials.readRecord(CODEX)).toEqual(before)
    const state = grantStateOf(await ctx.credentials.readRecord(CODEX))
    expect(state?.credential).toEqual(GRANT_A)
    expect(state?.binding?.label).toBe('u***@example.com')
    expect(state?.generation).toBe(1)
  })

  it('keeps an existing tombstone and an absent record untouched when the mutation declines', async () => {
    const ctx = await stored()
    const store = credentialStoreFrom(ctx)
    const signedOut = recordForLogout(
      recordForLogin(undefined, 'openai-codex', GRANT_A, { hadRecord: false }),
      'openai-codex',
    )
    await ctx.credentials.modifyRecord(CODEX, () => Promise.resolve(signedOut))

    await expect(store.modify('openai-codex', () => Promise.resolve(undefined))).resolves.toBeUndefined()
    expect(await ctx.credentials.readRecord(CODEX)).toEqual(signedOut)

    // A truly absent account stays absent.
    await ctx.credentials.deleteRecord(CODEX)
    await expect(store.modify('openai-codex', () => Promise.resolve(undefined))).resolves.toBeUndefined()
    expect(await ctx.credentials.readRecord(CODEX)).toBeUndefined()
  })

  it('refuses to admit a fresh grant through the store for a signed-out bound route', async () => {
    const ctx = await stored()
    const store = credentialStoreFrom(ctx, () => ({ account: 'openai-codex', required: true }))
    const tombstone = recordForLogout(
      recordForLogin(undefined, 'openai-codex', GRANT_A, { hadRecord: false }),
      'openai-codex',
    )
    await ctx.credentials.modifyRecord(CODEX, () => Promise.resolve(tombstone))

    await expect(store.modify('openai-codex', () => Promise.resolve(GRANT_B)))
      .rejects.toThrow(/has no stored credential/)
    expect(await ctx.credentials.readRecord(CODEX)).toEqual(tombstone)
  })

  it('signs a managed account out through the store delete interface as a tombstone, keeping identity', async () => {
    const ctx = await stored()
    const store = credentialStoreFrom(ctx)
    await ctx.credentials.modifyRecord(CODEX, () => Promise.resolve(
      recordForLogin(undefined, 'openai-codex', GRANT_A, { hadRecord: false })))

    await store.delete('openai-codex')

    const state = grantStateOf(await ctx.credentials.readRecord(CODEX))
    expect(state?.credential).toBeUndefined()
    expect(state?.binding?.digest).toMatch(/^[0-9a-f]{64}$/)
    expect(state?.generation).toBe(2)
    await expect(store.read('openai-codex')).resolves.toBeUndefined()
  })

  it('upgrades a legacy bare record to a tombstone on delete instead of deleting its identity', async () => {
    const ctx = await stored()
    const store = credentialStoreFrom(ctx)
    await ctx.credentials.modifyRecord(CODEX, () => Promise.resolve({ kind: 'grant', payload: GRANT_A }))

    await store.delete('openai-codex')

    const state = grantStateOf(await ctx.credentials.readRecord(CODEX))
    expect(state?.credential).toBeUndefined()
    expect(state?.legacy).toBe(false)
    expect(state?.binding?.label).toBe('u***@example.com')
    await expect(store.read('openai-codex')).resolves.toBeUndefined()
  })

  it('signs out through pi-ai Models.logout without deleting the managed identity', async () => {
    const ctx = await stored()
    const store = credentialStoreFrom(ctx)
    await ctx.credentials.modifyRecord(CODEX, () => Promise.resolve(
      recordForLogin(undefined, 'openai-codex', GRANT_A, { hadRecord: false })))
    const models = createModels({
      credentials: store,
      authContext: { env: async () => undefined, fileExists: async () => false },
    })
    models.setProvider(catalogProvider('openai-codex')!)

    await models.logout('openai-codex')

    const after = grantStateOf(await ctx.credentials.readRecord(CODEX))
    expect(after?.credential).toBeUndefined()
    expect(after?.binding?.label).toBe('u***@example.com')
    expect(after?.generation).toBe(2)
  })

  it('does not tombstone a record when delete is aborted before its exclusive callback runs', async () => {
    const ctx = await stored()
    const store = credentialStoreFrom(ctx)
    await ctx.credentials.modifyRecord(CODEX, () => Promise.resolve(
      recordForLogin(undefined, 'openai-codex', GRANT_A, { hadRecord: false })))
    const exclusive = gateExclusiveWrite(ctx)
    const controller = new AbortController()
    try {
      const pending = store.delete('openai-codex', { signal: controller.signal })
      await vi.waitFor(() => { expect(exclusive.blocked()).toBe(true) }, { timeout: 5000 })
      controller.abort()
      exclusive.release()
      await expect(pending).rejects.toThrow(/abort/i)
    } finally {
      exclusive.restore()
    }
    expect(grantStateOf(await ctx.credentials.readRecord(CODEX))?.credential).toEqual(GRANT_A)
  })
})

describe('account grant envelope', () => {
  it('reads a record written before the envelope existed', async () => {
    const ctx = await stored()
    await ctx.credentials.modifyRecord(CODEX, () => Promise.resolve({ kind: 'grant', payload: GRANT_A }))

    const state = grantStateOf(await ctx.credentials.readRecord(CODEX))

    expect(state?.legacy).toBe(true)
    expect(state?.generation).toBe(0)
    await expect(credentialStoreFrom(ctx).read('openai-codex')).resolves.toEqual(GRANT_A)
  })

  it('binds the first login and holds later logins to the same vendor account', () => {
    const first = recordForLogin(undefined, 'openai-codex', GRANT_A, { hadRecord: false })
    const state = grantStateOf(first)
    expect(state?.generation).toBe(1)
    expect(state?.binding?.label).toBe('u***@example.com')
    expect(state?.binding?.digest).toMatch(/^[0-9a-f]{64}$/)

    const refreshed = recordForLogin(first, 'openai-codex', GRANT_A_ROTATED, { hadRecord: true, generation: 1 })
    expect(grantStateOf(refreshed)?.generation).toBe(2)
    expect(grantStateOf(refreshed)?.binding?.digest).toBe(state?.binding?.digest)

    expect(() => recordForLogin(first, 'openai-codex', GRANT_B, { hadRecord: true, generation: 1 }))
      .toThrow(/different account than the one bound/)
  })

  it('keeps the identity through logout and re-authentication', () => {
    const signedIn = recordForLogin(undefined, 'openai-codex', GRANT_A, { hadRecord: false })
    const signedOut = recordForLogout(signedIn, 'openai-codex')
    const tombstone = grantStateOf(signedOut)
    expect(tombstone?.credential).toBeUndefined()
    expect(tombstone?.generation).toBe(2)
    expect(tombstone?.binding?.digest).toBe(grantStateOf(signedIn)?.binding?.digest)
    // Signed out, the store has no credential to hand pi-ai…
    expect(grantStateOf(signedOut)?.credential).toBeUndefined()
    // …but the reference is still bound, so a different vendor account cannot
    // take it over after a restart, when only the tombstone remains.
    expect(() => recordForLogin(signedOut, 'openai-codex', GRANT_B, { hadRecord: true, generation: 2 }))
      .toThrow(/different account than the one bound/)
    const again = recordForLogin(signedOut, 'openai-codex', GRANT_A_ROTATED, { hadRecord: true, generation: 2 })
    expect(grantStateOf(again)?.credential).toEqual(GRANT_A_ROTATED)
    expect(grantStateOf(again)?.binding?.digest).toBe(tombstone?.binding?.digest)
  })

  it('refuses a login staged before the logout that advanced the generation', () => {
    const signedIn = recordForLogin(undefined, 'openai-codex', GRANT_A, { hadRecord: false })
    const signedOut = recordForLogout(signedIn, 'openai-codex')

    expect(() => recordForLogin(signedOut, 'openai-codex', GRANT_A_ROTATED, { hadRecord: true, generation: 1 }))
      .toThrow(/signed out or signed in again/)
  })

  it('upgrades a legacy record on login and binds its vendor account', () => {
    const legacy = { kind: 'grant' as const, payload: GRANT_A }
    expect(() => recordForLogin(legacy, 'openai-codex', GRANT_B, { hadRecord: true, generation: 0 }))
      .toThrow(/different account than the one bound/)
    const upgraded = recordForLogin(legacy, 'openai-codex', GRANT_A_ROTATED, { hadRecord: true, generation: 0 })
    expect(grantStateOf(upgraded)?.binding?.label).toBe('u***@example.com')
    expect(grantStateOf(upgraded)?.generation).toBe(1)
  })

  it('keeps binding and generation across a token refresh', () => {
    const signedIn = recordForLogin(undefined, 'openai-codex', GRANT_A, { hadRecord: false })
    const refreshed = recordForRefresh(signedIn, 'openai-codex', GRANT_A_ROTATED)
    expect(grantStateOf(refreshed)?.credential).toEqual(GRANT_A_ROTATED)
    expect(grantStateOf(refreshed)?.generation).toBe(grantStateOf(signedIn)?.generation)
    expect(grantStateOf(refreshed)?.binding?.digest).toBe(grantStateOf(signedIn)?.binding?.digest)
  })

  it('keeps a legacy raw record raw on an ordinary refresh for rolling compatibility', async () => {
    const ctx = await stored()
    await ctx.credentials.modifyRecord(CODEX, () => Promise.resolve({ kind: 'grant', payload: GRANT_A }))

    // Another process of this build refreshes the shared record…
    await credentialStoreFrom(ctx).modify('openai-codex', () => Promise.resolve(GRANT_A_ROTATED))

    // …and the record stays the bare pi-ai credential an older build parses,
    // with no envelope marker to refuse.
    await expect(ctx.credentials.readRecord(CODEX)).resolves.toEqual({
      kind: 'grant',
      payload: GRANT_A_ROTATED,
    })
    expect(grantStateOf(recordForRefresh(
      { kind: 'grant', payload: GRANT_A }, 'openai-codex', GRANT_A_ROTATED,
    ))?.legacy).toBe(true)
  })

  it('keeps an api-key credential structural; that half has no identity to bind', () => {
    const record = recordForLogin(undefined, 'openai-codex', { type: 'api_key', key: 'k' }, { hadRecord: false })
    expect(record).toEqual({ kind: 'api-key', key: 'k' })
    expect(grantStateOf(recordForRefresh(record, 'openai-codex', { type: 'api_key', key: 'k2' })))
      .toMatchObject({ credential: { type: 'api_key', key: 'k2' }, legacy: true, generation: 0 })
  })

  it('masks identity instead of exposing an address or vendor account id', () => {
    expect(maskedIdentityLabel(credentialIdentity(GRANT_A), 'fallback')).toBe('u***@example.com')
    expect(maskedIdentityLabel({ accountId: 'vendor-account-1234' }, 'openai-codex')).toBe('openai-codex ···1234')
    expect(maskedIdentityLabel(undefined, 'fallback')).toBe('fallback')
  })

  it('refuses to reinterpret an unknown envelope version', async () => {
    const ctx = await stored()
    const future = { kind: 'grant' as const, payload: { dshAccountGrant: 2, generation: 1, credential: GRANT_A } }
    await ctx.credentials.modifyRecord(CODEX, () => Promise.resolve(future))

    await expect(credentialStoreFrom(ctx).read('openai-codex'))
      .rejects.toThrow(/envelope version 2/)
    expect(() => grantStateOf(future)).toThrow(/does not understand/)
    // A login cannot silently overwrite the record it cannot read.
    await expect(ctx.credentials.modifyRecord(CODEX, async current => recordForLogin(
      current, 'openai-codex', GRANT_A, { hadRecord: true, generation: 1 },
    ))).rejects.toThrow(/does not understand/)
  })

  it('refuses a malformed known-version envelope instead of erasing its fencing', async () => {
    const ctx = await stored()
    const badGeneration = { kind: 'grant' as const, payload: { dshAccountGrant: 1, generation: '7', credential: GRANT_A } }
    const badBinding = { kind: 'grant' as const, payload: {
      dshAccountGrant: 1, generation: 1, binding: { digest: 'not-a-digest' }, credential: GRANT_A,
    } }
    const badCredential = { kind: 'grant' as const, payload: {
      dshAccountGrant: 1, generation: 1, credential: { type: 'session' },
    } }
    for (const record of [badGeneration, badBinding, badCredential]) {
      await ctx.credentials.modifyRecord(CODEX, () => Promise.resolve(record))
      expect(() => grantStateOf(record)).toThrow(/corrupt/)
      await expect(credentialStoreFrom(ctx).read('openai-codex')).rejects.toThrow(/corrupt/)
    }
  })

  it('refuses a refresh that returned another vendor account, leaving the record untouched', async () => {
    const ctx = await stored()
    const signedIn = recordForLogin(undefined, 'openai-codex', GRANT_A, { hadRecord: false })
    await ctx.credentials.modifyRecord(CODEX, () => Promise.resolve(signedIn))

    await expect(credentialStoreFrom(ctx).modify('openai-codex', () => Promise.resolve(GRANT_B)))
      .rejects.toThrow(/refreshed credential belongs to a different account/)

    await expect(ctx.credentials.readRecord(CODEX)).resolves.toEqual(signedIn)
    expect(() => recordForRefresh(signedIn, 'openai-codex', GRANT_B))
      .toThrow(/different account than the one bound/)
  })

  it('binds the first managed login and refuses one that exposes no vendor identity as unchangeable', () => {
    // A credential with no stable identity cannot bind an additional account.
    const anonymous = { type: 'oauth' as const, access: 'opaque', refresh: 'r', expires: 20 }
    const bound = recordForLogin(undefined, 'openai-codex', GRANT_A, { hadRecord: false })
    expect(grantStateOf(bound)?.binding?.digest).toMatch(/^[0-9a-f]{64}$/)
    const unbound = recordForLogin(undefined, 'openai-codex', anonymous, { hadRecord: false })
    expect(grantStateOf(unbound)?.binding).toBeUndefined()
    // A bound account cannot be replaced by a credential without an identity.
    expect(() => recordForLogin(bound, 'openai-codex', anonymous, { hadRecord: true, generation: 1 }))
      .toThrow(/different account than the one bound/)
  })

  it('compares the binding captured by the login against the staged grant as well as the current record', () => {
    const signedIn = recordForLogin(undefined, 'openai-codex', GRANT_A, { hadRecord: false })
    const binding = grantStateOf(signedIn)?.binding
    if (binding === undefined) throw new Error('expected a binding')

    // The record moved to another binding while the login was running: the
    // staged grant must not be admitted just because it matches the new record.
    const otherRef = recordForLogin(undefined, 'openai-codex', GRANT_B, { hadRecord: false })
    expect(() => recordForLogin(otherRef, 'openai-codex', GRANT_A, {
      hadRecord: true, generation: 1, binding,
    })).toThrow(/binding changed/)
  })

  it('an older reader refuses a managed envelope instead of spending or substituting a token', () => {
    // The pre-envelope reader treated every `grant` payload as pi-ai's bare
    // OAuth credential. Simulate exactly that read of a managed record.
    const legacyReader = (record: { kind: string; payload?: unknown }): unknown =>
      record.kind === 'grant' ? record.payload : undefined
    const managed = recordForLogin(undefined, 'openai-codex', GRANT_A, { hadRecord: false })

    const olderView = legacyReader(managed) as Record<string, unknown>
    // No pi-ai discriminator, and no token at the level the old reader reads:
    // it cannot authenticate, so it fails closed rather than sending a token or
    // handing the request to another account.
    expect(olderView.type).toBeUndefined()
    expect('access' in olderView).toBe(false)
    expect('refresh' in olderView).toBe(false)
    expect('accountId' in olderView).toBe(false)
    // Rolling compatibility is one-directional: a bare legacy record still
    // reads, which is why ordinary refresh keeps that format.
    expect(legacyReader({ kind: 'grant', payload: GRANT_A })).toEqual(GRANT_A)
  })

  it('refuses a malformed legacy credential instead of reporting it authorized', async () => {
    for (const payload of [{ type: 'oauth' }, { type: 'oauth', access: 'at' }, {}, { type: 'session' }]) {
      const legacy = { kind: 'grant' as const, payload }
      await expect(credentialStoreFrom(await stored()).read('openai-codex')).resolves.toBeUndefined()
      expect(() => grantStateOf(legacy)).toThrow(/corrupt/)
      expect(() => grantStateOf(legacy)).toThrow(/ACCOUNT_RECORD_CORRUPT|corrupt/)
    }
  })

  it('fail-closes a bound route whose credential is gone instead of answering nothing stored', async () => {
    const ctx = await stored()
    const bound = credentialStoreFrom(ctx, providerId => providerId === 'openai-codex--gone'
      ? undefined
      : { account: 'openai-codex', required: true })

    await expect(bound.read('openai-codex')).rejects.toThrow(/has no stored credential/)
    await expect(bound.modify('openai-codex', () => Promise.resolve(GRANT_A)))
      .rejects.toThrow(/has no stored credential/)
    // A route the snapshot no longer knows is a failure too, never a fallthrough
    // to a record keyed by the removed route id.
    await expect(bound.read('openai-codex--gone')).rejects.toThrow(/no longer configured/)
  })

  it('validates an envelope credential, not only its discriminator, on auth reads too', async () => {
    const malformed = {
      kind: 'grant' as const,
      payload: { dshAccountGrant: 1, generation: 1, credential: { type: 'oauth' } },
    }
    expect(() => grantStateOf(malformed)).toThrow(/corrupt/)
    expect(() => grantStateOf(malformed)).toThrow(/ACCOUNT_RECORD_CORRUPT|corrupt/)
    // pi-ai's OAuth credential requires refresh too; a refresh-less oauth image
    // is the same corruption class.
    expect(() => grantStateOf({
      kind: 'grant', payload: { dshAccountGrant: 1, generation: 1, credential: { type: 'oauth', access: 'at', expires: 1 } },
    })).toThrow(/no refresh token/)
    const ctx = await stored()
    await ctx.credentials.modifyRecord(CODEX, () => Promise.resolve(malformed))
    // The auth path must refuse it, not hand a discriminator-only credential to
    // pi-ai as if the account were signed in.
    await expect(credentialStoreFrom(ctx).read('openai-codex')).rejects.toThrow(/corrupt/)
  })

  it('serves a stored api-key credential inside an identityless managed envelope to pi-ai auth', async () => {
    const ctx = await stored()
    const identityless = { type: 'oauth' as const, access: 'opaque', refresh: 'r', expires: 20 }
    const managed = recordForLogin(undefined, 'anthropic', identityless, { hadRecord: false })
    const replaced = recordForLogin(managed, 'anthropic', { type: 'api_key', key: 'k-envelope' }, {
      hadRecord: true, generation: grantStateOf(managed)!.generation,
    })
    await ctx.credentials.modifyRecord(recordKeyFor('anthropic'), () => Promise.resolve(replaced))

    const models = createModels({
      credentials: credentialStoreFrom(ctx),
      authContext: { env: async () => undefined, fileExists: async () => false },
    })
    models.setProvider(catalogProvider('anthropic')!)

    // pi-ai resolves the api-key credential out of the envelope normally, so
    // keeping the envelope does not break other api-key consumers.
    await expect(models.getAuth('anthropic')).resolves.toMatchObject({ auth: { apiKey: 'k-envelope' } })
  })

  it('allows an api-key sign-in to replace an identityless managed record but not a bound one', () => {
    const identityless = { type: 'oauth' as const, access: 'opaque', refresh: 'r', expires: 20 }
    const managed = recordForLogin(undefined, 'anthropic', identityless, { hadRecord: false })
    const identitylessState = grantStateOf(managed)
    expect(identitylessState?.binding).toBeUndefined()

    const replaced = recordForLogin(managed, 'anthropic', { type: 'api_key', key: 'k' }, {
      hadRecord: true, generation: identitylessState!.generation,
    })
    expect(grantStateOf(replaced)).toMatchObject({
      credential: { type: 'api_key', key: 'k' },
      generation: identitylessState!.generation + 1,
      legacy: false,
    })
    expect(grantStateOf(replaced)?.binding).toBeUndefined()

    // A refresh that turns an identityless managed record into api-key keeps
    // its generation instead of dropping the envelope.
    const refreshed = recordForRefresh(managed, 'anthropic', { type: 'api_key', key: 'k2' })
    expect(grantStateOf(refreshed)?.generation).toBe(identitylessState!.generation)
    expect(grantStateOf(refreshed)?.credential).toEqual({ type: 'api_key', key: 'k2' })
  })

  it('never lets an api-key login erase a managed account binding', () => {
    const managed = recordForLogin(undefined, 'openai-codex', GRANT_A, { hadRecord: false })
    expect(() => recordForLogin(managed, 'openai-codex', { type: 'api_key', key: 'k' }, {
      hadRecord: true, generation: 1,
    })).toThrow(/cannot be replaced by an api-key sign-in/)
    // A legacy bare record keeps the generic default-account key sign-in.
    const legacy = { kind: 'grant' as const, payload: GRANT_A }
    expect(recordForLogin(legacy, 'openai-codex', { type: 'api_key', key: 'k' }, {
      hadRecord: true, generation: 0,
    })).toEqual({ kind: 'api-key', key: 'k' })
  })

  it('maps every alias route of one account to the same record', async () => {
    const ctx = await stored()
    const accountOf = (providerId: string): { account: string; required: boolean } => ({
      account: providerId === 'openai-codex--fast' ? 'openai-codex' : providerId,
      required: false,
    })
    const store = credentialStoreFrom(ctx, accountOf)

    await store.modify('openai-codex--fast', () => Promise.resolve(GRANT_A))

    await expect(store.read('openai-codex')).resolves.toEqual(GRANT_A)
    await expect(ctx.credentials.listRecords()).resolves.toEqual([{ key: CODEX, kind: 'grant' }])
  })
})
