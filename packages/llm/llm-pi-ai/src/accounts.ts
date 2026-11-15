/**
 * Host account management for installed pi-ai providers.
 *
 * The service lists the credential accounts of catalog providers, runs their
 * login flows through `ctx.authorization`, and removes a selected account's
 * local record. Everything it returns is redacted; tokens and grant payloads
 * never leave the Host. Account identity is derived from the route id
 * (see `account-identity`), so the same durable pin that a resumed Session
 * carries also names the account this service reports.
 *
 * @module dsh-llm-pi-ai/accounts
 */

import { randomBytes, randomUUID } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import type { AuthorizationInteraction, AuthorizationNotice, AuthorizationPrompt } from '@deepseek-ai/dsh-authorization'
import { AuthorizationError } from '@deepseek-ai/dsh-authorization'
import type { CredentialKey, CredentialRecord } from '@deepseek-ai/dsh-credentials'
import { credentialKeyId, credentialKeyScope } from '@deepseek-ai/dsh-credentials'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import {
  catalogProviderOfAccount, generatedAccountRef, hasVerifiableAccountIdentity, isAccountRef,
} from './account-identity.ts'
import { accountRef, attemptId, promptId } from './account-ids.ts'
import type { AccountRef, AttemptId, PromptId } from './account-ids.ts'
import type {
  ModelAccountAttemptPhase, ModelAccountAttemptView, ModelAccountNotice, ModelAccountPrompt, ModelAccountStartLoginRequest,
  ModelAccountStatus, ModelAccountView,
} from './accounts-types.ts'
import type { PiAiAuthInjection } from './adapter.ts'
import {
  credentialIdentity, grantStateOf, isMaskedIdentityLabel, maskedIdentityLabel, recordForLogout, recordKeyFor,
} from './auth.ts'
import { RECORD_SCOPE } from './auth.ts'
import { catalogProvider, catalogProviderIds } from './catalog.ts'
import type { ResolvedPiAiProviderProfile } from './config.ts'
import { accountLoginMethods, registerAccountFlow, registerDefaultAccountFlows } from './login.ts'

/** Stable failure codes of the account surface. */
export type ModelAccountErrorCode =
  | 'UNKNOWN_ACCOUNT'
  | 'UNKNOWN_ATTEMPT'
  | 'IN_USE'
  | 'STALE_PROMPT'
  | 'NO_LOGIN'
  | 'REJECTED'

/** A refusal the account surface reports by code; the Remote carrier maps it to a wire code. */
export class ModelAccountError extends HarnessError {
  constructor(message: string, code: ModelAccountErrorCode) {
    super(message, code)
    this.name = 'ModelAccountError'
  }
}

/** The host facts the account service is built with. */
export interface ModelAccountsOptions {
  /** Injectable credential store and ambient context used by login flows. */
  readonly auth: PiAiAuthInjection
  /** Current resolved profiles; accounts report the routes bound to them. */
  readonly profiles: () => ReadonlyMap<string, ResolvedPiAiProviderProfile>
}

/** One running (or last finished) login attempt. */
interface AttemptState {
  readonly id: AttemptId
  readonly accountRef: AccountRef
  readonly catalogProvider: string
  readonly controller: AbortController
  phase: ModelAccountAttemptPhase
  readonly notices: ModelAccountNotice[]
  prompt?: ModelAccountPrompt | undefined
  error?: { readonly code: string; readonly message: string } | undefined
  answered?: { readonly id: PromptId; readonly resolve: (answer: string) => void; readonly reject: (error: Error) => void } | undefined
  version: number
  readonly waiters: Set<() => void>
}

