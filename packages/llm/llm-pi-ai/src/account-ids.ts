/**
 * Browser-safe branded identities of the model-account surface.
 *
 * Account references, login attempts, and prompt questions cross the Remote
 * wire, so each gets a nominal type instead of a bare string: a route id can
 * never be passed where an attempt id belongs. The parsers here validate the
 * wire grammar without minting anything; the Host mints fresh attempt and
 * prompt identities from UUIDs. No Node API is imported, so a Client
 * compilation face can read this module and its types.
 *
 * @module dsh-llm-pi-ai/account-ids
 */

import type { Branded } from '@deepseek-ai/dsh-brand'
import { isAccountRef } from './account-identity.ts'

/** Opaque address of one credential account; the account half of its route ids. */
export type AccountRef = Branded<'AccountRef'>

/** Opaque identity of one running login attempt. */
export type AttemptId = Branded<'AttemptId'>

/** Opaque identity of one question a login attempt waits on. */
export type PromptId = Branded<'PromptId'>

/** Canonical UUID spelling used for minted attempt and prompt identities. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/**
 * Parse one account reference from the wire.
 * @param value - candidate reference.
 * @returns the branded reference.
 * @throws TypeError when the value is not an account-reference grammar member.
 */
export function accountRef(value: string): AccountRef {
  if (!isAccountRef(value)) {
    throw new TypeError(`account reference "${value}" must be a lowercase hyphenated identifier without "--"`)
  }
  return value as AccountRef
}

/**
 * Parse one attempt identity from the wire.
 * @param value - candidate identity.
 * @returns the branded attempt id.
 * @throws TypeError when the value is not a canonical UUID.
 */
export function attemptId(value: string): AttemptId {
  if (!UUID_PATTERN.test(value)) throw new TypeError(`attempt id "${value}" must be a canonical UUID`)
  return value as AttemptId
}

/**
 * Parse one prompt identity from the wire.
 * @param value - candidate identity.
 * @returns the branded prompt id.
 * @throws TypeError when the value is not a canonical UUID.
 */
export function promptId(value: string): PromptId {
  if (!UUID_PATTERN.test(value)) throw new TypeError(`prompt id "${value}" must be a canonical UUID`)
  return value as PromptId
}
