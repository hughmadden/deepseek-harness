/**
 * Model-account state for the Models page: the redacted account list joined by
 * route id, the one native sign-in attempt the page is showing, and the
 * actions that drive both. The Host stays the single fact source — the list is
 * replaced from its change stream and an attempt from its progress stream —
 * while this controller owns only the surface's in-flight flags and the
 * attempt's dismissal.
 */

import type { ModelAccountAttemptView, ModelAccountView } from '@deepseek-ai/dsh-api-remotes/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {
  ModelAccountFailure, ModelAccountLoginRequest, ModelAccountOperations, ModelAccountRef,
} from './model-account-operations.ts'
import type { ModelsKey } from './locales.ts'
import type { ProviderDirectoryEntry } from './store.ts'

/**
 * Whether one attempt has reached a terminal phase.
 * @param attempt - the attempt view.
 * @returns whether the attempt no longer expects an answer or a cancel.
 */
export function isSettledAttempt(attempt: ModelAccountAttemptView): boolean {
  return attempt.phase === 'succeeded' || attempt.phase === 'failed' || attempt.phase === 'cancelled'
}

/**
 * The same attempt view without its prompt, which an answered or cancelled
 * fallback publishes while the Host's next frame is in flight.
 * @param attempt - the attempt to copy.
 * @returns the attempt without a prompt member.
 */
function withoutPrompt(attempt: ModelAccountAttemptView): ModelAccountAttemptView {
  const { prompt: _prompt, ...rest } = attempt
  return rest
}

/**
 * Whether one provider directory entry accepts a native model account.
 * @param entry - one provider directory entry.
 * @returns whether the directory reports account capability.
 */
export function isModelAccountProvider(entry: ProviderDirectoryEntry): boolean {
  return entry.accountCapable === true
}

/**
 * The canonical pi-ai provider one directory entry belongs to. A canonical row
 * answers its own id; an account-bound alias row answers the provider its Host
 * metadata names.
 * @param entry - one provider directory entry.
 * @returns the canonical provider id, or undefined for an ordinary route.
 */
export function canonicalAccountProvider(entry: ProviderDirectoryEntry): string | undefined {
  if (entry.catalogProvider !== undefined) return entry.catalogProvider
  return entry.accountCapable === true ? entry.provider : undefined
}

/** One catalog provider the page can add an account for. */
export interface ModelAccountProviderChoice {
  /** Canonical pi-ai provider id, for example `openai-codex`. */
  readonly catalogProvider: string
  /** The directory's display name, or the provider id when it has no row. */
  readonly displayName: string
}

/**
 * The catalog providers that offer a native account, from the directory's
 * explicit capability facts. Account views are not a capability source: the
 * Host lists a signed-out default account for every provider that ships a
 * login, and only the directories marked `accountCapable` may add another.
 * @param rows - joined provider rows from the page snapshot.
 * @param accounts - current redacted account views, used only to recognize an alias row.
 * @returns one choice per canonical account-capable provider.
 */
export function accountProviderChoices(
  rows: readonly { readonly entry: ProviderDirectoryEntry }[],
  accounts: readonly ModelAccountView[],
): ModelAccountProviderChoice[] {
  const choices = new Map<string, ModelAccountProviderChoice>()
  const canonicalIds = new Set(accounts.map(account => account.catalogProvider))
  const boundIds = new Set(accounts.flatMap(account => account.boundRoutes))
  for (const { entry } of rows) {
    if (!isModelAccountProvider(entry)) continue
    const canonical = canonicalAccountProvider(entry)
    if (canonical === undefined) continue
    // A route bound for one account whose id is not itself a canonical provider
    // is that account's alias, so it must not become an Add-account choice.
    if (boundIds.has(entry.provider) && !canonicalIds.has(entry.provider)) continue
    const displayName = entry.provider === canonical
      ? entry.displayName
      : choices.get(canonical)?.displayName ?? canonical
    choices.set(canonical, { catalogProvider: canonical, displayName })
  }
  return [...choices.values()]
}

/**
 * The account bound to one settings route, found by the route id that derived
 * the binding.
 * @param accounts - current redacted account views.
 * @param routeId - settings providers key the route uses.
 * @returns the account, or undefined for an ordinary route.
 */
export function accountOnRoute(
  accounts: readonly ModelAccountView[],
  routeId: string,
): ModelAccountView | undefined {
  return accounts.find(account => account.routeId === routeId || account.boundRoutes.includes(routeId))
}

/**
 * The account state one account row or route should announce, as the copy key
 * that names it.
 * @param account - the redacted account, or undefined for an ordinary route.
 * @returns the status copy key, or undefined when there is no account.
 */
