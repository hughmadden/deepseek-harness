// @vitest-environment jsdom
/** ChatGPT account block and native sign-in dialog behavior over scripted Host snapshots. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import type { ModelAccountAttemptView, ModelAccountView } from '@deepseek-ai/dsh-api-remotes/client'
import { ModelAccountsPanel } from '../src/client/ModelAccountsPanel.tsx'
import { ModelAccountsController } from '../src/client/model-accounts.ts'
import type { ModelAccountFailure } from '../src/client/model-account-operations.ts'
import type { ModelAccountsActions } from '../src/client/model-accounts.ts'
import { en } from '../src/client/locales.ts'
import { accountHarness, accountView, attemptView } from './model-account-fixtures.client.ts'
import type { AccountHarness } from './model-account-fixtures.client.ts'

const t = (key: keyof typeof en): string => en[key]

const PROVIDERS = [{ catalogProvider: 'openai-codex', displayName: 'OpenAI Codex' }]

function actionsOf(controller: ModelAccountsController): ModelAccountsActions {
  return {
    ensure: () => { controller.ensure() },
    startLogin: (request, handlers) => controller.startLogin(request, handlers),
    answerPrompt: answer => controller.answerPrompt(answer),
    cancelLogin: () => controller.cancelLogin(),
    dismissAttempt: () => { controller.dismissAttempt() },
    retry: () => controller.retry(),
    retryFinish: () => controller.retryFinish(),
    logout: accountRef => controller.logout(accountRef),
    refresh: () => controller.refresh(),
  }
}

interface Mounted {
  controller: ModelAccountsController
  harness: AccountHarness
  onCreateRoute: ReturnType<typeof vi.fn<(account: ModelAccountView) => Promise<ModelAccountFailure | undefined>>>
  unmount: () => void
}

function mount(
  accounts: readonly ModelAccountView[],
  options: { createRoute?: (account: ModelAccountView) => Promise<ModelAccountFailure | undefined> } = {},
): Mounted {
  const harness = accountHarness(accounts)
  const controller = new ModelAccountsController(harness.operations)
  const fallbackRoute: (account: ModelAccountView) => Promise<ModelAccountFailure | undefined> =
    async () => undefined
  const onCreateRoute = vi.fn(options.createRoute ?? fallbackRoute)
  const view = render(
    <ModelAccountsPanel
      useAccounts={bindSnapshotSelector(controller.store)}
      actions={actionsOf(controller)}
      providers={PROVIDERS}
      t={t}
      onCreateRoute={onCreateRoute}
    />,
  )
  return { controller, harness, onCreateRoute, unmount: () => { view.unmount(); controller.dispose() } }
}

async function waitForAccounts(): Promise<void> {
  await screen.findByText(en.accountsTitle)
}

/** Deliver one attempt frame through the stream the controller opened. */
async function pushAttempt(harness: AccountHarness, attempt: ModelAccountAttemptView): Promise<void> {
  await vi.waitFor(() => { expect(harness.attempts.length).toBeGreaterThan(0) })
  await act(async () => {
    harness.attempts[harness.attempts.length - 1].push(attempt)
    await Promise.resolve()
  })
}

/** Clipboard write captured at stub time so assertions reference the bound spy. */
const writeText = vi.fn<(text: string) => Promise<void>>(async () => undefined)

