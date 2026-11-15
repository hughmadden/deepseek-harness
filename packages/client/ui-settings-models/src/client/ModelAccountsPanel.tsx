/**
 * ChatGPT account management for the Models page: the signed-in accounts with
 * their redacted status and bound routes, the add/re-authenticate actions, the
 * sign-out confirmation, and the native sign-in dialog that renders the Host
 * flow's notices (page link and copyable code) and prompts.
 *
 * Every account fact arrives redacted from the Host; this surface never sees a
 * token or a stored grant. Copy comes from the Models dictionaries, and a
 * known Host error code maps to locale-owned text while an unknown one keeps
 * the Host diagnostic.
 */

import { useState } from 'react'
import type { ReactNode } from 'react'
import { Button, Modal, StateDot, useClipboardCopy } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ModelAccountAttemptView, ModelAccountView } from '@deepseek-ai/dsh-api-remotes/client'
import { accountFailureText, accountSignInKey, accountStatusHelpKey, accountStatusKey } from './model-accounts.ts'
import type {
  ModelAccountProviderChoice, ModelAccountsActions, ModelAccountsState,
} from './model-accounts.ts'
import type { ModelAccountFailure, ModelAccountLoginRequest } from './model-account-operations.ts'
import type { ModelsKey } from './locales.ts'
import styles from './ModelsSection.module.css'

/** Props of {@link ModelAccountsPanel}. */
export interface ModelAccountsPanelProps {
  /** The account snapshot hook, bound by the slot renderer. */
  useAccounts: <Selected>(
    selector: (state: ModelAccountsState) => Selected,
    equal?: (left: Selected, right: Selected) => boolean,
  ) => Selected
  /** The account actions (start/answer/cancel/logout/refresh). */
  actions: ModelAccountsActions
  /** The account-capable catalog providers, in directory order. */
  providers: readonly ModelAccountProviderChoice[]
  /** Section copy. */
  t: (key: ModelsKey) => string
  /** Write the account's model route and refresh the page; resolves to a refusal. */
  onCreateRoute: (account: ModelAccountView) => Promise<ModelAccountFailure | undefined>
}

/** The account status dot's tone. */
const STATUS_TONES: Record<ModelAccountView['status'], 'done' | 'warning' | 'idle'> = {
  authorized: 'done',
  expired: 'warning',
  missing: 'idle',
}

/**
 * Whether a Host-supplied link is safe to hand the browser: only HTTP(S)
 * pages, never a scheme that can execute in this document.
 * @param url - the notice's page address.
 * @returns the address to open, or undefined when it is not a page.
 */
export function pageLink(url: string | undefined): string | undefined {
  if (url === undefined) return undefined
  return url.startsWith('https://') || url.startsWith('http://') ? url : undefined
}

/** Open one page in a new tab without giving it this document's opener. */
function openPage(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer')
}

/** The account status line shared by the account list and a provider route card. */
export function AccountStatus({ account, t }: {
  account: ModelAccountView
  t: (key: ModelsKey) => string
}): ReactNode {
  const key = accountStatusKey(account)
  /* v8 ignore next -- a listed account always has a status */
  if (key === undefined) return null
  const help = accountStatusHelpKey(account)
  return (
    <span className={styles['accountStatus']} data-status={account.status} title={help === undefined ? undefined : t(help)}>
      <StateDot state={STATUS_TONES[account.status]} />
      <span>{t(key)}</span>
    </span>
  )
}

/** One copyable value with the primitive's localized success feedback. */
function CopyValue({ text, label, copiedLabel }: {
  text: string
  label: string
  copiedLabel: string
}): ReactNode {
  const { copied, onCopy } = useClipboardCopy(text)
  return (
    <button type="button" className={styles['linkButton']} onClick={onCopy}>
      {copied ? copiedLabel : label}
    </button>
  )
}

/** One Host flow notice: its message plus the page and code it names. */
function NoticeRow({ notice, t }: {
  notice: { readonly message: string; readonly url?: string; readonly code?: string }
  t: ModelAccountsPanelProps['t']
}): ReactNode {
  const url = pageLink(notice.url)
  return (
    <li className={styles['accountNotice']}>
      <p className={styles['accountNoticeText']}>{notice.message}</p>
      {url === undefined ? null : (
        <div className={styles['accountNoticeActions']}>
          <Button variant="outline" onClick={() => { openPage(url) }}>{t('accountLoginOpen')}</Button>
          <CopyValue text={url} label={t('accountLoginCopyLink')} copiedLabel={t('accountLoginCopied')} />
        </div>
      )}
      {notice.code === undefined ? null : (
        <div className={styles['accountNoticeCode']}>
          <span className={styles['fieldLabel']}>{t('accountLoginCode')}</span>
          <code className={styles['accountCode']}>{notice.code}</code>
          <CopyValue text={notice.code} label={t('accountLoginCopyCode')} copiedLabel={t('accountLoginCopied')} />
        </div>
      )}
    </li>
  )
}

