/**
 * The three adapters between pi-ai's auth model and the harness credential
 * plane. Every pi-ai-specific concept stays on this side of them: the harness
 * seams they consume — `ctx.credentials` records and `ctx.authorization` flows —
 * name nothing from this library, so another adapter family can arrive with a
 * different auth model and share the same two seams.
 *
 * @module dsh-llm-pi-ai/auth
 */

import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { access } from 'node:fs/promises'
import { resolve as resolvePath } from 'node:path'
import type {
  AuthContext, AuthOperationOptions, Credential, CredentialInfo, CredentialStore,
} from '@earendil-works/pi-ai'
import type { Context } from '@deepseek-ai/cordis'
import {
  credentialKey, credentialKeyId, credentialKeyScope, credentialRef, isCredentialKeySegment, isCredentialRefName,
} from '@deepseek-ai/dsh-credentials'
import type { CredentialKey, CredentialProvider, CredentialRecord } from '@deepseek-ai/dsh-credentials'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { LlmError } from '@deepseek-ai/dsh-llm'

/**
 * The record scope every credential this adapter family stores is written
 * under. It is the plugin's registered name, which is what tells a later
 * reader — a configuration UI, or a second adapter family serving the same
 * provider name — that this plugin owns the format inside the record.
 */
export const RECORD_SCOPE = 'llm-pi-ai'

/**
 * The record address for one credential account.
 *
 * The id is the account reference, not the provider route: an account owns one
 * record and every alias route over it reads the same record, which is what
 * keeps one grant, one refresh lock, and one logout. The legacy default
 * account of an installed provider is addressed by the provider id itself, so
 * records written before accounts existed keep their address.
 * @param accountRef - the account reference (a route id's account half).
 * @returns the scoped credential key this adapter family reads and writes.
 */
export function recordKeyFor(accountRef: string): CredentialKey {
  return credentialKey(RECORD_SCOPE, accountRef)
}

/**
 * The JSON image of one grant payload: plain objects lose their
 * explicitly-undefined members and array entries JSON cannot hold become
 * null, exactly as `JSON.stringify` would render them. pi-ai credentials
 * idiomatically carry optional members as explicit `undefined` (a github.com
 * Copilot grant holds `enterpriseUrl: undefined`), which the credential
 * store's strict validator refuses as unrepresentable. Everything else —
 * non-finite numbers and foreign prototypes included — passes through
 * untouched, so a genuinely unstorable value still fails loud at the store.
 * @param value - the value to render.
 * @returns the value's JSON image.
 */
function jsonImage(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(entry => entry === undefined ? null : jsonImage(entry))
  if (typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype) {
    const image: Record<string, unknown> = {}
    for (const [key, member] of Object.entries(value)) {
      if (member !== undefined) image[key] = jsonImage(member)
    }
    return image
  }
  return value
}

/**
 * Marker and version of the adapter-owned grant envelope.
 *
 * The envelope is what makes an account's identity survive its own logout: the
 * credential is removed but the binding and a monotonic generation stay, so a
 * later sign-in to the same account reference is held to the account it was
 * bound to and a resumed route cannot silently switch accounts. A record
 * written before the envelope existed holds the bare pi-ai credential and stays
 * readable; the first write by this adapter upgrades it in place.
 */
const GRANT_ENVELOPE_VERSION = 1
/** Domain separator of the identity digest, so a digest cannot be replayed across account references. */
const BINDING_DIGEST_DOMAIN = 'llm-pi-ai/account-binding/v1'

/** The durable identity binding of one account: a digest of the vendor identity plus a masked label. */
export interface GrantBinding {
  /** SHA-256 of the account reference and the vendor account identity; never the identity itself. */
  readonly digest: string
  /** Masked disclosure a settings surface may show; never a full address or account id. */
  readonly label?: string
}

/** The adapter-owned envelope stored as the payload of one `grant` record. */
interface GrantEnvelope {
  readonly dshAccountGrant: number
  /** Monotonic per-record counter: every login and every logout advances it. */
  readonly generation: number
  /** Identity binding; absent only for an account whose vendor credential exposes no identity. */
  readonly binding?: GrantBinding
  /** The pi-ai credential verbatim; absent while the account is signed out. */
  readonly credential?: unknown
}

/** The interpreted state of one stored record. */
export interface GrantState {
  /** The pi-ai credential; absent while the account is signed out. */
  readonly credential?: Credential
  /** Identity binding the account is held to, when one exists. */
  readonly binding?: GrantBinding
  /** Generation of the stored record; a staging login compares it inside the exclusive write. */
  readonly generation: number
  /** Whether the record predates the envelope and holds the bare credential. */
  readonly legacy: boolean
}

