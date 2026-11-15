import { describe, expect, it } from 'vitest'
import { resolveProfiles } from '../src/config.ts'
import type { PiAiProviderProfile } from '../src/config.ts'

/** Resolve one provider dict through the strict write path. */
function resolve(providers: Record<string, PiAiProviderProfile>): ReturnType<typeof resolveProfiles> {
  return resolveProfiles(providers)
}

describe('account-bound route identity', () => {
  it('resolves the legacy catalog route to its default account without configuration', () => {
    const profile = resolve({ 'openai-codex': {} }).get('openai-codex')
    expect(profile?.catalogProvider).toBe('openai-codex')
    expect(profile?.account).toBe('openai-codex')
    // The profile still inherits the installed catalog.
    expect(profile?.piProvider?.getModels().length).toBeGreaterThan(0)
  })

  it('keeps a legacy catalog route with a named credential reference working', () => {
    const profile = resolve({ 'openai-codex': { apiKeyEnv: 'CODEX_TOKEN' } }).get('openai-codex')
    expect(profile?.account).toBe('openai-codex')
    expect(profile?.apiKeyEnv).toBe('CODEX_TOKEN')
  })

  it('accepts guards that restate the derivation', () => {
    const profile = resolve({
      'openai-codex': { account: 'openai-codex', catalogProvider: 'openai-codex' },
    }).get('openai-codex')
    expect(profile?.account).toBe('openai-codex')
    expect(profile?.catalogProvider).toBe('openai-codex')
  })

  it('lets an alias route inherit the canonical catalog, endpoint, and account', () => {
    const alias = resolve({
      'openai-codex--fast': { account: 'openai-codex', catalogProvider: 'openai-codex' },
    }).get('openai-codex--fast')
    expect(alias?.account).toBe('openai-codex')
    expect(alias?.catalogProvider).toBe('openai-codex')
    expect(alias?.piProvider?.id).toBe('openai-codex--fast')
    expect(alias?.piProvider?.getModels().length).toBeGreaterThan(0)
    expect(alias?.piProvider?.baseUrl).toBe(resolve({ 'openai-codex': {} }).get('openai-codex')?.piProvider?.baseUrl)
  })

  it('resolves a generated additional account from its deterministic route id', () => {
    const profile = resolve({
      'openai-codex-1a2b3c4d': { account: 'openai-codex-1a2b3c4d', catalogProvider: 'openai-codex' },
    }).get('openai-codex-1a2b3c4d')
    expect(profile?.account).toBe('openai-codex-1a2b3c4d')
    expect(profile?.catalogProvider).toBe('openai-codex')
    expect(profile?.piProvider?.getModels().length).toBeGreaterThan(0)
  })

  it('shares one account between aliases of the same reference', () => {
    const profiles = resolve({
      'openai-codex-1a2b3c4d--fast': { account: 'openai-codex-1a2b3c4d', catalogProvider: 'openai-codex' },
      'openai-codex-1a2b3c4d--thorough': { account: 'openai-codex-1a2b3c4d', catalogProvider: 'openai-codex' },
    })
    expect([...profiles.values()].map(profile => profile.account)).toEqual([
      'openai-codex-1a2b3c4d', 'openai-codex-1a2b3c4d',
    ])
  })

  it('refuses a guard that would rebind a route id', () => {
    expect(() => resolve({ 'openai-codex': { account: 'openai-codex-1a2b3c4d' } }))
      .toThrow(/route id derives "openai-codex"/)
    expect(() => resolve({ 'openai-codex': { catalogProvider: 'anthropic' } }))
      .toThrow(/route id derives "openai-codex"/)
    expect(() => resolve({ 'openai-codex-1a2b3c4d': { account: 'openai-codex-1a2b3c4d', catalogProvider: 'anthropic' } }))
      .toThrow(/route id derives "openai-codex"/)
  })

  it('refuses account fields on a route id that derives no installed provider', () => {
    expect(() => resolve({ 'acme-gateway': { catalogProvider: 'openai-codex' } }))
      .toThrow(/derives no installed pi-ai provider/)
    expect(() => resolve({ 'acme-gateway': { account: 'openai-codex' } }))
      .toThrow(/derives no installed pi-ai provider/)
  })

  it('leaves custom routes custom, including provider-prefixed and alias-looking ids', () => {
    const handDeclared = { api: 'openai-completions', baseURL: 'https://acme.test/v1', models: [{ id: 'm' }] }
    // A route that merely starts with a provider id is not an account route:
    // the generated suffix grammar is what opts in.
    const prefixed = resolve({ 'openai-codex-work': handDeclared }).get('openai-codex-work')
    expect(prefixed?.catalogProvider).toBeUndefined()
    expect(prefixed?.account).toBeUndefined()
    // Nor does an alias-looking id opt in without the guards.
    const aliasLooking = resolve({ 'openai-codex--fast': handDeclared }).get('openai-codex--fast')
    expect(aliasLooking?.catalogProvider).toBeUndefined()
    expect(aliasLooking?.account).toBeUndefined()
    // A custom route keeps its own hand-declared models.
    expect(prefixed?.piProvider?.getModels().map(model => model.id)).toEqual(['m'])
  })

  it('refuses a named credential reference beside an explicit account binding', () => {
    expect(() => resolve({
      'openai-codex': { account: 'openai-codex', apiKeyEnv: 'CODEX_TOKEN' },
    })).toThrow(/is account-bound but sets apiKeyEnv/)
  })

  it('treats a derived account route as bound even when only catalogProvider opts in', () => {
    // The bypass this guards: guards opt the route into the account identity,
    // so an apiKeyEnv beside them would silently authenticate from the key and
    // ignore the account record (and its signed-out guard).
    expect(() => resolve({
      'openai-codex-1a2b3c4d': { catalogProvider: 'openai-codex', apiKeyEnv: 'CODEX_TOKEN' },
    })).toThrow(/is account-bound but sets apiKeyEnv/)
    expect(() => resolve({
      'openai-codex--fast': { catalogProvider: 'openai-codex', apiKeyEnv: 'CODEX_TOKEN' },
    })).toThrow(/is account-bound but sets apiKeyEnv/)
    const bound = resolve({
      'openai-codex-1a2b3c4d': { catalogProvider: 'openai-codex' },
    }).get('openai-codex-1a2b3c4d')
    expect(bound?.boundAccount).toBe(true)
    const alias = resolve({
      'openai-codex--fast': { catalogProvider: 'openai-codex' },
    }).get('openai-codex--fast')
    expect(alias?.boundAccount).toBe(true)
    // The legacy route named exactly by its provider keeps its ambient/key
    // behavior and is not reported as bound.
    expect(resolve({ 'openai-codex': { apiKeyEnv: 'CODEX_TOKEN' } }).get('openai-codex')?.boundAccount).toBe(false)
  })
})