/** The answer form for one prompt; keyed by prompt id so a new question starts blank. */
function PromptForm({ attempt, answering, t, onAnswer }: {
  attempt: ModelAccountAttemptView
  answering: boolean
  t: ModelAccountsPanelProps['t']
  onAnswer: (answer: string) => void
}): ReactNode {
  const [value, setValue] = useState('')
  const prompt = attempt.prompt
  /* v8 ignore next -- the dialog renders this only while a prompt is outstanding */
  if (prompt === undefined) return null
  if (prompt.kind === 'select') {
    return (
      <div className={styles['accountPrompt']}>
        <p className={styles['accountNoticeText']}>{prompt.message}</p>
        <div className={styles['accountNoticeActions']}>
          {(prompt.options ?? []).map(option => (
            <Button key={option.id} variant="outline" disabled={answering} onClick={() => { onAnswer(option.id) }}>
              {option.label}
            </Button>
          ))}
        </div>
      </div>
    )
  }
  return (
    <form
      className={styles['accountPrompt']}
      onSubmit={(event) => {
        event.preventDefault()
        if (value.length > 0 && !answering) onAnswer(value)
      }}
    >
      <p className={styles['accountNoticeText']}>{prompt.message}</p>
      <input
        className={styles['input']}
        type={prompt.kind === 'secret' ? 'password' : 'text'}
        value={value}
        placeholder={prompt.placeholder ?? t('accountLoginPromptPlaceholder')}
        aria-label={prompt.message}
        autoComplete="off"
        disabled={answering}
        onChange={(event) => { setValue(event.target.value) }}
      />
      <Button variant="primary" type="submit" disabled={answering || value.length === 0}>
        {t('accountLoginSubmit')}
      </Button>
    </form>
  )
}

/** The sign-in dialog's title for the attempt's current state. */
function loginTitle(state: ModelAccountsState, t: ModelAccountsPanelProps['t']): string {
  const attempt = state.attempt
  if (state.failure !== undefined || attempt?.phase === 'failed') return t('accountLoginFailureTitle')
  if (attempt?.phase === 'cancelled') return t('accountLoginCancelledTitle')
  return t('accountLoginTitle')
}

/** The sign-in dialog's current failure text, if it has one. */
function loginFailure(state: ModelAccountsState, t: ModelAccountsPanelProps['t']): string | undefined {
  if (state.failure !== undefined) return accountFailureText(state.failure, t)
  if (state.attempt?.phase === 'failed') {
    return state.attempt.error === undefined
      ? t('accountLoginFailed')
      : accountFailureText(state.attempt.error, t)
  }
  return undefined
}

/** The sign-in dialog, driven entirely by the Host attempt's phases and notices. */
function AccountLoginDialog({ state, actions, t }: {
  state: ModelAccountsState
  actions: ModelAccountsActions
  t: ModelAccountsPanelProps['t']
}): ReactNode {
  const attempt = state.attempt
  const failure = loginFailure(state, t)
  const closed = (): void => { actions.dismissAttempt() }
  const settledFailure = state.failure !== undefined && attempt === undefined
  const waiting = attempt?.phase === 'waiting'
  const routeFailure = attempt?.phase === 'succeeded' && state.failure !== undefined
  const cancelLabel = t('accountLoginCancel')
  return (
    <Modal
      open
      onClose={closed}
      title={loginTitle(state, t)}
      closeLabel={t('accountLoginClose')}
      className={styles['deleteDialog'] as string}
      footer={(
        <>
          {waiting
            ? (
              <Button variant="outline" disabled={state.cancelling} onClick={() => { void actions.cancelLogin() }}>
                {cancelLabel}
              </Button>
            )
            : (
              <Button variant="outline" data-modal-autofocus onClick={closed}>{t('accountLoginClose')}</Button>
            )}
          {settledFailure || attempt?.phase === 'failed'
            ? (
              <Button variant="primary" disabled={state.starting} onClick={() => { void actions.retry() }}>
                {t('accountLoginRetry')}
              </Button>
            )
            : null}
          {routeFailure
            ? (
              <Button variant="primary" disabled={state.finishing} onClick={() => { void actions.retryFinish() }}>
                {t('accountLoginRetry')}
              </Button>
            )
            : null}
        </>
      )}
    >
      {failure === undefined ? null : <p role="alert" className={styles['error']}>{failure}</p>}
      {attempt === undefined
        ? state.starting ? <p className={styles['accountProgress']}>{t('accountLoginStarting')}</p> : null
        : (
          <>
            {attempt.phase === 'starting' ? <p className={styles['accountProgress']}>{t('accountLoginStarting')}</p> : null}
            {attempt.phase === 'waiting'
              ? (
                <>
                  <p className={styles['advancedHint']}>{t('accountLoginWaiting')}</p>
                  <ol className={styles['accountNotices']}>
                    {attempt.notices.map((notice, index) => (
                      // Notices are append-only flow steps, so their position is their identity.
                      <NoticeRow key={index} notice={notice} t={t} />
                    ))}
                  </ol>
                  {attempt.prompt === undefined
                    ? null
                    : (
                      <PromptForm
                        key={attempt.prompt.id}
                        attempt={attempt}
                        answering={state.answering}
                        t={t}
                        onAnswer={(answer) => { void actions.answerPrompt(answer) }}
                      />
                    )}
                </>
              )
              : null}
            {attempt.phase === 'finishing' || state.finishing
              ? <p className={styles['accountProgress']}>{t('accountLoginFinishing')}</p>
              : null}
            {attempt.phase === 'cancelled' ? <p className={styles['advancedHint']}>{t('accountLoginCancelled')}</p> : null}
          </>
        )}
    </Modal>
  )
}