/** Fixed terminal failure text per service code; the upstream message may quote credential material. */
const SAFE_ATTEMPT_FAILURES: Readonly<Record<string, string>> = {
  ACCOUNT_CHANGED: 'the account changed while signing in; start the sign-in again',
  ACCOUNT_IDENTITY_MISMATCH: 'the sign-in completed for a different account than the one being re-authenticated; nothing was changed',
  ACCOUNT_GRANT_VERSION_UNSUPPORTED: 'this build does not understand the stored account credential format',
  ACCOUNT_LOGGED_OUT: 'the account was signed out while signing in; start the sign-in again',
  ACCOUNT_IDENTITY_UNAVAILABLE: 'this sign-in did not identify the vendor account, so it cannot be used for an additional account',
  ACCOUNT_ENVELOPE_CORRUPT: 'the stored account credential record is corrupt; restore it from a backup before signing in',
  ACCOUNT_RECORD_CORRUPT: 'the stored account credential record is corrupt; restore it from a backup before signing in',
  NO_CREDENTIAL_STORE: 'this deployment cannot store credentials, so signing in is unavailable',
  NOT_COMMITTED: 'the sign-in did not complete; start it again',
  ALREADY_IN_FLIGHT: 'a sign-in for this account is already running',
  NO_FLOW: 'this account has no sign-in flow',
  UNKNOWN_METHOD: 'this provider does not offer that sign-in method',
  REJECTED: 'the sign-in was refused',
}

/** Bound on accumulated notices one attempt keeps. */
const MAX_NOTICES = 32

/** Bound on terminal attempts retained for late watchers. */
const MAX_TERMINAL_ATTEMPTS = 16

/** Maximum generated account references tried before giving up on a rare collision. */
const MAX_ACCOUNT_ATTEMPTS = 32

/** Terminal phases: the attempt will not change again. */
function isTerminal(phase: ModelAccountAttemptPhase): boolean {
  return phase === 'succeeded' || phase === 'failed' || phase === 'cancelled'
}

/** A detached copy of one attempt view. */
function attemptView(attempt: AttemptState): ModelAccountAttemptView {
  return {
    attemptId: attempt.id,
    accountRef: attempt.accountRef,
    catalogProvider: attempt.catalogProvider,
    phase: attempt.phase,
    notices: attempt.notices.map(notice => ({ ...notice })),
    ...attempt.prompt === undefined ? {} : { prompt: { ...attempt.prompt } },
    ...attempt.error === undefined ? {} : { error: { ...attempt.error } },
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host account management for installed pi-ai providers. */
    modelAccounts: ModelAccounts
  }
}

/**
 * Account registry, login attempt coordinator, and local logout owner for the
 * catalog providers this adapter serves.
 */
export class ModelAccounts extends Service {
  /** The flows write records and run through the authorization seam. */
  static inject = ['credentials', 'authorization']

  private readonly options: ModelAccountsOptions
  private readonly flows = new Map<string, { readonly catalogProvider: string; readonly dispose: () => void }>()
  private readonly attempts = new Map<string, AttemptState>()
  private readonly logoutInFlight = new Set<string>()
  private readonly waiters = new Set<() => void>()
  private version = 0
  private disposed = false

  /**
   * Register the default-account flows and restore the flows of stored accounts.
   * @param ctx - context with `credentials` and `authorization`.
   * @param options - injectables and the current profiles.
   */
  constructor(ctx: Context, options: ModelAccountsOptions) {
    super(ctx, 'modelAccounts')
    this.options = options
    for (const [accountRef, dispose] of registerDefaultAccountFlows(ctx, options.auth)) {
      this.flows.set(accountRef, { catalogProvider: accountRef, dispose })
    }
    this.ctx.on('credentials/record-updated', (key: CredentialKey) => {
      if (credentialKeyScope(key) === RECORD_SCOPE) this.publish()
    })
    this.ctx.on('authorization/settled', (key: CredentialKey) => {
      if (credentialKeyScope(key) === RECORD_SCOPE) this.publish()
    })
    ctx.effect(() => () => { this.dispose() }, 'llm-pi-ai: model account service')
    void this.restoreStoredAccounts()
  }