const ACCOUNT_STATUS_KEYS: Record<ModelAccountView['status'], ModelsKey> = {
  authorized: 'accountStatusAuthorized',
  expired: 'accountStatusExpired',
  missing: 'accountStatusMissing',
}

/**
 * The copy key naming one account's status.
 * @param account - the redacted account, or undefined for an ordinary route.
 * @returns the status copy key, or undefined when there is no account.
 */
export function accountStatusKey(account: ModelAccountView | undefined): ModelsKey | undefined {
  return account === undefined ? undefined : ACCOUNT_STATUS_KEYS[account.status]
}

/**
 * The action that restores a signed-in state for one account.
 * @param account - the redacted account.
 * @returns the copy key of the action its state offers.
 */
export function accountSignInKey(account: ModelAccountView): ModelsKey {
  return account.status === 'missing' ? 'accountSignIn' : 'accountReauthenticate'
}

/**
 * The explanatory title one status carries, so an expired access token never
 * reads as "sign in required": the Host refreshes it when it can.
 * @param account - the redacted account.
 * @returns the help copy key, or undefined when the status needs no explanation.
 */
export function accountStatusHelpKey(account: ModelAccountView): ModelsKey | undefined {
  if (account.status === 'expired') {
    return account.canRefresh === true ? 'accountStatusExpiredRefresh' : 'accountStatusExpiredHelp'
  }
  if (account.status === 'missing') return 'accountStatusMissingHelp'
  return undefined
}

/**
 * The locale-owned copy for one refusal code, when the surface knows it. Host
 * Remote methods answer `model-account/<reason>` codes; an attempt's terminal
 * `error.code` is the account service's own enum, so both spellings map here.
 * @param code - the refusal code.
 * @returns the copy key, or undefined for codes this surface does not name.
 */
const ACCOUNT_FAILURE_KEYS: Record<string, ModelsKey> = {
  'model-account/unknown-account': 'accountErrorUnknown',
  'model-account/unknown-attempt': 'accountErrorUnknownAttempt',
  'model-account/in-use': 'accountErrorInUse',
  'model-account/account-changed': 'accountErrorAccountChanged',
  'model-account/signed-out': 'accountErrorSignedOut',
  'model-account/stale-prompt': 'accountErrorStalePrompt',
  'model-account/identity-mismatch': 'accountErrorIdentityMismatch',
  'model-account/unavailable': 'accountErrorUnavailable',
  'model-account/rejected': 'accountErrorRejected',
  'model-account/route-conflict': 'accountErrorRouteConflict',
  'model-account/route-rejected': 'accountErrorRouteRejected',
  'model-account/route-unavailable': 'accountErrorRouteUnavailable',
  'model-account/account-missing': 'accountErrorAccountMissing',
  UNKNOWN_ACCOUNT: 'accountErrorUnknown',
  UNKNOWN_ATTEMPT: 'accountErrorUnknownAttempt',
  IN_USE: 'accountErrorInUse',
  ACCOUNT_CHANGED: 'accountErrorAccountChanged',
  ACCOUNT_LOGGED_OUT: 'accountErrorSignedOut',
  STALE_PROMPT: 'accountErrorStalePrompt',
  ACCOUNT_IDENTITY_MISMATCH: 'accountErrorIdentityMismatch',
  UNAVAILABLE: 'accountErrorUnavailable',
  REJECTED: 'accountErrorRejected',
  NOT_COMMITTED: 'accountErrorRejected',
  NO_FLOW: 'accountErrorRejected',
  UNKNOWN_METHOD: 'accountErrorRejected',
  NO_CREDENTIAL_STORE: 'accountErrorUnavailable',
  ACCOUNT_IDENTITY_UNAVAILABLE: 'accountErrorIdentityMismatch',
}

/**
 * The locale-owned copy key for one refusal code.
 * @param code - the Host Remote or account-service refusal code.
 * @returns the copy key, or undefined for codes this surface does not name.
 */
export function accountFailureKey(code: string): ModelsKey | undefined {
  return ACCOUNT_FAILURE_KEYS[code]
}

/**
 * The text one failure surfaces: the locale-owned copy for a known code, else
 * the Host diagnostic, else a generic fallback.
 * @param failure - the stored failure.
 * @param t - the page's translate function.
 * @returns the message to render.
 */
export function accountFailureText(
  failure: ModelAccountFailure,
  t: (key: ModelsKey) => string,
): string {
  const key = accountFailureKey(failure.code)
  if (key !== undefined) return t(key)
  return failure.message.length > 0 ? failure.message : t('accountErrorRejected')
}