/** Confirm one account's local sign-out, naming the routes that will stop working. */
function AccountLogoutDialog({ account, busy, failure, t, onCancel, onConfirm }: {
  account: ModelAccountView
  busy: boolean
  failure: string | undefined
  t: ModelAccountsPanelProps['t']
  onCancel: () => void
  onConfirm: () => void
}): ReactNode {
  const routes = account.boundRoutes.join(', ')
  return (
    <Modal
      open
      onClose={() => { if (!busy) onCancel() }}
      title={t('accountLogoutTitle').replace('{account}', () => account.displayLabel)}
      closeLabel={t('accountLoginClose')}
      className={styles['deleteDialog'] as string}
      footer={(
        <>
          <Button variant="outline" data-modal-autofocus disabled={busy} onClick={onCancel}>{t('cancel')}</Button>
          <Button variant="outline" disabled={busy} onClick={onConfirm}>
            {busy ? t('accountLogoutBusy') : t('accountLogoutConfirm')}
          </Button>
        </>
      )}
    >
      <p className={styles['accountNoticeText']}>
        {t('accountLogoutDescription').replace('{account}', () => account.displayLabel)}
      </p>
      {account.boundRoutes.length === 0
        ? null
        : (
          <p className={styles['notice']}>
            {t('accountLogoutRoutes').replace('{routes}', () => routes)}
          </p>
        )}
      {failure === undefined ? null : <p role="alert" className={styles['error']}>{failure}</p>}
    </Modal>
  )
}

/**
 * Render the Models page's ChatGPT account block, its sign-in dialog, and the
 * sign-out confirmation.
 * @param props - the account snapshot hook, actions, provider choices, and copy.
 * @returns the account block.
 */
