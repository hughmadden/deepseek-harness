/**
 * Host owner of the `modelAccounts` Remote namespace: the redacted account and
 * login surface a Models settings page reads and drives.
 *
 * This controller carries only transport obligations — request validation,
 * error mapping, and stream delegation. Account identity, login ordering,
 * logout fencing, and every credential operation stay in the pi-ai adapter's
 * account service, and no method here returns a token, a grant payload, or a
 * credential record. Access is enforced where every other Remote method's is:
 * the Gateway asks `ctx.remoteAccess` before dispatch, so the same owner and
 * host policy that guards `settings` and `credentials` guards these calls, and
 * no method narrows or widens that policy on its own.
 *
 * @module @deepseek-ai/dsh-api-settings-controller/src/model-accounts
 */

import { Context } from '@deepseek-ai/cordis'
import {
  accountRef as toAccountRef, attemptId as toAttemptId, promptId as toPromptId,
} from '@deepseek-ai/dsh-llm-pi-ai/account-ids'
import type { AccountRef, AttemptId } from '@deepseek-ai/dsh-llm-pi-ai/account-ids'
import type {
  ModelAccountAttemptView,
  ModelAccountStartLoginRequest,
  ModelAccountView,
} from '@deepseek-ai/dsh-llm-pi-ai/accounts-types'
import type { ModelAccounts } from '@deepseek-ai/dsh-llm-pi-ai'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { RemoteErrorDetailsMap } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'

/** Longest identifier this surface accepts; account references and attempt ids are far shorter. */
const MAX_ID_LENGTH = 128

/** Longest answer this surface relays to a login prompt. */
const MAX_ANSWER_LENGTH = 8_192

const accountRefSchema = z.string().min(1).max(MAX_ID_LENGTH)
const startLoginSchema = z.object({
  catalogProvider: z.string().min(1).max(MAX_ID_LENGTH),
  accountRef: accountRefSchema.optional(),
  method: z.string().min(1).max(MAX_ID_LENGTH).optional(),
})
const answerSchema = z.object({
  attemptId: accountRefSchema,
  promptId: accountRefSchema,
  answer: z.string().max(MAX_ANSWER_LENGTH),
})
const cancelSchema = z.object({ attemptId: accountRefSchema })
const logoutSchema = z.object({ accountRef: accountRefSchema })

/** Parse one request payload, or refuse it as a bad request before any lookup. */
function parseRequest<T>(method: string, schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new RemoteError('gateway/bad-request', `invalid payload for ${method}`, { issues: parsed.error.issues })
  }
  return parsed.data
}

/** Parse one branded wire identity, or refuse it as a bad request. */
function parseId<T>(method: string, parse: (value: string) => T, value: string): T {
  try {
    return parse(value)
  } catch (error) {
    throw new RemoteError(
      'gateway/bad-request',
      `invalid payload for ${method}`,
      { issues: [{ message: error instanceof Error ? error.message : String(error) }] },
    )
  }
}

/**
 * Fixed, Host-authored failure vocabulary. The service's code selects the wire
 * code and the message; the service's — or a provider's — own text never
 * crosses Remote, because a credential parser or storage error can quote the
 * payload it failed on. Pages branch on `code`; the message is actionable copy.
 */
