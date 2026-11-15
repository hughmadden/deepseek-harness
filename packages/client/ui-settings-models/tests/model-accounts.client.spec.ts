/** Account controller: list stream joins, attempt lifecycle, prompt answers, logout fencing, and dismissal. */
import { describe, expect, it, vi } from 'vitest'
import { ModelAccountsController, accountFailureKey, accountFailureText, accountOnRoute, accountProviderChoices, accountSignInKey, accountStatusHelpKey, accountStatusKey, isSettledAttempt } from '../src/client/model-accounts.ts'
import type { ModelAccountFailure } from '../src/client/model-account-operations.ts'
import type { ProviderDirectoryEntry } from '../src/client/store.ts'
import { accountCanServe, onboardingReadiness, providerUsable } from '../src/client/store.ts'
import type { ModelsSettingsState, ProviderRow } from '../src/client/store.ts'
import { en } from '../src/client/locales.ts'
import { accountHarness, accountRefOf, accountView, attemptView } from './model-account-fixtures.client.ts'

const t = (key: keyof typeof en): string => en[key]

describe('account projection helpers', () => {
  it('joins one account from its route id or a bound route', () => {
    const account = accountView({ accountRef: 'openai-codex-1a2b3c4d', routeId: 'openai-codex-1a2b3c4d', boundRoutes: ['openai-codex-1a2b3c4d--fast'] })
    expect(accountOnRoute([account], 'openai-codex-1a2b3c4d')).toBe(account)
    expect(accountOnRoute([account], 'openai-codex-1a2b3c4d--fast')).toBe(account)
    expect(accountOnRoute([account], 'openai-codex')).toBeUndefined()
  })

  it('offers each canonical provider once and never an alias route', () => {
    const accounts = [
      accountView({ accountRef: 'openai-codex', routeId: 'openai-codex', boundRoutes: ['openai-codex'] }),
      accountView({ accountRef: 'openai-codex-1a2b3c4d', routeId: 'openai-codex-1a2b3c4d', boundRoutes: ['openai-codex-1a2b3c4d'] }),
    ]
    type AccountRow = ProviderDirectoryEntry & { catalogProvider?: string; accountCapable?: boolean }
    const rows: { entry: AccountRow }[] = [
      { entry: { provider: 'openai-codex', displayName: 'OpenAI Codex', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai-codex'], active: true, accountCapable: true, nativeAuth: { env: [], oauth: true } } },
      { entry: { provider: 'openai-codex-1a2b3c4d', displayName: 'Codex work', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai-codex-1a2b3c4d'], active: true, catalogProvider: 'openai-codex', accountCapable: true } },
      { entry: { provider: 'openai', displayName: 'OpenAI', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai'], active: true, nativeAuth: { env: ['OPENAI_API_KEY'], oauth: false } } },
    ]
    const choices = accountProviderChoices(rows, accounts)
    expect(choices).toEqual([{ catalogProvider: 'openai-codex', displayName: 'OpenAI Codex' }])
  })

  it('never offers a provider only because the Host lists a signed-out default account', () => {
    const accounts = [accountView({ accountRef: 'anthropic', routeId: 'anthropic', catalogProvider: 'anthropic', status: 'missing' })]
    const choices = accountProviderChoices([
      { entry: { provider: 'anthropic', displayName: 'Anthropic', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'anthropic'], active: true, nativeAuth: { env: ['ANTHROPIC_API_KEY'], oauth: true } } },
    ], accounts)
    expect(choices).toEqual([])
  })

  it('keeps a canonical route that is also a bound route as the provider', () => {
    type AccountRow = ProviderDirectoryEntry & { catalogProvider?: string; accountCapable?: boolean }
    const accounts = [accountView({ boundRoutes: ['openai-codex'] })]
    const rows: { entry: AccountRow }[] = [
      { entry: { provider: 'openai-codex', displayName: 'OpenAI Codex', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai-codex'], active: true, accountCapable: true } },
    ]
    const choices = accountProviderChoices(rows, accounts)
    expect(choices).toEqual([{ catalogProvider: 'openai-codex', displayName: 'OpenAI Codex' }])
  })

  it('names the status, its help, and the action for every account state', () => {
    expect(accountStatusKey(accountView({ status: 'authorized' }))).toBe('accountStatusAuthorized')
    expect(accountStatusKey(accountView({ status: 'expired' }))).toBe('accountStatusExpired')
    expect(accountStatusKey(accountView({ status: 'missing' }))).toBe('accountStatusMissing')
    expect(accountStatusHelpKey(accountView({ status: 'authorized' }))).toBeUndefined()
    expect(accountStatusHelpKey(accountView({ status: 'expired', canRefresh: true }))).toBe('accountStatusExpiredRefresh')
    expect(accountSignInKey(accountView({ status: 'missing' }))).toBe('accountSignIn')
    expect(accountSignInKey(accountView({ status: 'expired' }))).toBe('accountReauthenticate')
    expect(isSettledAttempt(attemptView({ phase: 'succeeded' }))).toBe(true)
    expect(isSettledAttempt(attemptView({ phase: 'waiting' }))).toBe(false)
  })

  it('maps known Host codes to locale-owned copy and keeps unknown diagnostics', () => {
    expect(accountFailureKey('model-account/in-use')).toBe('accountErrorInUse')
    // An attempt's terminal code is the account service's own enum.
    expect(accountFailureKey('REJECTED')).toBe('accountErrorRejected')
    expect(accountFailureKey('ACCOUNT_IDENTITY_MISMATCH')).toBe('accountErrorIdentityMismatch')
    expect(accountFailureKey('model-account/other')).toBeUndefined()
    expect(accountFailureText({ code: 'model-account/in-use', message: 'host says' }, t)).toBe(en.accountErrorInUse)
    expect(accountFailureText({ code: 'model-account/other', message: 'host says' }, t)).toBe('host says')
    expect(accountFailureText({ code: 'model-account/other', message: '' }, t)).toBe(en.accountErrorRejected)
  })
})

describe('account-aware provider usability', () => {
  const row = (overrides: Partial<ProviderRow> = {}): ProviderRow => ({
    entry: {
      provider: 'openai-codex', displayName: 'OpenAI Codex', settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'openai-codex'], active: true,
    },
    configured: true,
    removable: true,
    apiKeyEnv: undefined,
    credential: undefined,
    ...overrides,
  })

  it('serves a current grant and an expired one that can refresh', () => {
    expect(accountCanServe(accountView({ status: 'authorized' }))).toBe(true)
    expect(accountCanServe(accountView({ status: 'expired', canRefresh: true }))).toBe(true)
    expect(accountCanServe(accountView({ status: 'expired', canRefresh: false }))).toBe(false)
    expect(accountCanServe(accountView({ status: 'missing' }))).toBe(false)
  })

  it('never counts an account-bound route whose signed-out account cannot serve', () => {
    expect(providerUsable(row(), accountView({ status: 'missing' }))).toBe(false)
    expect(providerUsable(row(), accountView({ status: 'expired', canRefresh: false }))).toBe(false)
    expect(providerUsable(row(), accountView({ status: 'expired', canRefresh: true }))).toBe(true)
    expect(providerUsable(row())).toBe(true)
  })

  it('keeps a named credential reference authoritative over the account', () => {
    expect(providerUsable(row({
      apiKeyEnv: 'OPENAI_CODEX_API_KEY', credential: { configured: false, writable: true },
    }), accountView({ status: 'authorized' }))).toBe(false)
    expect(providerUsable(row({
      apiKeyEnv: 'OPENAI_CODEX_API_KEY', credential: { configured: true, writable: true },
    }), accountView({ status: 'missing' }))).toBe(true)
  })

  it('ends first-run onboarding for a route served by a signed-in account', () => {
    const state: ModelsSettingsState = {
      status: 'ready', error: null, credentialError: null, writable: true,
      rows: [row()], namespaces: new Map(),
    }
    expect(onboardingReadiness(state, [accountView({ status: 'authorized' })])).toEqual({ kind: 'provider-ready' })
    expect(onboardingReadiness(state, [accountView({ status: 'missing' })])).toEqual({ kind: 'adapter-absent' })
  })
})

describe('ModelAccountsController', () => {
  it('publishes the list and replaces it from the change stream', async () => {
    const harness = accountHarness([accountView()])
    const controller = new ModelAccountsController(harness.operations)
    await controller.load()
    expect(controller.store.getSnapshot()).toMatchObject({ status: 'ready', accounts: [expect.objectContaining({ accountRef: 'openai-codex' })] })
    expect(harness.operations.watchAccounts.mock.calls).toHaveLength(1)
    harness.accounts.push([accountView({ accountRef: 'openai-codex-1a2b3c4d', routeId: 'openai-codex-1a2b3c4d' })])
    await vi.waitFor(() => {
      expect(controller.store.getSnapshot().accounts).toHaveLength(1)
      expect(controller.store.getSnapshot().accounts[0]?.accountRef).toBe('openai-codex-1a2b3c4d')
    })
    controller.dispose()
  })

  it('publishes a list read failure and recovers on the next load', async () => {
    const harness = accountHarness()
    harness.refuseNext('list', 'model-account/unavailable')
    const controller = new ModelAccountsController(harness.operations)
    await controller.load()
    expect(controller.store.getSnapshot()).toMatchObject({ status: 'error', error: '' })
    await controller.load()
    expect(controller.store.getSnapshot()).toMatchObject({ status: 'ready', accounts: [] })
    controller.dispose()
  })

  it('shows an attempt and streams its notices and prompt', async () => {
    const harness = accountHarness()
    harness.setStartedAttempt(attemptView({ notices: [{ message: 'Open the page', url: 'https://verify.example', code: 'ABCD-1234' }] }))
    const controller = new ModelAccountsController(harness.operations)
    await controller.load()
    await controller.startLogin({ catalogProvider: 'openai-codex' })
    expect(controller.store.getSnapshot().attempt).toMatchObject({ phase: 'waiting', notices: [expect.objectContaining({ code: 'ABCD-1234' })] })
    const stream = harness.attempts[0]!
    stream.push(attemptView({ phase: 'waiting', prompt: { id: 'p1', kind: 'text', message: 'Enter the code' } }))
    await vi.waitFor(() => { expect(controller.store.getSnapshot().attempt?.prompt?.id).toBe('p1') })
    await controller.answerPrompt('typed-code')
    expect(harness.operations.answerPrompt).toHaveBeenLastCalledWith('attempt-1', 'p1', 'typed-code')
    await vi.waitFor(() => { expect(controller.store.getSnapshot().attempt?.prompt).toBeUndefined() })
    controller.dispose()
  })

  it('keeps a stale-prompt refusal in the dialog', async () => {
    const harness = accountHarness()
    const controller = new ModelAccountsController(harness.operations)
    await controller.load()
    await controller.startLogin({ catalogProvider: 'openai-codex' })
    harness.attempts[0]!.push(attemptView({ prompt: { id: 'p1', kind: 'text', message: 'Code' } }))
    await vi.waitFor(() => { expect(controller.store.getSnapshot().attempt?.prompt?.id).toBe('p1') })
    harness.refuseNext('answerPrompt', 'model-account/stale-prompt')
    await controller.answerPrompt('late')
    expect(controller.store.getSnapshot().failure).toEqual({ code: 'model-account/stale-prompt', message: '' })
    controller.dispose()
  })

  it('cancels a waiting attempt and keeps the cancelled view for the dialog', async () => {
    const harness = accountHarness()
    const controller = new ModelAccountsController(harness.operations)
    await controller.load()
    await controller.startLogin({ catalogProvider: 'openai-codex', accountRef: accountRefOf('openai-codex') })
    expect(harness.operations.startLogin).toHaveBeenLastCalledWith({ catalogProvider: 'openai-codex', accountRef: 'openai-codex' })
    await controller.cancelLogin()
    expect(harness.operations.cancelLogin).toHaveBeenCalledWith('attempt-1')
    expect(controller.store.getSnapshot().attempt?.phase).toBe('cancelled')
    expect(controller.store.getSnapshot().attempt?.prompt).toBeUndefined()
    controller.dismissAttempt()
    expect(controller.store.getSnapshot().attempt).toBeUndefined()
    controller.dispose()
  })

  it('finishes a succeeded attempt through the route handler and keeps a failed finish retryable', async () => {
    const harness = accountHarness([accountView({ accountRef: 'openai-codex-1a2b3c4d', routeId: 'openai-codex-1a2b3c4d', displayLabel: 'w***@example.com' })])
    harness.setStartedAttempt(attemptView({ attemptId: 'attempt-2', accountRef: 'openai-codex-1a2b3c4d' }))
    const controller = new ModelAccountsController(harness.operations)
    await controller.load()
    const onSucceeded = vi.fn(async (): Promise<ModelAccountFailure | undefined> => undefined)
    onSucceeded
      .mockResolvedValueOnce({ code: 'model-account/route-rejected', message: 'nope' })
    await controller.startLogin({ catalogProvider: 'openai-codex' }, { onSucceeded })
    harness.attempts[0]!.push(attemptView({ attemptId: 'attempt-2', accountRef: 'openai-codex-1a2b3c4d', phase: 'succeeded' }))
    await vi.waitFor(() => { expect(controller.store.getSnapshot().failure?.code).toBe('model-account/route-rejected') })
    expect(controller.store.getSnapshot().attempt?.phase).toBe('succeeded')
    await controller.retryFinish()
    await vi.waitFor(() => { expect(controller.store.getSnapshot().attempt).toBeUndefined() })
    expect(onSucceeded).toHaveBeenCalledTimes(2)
    controller.dispose()
  })

  it('leaves a failed attempt for retry and restarts the last request', async () => {
    const harness = accountHarness()
    const controller = new ModelAccountsController(harness.operations)
    await controller.load()
    await controller.startLogin({ catalogProvider: 'openai-codex' })
    harness.attempts[0]!.push(attemptView({ phase: 'failed', error: { code: 'model-account/identity-mismatch', message: '' } }))
    await vi.waitFor(() => { expect(controller.store.getSnapshot().attempt?.phase).toBe('failed') })
    await controller.retry()
    expect(harness.operations.startLogin).toHaveBeenCalledTimes(2)
    expect(harness.operations.startLogin).toHaveBeenLastCalledWith({ catalogProvider: 'openai-codex' })
    controller.dispose()
  })

  it('cancels an attempt started by a dialog that closed before the Host answered', async () => {
    const harness = accountHarness()
    let release: (() => void) | undefined
    const started = new Promise<void>((resolve) => { release = resolve })
    harness.operations.startLogin.mockImplementationOnce(async () => {
      await started
      return { ok: true as const, value: attemptView() }
    })
    const controller = new ModelAccountsController(harness.operations)
    await controller.load()
    const pending = controller.startLogin({ catalogProvider: 'openai-codex' })
    controller.dismissAttempt()
    release?.()
    await pending
    expect(harness.operations.cancelLogin).toHaveBeenCalledWith('attempt-1')
    expect(controller.store.getSnapshot().attempt).toBeUndefined()
    controller.dispose()
  })

  it('fences one account sign-out without touching the other accounts', async () => {
    const first = accountView({ accountRef: 'openai-codex', routeId: 'openai-codex', boundRoutes: ['openai-codex'] })
    const second = accountView({ accountRef: 'openai-codex-1a2b3c4d', routeId: 'openai-codex-1a2b3c4d', boundRoutes: ['openai-codex-1a2b3c4d'] })
    const harness = accountHarness([first, second])
    const controller = new ModelAccountsController(harness.operations)
    await controller.load()
    harness.setAccounts([{ ...first, status: 'missing' }, second])
    await controller.logout(accountRefOf('openai-codex'))
    expect(harness.operations.logout).toHaveBeenCalledWith('openai-codex')
    expect(controller.store.getSnapshot().accounts).toEqual([expect.objectContaining({ accountRef: 'openai-codex', status: 'missing' }), second])
    controller.dispose()
  })

  it('keeps a logout refusal attached to its account', async () => {
    const harness = accountHarness([accountView()])
    harness.refuseNext('logout', 'model-account/in-use')
    const controller = new ModelAccountsController(harness.operations)
    await controller.load()
    const failure = await controller.logout(accountRefOf('openai-codex'))
    expect(failure).toEqual({ code: 'model-account/in-use', message: '' })
    expect(controller.store.getSnapshot().logoutFailure).toEqual({
      accountRef: accountRefOf('openai-codex'), failure: { code: 'model-account/in-use', message: '' },
    })
    controller.dispose()
  })

  it('stops its streams and ignores late frames once disposed', async () => {
    const harness = accountHarness([accountView()])
    const controller = new ModelAccountsController(harness.operations)
    await controller.load()
    controller.dispose()
    expect(harness.accounts.dispose).toHaveBeenCalled()
    harness.accounts.push([accountView({ accountRef: 'late' })])
    await Promise.resolve()
    expect(controller.store.getSnapshot().accounts).toHaveLength(1)
  })
})