/**
 * Report a persisted envelope this build cannot trust.
 *
 * A malformed known-version envelope is corruption, not absence: reading it as
 * a legacy credential or resetting its generation would erase the fencing that
 * stops a signed-out account from being taken over, so it fails closed.
 * @param detail - what is wrong with the stored envelope.
 * @throws {LlmError} code `ACCOUNT_ENVELOPE_CORRUPT`.
 */
function corruptEnvelope(detail: string): never {
  throw new LlmError(
    `llm-pi-ai: the stored account grant envelope is corrupt (${detail}); restore the credential record from a`
    + ' backup or remove it deliberately before signing in again',
    'ACCOUNT_ENVELOPE_CORRUPT',
  )
}

/** Read one binding out of stored JSON; a binding the adapter did not write is corruption. */
function bindingOf(value: unknown): GrantBinding | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null) corruptEnvelope('binding is not an object')
  const binding = value as { digest?: unknown; label?: unknown }
  if (typeof binding.digest !== 'string' || !/^[0-9a-f]{64}$/.test(binding.digest)) {
    corruptEnvelope('binding digest is not a SHA-256 hex value')
  }
  if (binding.label !== undefined && (typeof binding.label !== 'string' || binding.label.length === 0)) {
    corruptEnvelope('binding label is not a non-empty string')
  }
  return {
    digest: binding.digest,
    ...binding.label === undefined ? {} : { label: binding.label },
  }
}

/**
 * Report a stored record this build cannot read as either envelope or credential.
 * @param detail - what is wrong with the record.
 * @throws {LlmError} code `ACCOUNT_RECORD_CORRUPT`.
 */
function corruptRecord(detail: string): never {
  throw new LlmError(
    `llm-pi-ai: the stored account credential record is corrupt (${detail}); restore it from a backup before`
    + ' signing in again',
    'ACCOUNT_RECORD_CORRUPT',
  )
}

/**
 * Validate a stored credential image against the discriminator and the fields
 * a request would read. Anything else is corruption: handing pi-ai an object it
 * cannot resolve would make the record unusable while still looking signed in.
 * Applies to both envelope credentials and bare pre-envelope grants.
 * @param value - the stored credential image.
 * @returns the validated pi-ai credential.
 */
function validatedCredential(value: unknown): Credential {
  if (typeof value !== 'object' || value === null) corruptRecord('stored credential is not an object')
  const grant = value as { type?: unknown; access?: unknown; expires?: unknown; key?: unknown; env?: unknown }
  if (grant.type === 'oauth') {
    if (typeof grant.access !== 'string' || grant.access.length === 0) {
      corruptRecord('stored oauth credential has no access token')
    }
    const refresh = (grant as { refresh?: unknown }).refresh
    if (typeof refresh !== 'string' || refresh.length === 0) {
      corruptRecord('stored oauth credential has no refresh token')
    }
    if (typeof grant.expires !== 'number' || !Number.isFinite(grant.expires)) {
      corruptRecord('stored oauth credential has no expiry')
    }
    return value as Credential
  }
  if (grant.type === 'api_key') {
    if (grant.key !== undefined && typeof grant.key !== 'string') corruptRecord('stored api-key credential has a non-string key')
    if (grant.env !== undefined && (typeof grant.env !== 'object' || grant.env === null)) {
      corruptRecord('stored api-key credential has a non-object env')
    }
    return value as Credential
  }
  corruptRecord('stored credential has no oauth/api_key discriminator')
}

/** Read the credential member of one envelope, refusing an unrecognized discriminator. */
function envelopeCredential(value: unknown): Credential | undefined {
  if (value === undefined) return undefined
  return validatedCredential(value)
}

