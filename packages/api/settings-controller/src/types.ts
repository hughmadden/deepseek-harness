/**
 * Browser-safe failure vocabulary of the configuration surfaces this package
 * serves, plus the account wire views owned by the pi-ai adapter.
 *
 * The views are re-exported rather than re-declared: an adapter that writes an
 * account record owns its wire vocabulary, and this carrier only forwards it to
 * the Remote client so the owning package keeps one definition. Both source
 * modules are browser-safe — no Node API, no pi-ai runtime import — so a Client
 * compilation face resolves types without evaluating provider code.
 *
 * @module @deepseek-ai/dsh-api-settings-controller/types
 */

export type {
  ModelAccountAttemptPhase,
  ModelAccountAttemptView,
  ModelAccountNotice,
  ModelAccountPrompt,
  ModelAccountPromptOption,
  ModelAccountStartLoginRequest,
  ModelAccountStatus,
  ModelAccountView,
} from '@deepseek-ai/dsh-llm-pi-ai/accounts-types'
export type { AccountRef, AttemptId, PromptId } from '@deepseek-ai/dsh-llm-pi-ai/account-ids'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /**
     * Every seam refusal that is not a stale write: an unregistered or malformed
     * namespace, a read-only provider, schema validation, storage.
     */
    'settings/rejected': { readonly ns: string }
    /**
     * The stored revision moved after the caller read it. Its own outcome rather
     * than an invalid request: the caller must re-read and re-apply.
     */
    'settings/conflict': { readonly ns: string; readonly expected: number; readonly actual: number }
    /**
     * The provider refused a valid credential write, for example because the
     * stored document no longer parses. The details name only the reference,
     * never the value.
     */
    'credential/rejected': { readonly ref: string }
    /** The account named by the request does not exist or cannot be addressed. */
    'model-account/unknown-account': { readonly accountRef?: string }
    /** The login attempt named by the request does not exist (a reloaded page, an expired attempt). */
    'model-account/unknown-attempt': { readonly attemptId?: string }
    /** A sign-in or sign-out for the account is already running, or the request collides with one. */
    'model-account/in-use': { readonly accountRef?: string }
    /** The answer quotes a prompt the attempt no longer waits on. */
    'model-account/stale-prompt': { readonly attemptId?: string }
    /** The login completed for a different vendor account than the one bound to the account reference. */
    'model-account/identity-mismatch': { readonly accountRef?: string }
    /** The stored account moved (signed out, or signed in again) while the login was running. */
    'model-account/account-changed': { readonly accountRef?: string }
    /** The account is signed out; an account-bound route never falls back to ambient provider credentials. */
    'model-account/signed-out': { readonly accountRef?: string }
    /** The account/login operation was refused for another reason; the message is Host-authored. */
    'model-account/rejected': { readonly accountRef?: string }
    /** No model account service is mounted in this composition. */
    'model-account/unavailable': Record<string, never>
  }
}

/** Confirmation that the settings document was handed to the native editor. */
export interface SettingsDocumentOpenValue {
  readonly opened: true
}