beforeEach(() => {
  writeText.mockClear()
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('account list', () => {
  it('shows independent accounts with their status and bound routes', async () => {
    mount([
      accountView({ accountRef: 'openai-codex', routeId: 'openai-codex', displayLabel: 'j***@example.com', boundRoutes: ['openai-codex'] }),
      accountView({ accountRef: 'openai-codex-1a2b3c4d', routeId: 'openai-codex-1a2b3c4d', displayLabel: 'w***@example.com', status: 'expired', canRefresh: true }),
    ])
    await waitForAccounts()
    expect(screen.getByText('j***@example.com')).toBeTruthy()
    expect(screen.getByText('w***@example.com')).toBeTruthy()
    expect(screen.getByText(en.accountStatusAuthorized)).toBeTruthy()
    const expired = screen.getByText(en.accountStatusExpired).closest('[data-status]')
    expect(expired?.getAttribute('title')).toBe(en.accountStatusExpiredRefresh)
    expect(screen.getByText(en.accountRoutes.replace('{routes}', 'openai-codex'))).toBeTruthy()
    expect(screen.getByText(en.accountNoRoute)).toBeTruthy()
    // Two accounts stay listed independently; one sign-in action per account.
    expect(screen.getAllByText(en.accountReauthenticate)).toHaveLength(2)
  })

  it('offers Sign in only for a signed-out account, and no sign-out', async () => {
    mount([accountView({ status: 'missing', boundRoutes: ['openai-codex'] })])
    await waitForAccounts()
    expect(screen.getByText(en.accountSignIn)).toBeTruthy()
    expect(screen.queryByText(en.accountSignOut)).toBeNull()
    const missing = screen.getByText(en.accountStatusMissing).closest('[data-status]')
    expect(missing?.getAttribute('title')).toBe(en.accountStatusMissingHelp)
    expect(screen.queryByText(en.accountReauthenticate)).toBeNull()
  })

  it('hides unrelated signed-out default accounts of providers this page cannot add', async () => {
    mount([
      accountView({ accountRef: 'anthropic', routeId: 'anthropic', catalogProvider: 'anthropic', status: 'missing' }),
      accountView({ accountRef: 'openai-codex', routeId: 'openai-codex', status: 'missing' }),
    ])
    await waitForAccounts()
    await waitFor(() => { expect(screen.getAllByText(en.accountSignIn)).toHaveLength(1) })
    expect(screen.queryByText('anthropic')).toBeNull()
  })

  it('starts an add attempt for the canonical provider', async () => {
    const mounted = mount([])
    await waitForAccounts()
    fireEvent.click(screen.getByRole('button', { name: en.accountAdd }))
    await waitFor(() => {
      expect(mounted.harness.operations.startLogin).toHaveBeenCalledWith({ catalogProvider: 'openai-codex' })
    })
    mounted.unmount()
  })

  it('creates a route for an account that has none and shows a refused write', async () => {
    const mounted = mount([accountView({ boundRoutes: [] })], {
      createRoute: async () => ({ code: 'model-account/route-rejected', message: 'host detail' }),
    })
    await waitForAccounts()
    fireEvent.click(screen.getByRole('button', { name: en.accountCreateRoute }))
    await waitFor(() => { expect(mounted.onCreateRoute).toHaveBeenCalledTimes(1) })
    expect(await screen.findByText(en.accountErrorRouteRejected)).toBeTruthy()
    mounted.unmount()
  })
})

describe('sign-in dialog', () => {
  it('renders the notice page and code, and copies both', async () => {
    const mounted = mount([])
    await waitForAccounts()
    fireEvent.click(screen.getByRole('button', { name: en.accountAdd }))
    await pushAttempt(mounted.harness, attemptView({
      notices: [
        { message: 'Open this page', url: 'https://verify.example/device' },
        { message: 'Enter this code', url: 'https://verify.example/device', code: 'ABCD-1234' },
      ],
    }))
    expect(await screen.findByText('Open this page')).toBeTruthy()
    expect(screen.getByText('ABCD-1234')).toBeTruthy()
    const open = screen.getAllByRole('button', { name: en.accountLoginOpen })[0]
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null)
    fireEvent.click(open)
    expect(openSpy).toHaveBeenCalledWith('https://verify.example/device', '_blank', 'noopener,noreferrer')
    fireEvent.click(screen.getAllByRole('button', { name: en.accountLoginCopyCode })[0])
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('ABCD-1234')
    })
    mounted.unmount()
  })

  it('never opens a non-HTTP notice page', async () => {
    const mounted = mount([])
    await waitForAccounts()
    fireEvent.click(screen.getByRole('button', { name: en.accountAdd }))
    await pushAttempt(mounted.harness, attemptView({ notices: [{ message: 'Bad', url: 'javascript:alert(1)' }] }))
    expect(await screen.findByText('Bad')).toBeTruthy()
    expect(screen.queryByRole('button', { name: en.accountLoginOpen })).toBeNull()
    mounted.unmount()
  })

  it('answers a text prompt and then a select prompt', async () => {
    const mounted = mount([])
    await waitForAccounts()
    fireEvent.click(screen.getByRole('button', { name: en.accountAdd }))
    await pushAttempt(mounted.harness, attemptView({ prompt: { id: 'p1', kind: 'text', message: 'Enter the code' } }))
    const input = await screen.findByLabelText<HTMLInputElement>('Enter the code')
    fireEvent.change(input, { target: { value: 'typed' } })
    fireEvent.click(screen.getByRole('button', { name: en.accountLoginSubmit }))
    await waitFor(() => {
      expect(mounted.harness.operations.answerPrompt).toHaveBeenCalledWith('attempt-1', 'p1', 'typed')
    })
    await pushAttempt(mounted.harness, attemptView({
      prompt: { id: 'p2', kind: 'select', message: 'Pick a workspace', options: [{ id: 'ws-1', label: 'Workspace one' }] },
    }))
    fireEvent.click(await screen.findByRole('button', { name: 'Workspace one' }))
    await waitFor(() => {
      expect(mounted.harness.operations.answerPrompt).toHaveBeenLastCalledWith('attempt-1', 'p2', 'ws-1')
    })
    mounted.unmount()
  })

  it('masks a secret prompt input', async () => {
    const mounted = mount([])
    await waitForAccounts()
    fireEvent.click(screen.getByRole('button', { name: en.accountAdd }))
    await pushAttempt(mounted.harness, attemptView({ prompt: { id: 'p1', kind: 'secret', message: 'Secret code' } }))
    const input = await screen.findByLabelText<HTMLInputElement>('Secret code')
    expect(input.getAttribute('type')).toBe('password')
    mounted.unmount()
  })

  it('shows a failed attempt with its localized code and retries it', async () => {
    const mounted = mount([])
    await waitForAccounts()
    fireEvent.click(screen.getByRole('button', { name: en.accountAdd }))
    await pushAttempt(mounted.harness, attemptView({
      phase: 'failed',
      error: { code: 'model-account/identity-mismatch', message: '' },
    }))
    expect(await screen.findByText(en.accountErrorIdentityMismatch)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en.accountLoginRetry }))
    await waitFor(() => { expect(mounted.harness.operations.startLogin).toHaveBeenCalledTimes(2) })
    mounted.unmount()
  })

  it('cancels a waiting attempt and shows the cancelled state until closed', async () => {
    const mounted = mount([])
    await waitForAccounts()
    fireEvent.click(screen.getByRole('button', { name: en.accountAdd }))
    await pushAttempt(mounted.harness, attemptView())
    fireEvent.click(await screen.findByRole('button', { name: en.accountLoginCancel }))
    await waitFor(() => { expect(mounted.harness.operations.cancelLogin).toHaveBeenCalledWith('attempt-1') })
    expect(await screen.findByText(en.accountLoginCancelled)).toBeTruthy()
    expect(screen.getAllByRole('button', { name: en.accountLoginClose }).length).toBeGreaterThan(0)
    fireEvent.click(screen.getAllByRole('button', { name: en.accountLoginClose })[0])
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
    mounted.unmount()
  })

  it('closes and hands the account to the route writer once sign-in succeeds', async () => {
    const signedIn = accountView({ accountRef: 'openai-codex-1a2b3c4d', routeId: 'openai-codex-1a2b3c4d' })
    const mounted = mount([])
    mounted.harness.setAccounts([signedIn])
    await waitForAccounts()
    fireEvent.click(screen.getByRole('button', { name: en.accountAdd }))
    await pushAttempt(mounted.harness, attemptView({ phase: 'succeeded', accountRef: 'openai-codex-1a2b3c4d' }))
    await waitFor(() => {
      expect(mounted.onCreateRoute).toHaveBeenCalledWith(expect.objectContaining({ accountRef: 'openai-codex-1a2b3c4d' }))
    })
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
    mounted.unmount()
  })
})