/** Read the adapter-owned envelope out of a `grant` payload, when the payload is one. */
function envelopeOf(payload: unknown): GrantEnvelope | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const candidate = payload as { dshAccountGrant?: unknown; generation?: unknown; binding?: unknown; credential?: unknown }
  if (candidate.dshAccountGrant === undefined) return undefined
  if (candidate.dshAccountGrant !== GRANT_ENVELOPE_VERSION) {
    // A future envelope this build does not understand must fail closed: read
    // as a raw pi-ai credential it could be handed to the provider as garbage.
    const version = typeof candidate.dshAccountGrant === 'number' && Number.isFinite(candidate.dshAccountGrant)
      ? String(candidate.dshAccountGrant)
      : 'an unrecognized value'
    throw new LlmError(
      `llm-pi-ai: this credential record uses account grant envelope version ${version}, which this build does`
      + ' not understand; upgrade the harness or sign in again after backing up the record',
      'ACCOUNT_GRANT_VERSION_UNSUPPORTED',
    )
  }
  const credential = envelopeCredential(candidate.credential)
  const binding = bindingOf(candidate.binding)
  // Generation is the fencing counter; a malformed one must not silently reset
  // to 0, which would let a staged login overwrite a signed-out account.
  const generation = candidate.generation
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0) {
    corruptEnvelope('generation is not a non-negative safe integer')
  }
  return {
    dshAccountGrant: GRANT_ENVELOPE_VERSION,
    generation,
    ...binding === undefined ? {} : { binding },
    ...credential === undefined ? {} : { credential: jsonImage(credential) },
  }
}

/** The pi-ai credential image of one structural api-key record. */
function apiKeyCredential(record: Extract<CredentialRecord, { kind: 'api-key' }>): Credential {
  return {
    type: 'api_key',
    ...record.key === undefined ? {} : { key: record.key },
    ...record.env === undefined ? {} : { env: { ...record.env } },
  }
}

/**
 * Interpret one stored record: its credential, the identity it is bound to, and
 * how far its generation has advanced.
 *
 * An `api-key` record is structural on both sides. A `grant` payload is either
 * the adapter's envelope or, for a record written before the envelope existed,
 * pi-ai's own OAuth credential stored verbatim — the seam treats it as opaque
 * JSON precisely so a library that owns a token format keeps owning it.
 * @param record - the stored record, or undefined when nothing is stored.
 * @returns the interpreted state, or undefined for an absent record.
 */
export function grantStateOf(record: CredentialRecord | undefined): GrantState | undefined {
  if (record === undefined) return undefined
  if (record.kind === 'api-key') {
    return { credential: apiKeyCredential(record), generation: 0, legacy: true }
  }
  const envelope = envelopeOf(record.payload)
  if (envelope !== undefined) {
    return {
      ...envelope.credential === undefined ? {} : { credential: envelope.credential as Credential },
      ...envelope.binding === undefined ? {} : { binding: envelope.binding },
      generation: envelope.generation,
      legacy: false,
    }
  }
  return { credential: validatedCredential(record.payload), generation: 0, legacy: true }
}

/**
 * The credential one stored record exposes to pi-ai.
 * @param record - the stored record, or undefined.
 * @returns the credential, or undefined while absent or signed out.
 */
function credentialOfRecord(record: CredentialRecord | undefined): Credential | undefined {
  return grantStateOf(record)?.credential
}

/** The stable identity a stored or freshly produced grant exposes; never a token. */
export interface GrantIdentity {
  /** Provider-issued stable account id (the ChatGPT account id for Codex grants), when recorded. */
  readonly accountId?: string
  /** Email claim from the grant's access token, when present. */
  readonly email?: string
  /** Epoch milliseconds at which the access token expires, when recorded. */
  readonly expires?: number
}

/** Decode a JWT payload without verifying it; only display and identity facts are read. */
function jwtClaims(token: string): Record<string, unknown> | undefined {
  const parts = token.split('.')
  const payload = parts[1]
  if (parts.length !== 3 || payload === undefined) return undefined
  try {
    const decoded: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    return typeof decoded === 'object' && decoded !== null ? decoded as Record<string, unknown> : undefined
  } catch {
    // A non-JWT access token (or one this decoder does not understand) simply
    // exposes no claims; identity comparison and display then fall back to the
    // recorded account id or the account reference.
    return undefined
  }
}

/** The identity facts one stored or freshly produced grant exposes. */
function grantIdentityOf(value: unknown): GrantIdentity | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const grant = value as { access?: unknown; expires?: unknown; accountId?: unknown }
  const claims = typeof grant.access === 'string' ? jwtClaims(grant.access) : undefined
  const authClaim = claims?.['https://api.openai.com/auth']
  const claimedAccountId = typeof authClaim === 'object' && authClaim !== null
    ? (authClaim as { chatgpt_account_id?: unknown }).chatgpt_account_id
    : undefined
  const accountId = typeof grant.accountId === 'string' && grant.accountId.length > 0
    ? grant.accountId
    : typeof claimedAccountId === 'string' && claimedAccountId.length > 0 ? claimedAccountId : undefined
  const email = typeof claims?.email === 'string' && claims.email.length > 0 ? claims.email : undefined
  const expires = typeof grant.expires === 'number' && Number.isFinite(grant.expires) ? grant.expires : undefined
  if (accountId === undefined && email === undefined && expires === undefined) return undefined
  return {
    ...accountId === undefined ? {} : { accountId },
    ...email === undefined ? {} : { email },
    ...expires === undefined ? {} : { expires },
  }
}