  /**
   * Read every account the surface may show, redacted.
   * @returns one view per installed provider's default account, opened account, or running attempt.
   */
  async list(): Promise<ModelAccountView[]> {
    const held = await this.storedAccounts()
    const refs = new Set<string>(this.defaultAccountRefs())
    for (const ref of held.keys()) refs.add(ref)
    for (const attempt of this.attempts.values()) refs.add(attempt.accountRef)
    for (const ref of this.flows.keys()) refs.add(ref)
    const ordered = [...refs].sort((left, right) => this.compareAccounts(left, right))
    const routes = this.routeBindings()
    const views: ModelAccountView[] = []
    for (const ref of ordered) {
      const catalogProvider = catalogProviderOfAccount(ref, catalogProviderIds())
      if (catalogProvider === undefined) continue
      const state = grantStateOf(held.get(ref))
      // A stored expiry belongs to the credential and is only reported while
      // the account can actually serve; a signed-out tombstone keeps its
      // masked label but no expiry.
      const expiresAt = state?.credential === undefined ? undefined : credentialIdentity(state.credential)?.expires
      const canRefresh = state?.credential !== undefined && state.credential.type === 'oauth'
        && typeof state.credential.refresh === 'string' && state.credential.refresh.length > 0
      const attempt = this.inFlightAttempt(accountRef(ref))
      views.push({
        accountRef: accountRef(ref),
        catalogProvider,
        displayLabel: this.displayLabel(ref, catalogProvider, state),
        status: this.statusOf(state, expiresAt),
        ...expiresAt === undefined ? {} : { expiresAt },
        ...canRefresh ? { canRefresh: true } : {},
        routeId: ref,
        boundRoutes: routes.get(ref) ?? [],
        ...attempt === undefined ? {} : { attemptId: attempt.id },
      })
    }
    return views
  }

  /**
   * Begin signing into an account, or join the attempt already running for it.
   * @param request - the provider, an optional existing account, and an optional method.
   * @returns the attempt's current view; later phases arrive through {@link watchAttempt}.
   * @throws {ModelAccountError} codes `REJECTED` (unknown provider/method) or `UNKNOWN_ACCOUNT`.
   */
  async startLogin(request: ModelAccountStartLoginRequest): Promise<ModelAccountAttemptView> {
    const catalogProviders = catalogProviderIds()
    if (!catalogProviders.includes(request.catalogProvider)) {
      throw new ModelAccountError(
        `llm-pi-ai: "${request.catalogProvider}" is not an installed provider, so it has no account login`, 'REJECTED')
    }
    const methods = accountLoginMethods(request.catalogProvider)
    const [first] = methods
    if (first === undefined) {
      throw new ModelAccountError(
        `llm-pi-ai: provider "${request.catalogProvider}" ships no login`, 'NO_LOGIN')
    }
    const method = request.method ?? first.id
    if (!methods.some(entry => entry.id === method)) {
      throw new ModelAccountError(
        `llm-pi-ai: provider "${request.catalogProvider}" offers no login method "${method}"`, 'REJECTED')
    }
    // An omitted reference creates an account: the generated form is produced
    // here, so it is known by construction. A reference the caller supplied
    // must already be this service's (default account, stored account, or
    // registered flow).
    const created = request.accountRef === undefined
    const account = created ? await this.newAccountRef(request.catalogProvider) : request.accountRef
    if (!isAccountRef(account)
      || catalogProviderOfAccount(account, catalogProviders) !== request.catalogProvider
      || (!created && !await this.knownAccount(account))) {
      throw new ModelAccountError(
        `llm-pi-ai: no account "${account}" of provider "${request.catalogProvider}"`, 'UNKNOWN_ACCOUNT')
    }
    if (account !== request.catalogProvider && !hasVerifiableAccountIdentity(request.catalogProvider)) {
      throw new ModelAccountError(
        `llm-pi-ai: provider "${request.catalogProvider}" does not expose a verifiable account identity, so`
        + ` account "${account}" cannot be managed`, 'REJECTED')
    }
    const running = this.inFlightAttempt(account)
    if (running !== undefined) return attemptView(running)
    if (this.logoutInFlight.has(account)) {
      throw new ModelAccountError(
        `llm-pi-ai: account "${account}" is being signed out; sign in again once that finishes`, 'IN_USE')
    }
    this.ensureFlow(account, request.catalogProvider)
    const attempt = this.beginAttempt(account, request.catalogProvider, method)
    return attemptView(attempt)
  }