describe('account sign-out', () => {
  it('confirms with the bound routes and signs only the selected account out', async () => {
    const first = accountView({ accountRef: 'openai-codex', routeId: 'openai-codex', boundRoutes: ['openai-codex', 'openai-codex--fast'] })
    const second = accountView({ accountRef: 'openai-codex-1a2b3c4d', routeId: 'openai-codex-1a2b3c4d' })
    const mounted = mount([first, second])
    await waitForAccounts()
    fireEvent.click(screen.getAllByRole('button', { name: en.accountSignOut })[0])
    expect(await screen.findByText(en.accountLogoutRoutes.replace('{routes}', 'openai-codex, openai-codex--fast'))).toBeTruthy()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: en.accountLogoutConfirm }))
    await waitFor(() => { expect(mounted.harness.operations.logout).toHaveBeenCalledWith('openai-codex') })
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
    mounted.unmount()
  })

  it('keeps the confirmation open with the localized refusal', async () => {
    const mounted = mount([accountView()])
    mounted.harness.refuseNext('logout', 'model-account/in-use')
    await waitForAccounts()
    fireEvent.click(screen.getByRole('button', { name: en.accountSignOut }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: en.accountLogoutConfirm }))
    expect(await screen.findByText(en.accountErrorInUse)).toBeTruthy()
    expect(screen.getByRole('dialog')).toBeTruthy()
    mounted.unmount()
  })
})