/**
 * The identity facts a freshly produced credential exposes.
 * @param credential - a login result or stored credential.
 * @returns the identity facts, or undefined when the grant carries none.
 */
export function credentialIdentity(credential: Credential | undefined): GrantIdentity | undefined {
  return grantIdentityOf(credential)
}

/**
 * A mask of the identity a configuration surface may display: enough to tell
 * accounts apart, never the full address or provider account id.
 * @param identity - identity facts, when the grant exposes any.
 * @param fallback - label used when no identity fact is displayable.
 * @returns a masked label safe for a settings surface.
 */
export function maskedIdentityLabel(identity: GrantIdentity | undefined, fallback: string): string {
  if (identity?.email !== undefined) {
    const at = identity.email.lastIndexOf('@')
    const local = at === -1 ? identity.email : identity.email.slice(0, at)
    const domain = at === -1 ? '' : identity.email.slice(at)
    return `${local.slice(0, 1)}***${domain}`
  }
  if (identity?.accountId !== undefined) return `${fallback} ···${identity.accountId.slice(-4)}`
  return fallback
}

/**
 * Whether a stored binding label is a masked disclosure this surface may show.
 *
 * The label is written through {@link maskedIdentityLabel}, but a tampered or
 * foreign record could carry anything; a full address must never reach Remote
 * just because it sat in that field.
 * @param label - the stored label.
 * @returns true when the label has one of the masked forms.
 */
export function isMaskedIdentityLabel(label: string): boolean {
  return /^\S\*\*\*@\S+$/.test(label) || /^[^@\n]{1,80} ···[A-Za-z0-9_-]{1,8}$/.test(label)
}

/**
 * The digest under which an account reference is bound to one vendor identity.
 *
 * The digest, not the identity, is what the store keeps, so a signed-out
 * account still records which account it was without holding an address or a
 * provider account id at rest. The account reference is part of the input: a
 * record copied to another reference does not satisfy that reference's binding.
 * @param accountRef - account reference the identity is bound to.
 * @param identity - identity the credential exposes.
 * @returns the hex digest, or undefined when the credential exposes no stable identity.
 */
export function identityDigest(accountRef: string, identity: GrantIdentity | undefined): string | undefined {
  const vendor = identity?.accountId !== undefined ? `account\0${identity.accountId}`
    : identity?.email !== undefined ? `email\0${identity.email}` : undefined
  if (vendor === undefined) return undefined
  return createHash('sha256').update(`${BINDING_DIGEST_DOMAIN}\0${accountRef}\0${vendor}`).digest('hex')
}

/**
 * The binding one credential creates for an account, when it exposes a stable identity.
 * @param accountRef - account reference to bind.
 * @param identity - identity the credential exposes.
 * @returns the binding, or undefined when no stable identity is available.
 */
export function bindingOfIdentity(accountRef: string, identity: GrantIdentity | undefined): GrantBinding | undefined {
  const digest = identityDigest(accountRef, identity)
  if (digest === undefined) return undefined
  return { digest, label: maskedIdentityLabel(identity, accountRef) }
}

/** The record state one login read before it staged its grant. */
export interface LoginCommitExpectation {
  /** Whether a record existed when the login began. */
  readonly hadRecord: boolean
  /** The stored generation when the login began; a logout or competing login advances it. */
  readonly generation?: number
  /** The identity the record was bound to when the login began; the staged grant must match it too. */
  readonly binding?: GrantBinding
}

/** The structural record of an api-key credential; that half of the seam has no identity or refresh to bind. */
function apiKeyRecord(credential: Extract<Credential, { type: 'api_key' }>): CredentialRecord {
  return {
    kind: 'api-key',
    ...credential.key === undefined ? {} : { key: credential.key },
    ...credential.env === undefined ? {} : { env: { ...credential.env } },
  }
}

/** The payload of one envelope, with only the fields that carry a value. */
function envelopePayload(generation: number, binding: GrantBinding | undefined, credential: Credential | undefined): GrantEnvelope {
  return {
    dshAccountGrant: GRANT_ENVELOPE_VERSION,
    generation,
    ...binding === undefined ? {} : { binding },
    ...credential === undefined ? {} : { credential: jsonImage(credential) },
  }
}