  /**
   * Answer the prompt currently blocking a login attempt.
   * @param id - attempt identity from {@link startLogin} or {@link list}.
   * @param prompt - the prompt identity the answer applies to.
   * @param answer - the typed text or chosen option id.
   * @throws {ModelAccountError} codes `UNKNOWN_ATTEMPT` or `STALE_PROMPT`.
   */
  // oxlint-disable-next-line typescript/require-await -- Promise contract: refusals reject, never throw synchronously.
  async answerPrompt(id: AttemptId, prompt: PromptId, answer: string): Promise<void> {
    const attempt = this.attempt(id)
    if (isTerminal(attempt.phase) || attempt.answered?.id !== prompt) {
      throw new ModelAccountError(
        `llm-pi-ai: login attempt "${id}" has no pending prompt "${prompt}"`, 'STALE_PROMPT')
    }
    const answered = attempt.answered
    attempt.answered = undefined
    attempt.prompt = undefined
    this.transition(attempt, 'finishing')
    answered.resolve(answer)
  }

  /**
   * Withdraw a login attempt. A finished attempt is a no-op.
   * @param id - attempt identity.
   * @throws {ModelAccountError} code `UNKNOWN_ATTEMPT`.
   */
  // oxlint-disable-next-line typescript/require-await -- Promise contract: refusals reject, never throw synchronously.
  async cancelLogin(id: AttemptId): Promise<void> {
    const attempt = this.attempt(id)
    if (isTerminal(attempt.phase)) return
    this.ctx.authorization.cancel(recordKeyFor(attempt.accountRef))
    attempt.controller.abort()
  }

  /**
   * Remove one selected account's stored credential, keeping the identity
   * tombstone that binds the reference to its vendor account; the provider-side
   * grant is untouched (there is no remote revocation), and bound routes keep
   * their binding and then fail closed until the account signs in again.
   * @param account - account to sign out locally.
   * @throws {ModelAccountError} codes `UNKNOWN_ACCOUNT` or `IN_USE` (a login for
   *   the account is running, or another logout of it is already in progress).
   */
  async logout(account: AccountRef): Promise<void> {
    const accountRef = account
    if (!isAccountRef(accountRef)
      || catalogProviderOfAccount(accountRef, catalogProviderIds()) === undefined
      || !await this.knownAccount(accountRef)) {
      throw new ModelAccountError(`llm-pi-ai: no account "${accountRef}"`, 'UNKNOWN_ACCOUNT')
    }
    if (this.inFlightAttempt(accountRef) !== undefined || this.logoutInFlight.has(accountRef)) {
      throw new ModelAccountError(
        `llm-pi-ai: account "${accountRef}" has a sign-in or sign-out in progress; finish or cancel it first`, 'IN_USE')
    }
    this.logoutInFlight.add(accountRef)
    try {
      // The tombstone keeps the account's identity binding and advances its
      // generation inside the store's exclusive write, so a login staged
      // before this logout refuses at commit time and a later sign-in is still
      // held to the same vendor account.
      await this.ctx.credentials.modifyRecord(recordKeyFor(accountRef), current =>
        Promise.resolve(recordForLogout(current, accountRef)))
    } finally {
      this.logoutInFlight.delete(accountRef)
    }
    this.publish()
  }