/** The page's account surface state. */
export interface ModelAccountsState {
  /** Whole-list read state. */
  status: 'idle' | 'loading' | 'ready' | 'error'
  /** Whole-list failure text; the list may still hold an earlier answer. */
  error: string | null
  /** Every redacted account the Host knows. */
  accounts: readonly ModelAccountView[]
  /** The attempt the sign-in dialog shows; undefined when the dialog is closed. */
  attempt: ModelAccountAttemptView | undefined
  /** A start-login call is in flight. */
  starting: boolean
  /** The succeeded attempt's model route is being written. */
  finishing: boolean
  /** An answer to the attempt's current prompt is in flight. */
  answering: boolean
  /** A cancel call is in flight. */
  cancelling: boolean
  /** The last action refusal, for the dialog or the account block. */
  failure: ModelAccountFailure | undefined
  /** The account whose logout is in flight. */
  logoutBusy: ModelAccountRef | undefined
  /** The last logout refusal with the account it belongs to. */
  logoutFailure: { readonly accountRef: ModelAccountRef; readonly failure: ModelAccountFailure } | undefined
}

/** What one successful sign-in hands the page to finish: the account it created or refreshed. */
export interface ModelAccountLoginHandlers {
  /**
   * Run once the Host reports the sign-in succeeded and the account list names
   * the account.
   * @param account - the account the attempt authorized.
   * @returns a failure to show and keep the dialog open with, or undefined once finished.
   */
  onSucceeded?: (account: ModelAccountView) => Promise<ModelAccountFailure | undefined>
}

/** The account actions one surface invokes; components receive these, never the controller. */
export interface ModelAccountsActions {
  /** Start loading and streaming when the page first shows. */
  ensure(): void
  /**
   * Start or join one sign-in and, on success, finish it through the handlers.
   * @param request - the catalog provider and optional existing account.
   * @param handlers - the page's post-success work (its model route write).
   */
  startLogin(request: ModelAccountLoginRequest, handlers?: ModelAccountLoginHandlers): Promise<void>
  /**
   * Answer the shown attempt's current prompt.
   * @param answer - the typed text, or the chosen option's id.
   */
  answerPrompt(answer: string): Promise<void>
  /** Cancel the shown attempt. */
  cancelLogin(): Promise<void>
  /** Close the dialog, discarding a settled attempt. */
  dismissAttempt(): void
  /** Retry the last start request after a refused or failed attempt. */
  retry(): Promise<void>
  /** Retry the succeeded attempt's unfinished route write. */
  retryFinish(): Promise<void>
  /**
   * Sign one account out of its local stored grant.
   * @param accountRef - the account to sign out.
   * @returns the Host refusal, or undefined once signed out.
   */
  logout(accountRef: ModelAccountRef): Promise<ModelAccountFailure | undefined>
  /** Reload the account list now, for a user gesture that asks for a current answer. */
  refresh(): Promise<void>
}

/** The account controller behind one Models surface. */
export class ModelAccountsController {
  /** The snapshot the account block and dialogs render from. */
  readonly store: SnapshotStore<ModelAccountsState> = createSnapshotStore<ModelAccountsState>({
    status: 'idle', error: null, accounts: [], attempt: undefined, starting: false, finishing: false,
    answering: false, cancelling: false, failure: undefined, logoutBusy: undefined, logoutFailure: undefined,
  })

  /** Latest-read wins against older list answers and earlier stream generations. */
  private generation = 0
  private accountsStream: { dispose(): Promise<void> } | undefined
  private attemptStream: { dispose(): Promise<void> } | undefined
  private lastRequest: ModelAccountLoginRequest | undefined
  private lastHandlers: ModelAccountLoginHandlers | undefined
  /** The attempt whose success this controller already began finishing. */
  private finishingAttempt: string | undefined
  /** Latest start request; a dismissed dialog's late answer must not reopen it. */
  private startGeneration = 0
  private disposed = false

  /**
   * @param operations - the Host account operations, bound once in the plugin body.
   */
  constructor(private readonly operations: ModelAccountOperations) {}

  /** Start the list read and change stream when the page first shows. */
  ensure(): void {
    const { status } = this.store.getSnapshot()
    if (status !== 'idle' && status !== 'error') return
    void this.load()
  }

  /** Read the current list, then keep it current from the change stream. */
  async load(): Promise<void> {
    if (this.isDisposed()) return
    const generation = ++this.generation
    this.store.update((state) => {
      state.status = 'loading'
      state.error = null
    })
    const read = await this.operations.list()
    if (this.isDisposed() || generation !== this.generation) return
    if (!read.ok) {
      this.store.update((state) => {
        state.status = 'error'
        state.error = read.error.message
      })
      return
    }
    this.applyAccounts(read.value, false)
    this.openAccountsStream()
  }