/**
 * The record a token refresh produces: the same binding and generation, with
 * the refreshed credential inside.
 *
 * A refresh is not a login and never advances the generation. A previous record
 * that already carries the envelope keeps its binding (and a refresh returning
 * another vendor account is refused); a record written before the envelope
 * existed is rewritten as the same bare pi-ai credential, deliberately staying
 * readable by older builds until a sign-in upgrades it.
 * @param previous - the record the exclusive write read.
 * @param accountRef - account reference the record belongs to.
 * @param next - the credential pi-ai produced.
 * @returns the record to store.
 */
export function recordForRefresh(
  previous: CredentialRecord | undefined,
  accountRef: string,
  next: Credential,
): CredentialRecord {
  const prior = grantStateOf(previous)
  if (next.type === 'api_key') {
    // A refresh that changes the credential kind cannot replace a bound account;
    // an identityless managed record keeps its generation and stays an envelope.
    if (prior !== undefined && !prior.legacy) {
      if (prior.binding !== undefined) {
        throw new LlmError(
          'llm-pi-ai: this account is bound to a vendor identity and a refresh produced an api-key credential;'
          + ' the stored record was left unchanged',
          'ACCOUNT_IDENTITY_MISMATCH',
        )
      }
      return { kind: 'grant', payload: envelopePayload(prior.generation, undefined, next) }
    }
    return apiKeyRecord(next)
  }
  // Rolling compatibility: a record written before the envelope existed keeps
  // the bare pi-ai credential on an ordinary refresh, so a still-running older
  // process sharing the credential store can read it. The envelope upgrade
  // happens only on a deliberate sign-in (`recordForLogin`), which is the point
  // at which the reference is intentionally bound.
  if (prior === undefined || prior.legacy) return { kind: 'grant', payload: jsonImage(next) }
  const priorBinding = prior.binding
    ?? bindingOfIdentity(accountRef, credentialIdentity(prior.credential))
  const refreshedBinding = bindingOfIdentity(accountRef, credentialIdentity(next))
  if (priorBinding !== undefined
    && (refreshedBinding === undefined || refreshedBinding.digest !== priorBinding.digest)) {
    // The refresh returned a credential for another vendor account: the stored
    // record keeps its binding and credential untouched and this request fails
    // closed, so re-authenticate deliberately instead of drifting silently.
    throw new LlmError(
      'llm-pi-ai: the refreshed credential belongs to a different account than the one bound to this account'
      + ' reference; the stored credential was left unchanged, so sign in again to re-authenticate',
      'ACCOUNT_IDENTITY_MISMATCH',
    )
  }
  const binding = priorBinding ?? refreshedBinding
  return {
    kind: 'grant',
    payload: envelopePayload(prior.generation, binding, next),
  }
}

/**
 * The record a login produces, validated inside the credential store's
 * exclusive write.
 *
 * The ordering rules are the cross-process fence: a record that existed when
 * the login began must still be there with the same generation (a logout or a
 * competing login advanced it, so this login's staged grant is discarded); the
 * account reference is bound to the identity the first login established, so a
 * later login to the same reference for a different vendor account is refused
 * even after a logout removed the credential; and the same identity may replace
 * a refreshed credential. A record written before the envelope existed is
 * upgraded on its first login, adopting the identity of its stored credential.
 * @param previous - the record the exclusive write read.
 * @param accountRef - account reference the record belongs to.
 * @param staged - the credential the login produced.
 * @param expected - what the login saw when it began.
 * @returns the record to store.
 * @throws {LlmError} code `ACCOUNT_CHANGED` when the record moved since the
 *   login began, or `ACCOUNT_IDENTITY_MISMATCH` when the staged grant is a
 *   different vendor account than the one bound to this reference.
 */
