/**
 * Client-safe account views of the model-provider account surface.
 *
 * These types are the wire vocabulary between the Host account service and the
 * settings page. Every field is redacted: an account reference is opaque, a
 * display label is masked, and no token, grant payload, provider account id, or
 * full email address has a slot to ride in.
 *
 * @module dsh-llm-pi-ai/accounts-types
 */

import type { AccountRef, AttemptId, PromptId } from './account-ids.ts'

/** Whether a stored account can serve requests. */
export type ModelAccountStatus = 'authorized' | 'expired' | 'missing'

/** One notice a running login reported, restated in the neutral vocabulary. */
export interface ModelAccountNotice {
  /** What the human should read or do next. */
  readonly message: string
  /** Page the notice refers to, when it refers to one. */
  readonly url?: string
  /** Code the human enters on that page, for a device-code grant. */
  readonly code?: string
}

/** One selectable answer of a login prompt. */
export interface ModelAccountPromptOption {
  /** Value returned by the answer call. */
  readonly id: string
  /** Label shown to the human. */
  readonly label: string
}

/** One question a running login needs answered. */
export interface ModelAccountPrompt {
  /** Attempt-local prompt identity; answers must quote the current one. */
  readonly id: PromptId
  /** Presentation the surface chooses for the answer. */
  readonly kind: 'text' | 'secret' | 'select'
  /** What to ask. */
  readonly message: string
  /** Placeholder for a free-text answer. */
  readonly placeholder?: string
  /** Choices for a select prompt. */
  readonly options?: readonly ModelAccountPromptOption[]
}

/** Lifecycle of one login attempt. */
export type ModelAccountAttemptPhase =
  | 'starting'
  | 'waiting'
  | 'finishing'
  | 'succeeded'
  | 'failed'
  | 'cancelled'

/** One stored account as a settings surface may show it. */
export interface ModelAccountView {
  /** Opaque stable account reference; the credential record id inside the `llm-pi-ai` scope. */
  readonly accountRef: AccountRef
  /** Canonical installed provider id this account belongs to. */
  readonly catalogProvider: string
  /** Masked human label; never a token, provider account id, or full email address. */
  readonly displayLabel: string
  /** Whether the account can serve requests, is re-authable, or is signed out. */
  readonly status: ModelAccountStatus
  /** Access-token expiry in epoch milliseconds, when the stored grant records one. */
  readonly expiresAt?: number
  /**
   * Whether the stored credential carries a refresh token, so an expired access
   * token can be renewed on the next request; false for a signed-out account,
   * an api-key record, and a grant the provider issues without refresh.
   */
  readonly canRefresh?: boolean
  /** Deterministic settings route id the account's primary route uses. */
  readonly routeId: string
  /** Settings route ids currently bound to this account, primary and aliases. */
  readonly boundRoutes: readonly string[]
  /** In-flight login attempt for this account, when one is running. */
  readonly attemptId?: AttemptId
}

/** One login attempt as a settings surface may show it. */
export interface ModelAccountAttemptView {
  /** Attempt identity the other calls quote. */
  readonly attemptId: AttemptId
  /** Account being signed into. */
  readonly accountRef: AccountRef
  /** Canonical installed provider id of that account. */
  readonly catalogProvider: string
  /** Current lifecycle phase. */
  readonly phase: ModelAccountAttemptPhase
  /** Accumulated notices, oldest first; the surface renders them as a transcript. */
  readonly notices: readonly ModelAccountNotice[]
  /** The question currently blocking the flow, when one is unanswered. */
  readonly prompt?: ModelAccountPrompt
  /** Redacted terminal failure; present only in the `failed` phase. */
  readonly error?: { readonly code: string; readonly message: string }
}

/** One request to begin signing into an account. */
export interface ModelAccountStartLoginRequest {
  /** Canonical installed provider id whose login runs, for example `openai-codex`. */
  readonly catalogProvider: string
  /**
   * Existing account to re-authenticate. Omitted adds an account: the default
   * account when it is signed out, otherwise a generated additional account.
   */
  readonly accountRef?: AccountRef
  /** Method id the provider's flow declared; omitted uses the flow's first. */
  readonly method?: string
}
