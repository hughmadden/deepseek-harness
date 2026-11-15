/**
 * Runtime fixture for the pre-envelope reader contract: an older build stores
 * and reads a bare pi-ai credential per provider, so it must not authenticate,
 * spend, or substitute anything for an account-envelope record. Exercised
 * through pi-ai's real auth resolution rather than a static payload check.
 */

import { describe, expect, it } from 'vitest'
import type { Credential, CredentialStore } from '@earendil-works/pi-ai'
import { recordForLogin } from '../src/auth.ts'
import { catalogProvider } from '../src/catalog.ts'
import { createModels } from '../src/models.ts'

const GRANT: Credential = {
  type: 'oauth',
  access: 'at',
  refresh: 'rt',
  expires: Date.now() + 3_600_000,
  accountId: 'vendor-account-a',
}

/** Exactly what the pre-envelope adapter read from a `grant` record. */
function oldReaderStore(payload: unknown): CredentialStore {
  return {
    async read() { return payload as Credential },
    async list() { return [] },
    async modify(_providerId, mutate) { return mutate(undefined) },
    async delete() {},
  }
}

/** pi-ai auth resolution over one record, with ambient provider keys set. */
function authOf(providerId: string, payload: unknown): ReturnType<ReturnType<typeof createModels>['getAuth']> {
  const models = createModels({
    credentials: oldReaderStore(payload),
    authContext: {
      env: async (name: string) =>
        name === 'ANTHROPIC_API_KEY' || name === 'OPENAI_API_KEY' ? 'ambient-other-account' : undefined,
      fileExists: async () => false,
    },
  })
  models.setProvider(catalogProvider(providerId)!)
  return models.getAuth(providerId)
}

describe('pre-envelope reader against managed account records', () => {
  it.each(['openai-codex', 'anthropic'])(
    'fails closed for a managed envelope on %s even with an ambient provider key present',
    async (providerId) => {
      const accountRef = providerId === 'anthropic' ? 'anthropic' : 'openai-codex'
      const managed = recordForLogin(undefined, accountRef, GRANT, { hadRecord: false })
      if (managed.kind !== 'grant') throw new Error('expected a grant record')

      // The old reader's credential is the envelope payload itself: no pi-ai
      // discriminator, no token at that level. Real auth resolution therefore
      // reports the provider unconfigured instead of sending the token or
      // falling back to the ambient key, so a mixed-version process cannot
      // spend or substitute another account.
      await expect(authOf(providerId, managed.payload)).resolves.toBeUndefined()
    },
  )

  it('still authenticates a bare legacy credential it did write', async () => {
    await expect(authOf('openai-codex', GRANT)).resolves.toMatchObject({ auth: { apiKey: 'at' } })
  })
})