export function recordForLogin(
  previous: CredentialRecord | undefined,
  accountRef: string,
  staged: Credential,
  expected: LoginCommitExpectation,
): CredentialRecord {
  const latest = grantStateOf(previous)
  if (expected.hadRecord && latest === undefined) {
    throw new LlmError(
      'llm-pi-ai: this account was removed while the login was still running; the staged credential was'
      + ' discarded, so sign in again to add it back',
      'ACCOUNT_CHANGED',
    )
  }
  if (expected.generation !== undefined && latest?.generation !== expected.generation) {
    throw new LlmError(
      'llm-pi-ai: this account was signed out or signed in again while the login was still running; the staged'
      + ' credential was discarded, so retry the sign-in',
      'ACCOUNT_CHANGED',
    )
  }
  if (staged.type === 'api_key') {
    // An api-key credential carries no vendor identity. It cannot replace an
    // account bound to a vendor identity, but it may replace a legacy bare
    // record or a managed envelope that has no binding (a default account whose
    // OAuth grant exposed no identity): neither loses a protected identity, and
    // the managed record keeps its generation fencing.
    if (latest !== undefined && !latest.legacy) {
      if (latest.binding !== undefined) {
        throw new LlmError(
          'llm-pi-ai: this account is bound to a vendor identity and cannot be replaced by an api-key sign-in;'
          + ' the staged credential was discarded',
          'ACCOUNT_IDENTITY_MISMATCH',
        )
      }
      return {
        kind: 'grant',
        payload: envelopePayload(latest.generation + 1, undefined, staged),
      }
    }
    return apiKeyRecord(staged)
  }
  // The binding captured when the login began is compared on its own as well:
  // a record that lost or changed its binding while keeping its generation is
  // still a different account reference state, and the staged grant must agree
  // with what the login was started against, not only with what it found.
  if (expected.binding !== undefined && latest?.binding?.digest !== expected.binding.digest) {
    throw new LlmError(
      'llm-pi-ai: this account binding changed while the login was still running; the staged credential was'
      + ' discarded, so retry the sign-in',
      'ACCOUNT_CHANGED',
    )
  }
  const stagedIdentity = credentialIdentity(staged)
  const stagedBinding = bindingOfIdentity(accountRef, stagedIdentity)
  const priorBinding = latest?.binding
    ?? (latest === undefined ? undefined : bindingOfIdentity(accountRef, credentialIdentity(latest.credential)))
  const expectedBinding = expected.binding ?? latest?.binding
  if ((priorBinding !== undefined
    && (stagedBinding === undefined || stagedBinding.digest !== priorBinding.digest))
    || (expectedBinding !== undefined
      && (stagedBinding === undefined || stagedBinding.digest !== expectedBinding.digest))) {
    throw new LlmError(
      'llm-pi-ai: the login completed for a different account than the one bound to this account reference; the'
      + ' staged credential was discarded and the stored account is unchanged',
      'ACCOUNT_IDENTITY_MISMATCH',
    )
  }
  const binding = priorBinding ?? stagedBinding
  return {
    kind: 'grant',
    payload: envelopePayload((latest?.generation ?? 0) + 1, binding, staged),
  }
}

/**
 * The tombstone a local logout stores: the binding and an advanced generation,
 * with the credential removed.
 *
 * Keeping the binding is what makes logout not erase the account's identity, so
 * a later sign-in to the same reference is still held to the same vendor
 * account. Advancing the generation is what makes an in-flight login staged
 * before the logout refuse at commit time instead of resurrecting the grant.
 * @param previous - the record the exclusive write read.
 * @param accountRef - account reference the record belongs to.
 * @returns the tombstone record, or undefined when nothing was stored.
 */
export function recordForLogout(previous: CredentialRecord | undefined, accountRef: string): CredentialRecord | undefined {
  const prior = grantStateOf(previous)
  if (prior === undefined) return undefined
  const binding = prior.binding ?? bindingOfIdentity(accountRef, credentialIdentity(prior.credential))
  return {
    kind: 'grant',
    payload: envelopePayload(prior.generation + 1, binding, undefined),
  }
}

/**
 * An in-memory `CredentialStore` for one login attempt.
 *
 * A login must not write the shared record directly: the grant is staged here,
 * validated against the account being re-authenticated inside the credential
 * seam's exclusive write, and only then committed. pi-ai stays the writer of
 * its own grant format; the harness stays the writer of the record.
 * @returns a fresh staging store for one attempt.
 */
export function stagingCredentialStore(): CredentialStore {
  const held = new Map<string, Credential>()
  return {
    read(providerId) {
      return Promise.resolve(held.get(providerId))
    },
    list(): Promise<readonly CredentialInfo[]> {
      return Promise.resolve(
        [...held.entries()].map(([providerId, credential]) => ({ providerId, type: credential.type })),
      )
    },
    async modify(providerId, mutate) {
      const next = await mutate(held.get(providerId))
      if (next !== undefined) held.set(providerId, next)
      return next
    },
    delete(providerId) {
      held.delete(providerId)
      return Promise.resolve()
    },
  }
}

/**
 * The credential service, or the failure that names what is missing. Reads
 * answer "nothing stored" without a service, because a composition with no
 * credential plane genuinely holds no credential; writes refuse, because a
 * login whose grant silently evaporated would report success and then fail
 * every request.
 * @param ctx - the plugin context.
 * @returns the live service.
 * @throws {LlmError} code `NO_CREDENTIAL_STORE` when none is mounted.
 */
