import { describe, expect, it } from 'vitest'
import {
  accountRefOfRoute,
  aliasVariantOfRoute,
  catalogProviderOfAccount,
  generatedAccountRef,
  hasVerifiableAccountIdentity,
  isAccountRef,
  isAliasVariant,
  routeIdForAccount,
} from '../src/account-identity.ts'

const INSTALLED = ['openai', 'openai-codex', 'anthropic', 'deepseek'] as const

describe('account and route identity derivation', () => {
  it('treats an installed provider id as its own default account', () => {
    expect(catalogProviderOfAccount('openai-codex', INSTALLED)).toBe('openai-codex')
    expect(accountRefOfRoute('openai-codex')).toBe('openai-codex')
    expect(aliasVariantOfRoute('openai-codex')).toBeUndefined()
  })

  it('recognizes only the generated suffix grammar as an additional account', () => {
    expect(catalogProviderOfAccount('openai-codex-1a2b3c4d', INSTALLED)).toBe('openai-codex')
    expect(catalogProviderOfAccount('openai-codex-1A2B3C4D', INSTALLED)).toBeUndefined()
    expect(catalogProviderOfAccount('openai-codex-1a2b3c4', INSTALLED)).toBeUndefined()
    expect(catalogProviderOfAccount('openai-codex-1a2b3c4d5', INSTALLED)).toBeUndefined()
    // A custom route that merely starts with a provider id stays custom: no
    // existing profile is reclassified as an account route.
    expect(catalogProviderOfAccount('openai-codex-work', INSTALLED)).toBeUndefined()
    expect(catalogProviderOfAccount('openai-codex-work', INSTALLED)).toBeUndefined()
    expect(catalogProviderOfAccount('openai-proxy', INSTALLED)).toBeUndefined()
  })

  it('derives the account and canonical provider from an alias route id', () => {
    expect(accountRefOfRoute('openai-codex-1a2b3c4d--fast')).toBe('openai-codex-1a2b3c4d')
    expect(aliasVariantOfRoute('openai-codex-1a2b3c4d--fast')).toBe('fast')
    expect(catalogProviderOfAccount('openai-codex-1a2b3c4d', INSTALLED)).toBe('openai-codex')
    expect(accountRefOfRoute('openai-codex--fast')).toBe('openai-codex')
    expect(aliasVariantOfRoute('openai-codex--fast')).toBe('fast')
  })

  it('refuses ids that cannot address a record', () => {
    expect(accountRefOfRoute('Acme_Gateway')).toBeUndefined()
    expect(accountRefOfRoute('openai-codex--')).toBeUndefined()
    expect(accountRefOfRoute('openai-codex--Fast')).toBeUndefined()
    expect(accountRefOfRoute('--fast')).toBeUndefined()
    expect(isAccountRef('openai-codex--fast')).toBe(false)
    expect(isAliasVariant('fast-2')).toBe(true)
    expect(isAliasVariant('-fast')).toBe(false)
  })

  it('generates additional account references in the one recognized form', () => {
    const ref = generatedAccountRef('openai-codex', '1a2b3c4d')
    expect(ref).toBe('openai-codex-1a2b3c4d')
    expect(catalogProviderOfAccount(ref, INSTALLED)).toBe('openai-codex')
    expect(() => generatedAccountRef('openai-codex', 'XYZ')).toThrow(/eight lowercase hex/)
    expect(() => generatedAccountRef('OpenAI', '1a2b3c4d')).toThrow(/must match/)
  })

  it('scopes additional accounts to providers with a verifiable vendor identity', () => {
    expect(hasVerifiableAccountIdentity('openai-codex')).toBe(true)
    expect(hasVerifiableAccountIdentity('anthropic')).toBe(false)
    expect(hasVerifiableAccountIdentity('openai')).toBe(false)
  })

  it('builds the deterministic route id for an account and its aliases', () => {
    expect(routeIdForAccount('openai-codex')).toBe('openai-codex')
    expect(routeIdForAccount('openai-codex-1a2b3c4d')).toBe('openai-codex-1a2b3c4d')
    expect(routeIdForAccount('openai-codex-1a2b3c4d', 'fast')).toBe('openai-codex-1a2b3c4d--fast')
    expect(() => routeIdForAccount('openai-codex--x')).toThrow(/without "--"/)
    expect(() => routeIdForAccount('openai-codex', 'Fast')).toThrow(/alias variant/)
  })
})