  /**
   * Follow one attempt until it settles.
   * @param id - attempt identity.
   * @param signal - stream lifetime; ending it never cancels the login.
   * @returns every phase change, ending with the terminal view.
   * @throws {ModelAccountError} code `UNKNOWN_ATTEMPT`.
   */
  async *watchAttempt(id: AttemptId, signal: AbortSignal): AsyncIterable<ModelAccountAttemptView> {
    const attempt = this.attempt(id)
    let seen = -1
    while (true) {
      if (attempt.version !== seen) {
        seen = attempt.version
        const view = attemptView(attempt)
        yield view
        if (isTerminal(view.phase)) return
      }
      if (signal.aborted || this.disposed) return
      await this.waitForAttempt(attempt, seen, signal)
    }
  }

  /**
   * Follow the account list; the first yield is the complete current state.
   * @param signal - stream lifetime.
   * @returns complete account views whenever anything they report changes.
   */
  async *watch(signal: AbortSignal): AsyncIterable<ModelAccountView[]> {
    let seen = -1
    while (!signal.aborted && !this.disposed) {
      if (this.version !== seen) {
        seen = this.version
        yield await this.list()
        continue
      }
      await this.waitForList(seen, signal)
    }
  }

  /**
   * Wake watchers whose reported facts changed: route bindings, roles or the
   * account set. Called by the plugin after it re-resolves configuration.
   */
  invalidate(): void {
    this.publish()
  }

  /** Register the flow of one account when it is not registered yet. */
  private ensureFlow(accountRef: string, provider: string): void {
    if (this.flows.has(accountRef)) return
    this.flows.set(accountRef, {
      catalogProvider: provider,
      dispose: registerAccountFlow(this.ctx, {
        accountRef,
        catalogProvider: provider,
        auth: this.options.auth,
        // An additional account is bound to the vendor identity its login
        // exposes; a provider's default account keeps the generic behavior.
        ...accountRef === provider ? {} : { requireIdentity: true },
      }),
    })
  }

  /** Start one attempt and let it run; the attempt outlives its caller. */
  private beginAttempt(account: AccountRef, catalogProvider: string, method: string): AttemptState {
    const attempt: AttemptState = {
      id: attemptId(randomUUID()),
      accountRef: account,
      catalogProvider,
      controller: new AbortController(),
      phase: 'starting',
      notices: [],
      version: 0,
      waiters: new Set(),
    }
    this.attempts.set(attempt.id, attempt)
    this.pruneAttempts()
    void this.runAttempt(attempt, method)
    this.publish()
    return attempt
  }

  /** Drive one authorization attempt to its terminal phase. */
  private async runAttempt(attempt: AttemptState, method: string): Promise<void> {
    try {
      const outcome = await this.ctx.authorization.begin({
        key: recordKeyFor(attempt.accountRef),
        method,
        signal: attempt.controller.signal,
        interaction: this.interaction(attempt),
      })
      this.transition(attempt, outcome.status === 'authorized' ? 'succeeded' : 'cancelled')
    } catch (error) {
      if (attempt.controller.signal.aborted) {
        this.transition(attempt, 'cancelled')
      } else {
        this.fail(attempt, error)
      }
    } finally {
      this.clearPrompt(attempt)
      this.transition(attempt, attempt.phase, true)
    }
  }

  /** How one attempt talks to the surface that started it. */
  private interaction(attempt: AttemptState): AuthorizationInteraction {
    return {
      notify: (notice: AuthorizationNotice) => {
        if (isTerminal(attempt.phase)) return
        attempt.notices.push({
          message: notice.message,
          ...notice.url === undefined ? {} : { url: notice.url },
          ...notice.code === undefined ? {} : { code: notice.code },
        })
        if (attempt.notices.length > MAX_NOTICES) attempt.notices.splice(0, attempt.notices.length - MAX_NOTICES)
        this.transition(attempt, 'waiting')
      },
      prompt: (prompt: AuthorizationPrompt) => this.ask(attempt, prompt),
    }
  }