function writableStore(ctx: Context): CredentialProvider {
  const credentials = ctx.get('credentials')
  if (credentials === undefined) {
    throw new LlmError(
      'llm-pi-ai: this composition mounts no credentials service, so there is nowhere to store the'
      + ' credential a sign-in produces; mount one (dsh-credentials-local) to sign in',
      'NO_CREDENTIAL_STORE',
    )
  }
  return credentials
}

/** The account one pi-ai provider id addresses, and whether the route requires it. */
export interface CredentialAccountMapping {
  /** Account reference the provider id serves. */
  readonly account: string
  /**
   * Whether the route is account-bound. A bound route's missing credential is a
   * failure, never "nothing stored": returning undefined would let pi-ai's
   * provider-native discovery authenticate the request from another source.
   */
  readonly required: boolean
}

/** Identity mapping: the provider id is already the account reference. */
const identityAccount: CredentialAccountMapping = { account: '', required: false }

/**
 * A pi-ai `CredentialStore` over the harness credential records.
 *
 * pi-ai runs OAuth refresh *inside* `modify()`, so this store's exclusion has
 * to cover a network round trip rather than a file rename — which is why the
 * record write path takes a wait limit of its own rather than the short one a
 * local write would need.
 *
 * The store's addressing unit is a pi-ai provider id, which for this adapter is
 * the route key, while records belong to accounts. `accountOf` performs that
 * translation from the current profiles, so every alias over one account reads
 * and rotates the same record; a route that is no longer in the profile set
 * fails closed instead of falling through to the record key of a removed route.
 * A bound route whose credential is gone (signed out, or removed after the
 * request snapshot was taken) also throws rather than answering "nothing
 * stored", because pi-ai otherwise consults the provider's ambient environment
 * — the cross-account authentication this binding exists to prevent.
 *
 * pi-ai asks this store about every provider in the collection, hand-declared
 * routes included, and a route key is an arbitrary settings dict key while a
 * record id is not. An id outside the record grammar can never have stored a
 * record, so reads answer "nothing stored" and a delete has nothing to remove;
 * only `modify` refuses it, because a write that cannot land must not report
 * that it did.
 * @param ctx - the plugin context carrying the optional `ctx.credentials`.
 * @param accountOf - route/provider id to account mapping; identity by default.
 * @returns the store to hand `createModels()`.
 */
