/**
 * The Host account and sign-in reads and writes the Models page performs, over
 * the generated `ctx.remote.modelAccounts` namespace. The page and its cards
 * receive these callbacks instead of a context; every failure arrives as the
 * Host's stable code plus its diagnostic so the surface maps the code to
 * locale-owned copy and keeps the diagnostic for the details.
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ModelAccountAttemptView, ModelAccountView } from '@deepseek-ai/dsh-api-remotes/client'

/** A Host refusal, as a stable code and its diagnostic. Never carries a secret. */
export interface ModelAccountFailure {
  /** Host error code, for example `model-account/in-use`. */
  readonly code: string
  /** Host-authored diagnostic; presentation maps known codes to locale-owned copy. */
  readonly message: string
}

/** One unary answer: the value or the Host refusal. */
export type ModelAccountResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ModelAccountFailure }

/** One supervised Remote stream: full snapshots until the consumer disposes it. */
export interface ModelAccountStream<T> {
  /** Frames of complete snapshots, opening frame first, across carrier generations. */
  readonly frames: AsyncIterable<T>
  /** Stop the stream and wait for its generation to close. */
  dispose(): Promise<void>
}

/** Opaque account identity, as the Host wire views carry it. */
export type ModelAccountRef = ModelAccountView['accountRef']

/** Opaque login-attempt identity, as the Host wire views carry it. */
export type ModelLoginAttemptId = ModelAccountAttemptView['attemptId']

/** Opaque prompt identity, as the Host wire views carry it. */
export type ModelPromptId = NonNullable<ModelAccountAttemptView['prompt']>['id']

/** The catalog provider one login request, or one displayed account, belongs to. */
export interface ModelAccountLoginRequest {
  /** Canonical pi-ai provider id, for example `openai-codex`. */
  readonly catalogProvider: string
  /** Existing account to re-authenticate; omitted to add a new account. */
  readonly accountRef?: ModelAccountRef
  /** Which flow method to run; omitted for the flow's first. */
  readonly method?: string
}

/** The Host account operations the Models page invokes. */
export interface ModelAccountOperations {
  /**
   * Read every account the Host knows, including a remembered default with no
   * stored record.
   * @returns the redacted account views, or the Host refusal.
   */
  list(): Promise<ModelAccountResult<readonly ModelAccountView[]>>
  /**
   * Open the account list's change stream. The opening frame is the full list.
   * @returns the supervised snapshots.
   */
  watchAccounts(): ModelAccountStream<readonly ModelAccountView[]>
  /**
   * Begin, or join, one native sign-in attempt.
   * @param request - the catalog provider and, for re-authentication, the account.
   * @returns the attempt's opening view, or the Host refusal.
   */
  startLogin(request: ModelAccountLoginRequest): Promise<ModelAccountResult<ModelAccountAttemptView>>
  /**
   * Open one attempt's progress stream.
   * @param attemptId - the attempt the Host returned from `startLogin`.
   * @returns the supervised attempt snapshots.
   */
  watchAttempt(attemptId: ModelLoginAttemptId): ModelAccountStream<ModelAccountAttemptView>
  /**
   * Answer the attempt's current prompt.
   * @param attemptId - the attempt the prompt arrived on.
   * @param promptId - the prompt this answer belongs to.
   * @param answer - the typed text, or a select option's id.
   * @returns nothing on success, or the Host refusal.
   */
  answerPrompt(attemptId: ModelLoginAttemptId, promptId: ModelPromptId, answer: string): Promise<ModelAccountResult<void>>
  /**
   * Cancel an attempt. Terminal attempts ignore this.
   * @param attemptId - the attempt to cancel.
   * @returns nothing on success, or the Host refusal.
   */
  cancelLogin(attemptId: ModelLoginAttemptId): Promise<ModelAccountResult<void>>
  /**
   * Remove one account's stored local sign-in. Routes bound to it are kept.
   * @param accountRef - the account to sign out of.
   * @returns nothing on success, or the Host refusal.
   */
  logout(accountRef: ModelAccountRef): Promise<ModelAccountResult<void>>
}

/**
 * Consume one Remote stream's snapshot frames after accepting each one: the
 * payloads are complete snapshots, so there is no baseline to validate beyond
 * the stream's own first frame.
 * @param stream - the generated stream method's supervised iterable.
 * @returns the frame values without their generation envelope.
 */
async function* acceptedFrames<Item>(
  stream: AsyncIterable<{ readonly value: Item; accept(): void }>,
): AsyncIterable<Item> {
  for await (const frame of stream) {
    frame.accept()
    yield frame.value
  }
}

/**
 * Open one supervised Remote stream and expose its values beside its disposer.
 * @param ctx - the page plugin's context, whose `remote` carries `$stream`.
 * @param name - diagnostic stream owner used by the carrier.
 * @param open - the generated stream method, bound to its arguments.
 * @returns the values and the disposer.
 */
function supervise<Item>(
  ctx: ClientContext,
  name: string,
  open: (signal: AbortSignal) => AsyncIterable<Item>,
): ModelAccountStream<Item> {
  const stream = ctx.remote.$stream<Item>({
    name,
    open,
    ended: accepted => new Error(`${name} stream ended ${accepted ? 'after its opening frame' : 'before its opening frame'}`),
  })
  return { frames: acceptedFrames(stream), dispose: () => stream.dispose() }
}

/** Restate a Remote answer as the page's outcome union. */
function outcome<T>(response: { ok: true; value: T } | { ok: false; error: { code: string; message: string } }): ModelAccountResult<T> {
  return response.ok
    ? { ok: true, value: response.value }
    : { ok: false, error: { code: response.error.code, message: response.error.message } }
}

/**
 * Bind the page's account operations to the plugin's own Remote namespace.
 * @param ctx - the page plugin's context, whose `inject` declares
 * `remote.modelAccounts` (and `remote` for stream supervision).
 * @returns the callbacks the section and its cards are injected with.
 */
export function createModelAccountOperations(ctx: ClientContext): ModelAccountOperations {
  return {
    list: async () => outcome(await ctx.remote.modelAccounts.list()),
    watchAccounts: () => supervise(ctx, 'model-accounts', signal => ctx.remote.modelAccounts.watch(signal)),
    startLogin: async request => outcome(await ctx.remote.modelAccounts.startLogin(request)),
    watchAttempt: attemptId => supervise(
      ctx,
      'model-account-attempt',
      signal => ctx.remote.modelAccounts.watchAttempt(attemptId, signal),
    ),
    answerPrompt: async (attemptId, promptId, answer) =>
      outcome(await ctx.remote.modelAccounts.answerPrompt(attemptId, promptId, answer)),
    cancelLogin: async attemptId => outcome(await ctx.remote.modelAccounts.cancelLogin(attemptId)),
    logout: async accountRef => outcome(await ctx.remote.modelAccounts.logout(accountRef)),
  }
}
