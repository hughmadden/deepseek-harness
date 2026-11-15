/**
 * Scripted Host account operations for the Models account surfaces. Every view
 * here is a redacted `ModelAccountView`; the scripts only push the snapshots
 * the Host stream would publish, and record the calls a surface makes.
 */

import { vi } from 'vitest'
import type { Mock } from 'vitest'
import type { ModelAccountAttemptView, ModelAccountView, ModelAccountPrompt } from '@deepseek-ai/dsh-api-remotes/client'
import type {
  ModelAccountFailure, ModelAccountOperations, ModelAccountResult, ModelAccountStream,
} from '../src/client/model-account-operations.ts'

/** One scripted stream: frames until it is failed or disposed. */
export interface ScriptedStream<T> {
  readonly stream: ModelAccountStream<T>
  /** Publish one full snapshot. */
  push(value: T): void
  /** End the stream with a terminal failure. */
  fail(error: unknown): void
  /** The stream's disposed spy. */
  readonly dispose: () => Promise<void>
}

/**
 * Create one scripted stream.
 * @returns the stream and its frame publishers.
 */
export function scriptedStream<T>(): ScriptedStream<T> {
  const frames: T[] = []
  let wake: (() => void) | undefined
  let failure: unknown = undefined
  let closed = false
  const dispose = vi.fn(async () => {
    closed = true
    wake?.()
  })
  const stream: ModelAccountStream<T> = {
    frames: (async function* () {
      while (true) {
        if (frames.length > 0) {
          yield frames.shift()!
          continue
        }
        if (failure !== undefined) throw failure
        if (closed) return
        await new Promise<void>((resolve) => { wake = resolve })
        wake = undefined
      }
    })(),
    dispose,
  }
  return {
    stream,
    push: (value) => { frames.push(value); wake?.() },
    fail: (error) => { failure = error; wake?.() },
    dispose,
  }
}

/** Build one opaque account reference from its wire spelling, as tests read it. */
export function accountRefOf(value: string): ModelAccountView['accountRef'] {
  return value as ModelAccountView['accountRef']
}

/** Build one opaque login-attempt identity from its wire spelling. */
export function attemptIdOf(value: string): ModelAccountAttemptView['attemptId'] {
  return value as ModelAccountAttemptView['attemptId']
}

/** Build one opaque prompt identity from its wire spelling. */
export function promptIdOf(value: string): ModelAccountPrompt['id'] {
  return value as ModelAccountPrompt['id']
}

/** Loose account overrides: tests spell opaque ids as plain strings. */
type AccountOverrides = Omit<Partial<ModelAccountView>, 'accountRef'> & { readonly accountRef?: string }

/** One redacted account with the fields the surface reads. */
export function accountView(overrides: AccountOverrides = {}): ModelAccountView {
  return {
    accountRef: accountRefOf(overrides.accountRef ?? 'openai-codex'),
    catalogProvider: overrides.catalogProvider ?? 'openai-codex',
    displayLabel: overrides.displayLabel ?? 'j***@example.com',
    status: overrides.status ?? 'authorized',
    ...overrides.expiresAt === undefined ? {} : { expiresAt: overrides.expiresAt },
    ...overrides.canRefresh === undefined ? {} : { canRefresh: overrides.canRefresh },
    routeId: overrides.routeId ?? 'openai-codex',
    boundRoutes: overrides.boundRoutes ?? [],
    ...overrides.attemptId === undefined ? {} : { attemptId: attemptIdOf(overrides.attemptId) },
  }
}

/** Loose attempt overrides: tests spell opaque ids and prompt ids as plain strings. */
type AttemptOverrides = Omit<Partial<ModelAccountAttemptView>, 'attemptId' | 'accountRef' | 'prompt'> & {
  readonly attemptId?: string
  readonly accountRef?: string
  readonly prompt?: Omit<ModelAccountPrompt, 'id'> & { readonly id: string }
}

/** One attempt snapshot with the fields the dialog reads. */
export function attemptView(overrides: AttemptOverrides = {}): ModelAccountAttemptView {
  return {
    attemptId: attemptIdOf(overrides.attemptId ?? 'attempt-1'),
    accountRef: accountRefOf(overrides.accountRef ?? 'openai-codex'),
    catalogProvider: overrides.catalogProvider ?? 'openai-codex',
    phase: overrides.phase ?? 'waiting',
    notices: overrides.notices ?? [],
    ...overrides.prompt === undefined ? {} : {
      prompt: { ...overrides.prompt, id: promptIdOf(overrides.prompt.id) },
    },
    ...overrides.error === undefined ? {} : { error: overrides.error },
  }
}