export function ModelAccountsPanel(props: ModelAccountsPanelProps): ReactNode {
  const { actions, t, providers, useAccounts, onCreateRoute } = props
  const state = useAccounts(value => value)
  if (state.status === 'idle') actions.ensure()
  const [logoutTarget, setLogoutTarget] = useState<ModelAccountView | undefined>(undefined)
  const [routeBusy, setRouteBusy] = useState<string | undefined>(undefined)
  const [routeFailure, setRouteFailure] = useState<{ accountRef: string; failure: ModelAccountFailure } | undefined>(undefined)
  const dialogOpen = state.starting || state.attempt !== undefined || state.failure !== undefined
  const suspended = state.starting || state.attempt !== undefined || state.finishing
  // The Host names a default account for every provider that ships a login;
  // a signed-out one belongs here only when this page manages that provider's
  // accounts (its directory marks it account-capable). A stored, expired, or
  // authorized account always belongs here so its status and sign-out stay
  // reachable.
  const accountCapable = new Set(providers.map(provider => provider.catalogProvider))
  const visibleAccounts = state.accounts.filter(account => account.status !== 'missing'
    ? true
    : accountCapable.has(account.catalogProvider))

  const startLogin = (request: ModelAccountLoginRequest): void => {
    setRouteFailure(undefined)
    void actions.startLogin(request, { onSucceeded: onCreateRoute })
  }

  const createRoute = (account: ModelAccountView): void => {
    setRouteFailure(undefined)
    setRouteBusy(account.accountRef)
    void onCreateRoute(account)
      .then((failure) => {
        if (failure !== undefined) setRouteFailure({ accountRef: account.accountRef, failure })
      })
      .finally(() => { setRouteBusy(undefined) })
  }

  const logoutFailure = logoutTarget === undefined
    ? undefined
    : state.logoutFailure?.accountRef === logoutTarget.accountRef
      ? accountFailureText(state.logoutFailure.failure, t)
      : undefined

  return (
    <section className={styles['accountBlock']} aria-label={t('accountsTitle')}>
      <div className={styles['accountBlockHead']}>
        <span className={styles['accountBlockTitle']}>{t('accountsTitle')}</span>
        <span className={styles['accountBlockIntro']}>{t('accountsIntro')}</span>
      </div>
      {state.status === 'loading' && state.accounts.length === 0
        ? <p className={styles['advancedHint']}>{t('accountsLoading')}</p>
        : null}
      {state.status === 'error'
        ? (
          <p className={styles['error']}>
            {t('accountsLoadFailed')}
            {state.error === null ? null : `: ${state.error}`}
            {' '}
            <button type="button" className={styles['linkButton']} onClick={() => { void actions.refresh() }}>
              {t('retry')}
            </button>
          </p>
        )
        : null}
      {state.status === 'ready' && visibleAccounts.length === 0
        ? <p className={styles['advancedHint']}>{t('accountsEmpty')}</p>
        : null}
      {visibleAccounts.length === 0
        ? null
        : (
          <ul className={styles['accountRows']}>
            {visibleAccounts.map(account => (
              <li key={account.accountRef} className={styles['accountRow']}>
                <div className={styles['accountHead']}>
                  <span className={styles['accountLabel']}>{account.displayLabel}</span>
                  <AccountStatus account={account} t={t} />
                  {state.logoutBusy === account.accountRef ? <span className={styles['advancedHint']}>{t('accountLogoutBusy')}</span> : null}
                </div>
                <p className={styles['accountRoutes']}>
                  {account.boundRoutes.length === 0
                    ? t('accountNoRoute')
                    : t('accountRoutes').replace('{routes}', () => account.boundRoutes.join(', '))}
                </p>
                {routeFailure?.accountRef === account.accountRef && routeBusy === undefined
                  ? <p role="alert" className={styles['error']}>{accountFailureText(routeFailure.failure, t)}</p>
                  : null}
                <div className={styles['accountActions']}>
                  <button
                    type="button"
                    className={styles['secondaryButton']}
                    disabled={suspended || routeBusy !== undefined}
                    onClick={() => {
                      startLogin({ catalogProvider: account.catalogProvider, accountRef: account.accountRef })
                    }}
                  >
                    {t(accountSignInKey(account))}
                  </button>
                  {account.boundRoutes.length === 0 && account.status !== 'missing'
                    ? (
                      <button
                        type="button"
                        className={styles['secondaryButton']}
                        disabled={suspended || routeBusy !== undefined}
                        onClick={() => { createRoute(account) }}
                      >
                        {routeBusy === account.accountRef ? t('accountCreatingRoute') : t('accountCreateRoute')}
                      </button>
                    )
                    : null}
                  {account.status === 'missing'
                    ? null
                    : (
                      <button
                        type="button"
                        className={styles['dangerButton']}
                        disabled={suspended || state.logoutBusy !== undefined}
                        onClick={() => { setLogoutTarget(account) }}
                      >
                        {t('accountSignOut')}
                      </button>
                    )}
                </div>
              </li>
            ))}
          </ul>
        )}
      {providers.length === 0
        ? null
        : (
          <div className={styles['accountAddRow']}>
            {providers.map(provider => (
              <button
                key={provider.catalogProvider}
                type="button"
                className={styles['secondaryButton']}
                disabled={suspended}
                onClick={() => { startLogin({ catalogProvider: provider.catalogProvider }) }}
              >
                {providers.length === 1
                  ? t('accountAdd')
                  : t('accountAddFor').replace('{provider}', () => provider.displayName)}
              </button>
            ))}
          </div>
        )}
      {dialogOpen ? <AccountLoginDialog state={state} actions={actions} t={t} /> : null}
      {logoutTarget === undefined
        ? null
        : (
          <AccountLogoutDialog
            account={logoutTarget}
            busy={state.logoutBusy === logoutTarget.accountRef}
            failure={logoutFailure}
            t={t}
            onCancel={() => { setLogoutTarget(undefined) }}
            onConfirm={() => {
              void actions.logout(logoutTarget.accountRef).then((failure) => {
                if (failure === undefined) setLogoutTarget(undefined)
              })
            }}
          />
        )}
    </section>
  )
}
