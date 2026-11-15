/**
 * Authorization flows for the pi-ai providers that ship a login, one flow per
 * credential account.
 *
 * This is the whole of the translation between the harness's neutral
 * notice/prompt vocabulary and pi-ai's `AuthInteraction`; nothing above it
 * knows which library ran the conversation. A flow writes exactly one account
 * record: the grant pi-ai produces is staged in memory, checked against the
 * account being re-authenticated, and committed through the credential seam's
 * exclusive write, so pi-ai stays the single writer of its grant format while
 * the seam stays the single writer of the record.
 *
 * @module dsh-llm-pi-ai/login
 */

import type { AuthEvent, AuthPrompt, AuthType, Provider } from '@earendil-works/pi-ai'
import type { Context } from '@deepseek-ai/cordis'
import type {
  AuthorizationFlow, AuthorizationMethod, AuthorizationPrompt, AuthorizationSession,
} from '@deepseek-ai/dsh-authorization'
import { isCredentialKeySegment } from '@deepseek-ai/dsh-credentials'
import { LlmError } from '@deepseek-ai/dsh-llm'
import {
  bindingOfIdentity, credentialIdentity, grantStateOf, recordForLogin, recordKeyFor, stagingCredentialStore,
} from './auth.ts'
import type { LoginCommitExpectation } from './auth.ts'
import type { PiAiAuthInjection } from './adapter.ts'
import { catalogProvider, catalogProviderIds } from './catalog.ts'
import { createModels } from './models.ts'

/**
 * Catalog providers whose OAuth login this adapter does not offer. pi-ai's Sign
 * in with ChatGPT (`openai`) identifies the installation to OpenAI with a
 * stable UUID that the app supplies through `LoginOptions.getDeviceId`, and it
 * refuses to start without one. The harness keeps no installation ID meant for
 * a third-party account sign-in, so the route signs in with an API key.
 */
const UNSERVED_OAUTH: ReadonlySet<string> = new Set(['openai'])

/**
 * The login methods one catalog provider offers.
 *
 * A method appears only when pi-ai can actually run it: `oauth` carries a
 * `login` that runs without app-supplied login options except for the
 * providers in {@link UNSERVED_OAUTH}, while an api-key method has one only
 * when the provider collects its key interactively — which every installed one
 * currently does, so a key is typed into pi-ai's own prompt rather than into
 * the settings form.
 * @param provider - the installed catalog provider, if pi-ai ships one.
 * @returns its methods, most preferred first; empty when it offers no login.
 */
function loginMethods(provider: Provider | undefined): AuthorizationMethod[] {
  const methods: AuthorizationMethod[] = []
  const oauth = provider === undefined || UNSERVED_OAUTH.has(provider.id) ? undefined : provider.auth.oauth
  if (oauth !== undefined) methods.push({ id: 'oauth', label: oauth.loginLabel ?? oauth.name })
  const apiKey = provider?.auth.apiKey
  if (apiKey?.login !== undefined) methods.push({ id: 'api-key', label: apiKey.name })
  return methods
}

/**
 * The login methods an account of one installed provider offers.
 * @param catalogProviderId - installed pi-ai provider id.
 * @returns its methods, most preferred first; empty when it offers no login.
 */
export function accountLoginMethods(catalogProviderId: string): AuthorizationMethod[] {
  return loginMethods(catalogProvider(catalogProviderId))
}

/**
 * Restate one pi-ai login event in the seam's vocabulary.
 *
 * A device-code grant is the one event carrying two things the human needs at
 * once — where to go and what to type there — which is why the neutral notice
 * has a `code` beside its `url` rather than folding the code into the message.
 * @param event - what pi-ai reported.
 * @param session - the attempt to report it to.
 */
function relay(event: AuthEvent, session: AuthorizationSession): void {
  switch (event.type) {
    case 'info': {
      const link = event.links?.[0]
      session.notify({ message: event.message, ...link === undefined ? {} : { url: link.url } })
      return
    }
    case 'auth_url':
      session.notify({
        message: event.instructions ?? 'Open this page to continue signing in.',
        url: event.url,
      })
      return
    case 'device_code':
      session.notify({
        message: 'Enter this code on the verification page to finish signing in.',
        url: event.verificationUri,
        code: event.userCode,
      })
      return
    case 'progress':
      session.notify({ message: event.message })
      return
    default:
      // pi-ai's event union is open to new members: a build that meets one it
      // does not know still shows the human that something is happening rather
      // than going silent mid-login.
      session.notify({ message: 'Signing in…' })
  }
}

/**
 * Restate one pi-ai prompt in the seam's vocabulary.
 *
 * `manual_code` becomes a plain text question because the difference pi-ai
 * draws — a code the human copies from a browser rather than a value they know
 * — changes nothing a surface renders. Its own `signal` is carried through, and
 * that is the part which matters: it is how a flow racing a typed code against
 * a browser callback withdraws the losing question.
 * @param prompt - what pi-ai asked.
 * @returns the neutral prompt to put to the human.
 */
function restate(prompt: AuthPrompt): AuthorizationPrompt {
  const signal = prompt.signal === undefined ? {} : { signal: prompt.signal }
  switch (prompt.type) {
    case 'select':
      return { ...signal, kind: 'select', message: prompt.message, options: prompt.options }
    case 'secret':
      return {
        ...signal,
        kind: 'secret',
        message: prompt.message,
        ...prompt.placeholder === undefined ? {} : { placeholder: prompt.placeholder },
      }
    default:
      return {
        ...signal,
        kind: 'text',
        message: prompt.message,
        ...prompt.placeholder === undefined ? {} : { placeholder: prompt.placeholder },
      }
  }
}