  /** Put one question to the surface and wait for its answer. */
  private ask(attempt: AttemptState, prompt: AuthorizationPrompt): Promise<string> {
    if (isTerminal(attempt.phase)) {
      return Promise.reject(new AuthorizationError('the login attempt already finished', 'CANCELLED'))
    }
    const id = promptId(randomUUID())
    attempt.prompt = {
      id,
      kind: prompt.kind,
      message: prompt.message,
      ...prompt.kind === 'select' ? {} : prompt.placeholder === undefined ? {} : { placeholder: prompt.placeholder },
      ...prompt.kind === 'select' ? { options: prompt.options.map(option => ({ ...option })) } : {},
    }
    this.transition(attempt, 'waiting')
    return new Promise<string>((resolve, reject) => {
      const settle = (): void => {
        attempt.answered = undefined
        attempt.prompt = undefined
      }
      attempt.answered = { id, resolve: (answer) => { settle(); resolve(answer) }, reject: (error) => { settle(); reject(error) } }
      const withdraw = (): void => {
        if (attempt.answered?.id !== id) return
        settle()
        // A withdrawn prompt is not a human decline: the flow withdrew the
        // losing question of a race, so the rejection must not read as a "no".
        reject(new AuthorizationError('the login prompt was withdrawn', 'CANCELLED'))
      }
      prompt.signal?.addEventListener('abort', withdraw, { once: true })
      attempt.controller.signal.addEventListener('abort', withdraw, { once: true })
    })
  }

  /** Record a terminal failure with its code and redacted message. */
  private fail(attempt: AttemptState, error: unknown): void {
    // Only this service's own failure codes may cross: an upstream error can
    // carry a sensitive or hostile `code`, and echoing it would bypass the
    // fixed-message redaction below and put arbitrary text in the transcript.
    const reported = error instanceof HarnessError ? error.code : undefined
    const code = reported !== undefined && Object.hasOwn(SAFE_ATTEMPT_FAILURES, reported) ? reported : 'REJECTED'
    // A provider, credential parser, or storage error can quote the payload it
    // failed on, so only fixed Host-authored text reaches the attempt view. The
    // accepted failure class is logged locally for diagnosis.
    attempt.error = { code, message: SAFE_ATTEMPT_FAILURES[code] ?? 'the sign-in was refused' }
    this.ctx.logger.warn('llm-pi-ai: account sign-in failed with code %s', code)
    this.transition(attempt, 'failed')
  }

  /** Advance one attempt and wake its watchers; a same-phase nudge just republishes. */
  private transition(attempt: AttemptState, phase: ModelAccountAttemptPhase, force = false): void {
    if (attempt.phase === phase && !force) return
    attempt.phase = phase
    attempt.version++
    for (const waiter of [...attempt.waiters]) waiter()
    this.publish()
  }

  /** Drop a pending question when the attempt settles. */
  private clearPrompt(attempt: AttemptState): void {
    if (attempt.answered !== undefined) {
      const answered = attempt.answered
      attempt.answered = undefined
      answered.reject(new AuthorizationError('the login attempt finished', 'CANCELLED'))
    }
    attempt.prompt = undefined
  }

  /** Publish a list change to every account-list watcher. */
  private publish(): void {
    if (this.disposed) return
    this.version++
    for (const waiter of [...this.waiters]) waiter()
  }

  /** Wait until the list version moves past `seen`. */
  private waitForList(seen: number, signal: AbortSignal): Promise<void> {
    if (this.version !== seen || this.disposed) return Promise.resolve()
    return new Promise((resolve) => {
      const wake = (): void => {
        this.waiters.delete(wake)
        signal.removeEventListener('abort', wake)
        resolve()
      }
      this.waiters.add(wake)
      signal.addEventListener('abort', wake, { once: true })
    })
  }