const SAFE_FAILURES = {
  UNKNOWN_ACCOUNT: {
    code: 'model-account/unknown-account',
    message: 'no account matches this account reference',
  },
  UNKNOWN_ATTEMPT: {
    code: 'model-account/unknown-attempt',
    message: 'no sign-in attempt matches this attempt id; it may have expired, so start the sign-in again',
  },
  IN_USE: {
    code: 'model-account/in-use',
    message: 'a sign-in or sign-out is already running for this account; finish or cancel it first',
  },
  STALE_PROMPT: {
    code: 'model-account/stale-prompt',
    message: 'this prompt is no longer waiting for an answer',
  },
  IDENTITY_MISMATCH: {
    code: 'model-account/identity-mismatch',
    message: 'the sign-in completed for a different account than the one being re-authenticated; nothing was changed',
  },
  ACCOUNT_CHANGED: {
    code: 'model-account/account-changed',
    message: 'the account changed while signing in; the staged result was discarded, so start the sign-in again',
  },
  ACCOUNT_SIGNED_OUT: {
    code: 'model-account/signed-out',
    message: 'the account is signed out; sign in again from the Models page',
  },
  ACCOUNT_GRANT_VERSION_UNSUPPORTED: {
    code: 'model-account/rejected',
    message: 'this build does not understand the stored account credential format',
  },
  ACCOUNT_ENVELOPE_CORRUPT: {
    code: 'model-account/rejected',
    message: 'the stored account credential record is corrupt; restore it from a backup before signing in',
  },
  ACCOUNT_RECORD_CORRUPT: {
    code: 'model-account/rejected',
    message: 'the stored account credential record is corrupt; restore it from a backup before signing in',
  },
  ACCOUNT_ROUTE_UNKNOWN: {
    code: 'model-account/rejected',
    message: 'the provider route this account belongs to is no longer configured',
  },
  ACCOUNT_IDENTITY_UNAVAILABLE: {
    code: 'model-account/identity-mismatch',
    message: 'this sign-in did not identify the vendor account, so it cannot be bound to an additional account',
  },
  NO_CREDENTIAL_STORE: {
    code: 'model-account/unavailable',
    message: 'this deployment cannot store credentials, so account sign-in is unavailable',
  },
  NO_LOGIN: {
    code: 'model-account/rejected',
    message: 'this provider does not offer an account sign-in',
  },
  REJECTED: {
    code: 'model-account/rejected',
    message: 'the account operation was refused',
  },
} as const satisfies Readonly<Record<string, { readonly code: keyof RemoteErrorDetailsMap; readonly message: string }>>

/** What one refusal may carry in its wire details: only request identifiers. */
interface RefusalSubject {
  readonly accountRef?: AccountRef
  readonly attemptId?: AttemptId
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host owner of the `modelAccounts` Remote namespace. */
    modelAccountsController: ModelAccountsController
  }
}

/** Host service backing the generated `ctx.remote.modelAccounts` namespace. */
export class ModelAccountsController extends TypertRemoteService {
  /** @param ctx - Host context where the pi-ai account service may be mounted. */
  constructor(ctx: Context) {
    super(ctx, 'modelAccountsController', { namespace: 'modelAccounts' })
  }

  /**
   * Restate one account-service failure as a Remote refusal carrying fixed
   * Host-authored text. The service error's own message, cause, and any
   * provider text stay in the Host; only the code and the request identifiers
   * cross the wire, because a credential parser or storage error can quote the
   * payload it failed on.
   * @param error - what the account service threw.
   * @param subject - request identifiers safe to echo.
   * @throws {RemoteError} always.
   */
  private refuse(error: unknown, subject: RefusalSubject = {}): never {
    if (error instanceof RemoteError) throw error
    const serviceCode = typeof error === 'object' && error !== null && 'code' in error
      && typeof error.code === 'string' ? error.code : undefined
    const mapped = serviceCode === undefined
      ? undefined
      : (SAFE_FAILURES as Readonly<Record<string, (typeof SAFE_FAILURES)[keyof typeof SAFE_FAILURES]>>)[serviceCode]
    // Only an accepted failure class is logged: an upstream error can carry a
    // sensitive or hostile `code`, and it must neither cross Remote nor be
    // written to the Host log verbatim.
    this.ctx.logger.warn('modelAccounts: account operation failed with code %s', mapped?.code ?? 'model-account/rejected')
    throw new RemoteError(
      mapped?.code ?? 'model-account/rejected',
      mapped?.message ?? 'the account operation was refused',
      {
        ...subject.accountRef === undefined ? {} : { accountRef: subject.accountRef },
        ...subject.attemptId === undefined ? {} : { attemptId: subject.attemptId },
      },
    )
  }

  /**
   * Read every account a Models page may show, redacted.
   * @returns one view per installed provider's default account, opened account, or running attempt.
   * @throws RemoteError when the account service is absent from this composition.
   */
  @Remote
  async list(): Promise<ModelAccountView[]> {
    try {
      return await this.accounts().list()
    } catch (error) {
      return this.refuse(error)
    }
  }

  /**
   * Begin signing into an account, or join the attempt already running for it.
   * @param request - provider, optional existing account, and optional method.
   * @returns the attempt's current view; later phases arrive through `watchAttempt`.
   * @throws RemoteError when the request is invalid, the service is absent, or the login cannot start.
   */
  @Remote
  async startLogin(request: ModelAccountStartLoginRequest): Promise<ModelAccountAttemptView> {
    const parsed = parseRequest('modelAccounts.startLogin', startLoginSchema, request)
    const requestedAccount = parsed.accountRef === undefined
      ? undefined
      : parseId('modelAccounts.startLogin', toAccountRef, parsed.accountRef)
    try {
      return await this.accounts().startLogin({
        catalogProvider: parsed.catalogProvider,
        ...requestedAccount === undefined ? {} : { accountRef: requestedAccount },
        ...parsed.method === undefined ? {} : { method: parsed.method },
      })
    } catch (error) {
      return this.refuse(error, requestedAccount === undefined ? {} : { accountRef: requestedAccount })
    }
  }