/** The host facts one account flow is built with. */
export interface AccountFlowOptions {
  /** Credential account the flow writes. Its key is the record this flow may commit. */
  readonly accountRef: string
  /** Installed catalog provider the account belongs to; pi-ai runs its login. */
  readonly catalogProvider: string
  /** Injectable credential store and ambient context. */
  readonly auth: PiAiAuthInjection
  /**
   * Whether the login must produce a credential with a stable vendor account
   * identity. Required for an additional account, whose reference is bound to
   * that identity; a provider's default account keeps the generic behavior.
   */
  readonly requireIdentity?: boolean
}

/**
 * Register the authorization flow of one credential account.
 *
 * The flow commits only after the grant is staged and re-validated inside the
 * credential store's exclusive write, so a logout or a competing sign-in from
 * another process cannot be overwritten silently; see {@link assertLoginCommit}
 * for the ordering rules.
 * @param ctx - the plugin context carrying `ctx.authorization` and `ctx.credentials`.
 * @param options - the account, its installed provider, and the injectables.
 * @returns the flow's disposer.
 * @throws Error when the account reference cannot address a record or the
 *   provider ships no login.
 */
export function registerAccountFlow(ctx: Context, options: AccountFlowOptions): () => void {
  const { accountRef, catalogProvider: catalogProviderId } = options
  if (!isCredentialKeySegment(accountRef)) {
    throw new LlmError(
      `llm-pi-ai: account "${accountRef}" cannot address a credential record`, 'UNSTORABLE_PROVIDER_ID')
  }
  const provider = catalogProvider(catalogProviderId)
  const methods = loginMethods(provider)
  if (provider === undefined || methods.length === 0) {
    throw new LlmError(
      `llm-pi-ai: installed provider "${catalogProviderId}" ships no login, so account "${accountRef}" cannot be`
      + ' authorized', 'LOGIN_NOT_OFFERED')
  }
  const [first, ...rest] = methods as [AuthorizationMethod, ...AuthorizationMethod[]]
  const flow: AuthorizationFlow = {
    key: recordKeyFor(accountRef),
    label: provider.name,
    methods: [first, ...rest],
    async run(session) {
      const credentials = ctx.get('credentials')
      if (credentials === undefined) {
        throw new LlmError(
          'llm-pi-ai: this composition mounts no credentials service, so there is nowhere to store the'
          + ' credential a sign-in produces; mount one (dsh-credentials-local) to sign in',
          'NO_CREDENTIAL_STORE',
        )
      }
      const key = recordKeyFor(accountRef)
      const existing = await credentials.readRecord(key)
      const state = grantStateOf(existing)
      // The generation, not just presence, is the staging token: a logout or a
      // competing sign-in advances it, and the commit below refuses a staged
      // grant whose account moved while the login was running.
      const expectation: LoginCommitExpectation = {
        hadRecord: state !== undefined,
        ...state === undefined ? {} : { generation: state.generation, ...state.binding === undefined ? {} : { binding: state.binding } },
      }
      // The staging collection holds only the account being signed into: login
      // is not serving requests, and the grant it produces is committed below
      // rather than by pi-ai.
      const staging = stagingCredentialStore()
      const models = createModels({ credentials: staging, authContext: options.auth.authContext })
      models.setProvider(provider)
      // Total over the two ids declared above, and the seam only ever hands
      // back one a flow declared.
      const type: AuthType = session.method === 'oauth' ? 'oauth' : 'api_key'
      const staged = await models.login(catalogProviderId, type, {
        signal: session.signal,
        notify: (event) => { relay(event, session) },
        prompt: prompt => session.prompt(restate(prompt)),
      })
      if (options.requireIdentity === true && bindingOfIdentity(accountRef, credentialIdentity(staged)) === undefined) {
        throw new LlmError(
          'llm-pi-ai: this sign-in did not identify the vendor account, so it cannot be bound to an additional'
          + ' account reference; the staged credential was discarded',
          'ACCOUNT_IDENTITY_UNAVAILABLE',
        )
      }
      // The commit is the fence: `recordForLogin` sees the record as it stands
      // under the store's exclusive write, so the ordering rules and the
      // durable identity binding hold across processes as well as inside this
      // one. The abort check is repeated inside the callback — the point of
      // commit, after the store lock is acquired — so a cancellation that lands
      // while this attempt waits for the lock does not write the staged grant.
      await credentials.modifyRecord(key, (current) => {
        session.signal.throwIfAborted()
        return Promise.resolve(recordForLogin(current, accountRef, staged, expectation))
      })
      session.signal.throwIfAborted()
    },
  }
  return ctx.authorization.registerFlow(flow)
}

/**
 * Register the default-account flow of every installed catalog provider that
 * ships a login, so a provider can be signed into before any route names it.
 * @param ctx - the plugin context carrying `ctx.authorization`.
 * @param auth - the injectables every collection is built with.
 * @returns one disposer per registered default account, keyed by account reference.
 */
export function registerDefaultAccountFlows(ctx: Context, auth: PiAiAuthInjection): Map<string, () => void> {
  const disposers = new Map<string, () => void>()
  for (const providerId of catalogProviderIds()) {
    // Every installed catalog id is a lowercase hyphenated identifier; the
    // guard keeps a future upstream id outside the record grammar (dotted or
    // uppercase, as vendor ids elsewhere already are) from throwing in the
    // record address and failing the whole mount.
    if (!isCredentialKeySegment(providerId)) {
      ctx.logger.warn(
        'llm-pi-ai: catalog provider "%s" cannot address a credential record; its sign-in is not offered',
        providerId)
      continue
    }
    if (loginMethods(catalogProvider(providerId)).length === 0) continue
    disposers.set(providerId, registerAccountFlow(ctx, { accountRef: providerId, catalogProvider: providerId, auth }))
  }
  return disposers
}