  /** Wait until one attempt's version moves past `seen`. */
  private waitForAttempt(attempt: AttemptState, seen: number, signal: AbortSignal): Promise<void> {
    if (attempt.version !== seen || isTerminal(attempt.phase) || this.disposed) return Promise.resolve()
    return new Promise((resolve) => {
      const wake = (): void => {
        attempt.waiters.delete(wake)
        signal.removeEventListener('abort', wake)
        resolve()
      }
      attempt.waiters.add(wake)
      signal.addEventListener('abort', wake, { once: true })
    })
  }

  /** The in-flight attempt for one account, when there is one. */
  private inFlightAttempt(account: AccountRef): AttemptState | undefined {
    for (const attempt of this.attempts.values()) {
      if (attempt.accountRef === account && !isTerminal(attempt.phase)) return attempt
    }
    return undefined
  }

  /** Resolve one attempt or report that it does not exist. */
  private attempt(id: AttemptId): AttemptState {
    const attempt = this.attempts.get(id)
    if (attempt === undefined) {
      throw new ModelAccountError(`llm-pi-ai: no login attempt "${id}"`, 'UNKNOWN_ATTEMPT')
    }
    return attempt
  }

  /** Keep the retained terminal attempts bounded, dropping the oldest first. */
  private pruneAttempts(): void {
    const terminal = [...this.attempts.values()].filter(attempt => isTerminal(attempt.phase))
    for (const attempt of terminal.slice(0, Math.max(0, terminal.length - MAX_TERMINAL_ATTEMPTS))) {
      this.attempts.delete(attempt.id)
    }
  }

  /**
   * Choose the account an unspecified sign-in uses: the default account while
   * no record has ever been stored for it, otherwise a fresh generated
   * additional account. A signed-out tombstone still counts as stored — the
   * reference is bound to its vendor account, so it is re-authenticated
   * explicitly rather than treated as a fresh account.
   */
  private async newAccountRef(catalogProvider: string): Promise<AccountRef> {
    if (await this.ctx.credentials.readRecord(recordKeyFor(catalogProvider)) === undefined) {
      return accountRef(catalogProvider)
    }
    if (!hasVerifiableAccountIdentity(catalogProvider)) {
      throw new ModelAccountError(
        `llm-pi-ai: provider "${catalogProvider}" does not expose a verifiable account identity, so it supports only`
        + ' its default account sign-in', 'REJECTED')
    }
    for (let index = 0; index < MAX_ACCOUNT_ATTEMPTS; index++) {
      const candidate = accountRef(generatedAccountRef(catalogProvider, randomBytes(4).toString('hex')))
      if (await this.ctx.credentials.readRecord(recordKeyFor(candidate)) !== undefined) continue
      // An existing route id — custom or account-bound — is an occupied
      // address: a generated account must not take it over or masquerade in it.
      if (this.options.profiles().has(candidate)) continue
      if (this.flows.has(candidate) || this.inFlightAttempt(candidate) !== undefined) continue
      return candidate
    }
    throw new ModelAccountError(
      `llm-pi-ai: could not allocate a fresh account reference for "${catalogProvider}"`, 'REJECTED')
  }

  /** Whether an account reference is one this service may operate on. */
  private async knownAccount(account: AccountRef): Promise<boolean> {
    if (this.flows.has(account)) return true
    const catalogProvider = catalogProviderOfAccount(account, catalogProviderIds())
    if (catalogProvider === undefined) return false
    // The default account of every installed provider is known even while it is
    // signed out: that is the account its legacy route id addresses.
    if (account === catalogProvider) return true
    return await this.ctx.credentials.readRecord(recordKeyFor(account)) !== undefined
  }

  /** Every stored account record under this adapter's scope, read once. */
  private async storedAccounts(): Promise<Map<string, CredentialRecord | undefined>> {
    const held = new Map<string, CredentialRecord | undefined>()
    for (const entry of await this.ctx.credentials.listRecords()) {
      if (credentialKeyScope(entry.key) !== RECORD_SCOPE) continue
      const accountRef = credentialKeyId(entry.key)
      if (!isAccountRef(accountRef) || catalogProviderOfAccount(accountRef, catalogProviderIds()) === undefined) continue
      held.set(accountRef, await this.ctx.credentials.readRecord(entry.key))
    }
    return held
  }