  /**
   * Answer the prompt currently blocking a login attempt.
   * @param attemptId - attempt identity from `startLogin` or `list`.
   * @param promptId - the prompt identity the answer applies to.
   * @param answer - the typed text or chosen option id.
   * @throws RemoteError when the request is invalid, the service is absent, or the prompt is stale.
   */
  @Remote
  async answerPrompt(attemptId: string, promptId: string, answer: string): Promise<void> {
    const parsed = parseRequest('modelAccounts.answerPrompt', answerSchema, { attemptId, promptId, answer })
    const attempt = parseId('modelAccounts.answerPrompt', toAttemptId, parsed.attemptId)
    const prompt = parseId('modelAccounts.answerPrompt', toPromptId, parsed.promptId)
    try {
      await this.accounts().answerPrompt(attempt, prompt, parsed.answer)
    } catch (error) {
      return this.refuse(error, { attemptId: attempt })
    }
  }

  /**
   * Withdraw a login attempt; a finished attempt is a no-op.
   * @param attemptId - attempt identity.
   * @throws RemoteError when the request is invalid, the service is absent, or the attempt is unknown.
   */
  @Remote
  async cancelLogin(attemptId: string): Promise<void> {
    const parsed = parseRequest('modelAccounts.cancelLogin', cancelSchema, { attemptId })
    const attempt = parseId('modelAccounts.cancelLogin', toAttemptId, parsed.attemptId)
    try {
      await this.accounts().cancelLogin(attempt)
    } catch (error) {
      return this.refuse(error, { attemptId: attempt })
    }
  }

  /**
   * Remove one selected account's stored credential, keeping the identity
   * tombstone that binds the reference to its vendor account; bound routes keep
   * their binding and then fail closed until the account signs in again.
   * @param accountRef - account to sign out locally.
   * @throws RemoteError when the request is invalid, the service is absent, or a login for it is running.
   */
  @Remote
  async logout(accountRef: string): Promise<void> {
    const parsed = parseRequest('modelAccounts.logout', logoutSchema, { accountRef })
    const account = parseId('modelAccounts.logout', toAccountRef, parsed.accountRef)
    try {
      await this.accounts().logout(account)
    } catch (error) {
      return this.refuse(error, { accountRef: account })
    }
  }

  /**
   * Follow one login attempt until it settles.
   * @param attemptId - attempt identity.
   * @param signal - stream lifetime; ending it never cancels the login.
   * @returns every phase change, ending with the terminal view.
   * @throws RemoteError when the attempt is unknown or the service is absent.
   */
  @Remote({ mode: 'stream' })
  async * watchAttempt(attemptId: string, signal: AbortSignal): AsyncIterable<ModelAccountAttemptView> {
    const parsed = parseRequest('modelAccounts.watchAttempt', accountRefSchema, attemptId)
    const attempt = parseId('modelAccounts.watchAttempt', toAttemptId, parsed)
    try {
      yield* this.accounts().watchAttempt(attempt, signal)
    } catch (error) {
      return this.refuse(error, { attemptId: attempt })
    }
  }

  /**
   * Follow the account list; the first yield is the complete current state.
   * @param signal - stream lifetime.
   * @returns complete account views whenever anything they report changes.
   * @throws RemoteError when the account service is absent from this composition.
   */
  @Remote({ mode: 'stream' })
  async * watch(signal: AbortSignal): AsyncIterable<ModelAccountView[]> {
    try {
      yield* this.accounts().watch(signal)
    } catch (error) {
      return this.refuse(error)
    }
  }

  /** Resolve the optional account service or report how to supply it. */
  private accounts(): ModelAccounts {
    const accounts = this.ctx.get('modelAccounts')
    if (accounts === undefined) {
      throw new RemoteError(
        'model-account/unavailable',
        'no model account service is mounted: this deployment does not load @deepseek-ai/dsh-llm-pi-ai with the'
        + ' authorization and credentials seams, so there is no account login to manage',
        {},
      )
    }
    return accounts
  }
}

export default ModelAccountsController