  /** Read the current list without clearing the surface to loading. */
  async refresh(): Promise<void> {
    if (this.isDisposed()) return
    const read = await this.operations.list()
    if (this.isDisposed() || !read.ok) return
    this.applyAccounts(read.value, true)
  }

  /** Open the list change stream once; frames replace the whole list. */
  private openAccountsStream(): void {
    if (this.accountsStream !== undefined) return
    const stream = this.operations.watchAccounts()
    this.accountsStream = stream
    void (async () => {
      try {
        for await (const accounts of stream.frames) {
          if (this.isDisposed() || this.accountsStream !== stream) return
          this.applyAccounts(accounts, true)
        }
      } catch {
        // A terminated change stream leaves the last list usable; the remote
        // supervisor owns carrier retries, and opening the page again retries.
        if (!this.isDisposed() && this.accountsStream === stream) this.accountsStream = undefined
      }
    })()
  }

  /** Publish one list answer; a stream frame is always newer than a pending read. */
  private applyAccounts(accounts: readonly ModelAccountView[], fromStream: boolean): void {
    if (fromStream) this.generation++
    this.store.update((state) => {
      state.status = 'ready'
      state.error = null
      state.accounts = accounts
    })
  }

  /**
   * Start or join one sign-in attempt and watch it to its terminal phase.
   * @param request - the catalog provider and, for re-authentication, the account.
   * @param handlers - the page's post-success work.
   */
  async startLogin(request: ModelAccountLoginRequest, handlers?: ModelAccountLoginHandlers): Promise<void> {
    if (this.isDisposed()) return
    const generation = ++this.startGeneration
    this.lastRequest = request
    this.lastHandlers = handlers
    this.finishingAttempt = undefined
    this.store.update((state) => {
      state.starting = true
      state.finishing = false
      state.cancelling = false
      state.answering = false
      state.failure = undefined
      state.attempt = undefined
    })
    await this.disposeAttemptStream()
    const started = await this.operations.startLogin(request)
    if (this.isDisposed()) return
    if (generation !== this.startGeneration) {
      // The dialog closed while the Host was starting: an attempt that did run
      // has no surface left to answer it, so withdraw it instead of leaving it
      // holding the account.
      if (started.ok) void this.operations.cancelLogin(started.value.attemptId)
      return
    }
    if (!started.ok) {
      this.store.update((state) => {
        state.starting = false
        state.failure = started.error
      })
      return
    }
    this.showAttempt(started.value)
  }

  /** Publish one attempt and attach its progress stream unless it is already settled. */
  private showAttempt(attempt: ModelAccountAttemptView): void {
    this.store.update((state) => {
      state.starting = false
      state.attempt = attempt
    })
    if (isSettledAttempt(attempt)) {
      this.handleSettledAttempt(attempt)
      return
    }
    void this.disposeAttemptStream()
    const stream = this.operations.watchAttempt(attempt.attemptId)
    this.attemptStream = stream
    void (async () => {
      try {
        for await (const frame of stream.frames) {
          if (this.isDisposed() || this.attemptStream !== stream) return
          this.store.update((state) => { state.attempt = frame })
          if (isSettledAttempt(frame)) {
            this.handleSettledAttempt(frame)
            return
          }
        }
      } catch {
        if (this.isDisposed() || this.attemptStream !== stream) return
        this.attemptStream = undefined
        this.store.update((state) => {
          state.failure = { code: 'model-account/stream-ended', message: '' }
        })
      }
    })()
  }

  /** Finish a succeeded attempt's route, or leave a failed/cancelled attempt for the dialog. */
  private handleSettledAttempt(attempt: ModelAccountAttemptView): void {
    if (attempt.phase !== 'succeeded') return
    if (this.finishingAttempt === attempt.attemptId) return
    this.finishingAttempt = attempt.attemptId
    void this.disposeAttemptStream()
    void this.finishSuccess(attempt)
  }

