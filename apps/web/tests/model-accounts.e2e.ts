// Web e2e scenario: native ChatGPT (Codex) account management through the
// shipped Loader tree. The real pi-ai account service, Remote `modelAccounts`
// namespace, settings/credentials providers, provider directory, and Models
// settings page all run; only the fixed OpenAI authorization endpoints used by
// pi-ai's device-code login are answered by a deterministic in-process double,
// so no live login, credential, network, or model call is involved.
//
// The vertical chain is add account → device notice (URL + copyable code) →
// stored grant and derived route profile → second account → read-only route
// binding → one account's sign-out (the other stays) → cancelled re-auth →
// rejected attempt with fixed Host copy. Goldens cover the stable account block
// and the sign-in dialog's challenge state.
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Locator, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import {
  assertFixtureInventory, captureStableAria, compareOrRefreshGolden, launchWebScaffold, watchConsole,
  webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { openSettings, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./expected/model-accounts', import.meta.url))
const ACCOUNTS_EXPECTED = join(SNAPSHOT_DIR, 'accounts.expected.md')
const LOGIN_EXPECTED = join(SNAPSHOT_DIR, 'device-code.expected.md')
const MODE = webSnapshotMode()

const AUTH_ORIGIN = 'https://auth.openai.com'

/** Read one request body the double inspects as text, or an empty string. */
function requestBody(init?: RequestInit): string {
  const body = init?.body
  return typeof body === 'string' ? body : body instanceof URLSearchParams ? body.toString() : ''
}

/** One deterministic JWT the double returns as the access token. */
function accessToken(identity: string, withIdentityClaim: boolean): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64')
  const payload = Buffer.from(JSON.stringify({
    email: `${identity}@example.com`,
    ...withIdentityClaim ? { 'https://api.openai.com/auth': { chatgpt_account_id: `acct-${identity}` } } : {},
  })).toString('base64')
  return `${header}.${payload}.signature`
}

/** The fixed OpenAI authorization endpoints, answered without network access. */
interface OAuthDouble {
  readonly identities: readonly { readonly email: string; readonly identityClaim: boolean }[]
  /** Replace the global fetch; returns the restore callback. */
  install(): () => void
  /** The identity assigned to the last device-code request, once issued. */
  attempts(): number
}

/**
 * Build the deterministic device/token double.
 * @param identities - one entry per usercode request, in order.
 * @returns the double.
 */
function oauthDouble(identities: OAuthDouble['identities']): OAuthDouble {
  const byDevice = new Map<string, string>()
  const polls = new Map<string, number>()
  let issued = 0
  const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json' },
  })
  return {
    identities,
    attempts: () => issued,
    install() {
      const original = globalThis.fetch
      const patched: typeof fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
        if (url.origin !== AUTH_ORIGIN) return await original(input, init)
        if (url.pathname === '/api/accounts/deviceauth/usercode') {
          const identity = identities[issued] ?? { email: `extra${String(issued)}`, identityClaim: true }
          issued += 1
          const deviceAuthId = `device-${String(issued)}`
          byDevice.set(deviceAuthId, identity.email)
          // A real device grant waits on the human; the interval keeps the
          // notice on screen long enough for the challenge assertions and the
          // accessible golden before the double's token answers.
          return json({ device_auth_id: deviceAuthId, user_code: `CODE-${String(issued)}`, interval: 3, expires_in: 900 })
        }
        if (url.pathname === '/api/accounts/deviceauth/token') {
          const request = JSON.parse(requestBody(init) || '{}') as { device_auth_id?: string }
          const deviceAuthId = request.device_auth_id ?? ''
          const email = byDevice.get(deviceAuthId)
          if (email === undefined) return new Response('unknown device', { status: 404 })
          // The human has not approved yet on the first poll, so the notice
          // stays readable for one interval before the token answer lands.
          const polled = (polls.get(deviceAuthId) ?? 0) + 1
          polls.set(deviceAuthId, polled)
          if (polled === 1) return new Response('', { status: 403 })
          return json({ authorization_code: `auth-${email}`, code_verifier: `verifier-${email}` })
        }
        if (url.pathname === '/oauth/token') {
          const body = new URLSearchParams(requestBody(init))
          const code = body.get('code') ?? ''
          const email = code.replace(/^auth-/u, '')
          const identity = identities.find(candidate => candidate.email === email)
          if (identity === undefined) return new Response('unknown code', { status: 400 })
          return json({
            access_token: accessToken(email.split('@')[0] ?? 'user', identity.identityClaim),
            refresh_token: `refresh-${email}`,
            expires_in: 3600,
            token_type: 'Bearer',
          })
        }
        return new Response('not found', { status: 404 })
      }
      globalThis.fetch = patched
      return () => { globalThis.fetch = original }
    },
  }
}