  /** Default account references for installed providers that ship a login. */
  private defaultAccountRefs(): readonly string[] {
    return catalogProviderIds().filter(provider => accountLoginMethods(provider).length > 0)
  }

  /** Route ids currently bound to each account, from the resolved profiles. */
  private routeBindings(): Map<string, string[]> {
    const bound = new Map<string, string[]>()
    for (const [routeId, profile] of this.options.profiles()) {
      const accountRef = profile.account
      if (accountRef === undefined) continue
      const current = bound.get(accountRef)
      if (current === undefined) bound.set(accountRef, [routeId])
      else current.push(routeId)
    }
    for (const routes of bound.values()) routes.sort((left, right) => left.localeCompare(right))
    return bound
  }

  /** The redacted status of one stored account. */
  private statusOf(state: ReturnType<typeof grantStateOf>, expires: number | undefined): ModelAccountStatus {
    if (state?.credential === undefined) return 'missing'
    if (expires !== undefined && expires <= Date.now()) return 'expired'
    return 'authorized'
  }

  /** The masked display label of one account; the stored binding's label survives logout. */
  private displayLabel(
    accountRef: string,
    providerId: string,
    state: ReturnType<typeof grantStateOf>,
  ): string {
    const providerName = catalogProvider(providerId)?.name ?? providerId
    const fallback = accountRef === providerId ? providerName : `${providerName} ···${accountRef.slice(-4)}`
    // The binding label written by the first login is masked and kept through
    // logout; a legacy record has none, so its credential identity answers. A
    // tampered or foreign label is ignored rather than relayed: the stored
    // record is not trusted to carry a full address into this Remote view.
    const stored = state?.binding?.label
    if (stored !== undefined && isMaskedIdentityLabel(stored)) return stored
    return maskedIdentityLabel(credentialIdentity(state?.credential), fallback)
  }

  /** Account ordering: default accounts in catalog order, then extras by reference. */
  private compareAccounts(left: string, right: string): number {
    const defaults = this.defaultAccountRefs()
    const leftIndex = defaults.indexOf(left)
    const rightIndex = defaults.indexOf(right)
    if (leftIndex !== -1 || rightIndex !== -1) {
      if (leftIndex === -1) return 1
      if (rightIndex === -1) return -1
      return leftIndex - rightIndex
    }
    return left.localeCompare(right)
  }

  /** Restore the login flow of every stored additional account. */
  private async restoreStoredAccounts(): Promise<void> {
    try {
      for (const accountRef of (await this.storedAccounts()).keys()) {
        const catalogProvider = catalogProviderOfAccount(accountRef, catalogProviderIds())
        if (catalogProvider === undefined || this.flows.has(accountRef)) continue
        if (accountLoginMethods(catalogProvider).length === 0) continue
        // Additional accounts exist only for providers with a verifiable
        // account identity; other stored records keep today's behavior.
        if (accountRef !== catalogProvider && !hasVerifiableAccountIdentity(catalogProvider)) continue
        this.ensureFlow(accountRef, catalogProvider)
      }
      this.publish()
    } catch (error) {
      this.ctx.logger.warn('llm-pi-ai: could not restore stored account sign-in flows')
      this.ctx.logger.warn(error)
    }
  }

  /** Abort every attempt and release watchers on disposal. */
  private dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const attempt of this.attempts.values()) {
      attempt.controller.abort()
      for (const waiter of [...attempt.waiters]) waiter()
    }
    for (const waiter of [...this.waiters]) waiter()
    for (const flow of this.flows.values()) flow.dispose()
    this.flows.clear()
    this.attempts.clear()
  }
}

export default ModelAccounts