  /** Resolve the succeeded account, then run the page's route write. */
  private async finishSuccess(attempt: ModelAccountAttemptView): Promise<void> {
    this.store.update((state) => { state.finishing = true })
    await this.refresh()
    if (this.isDisposed()) return
    const account = this.store.getSnapshot().accounts.find(candidate => candidate.accountRef === attempt.accountRef)
    const onSucceeded = this.lastHandlers?.onSucceeded
    const failure = account === undefined
      ? { code: 'model-account/account-missing', message: '' }
      : onSucceeded === undefined ? undefined : await onSucceeded(account).catch((): ModelAccountFailure => (
        { code: 'model-account/rejected', message: '' }))
    if (this.isDisposed()) return
    if (failure !== undefined) {
      this.store.update((state) => {
        state.finishing = false
        state.failure = failure
      })
      return
    }
    this.store.update((state) => {
      state.finishing = false
      state.failure = undefined
      state.attempt = undefined
      state.answering = false
      state.cancelling = false
    })
  }

  /**
   * Answer the shown attempt's current prompt.
   * @param answer - the typed text, or the chosen option's id.
   */
  async answerPrompt(answer: string): Promise<void> {
    const attempt = this.store.getSnapshot().attempt
    const prompt = attempt?.prompt
    if (this.isDisposed() || attempt === undefined || prompt === undefined) return
    this.store.update((state) => {
      state.answering = true
      state.failure = undefined
    })
    const answered = await this.operations.answerPrompt(attempt.attemptId, prompt.id, answer)
    if (this.isDisposed()) return
    this.store.update((state) => {
      state.answering = false
      if (!answered.ok) state.failure = answered.error
      else if (state.attempt?.prompt?.id === prompt.id) state.attempt = withoutPrompt(state.attempt)
    })
  }

  /** Cancel the shown attempt and publish the cancelled view. */
  async cancelLogin(): Promise<void> {
    const attempt = this.store.getSnapshot().attempt
    if (this.isDisposed() || attempt === undefined) return
    if (isSettledAttempt(attempt)) {
      this.dismissAttempt()
      return
    }
    this.store.update((state) => {
      state.cancelling = true
      state.failure = undefined
    })
    const cancelled = await this.operations.cancelLogin(attempt.attemptId)
    if (this.isDisposed()) return
    if (!cancelled.ok) {
      this.store.update((state) => {
        state.cancelling = false
        state.failure = cancelled.error
      })
      return
    }
    this.store.update((state) => {
      state.cancelling = false
      if (state.attempt?.attemptId === attempt.attemptId) {
        state.attempt = { ...withoutPrompt(attempt), phase: 'cancelled' }
      }
    })
    await this.disposeAttemptStream()
  }

  /** Close the dialog and discard the shown attempt. */
  dismissAttempt(): void {
    this.startGeneration++
    void this.disposeAttemptStream()
    this.finishingAttempt = undefined
    this.store.update((state) => {
      state.attempt = undefined
      state.starting = false
      state.finishing = false
      state.answering = false
      state.cancelling = false
      state.failure = undefined
    })
  }

  /** Retry the last start request, after a refusal or a failed attempt. */
  async retry(): Promise<void> {
    const request = this.lastRequest
    if (request === undefined) return
    await this.startLogin(request, this.lastHandlers)
  }

  /** Retry the succeeded attempt's unfinished route write. */
  async retryFinish(): Promise<void> {
    const attempt = this.store.getSnapshot().attempt
    if (attempt === undefined || attempt.phase !== 'succeeded') return
    this.finishingAttempt = undefined
    this.store.update((state) => { state.failure = undefined })
    await this.finishSuccess(attempt)
  }

  /**
   * Sign one account out of its local stored grant.
   * @param accountRef - the account to sign out.
   * @returns the Host refusal, or undefined once signed out.
   */
  async logout(accountRef: ModelAccountRef): Promise<ModelAccountFailure | undefined> {
    if (this.isDisposed()) return undefined
    this.store.update((state) => {
      state.logoutBusy = accountRef
      state.logoutFailure = undefined
    })
    const signedOut = await this.operations.logout(accountRef)
    if (this.isDisposed()) return undefined
    if (!signedOut.ok) {
      this.store.update((state) => {
        state.logoutBusy = undefined
        state.logoutFailure = { accountRef, failure: signedOut.error }
      })
      return signedOut.error
    }
    this.store.update((state) => { state.logoutBusy = undefined })
    await this.refresh()
    return undefined
  }

  /** Read the disposed flag afresh after an await, which TS narrowing would otherwise fix. */
  private isDisposed(): boolean {
    return this.disposed
  }

  /** Stop both streams and ignore late answers. */
  dispose(): void {
    this.disposed = true
    void this.disposeAttemptStream()
    const stream = this.accountsStream
    this.accountsStream = undefined
    void stream?.dispose()
  }

  /** Stop the attempt stream, if one is open. */
  private async disposeAttemptStream(): Promise<void> {
    const stream = this.attemptStream
    this.attemptStream = undefined
    await stream?.dispose()
  }
}