/** Read one account row inside the ChatGPT accounts region by its masked label. */
function accountRow(region: Locator, label: string): Locator {
  return region.locator('li[class*="accountRow"]').filter({ hasText: label })
}

/** Await the sign-in dialog with the given accessible title. */
async function signInDialog(page: Page, title: string) {
  const dialog = page.getByRole('dialog', { name: title, exact: true })
  await dialog.waitFor({ timeout: 20_000 })
  return dialog
}

describe.skipIf(MODE === 'record')('web e2e: native ChatGPT account management', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  let restoreFetch: (() => void) | undefined
  const double = oauthDouble([
    { email: 'alpha@example.com', identityClaim: true },
    { email: 'beta@example.com', identityClaim: true },
    { email: 'cancel@example.com', identityClaim: true },
    { email: 'noidentity@example.com', identityClaim: false },
  ])

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
  }, 180_000)

  afterAll(async () => {
    restoreFetch?.()
    await browser?.close()
    await scaffold?.close()
  })

  it('adds two accounts, keeps bindings read-only, signs one out, and redacts failures', async () => {
    if (MODE === 'refresh') await mkdir(SNAPSHOT_DIR, { recursive: true })
    restoreFetch = double.install()
    browser = await chromium.launch()
    page = await browser.newPage({ viewport: { width: 1680, height: 1000 }, locale: 'en-US' })
    onTestFailed(() => saveFailureShot(page, 'web-e2e-model-accounts'))
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await openSettings(page, 'en')
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
    await settings.getByRole('button', { name: 'Models', exact: true }).click()
    const region = page.getByRole('region', { name: 'ChatGPT accounts', exact: true })
    await region.waitFor({ timeout: 20_000 })

    // First account: the default account of the provider.
    await region.getByRole('button', { name: 'Add account', exact: true }).click()
    let login = await signInDialog(page, 'Sign in with ChatGPT')
    await login.getByRole('button', { name: 'Device code login (headless)', exact: true }).click()
    await login.getByText('CODE-1', { exact: true }).waitFor({ timeout: 20_000 })
    expect(await login.textContent()).toContain('Enter this code on the verification page to finish signing in.')
    const loginSnapshot = await captureStableAria(
      page, '[role="dialog"][aria-label="Sign in with ChatGPT"]', scaffold.workspaceCwd,
    )
    await compareOrRefreshGolden(LOGIN_EXPECTED, loginSnapshot, MODE)
    await expect.poll(async () => {
      return await region.getByText('a***@example.com', { exact: true }).count()
    }, { timeout: 30_000 }).toBeGreaterThan(0)

    // Second account: the Host generates its own account reference and route.
    await region.getByRole('button', { name: 'Add account', exact: true }).click()
    login = await signInDialog(page, 'Sign in with ChatGPT')
    await login.getByRole('button', { name: 'Device code login (headless)', exact: true }).click()
    await login.getByText('CODE-2', { exact: true }).waitFor({ timeout: 20_000 })
    await expect.poll(async () => {
      return await region.getByText('b***@example.com', { exact: true }).count()
    }, { timeout: 30_000 }).toBeGreaterThan(0)

    // Both accounts are independent and each has its own deterministic route.
    // The account label can land a frame before the route binding refresh.
    await expect.poll(async () => {
      const text = await region.textContent()
      return new Set(text?.match(/openai-codex(?:-[0-9a-f]{8})?/gu) ?? []).size
    }, { timeout: 20_000 }).toBeGreaterThanOrEqual(2)
    const regionText = await region.textContent()
    const routeIds = [...new Set(regionText?.match(/openai-codex(?:-[0-9a-f]{8})?/gu) ?? [])]
      // Longest first: the generated id contains the default id as a prefix.
      .sort((left, right) => right.length - left.length)
    expect(routeIds.length).toBeGreaterThanOrEqual(2)
    const replacements = routeIds.map((routeId, index) => [routeId, `{{route${String(index + 1)}}}`] as const)
    const accountsSnapshot = await captureStableAria(page, '[aria-label="ChatGPT accounts"]', scaffold.workspaceCwd, { replacements })
    await compareOrRefreshGolden(ACCOUNTS_EXPECTED, accountsSnapshot, MODE)

    // The route editor shows the binding read-only: no account selector exists.
    await page.getByRole('button', { name: /Edit a\*\*\*@example\.com/u }).click()
    await page.getByText('This route stays bound to a***@example.com.', { exact: true }).waitFor({ timeout: 10_000 })
    await expect.poll(async () => await page.getByRole('combobox').count(), { timeout: 5_000 }).toBe(0)
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()

    // Sign one account out: its label and route tombstone stay, the other account does not move.
    await accountRow(region, 'a***@example.com').getByRole('button', { name: 'Sign out', exact: true }).click()
    const logout = await signInDialog(page, 'Sign out of a***@example.com?')
    expect(await logout.textContent()).toContain('openai-codex')
    await logout.getByRole('button', { name: 'Sign out', exact: true }).click()
    await expect.poll(async () => await accountRow(region, 'a***@example.com').getByText('Signed out', { exact: true }).count(), {
      timeout: 20_000,
    }).toBe(1)
    await expect.poll(async () => await region.getByText('b***@example.com', { exact: true }).count(), { timeout: 5_000 })
      .toBeGreaterThan(0)
    expect(await region.textContent()).toContain('b***@example.com')

    // A cancelled re-authentication leaves the account signed out.
    await accountRow(region, 'a***@example.com').getByRole('button', { name: 'Sign in', exact: true }).click()
    login = await signInDialog(page, 'Sign in with ChatGPT')
    await login.getByRole('button', { name: 'Device code login (headless)', exact: true }).click()
    await login.getByText('CODE-3', { exact: true }).waitFor({ timeout: 20_000 })
    await login.getByRole('button', { name: 'Cancel', exact: true }).click()
    const cancelled = page.getByRole('dialog', { name: 'Sign-in cancelled', exact: true })
    await cancelled.waitFor({ timeout: 20_000 })
    expect(await cancelled.textContent()).toContain('The sign-in attempt was cancelled.')
    await cancelled.getByRole('button', { name: 'Close', exact: true }).first().click()
    await expect.poll(async () => await cancelled.count(), { timeout: 10_000 }).toBe(0)
    await expect.poll(async () => await accountRow(region, 'a***@example.com').getByText('Signed out', { exact: true }).count(), {
      timeout: 5_000,
    }).toBe(1)

    // A token exchange that yields no account identity fails closed with Host copy,
    // never the provider's own diagnostic or any token value.
    await region.getByRole('button', { name: 'Add account', exact: true }).click()
    login = await signInDialog(page, 'Sign in with ChatGPT')
    await login.getByText('Select OpenAI Codex login method:', { exact: true }).waitFor({ timeout: 20_000 })
    await login.getByRole('button', { name: 'Device code login (headless)', exact: true }).click()
    await expect.poll(async () => double.attempts(), { timeout: 20_000 }).toBe(4)
    login = await signInDialog(page, 'Sign-in failed')
    const failureText = await login.textContent()
    expect(failureText).toContain('The account operation was refused.')
    expect(failureText).not.toContain('Failed to extract accountId')
    expect(failureText).not.toContain('accepted-token')
    expect(failureText).not.toContain('refresh-noidentity')
    await login.getByRole('button', { name: 'Close', exact: true }).first().click()

    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
    // The double answered exactly the four device-code attempts this chain started.
    expect(double.attempts()).toBe(4)
  }, 180_000)

  it('keeps the fixture inventory closed', async () => {
    if (MODE === 'record') return
    await assertFixtureInventory(SNAPSHOT_DIR, ['accounts.expected.md', 'device-code.expected.md'])
  })
})