export function credentialStoreFrom(
  ctx: Context,
  accountOf: (providerId: string) => CredentialAccountMapping | undefined = providerId => ({
    ...identityAccount,
    account: providerId,
  }),
): CredentialStore {
  /** The record key one provider id addresses, or the failure that names why not. */
  /**
   * Resolve one provider id's mapping, or undefined when it cannot address a
   * record. Reads answer "nothing stored" for such an id — pi-ai asks about
   * every provider in its collection — while a write must refuse rather than
   * report success.
   */
  const mappingOf = (providerId: string): { key: CredentialKey; required: boolean; account: string } | undefined => {
    const mapping = accountOf(providerId)
    if (mapping === undefined) {
      throw new LlmError(
        `llm-pi-ai: provider route "${providerId}" is no longer configured, so its account cannot be resolved;`
        + ' the request fails closed instead of falling through to another credential source',
        'ACCOUNT_ROUTE_UNKNOWN',
      )
    }
    if (!isCredentialKeySegment(mapping.account)) return undefined
    return { key: recordKeyFor(mapping.account), required: mapping.required, account: mapping.account }
  }
  /** Report a signed-out bound account instead of answering "nothing stored". */
  const missing = (providerId: string): never => {
    throw new LlmError(
      `llm-pi-ai: account-bound provider route "${providerId}" has no stored credential; sign the account in`
      + ' from the Models page (a bound route never falls back to ambient provider credentials)',
      'ACCOUNT_SIGNED_OUT',
    )
  }
  return {
    async read(providerId, options?: AuthOperationOptions) {
      options?.signal?.throwIfAborted()
      const credentials = ctx.get('credentials')
      if (credentials === undefined) {
        if (accountOf(providerId)?.required === true) missing(providerId)
        return undefined
      }
      const mapping = mappingOf(providerId)
      if (mapping === undefined) return undefined
      const { key, required } = mapping
      const credential = credentialOfRecord(await credentials.readRecord(key))
      options?.signal?.throwIfAborted()
      if (credential === undefined && required) missing(providerId)
      return credential
    },
    async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
      options?.signal?.throwIfAborted()
      const stored = await ctx.get('credentials')?.listRecords() ?? []
      const mine: CredentialInfo[] = []
      for (const entry of stored) {
        // Records another plugin owns are not this collection's to report:
        // their payloads are written in a format pi-ai never agreed to.
        if (credentialKeyScope(entry.key) !== RECORD_SCOPE) continue
        mine.push({
          providerId: credentialKeyId(entry.key),
          type: entry.kind === 'api-key' ? 'api_key' : 'oauth',
        })
      }
      return mine
    },
    async modify(providerId, mutate, options?: AuthOperationOptions) {
      options?.signal?.throwIfAborted()
      const mapping = mappingOf(providerId)
      if (mapping === undefined) {
        throw new LlmError(
          `llm-pi-ai: provider id "${providerId}" cannot address a stored credential record (a record id is a`
          + ' lowercase hyphenated identifier); authenticate this route through apiKeyEnv instead of a stored'
          + ' credential',
          'UNSTORABLE_PROVIDER_ID',
        )
      }
      const { key, required, account } = mapping
      // A refresh runs inside this exclusive write; the envelope carries the
      // account's binding and generation across it, so a refresh can never
      // strip the identity a login established.
      const stored = await writableStore(ctx).modifyRecord(key, async (current) => {
        // Entry check: a waiter aborted while this callback was queued must not
        // run the provider refresh or write anything.
        options?.signal?.throwIfAborted()
        if (required && credentialOfRecord(current) === undefined) missing(providerId)
        const next = await mutate(credentialOfRecord(current))
        // Post-mutate check: the callback type need not honor the signal, so an
        // abort during an async refresh/login is enforced here, before the
        // record is returned for the store to commit.
        options?.signal?.throwIfAborted()
        // The credential seam reads `undefined` as leave-untouched: the current
        // record — or its absence — stands without a write or notification.
        return next === undefined ? undefined : recordForRefresh(current, account, next)
      })
      options?.signal?.throwIfAborted()
      return credentialOfRecord(stored)
    },
    // `async` so a missing service reaches the caller as a rejection: pi-ai's
    // store contract is promise-returning, and a synchronous throw would
    // escape the `ModelsError` wrapper every other storage failure gets.
    //
    // pi-ai's `Models.logout()` calls this to mean "sign this provider out".
    // A physical record deletion would also delete a managed account's identity
    // binding and generation, so every stored record is signed out through the
    // same tombstone logout writes: the credential is removed, the binding and
    // an advanced generation stay, and a later login is still held to the bound
    // vendor account (and a login staged before this sign-out refuses at
    // commit). An absent record stays absent.
    async delete(providerId, options?: AuthOperationOptions) {
      options?.signal?.throwIfAborted()
      const mapping = mappingOf(providerId)
      if (mapping === undefined) return
      await writableStore(ctx).modifyRecord(mapping.key, (current) => {
        options?.signal?.throwIfAborted()
        return Promise.resolve(current === undefined ? undefined : recordForLogout(current, mapping.account))
      })
      options?.signal?.throwIfAborted()
    },
  }
}

/**
 * A pi-ai `AuthContext` over the harness credential plane and the host
 * filesystem.
 *
 * `env()` answers from the credential seam first, so a value a deployment
 * stored through the harness is found by a provider's own ambient discovery —
 * without this, that discovery reads only the process environment and a stored
 * `AWS_ACCESS_KEY_ID` is invisible to it. `fileExists()` answers about the host
 * process's own filesystem rather than the workspace `ctx.fs` seam, because the
 * paths it is asked about (`~/.aws/credentials`, application-default
 * credentials) are facts about where this process runs, not about the project
 * under edit.
 * @param ctx - the plugin context carrying the optional `ctx.credentials`.
 * @returns the auth context to hand `createModels()`.
 */
export function authContextFrom(ctx: Context): AuthContext {
  return {
    async env(name) {
      // pi-ai asks about arbitrary provider-declared names; one that is not a
      // POSIX identifier can never have been stored as a reference, and asking
      // the seam would throw instead of answering "not set".
      if (isCredentialRefName(name)) {
        const credentials = ctx.get('credentials')
        const hit = await credentials?.resolve(credentialRef(name))
        if (hit !== undefined) return hit.value
      }
      return launchEnvironmentOf(ctx).get(name)?.value
    },
    async fileExists(path) {
      const expanded = path.startsWith('~/') || path === '~'
        ? resolvePath(homedir(), path.slice(1).replace(/^\//, ''))
        : path
      try {
        await access(expanded)
        return true
      } catch {
        // Absent, unreadable, or a broken symlink — every one of which means
        // this ambient credential source cannot be used, which is the only
        // distinction the caller makes.
        return false
      }
    },
  }
}