/** The scripted account operations and the handles a spec drives them with. */
export interface AccountHarness {
  readonly operations: ModelAccountOperations & {
    list: Mock<ModelAccountOperations['list']>
    watchAccounts: Mock<ModelAccountOperations['watchAccounts']>
    startLogin: Mock<ModelAccountOperations['startLogin']>
    watchAttempt: Mock<ModelAccountOperations['watchAttempt']>
    answerPrompt: Mock<ModelAccountOperations['answerPrompt']>
    cancelLogin: Mock<ModelAccountOperations['cancelLogin']>
    logout: Mock<ModelAccountOperations['logout']>
  }
  /** Frames pushed to the account list stream. */
  readonly accounts: ScriptedStream<readonly ModelAccountView[]>
  /** Every attempt stream opened so far, in call order. */
  readonly attempts: ScriptedStream<ModelAccountAttemptView>[]
  /** Replace the next `list()` answer. */
  setAccounts(accounts: readonly ModelAccountView[]): void
  /** The opening attempt `startLogin` answers with. */
  setStartedAttempt(attempt: ModelAccountAttemptView): void
  /** Refuse the next unary call with one Host failure. */
  refuseNext(method: 'list' | 'startLogin' | 'answerPrompt' | 'cancelLogin' | 'logout', code: string, message?: string): void
}

/**
 * Build the account operations double over scripted snapshots.
 * @param initialAccounts - the list `list()` answers with.
 * @returns the operations and the stream handles.
 */
export function accountHarness(initialAccounts: readonly ModelAccountView[] = []): AccountHarness {
  let accounts = [...initialAccounts]
  let openingAttempt = attemptView()
  const refusals = new Map<string, { code: string; message: string }>()
  const accountsStream = scriptedStream<readonly ModelAccountView[]>()
  const attempts: ScriptedStream<ModelAccountAttemptView>[] = []
  const takeFailure = (method: string): ModelAccountFailure | undefined => {
    const refusal = refusals.get(method)
    if (refusal === undefined) return undefined
    refusals.delete(method)
    return refusal
  }
  const operations = {
    list: vi.fn(async (): Promise<ModelAccountResult<readonly ModelAccountView[]>> => {
      const failure = takeFailure('list')
      return failure === undefined ? { ok: true, value: [...accounts] } : { ok: false, error: failure }
    }),
    watchAccounts: vi.fn((): ModelAccountStream<readonly ModelAccountView[]> => accountsStream.stream),
    startLogin: vi.fn(async (request: Parameters<ModelAccountOperations['startLogin']>[0]) => {
      const failure = takeFailure('startLogin')
      if (failure !== undefined) return { ok: false as const, error: failure }
      openingAttempt = {
        ...openingAttempt,
        catalogProvider: request.catalogProvider,
        ...request.accountRef === undefined ? {} : { accountRef: request.accountRef },
      }
      return { ok: true as const, value: openingAttempt }
    }),
    watchAttempt: vi.fn((_attemptId: Parameters<ModelAccountOperations['watchAttempt']>[0]) => {
      const stream = scriptedStream<ModelAccountAttemptView>()
      attempts.push(stream)
      return stream.stream
    }),
    answerPrompt: vi.fn(async (): Promise<ModelAccountResult<void>> => {
      const failure = takeFailure('answerPrompt')
      return failure === undefined ? { ok: true, value: undefined } : { ok: false, error: failure }
    }),
    cancelLogin: vi.fn(async (): Promise<ModelAccountResult<void>> => {
      const failure = takeFailure('cancelLogin')
      return failure === undefined ? { ok: true, value: undefined } : { ok: false, error: failure }
    }),
    logout: vi.fn(async (): Promise<ModelAccountResult<void>> => {
      const failure = takeFailure('logout')
      return failure === undefined ? { ok: true, value: undefined } : { ok: false, error: failure }
    }),
  }
  return {
    operations,
    accounts: accountsStream,
    attempts,
    setAccounts: (next) => { accounts = [...next] },
    setStartedAttempt: (attempt) => { openingAttempt = attempt },
    refuseNext: (method, code, message = '') => { refusals.set(method, { code, message }) },
  }
}
