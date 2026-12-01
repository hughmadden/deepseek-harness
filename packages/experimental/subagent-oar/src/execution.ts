/**
 * The experimental OAR native step executor: one preset-scoped Agent step
 * executor that drives Claude stream-json or Antigravity ACP sessions through
 * OAR while the default loop keeps identity, turn/step boundaries, the
 * durable inbox, status, cancellation, and teardown.
 *
 * The native CLI owns authentication, its own agent loop, tools, and context.
 * DSH records the surface the loop admits (user messages it claims) and this
 * executor's settlement evidence (the final assistant message, the native
 * binding, dispatch markers, and the native system instruction text). It never
 * makes a DSH model request.
 *
 * @module @deepseek-ai/dsh-experimental-subagent-oar/execution
 */

import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {
  Agent,
  AgentStepExecutionInput,
  AgentStepExecutionOutcome,
  AgentStepExecutor,
} from '@deepseek-ai/dsh-agent'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { Session as DshSession } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { assertPositiveFinite } from '@deepseek-ai/dsh-subagent'
import {
  defaultRuntimes,
  serveMcpTools,
  type AvailableInstallation,
  type HostTool,
  type InstallationSnapshot,
  type Runtime,
  type Session as OarSession,
  type SessionOptions,
  type TurnOutcome,
} from '@botiverse/oar'
import { awaitTurnEnd } from '@botiverse/oar/observe'
import { wrapAgyMcp } from './agy-mcp.ts'
import {
  NATIVE_EXECUTION_EVENT_VERSION,
  bindingMatchesConfig,
  nativeOarProjectionDefinition,
  readNativeBinding,
  reconcileNativeInputs,
  surfaceUserContent,
  type NativeAgentBinding,
  type NativeDispatchState,
  type NativeInputDispatch,
  type NativeOarExecutionState,
} from './native-events.ts'

export const name = 'experimental-subagent-oar-execution'

/** Native non-interactive permission modes the OAR Claude adapter accepts. */
export const NATIVE_CLAUDE_PERMISSION_MODES = ['dontAsk', 'acceptEdits', 'plan'] as const

/** Ambient environment names that route native billing away from the authenticated instance. */
export const AMBIENT_NATIVE_AUTH_ENV: readonly string[] = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_PROFILE',
  'AWS_REGION',
  'AWS_DEFAULT_REGION',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
]

/** One explicit configured Claude instance and execution policy. */
export interface Config {
  /** Host-configured instance alias; evidence only, never an account identity. */
  readonly instance: string
  /** Absolute native `claude` executable path. */
  readonly executable: string
  /** Absolute authenticated CLAUDE_CONFIG_DIR, or null to delete it and use native defaults. */
  readonly configDir: string | null
  /** Explicit native non-interactive permission mode; never OAR's silent bypass default. */
  readonly permissionMode: typeof NATIVE_CLAUDE_PERMISSION_MODES[number]
  /**
   * Whether the selected live Claude configuration (settings, hooks, plugins,
   * extra MCP servers) is loaded. No default: a deployment must choose
   * explicitly because `include` can run user hooks outside the temp working
   * directory. Interactive permission prompts are disabled separately.
   */
  readonly userConfiguration: 'include' | 'exclude'
  /** Native model id; omission uses the CLI default under the selected user-configuration policy. */
  readonly model?: string
  /** Native reasoning effort; omission uses the CLI default under the selected user-configuration policy. */
  readonly effort?: string
  /**
   * Permit ambient API-key and cloud credential environment variables to reach
   * the native CLI. Defaults to false: known key/spend routes are removed so the
   * selected authenticated instance stays first-party. Setting true is an
   * explicit deployment opt-in and also relaxes the first-party auth check.
   */
  readonly allowAmbientCredentials?: boolean
  /** Optional native turn deadline after startup, in milliseconds. */
  readonly timeoutMs?: number
  /** Evidence provider label recorded on the native assistant message. */
  readonly evidenceProvider?: string
  /**
   * Host-only extra built-in tool rules to pre-approve, for example a narrow
   * `Bash(pnpm test:*)`. Served Team MCP tools are added automatically and must
   * not be repeated here. Defaults to no built-in rules; wildcards, bare `Bash`,
   * and ambient MCP patterns are rejected.
   */
  readonly nativeToolAllowlist?: string[]
}

type ConfigInput = Omit<Config, 'configDir'> & { readonly configDir?: string | null }

const ClaudeConfig: z<Config> = z.transform<z<ConfigInput>, Config>(z.object({
  instance: z.string().min(1).required(),
  executable: z.string().min(1).required(),
  configDir: z.union([z.string().min(1), z.const(null)]),
  permissionMode: z.union([...NATIVE_CLAUDE_PERMISSION_MODES]).required(),
  userConfiguration: z.union([z.const('include'), z.const('exclude')]).required(),
  model: z.string().min(1),
  effort: z.string().min(1),
  allowAmbientCredentials: z.boolean().default(false),
  timeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS),
  evidenceProvider: z.string().min(1).default('native-claude'),
  nativeToolAllowlist: z.array(z.string().min(1)).required(false),
}), (config) => {
  // Schemastery's required() rejects null as well as omission.
  if (config.configDir === undefined) throw new Error('configDir must be explicitly null or an absolute path')
  return { ...config, configDir: config.configDir }
})

/** Native Antigravity policy; the CLI owns its existing login and configuration. */
export interface AgyConfig {
  readonly runtime: 'antigravity'
  readonly instance: string
  readonly executable: string
  readonly permissionMode: 'dangerously-skip-permissions'
  readonly model: 'gemini-4-neon'
  readonly effort: 'high' | 'xhigh'
  readonly timeoutMs?: number
}

/** Runtime-specific configuration accepted by the shared native executor. */
export type ExecutionConfig = Config | AgyConfig

/** Loader configuration retains the historical Claude form without a runtime tag. */
export const Config: z<ExecutionConfig> = z.intersect([
  z.transform(z.any(), (raw: unknown) => {
    if (typeof raw !== 'object' || raw === null) throw new Error('native execution config must be an object')
    const fields = Object.keys(raw)
    if ('runtime' in raw) {
      if (raw.runtime !== 'antigravity') throw new Error('unsupported native runtime')
      const allowed = new Set(['runtime', 'instance', 'executable', 'permissionMode', 'model', 'effort', 'timeoutMs'])
      if (fields.some(field => !allowed.has(field))) throw new Error('Antigravity config contains unsupported fields')
    }
    return {}
  }),
  z.union([
    z.object({
      runtime: z.const('antigravity').required(),
      instance: z.string().min(1).required(),
      executable: z.string().min(1).required(),
      permissionMode: z.const('dangerously-skip-permissions').required(),
      model: z.const('gemini-4-neon').required(),
      effort: z.union([z.const('high'), z.const('xhigh')]).required(),
      timeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS),
    }),
    ClaudeConfig,
  ]),
])

function isAgy(config: object): config is AgyConfig {
  return 'runtime' in config && config.runtime === 'antigravity'
}

/** MCP content returned by one host-served native tool. */
export type NativeToolContent = { readonly type: 'text'; readonly text: string }

/** One host-served tool the native runtime sees over MCP. */
export interface NativeToolDescriptor {
  /** MCP tool name; the runtime may prefix it with the server name. */
  readonly name: string
  readonly description: string
  /** Object-rooted JSON Schema passed to the runtime unchanged. */
  readonly inputSchema: Readonly<Record<string, unknown>>
  /** MCP annotations passed through unchanged. */
  readonly annotations?: {
    readonly title?: string
    readonly readOnlyHint?: boolean
    readonly destructiveHint?: boolean
    readonly idempotentHint?: boolean
    readonly openWorldHint?: boolean
  }
  /**
   * Run one tool call. Identity must be closed over by the contributor, never
   * read from the model-supplied input. A thrown error becomes an MCP error.
   */
  handler(
    input: Readonly<Record<string, unknown>>,
    context: { readonly signal: AbortSignal },
  ): Promise<string | { readonly content: readonly NativeToolContent[]; readonly isError?: boolean }>
}

/**
 * Contributions a native-runtime business plugin registers in the same Agent
 * preset group as the executor. Every method receives the exact live Agent;
 * the contributor fails closed (`undefined` / `[]`) when it has no authority.
 */
export interface NativeExecutionContext {
  /**
   * Extra native system-prompt text for this exact Agent. Re-sent on resume.
   * @param agent - the exact live Agent whose step is starting.
   * @returns the appended native system prompt, or undefined for none.
   */
  systemPrompt?(agent: Agent): string | undefined
  /**
   * MCP server instructions for this exact Agent.
   * @param agent - the exact live Agent whose step is starting.
   * @returns the MCP initialize instructions, or undefined for none.
   */
  instructions?(agent: Agent): string | undefined
  /**
   * Tools served over MCP for this exact Agent.
   * @param agent - the exact live Agent whose step is starting.
   * @returns the tool descriptors bound to this Agent, possibly empty.
   */
  tools?(agent: Agent): readonly NativeToolDescriptor[]
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /**
     * Native-runtime contributions contributed by a business plugin in the
     * same isolated preset group. The executor consumes it for one exact
     * Agent; it is never registered in the host realm.
     */
    nativeExecutionContext: NativeExecutionContext
  }
}

/** A safe, structured native-execution failure with no native cause text. */
export class NativeExecutionError extends Error {
  constructor(
    readonly stage: 'installation' | 'startup' | 'resume' | 'dispatch' | 'turn' | 'timeout' | 'ambiguous' | 'disposed',
    readonly category: string,
  ) {
    super(`OAR native execution failed (stage: ${stage}; category: ${category})`)
    this.name = 'NativeExecutionError'
  }
}

/** One admitted native activation: the process session and its served tools. */
/** Served Team endpoint plus the exact tool names the CLI must pre-approve. */
interface ServedNativeTools {
  readonly server: NonNullable<SessionOptions['mcpServers']>[number]
  close(): Promise<void>
  readonly serverName: string
  readonly toolNames: readonly string[]
}

interface NativeActivation {
  readonly session: OarSession
  readonly served?: ServedNativeTools
}

/**
 * Await one acquisition step until it settles or the caller cancels. A late
 * resolved resource is handed to `onLate` for disposal, so a gated native open
 * cannot leak after cancellation or executor disposal.
 * @param operation - the acquisition promise.
 * @param signal - caller cancellation fused with executor disposal.
 * @param onLate - cleanup for a value that arrives after cancellation.
 * @returns the operation result when it wins the race.
 */
async function raceCancellation<T>(
  operation: Promise<T>,
  signal: AbortSignal,
  onLate: (value: T) => Promise<void> | void,
  timeoutMs?: number,
): Promise<T> {
  let cancelled = false
  const wasCancelled = (): boolean => cancelled
  const stops: Array<() => void> = []
  const interruptions: Promise<never>[] = [
    new Promise((_resolve, reject) => {
      const abort = (): void => {
        cancelled = true
        reject(nativeAbort())
      }
      signal.addEventListener('abort', abort, { once: true })
      stops.push(() => { signal.removeEventListener('abort', abort) })
    }),
  ]
  if (timeoutMs !== undefined) {
    interruptions.push(new Promise((_resolve, reject) => {
      const timer = setTimeout(() => { reject(new NativeExecutionError('timeout', 'turn-timeout')) }, timeoutMs)
      stops.push(() => { clearTimeout(timer) })
    }))
  }
  try {
    return await Promise.race([operation, ...interruptions])
  } catch (error: unknown) {
    if (wasCancelled() || error instanceof NativeExecutionError) {
      // Wait for a late resource's revocation before the host reports the step
      // stopped, bounded so a hanging acquisition cannot hold cancellation open.
      const late = operation.then(
        async (value) => { try { await onLate(value) } catch { /* late cleanup of a cancelled acquisition is best-effort */ } },
        () => {},
      )
      await Promise.race([late, new Promise<void>(resolve => setTimeout(resolve, ACQUISITION_CLEANUP_GRACE_MS))])
    }
    throw error
  } finally {
    for (const stop of stops) stop()
  }
}

/**
 * Await one native turn until it settles, the caller cancels, or the owned
 * deadline expires. The race rejects regardless of whether the native runtime
 * cooperates with an abort request.
 * @param turn - the runtime's own turn settlement.
 * @param signal - caller cancellation.
 * @param timeoutMs - optional owned turn deadline.
 * @param onStop - best-effort native stop request.
 * @returns the runtime's turn settlement when it wins.
 */
async function raceTurn<T>(
  turn: Promise<T>,
  signal: AbortSignal,
  timeoutMs: number | undefined,
  onStop: () => void,
): Promise<T> {
  if (signal.aborted) {
    onStop()
    throw nativeAbort()
  }
  const stops: Array<() => void> = []
  const interruptions: Promise<never>[] = [
    new Promise((_resolve, reject) => {
      const abort = (): void => { onStop(); reject(nativeAbort()) }
      signal.addEventListener('abort', abort, { once: true })
      stops.push(() => { signal.removeEventListener('abort', abort) })
    }),
  ]
  if (timeoutMs !== undefined) {
    interruptions.push(new Promise((_resolve, reject) => {
      const timer = setTimeout(() => {
        onStop()
        reject(new NativeExecutionError('timeout', 'turn-timeout'))
      }, timeoutMs)
      stops.push(() => { clearTimeout(timer) })
    }))
  }
  try {
    return await Promise.race([turn, ...interruptions])
  } finally {
    for (const stop of stops) stop()
  }
}

/** Longest wait for a cancelled acquisition's late resource to be revoked. */
const ACQUISITION_CLEANUP_GRACE_MS = 2_000

/** Best-effort stop that never lets a noncooperative native runtime stall the host. */
function stopNative(session: OarSession): void {
  try {
    void Promise.race([
      session.abort().catch(() => {}),
      new Promise<void>(resolve => setTimeout(resolve, 1_000)),
    ])
  } catch {
    // A synchronous abort failure is the same best-effort edge as a rejection.
  }
}

/**
 * Await one teardown step for at most a bounded grace; the resource stays
 * revoked logically even when the native runtime refuses to settle.
 * @param operation - teardown promise.
 * @param graceMs - maximum wait in milliseconds.
 */
async function boundedTeardown(operation: Promise<unknown>, graceMs = 2_000): Promise<void> {
  try {
    await Promise.race([operation, new Promise<void>(resolve => setTimeout(resolve, graceMs))])
  } catch {
    // Teardown failures are reported by their owner; the caller keeps the primary error.
  }
}

/** Build the native environment overlay: explicit directory or deletion, plus credential routing policy. */
function nativeEnvironment(config: ExecutionConfig): NonNullable<SessionOptions['env']> {
  const env: Record<string, string | null> = { CLAUDE_CONFIG_DIR: isAgy(config) ? null : config.configDir }
  if (isAgy(config)) {
    // OAR overlays process.env. Only OS/native-login location variables survive;
    // no DSH credentials, alternate provider routes, or tokens cross to ACP/tools.
    const allowed = new Set(['HOME', 'PATH', 'USER', 'LOGNAME', 'LANG', 'TZ', 'TMPDIR', 'TMP', 'TEMP',
      'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'DBUS_SESSION_BUS_ADDRESS', 'GEMINI_HOME'])
    for (const name of Object.keys(process.env)) if (!allowed.has(name) && !/^LC_[A-Z_]+$/u.test(name)) env[name] = null
  }
  if (isAgy(config) || config.allowAmbientCredentials !== true) {
    for (const name of AMBIENT_NATIVE_AUTH_ENV) env[name] = null
  }
  return env
}

/** Refuse a native instance whose own status does not establish a first-party sign-in. */
async function assertFirstPartyAuth(
  runtime: Runtime,
  installation: AvailableInstallation,
  config: ExecutionConfig,
): Promise<void> {
  if (!isAgy(config) && config.allowAmbientCredentials === true) return
  if (runtime.authStatus === undefined) throw new NativeExecutionError('installation', 'auth-status-unavailable')
  const status = await runtime.authStatus(installation, { env: nativeEnvironment(config) })
  if (status.kind !== 'logged_in') throw new NativeExecutionError('installation', 'not-logged-in')
  // The pinned Antigravity adapter asks `agy models`; it never reads credentials
  // and provides no account metadata. Refuse any other status evidence.
  if (isAgy(config)) {
    if (status.source !== 'agy models') throw new NativeExecutionError('installation', 'unverified-native-login')
    return
  }
  const account = status.account
  // OAR's Claude projection marks `claude.ai` OAuth/subscription sign-in as
  // credential "account" + metering "plan"; require exactly that affirmative
  // signal. An unknown or key-based representation is refused rather than
  // trusted by absence of a deny-list match.
  if (account === undefined
    || account.credential !== 'account'
    || account.method !== 'claude.ai'
    || account.metering !== 'plan') {
    throw new NativeExecutionError('installation', 'non-first-party-credential')
  }
}

/** Read the OAR installation for the configured instance without account I/O. */
async function probeInstallation(runtime: Runtime, config: ExecutionConfig): Promise<InstallationSnapshot> {
  let installation: InstallationSnapshot | undefined
  try {
    installation = await runtime.installation?.({
      env: { ...nativeEnvironment(config), [isAgy(config) ? 'OAR_ANTIGRAVITY_BIN' : 'OAR_CLAUDE_BIN']: config.executable },
    })
  } catch {
    // Native installation errors can quote environment values; keep the stage only.
    throw new NativeExecutionError('installation', 'probe-failed')
  }
  if (isAgy(config) && installation?.kind === 'available'
    && (installation.via !== 'executable' || installation.command !== config.executable)) {
    throw new NativeExecutionError('installation', 'executable-mismatch')
  }
  return installation ?? { kind: 'unsupported', reason: 'the runtime exposes no installation probe' }
}

/** Refuse native selection drift before dispatch and before recording successful settlement. */
function assertNativeSelection(config: ExecutionConfig, session: OarSession, stage: 'startup' | 'resume' | 'dispatch' | 'turn'): void {
  if (isAgy(config) && (session.model().value !== config.model || session.effort().value !== config.effort)) {
    throw new NativeExecutionError(stage, 'native-selection-mismatch')
  }
}

/** Whether an open error is a verified missing or unavailable native resume target. */
function resumeFailure(error: unknown): 'missing' | 'unavailable' | undefined {
  if (!(error instanceof Error)) return undefined
  if (error.name === 'SessionNotFoundError') return 'missing'
  if (error.name === 'SessionUnavailableError') return 'unavailable'
  return undefined
}

/** Convert one claimed user message's text blocks into the native prompt. */
function messageText(input: AgentStepExecutionInput): string {
  return input.messages.flatMap(message => message.content.flatMap((block) => {
    if (block.type === 'text') return [block.text]
    throw new NativeExecutionError('dispatch', 'unsupported-content')
  })).join('\n')
}

/** Append one durable dispatch marker. */
function recordDispatch(
  session: DshSession,
  messageId: MessageId,
  state: NativeDispatchState,
  options: { readonly nativeInputId?: string; readonly failure?: string } = {},
): NativeInputDispatch {
  const record: NativeInputDispatch = {
    version: NATIVE_EXECUTION_EVENT_VERSION,
    messageId,
    state,
    ...options.nativeInputId === undefined ? {} : { nativeInputId: options.nativeInputId },
    ...options.failure === undefined ? {} : { failure: options.failure },
  }
  session.append('native/input-dispatch', record)
  return record
}

/**
 * Flush the Session's durable suffix before a native write depends on it.
 * Dispatch must wait for positively acknowledged persistence: a throwing flush
 * and a flush with no participating listener both refuse to proceed, because
 * the native prompt could otherwise run without a durable acceptance record.
 * @param agent - the exact live Agent whose Session must be durable.
 * @throws {NativeExecutionError} when persistence fails or does not participate.
 */
async function flushDurableDependency(agent: Agent): Promise<void> {
  let participated: boolean
  try {
    participated = await agent.ctx.sessions.flush(agent.session)
  } catch {
    throw new NativeExecutionError('dispatch', 'persistence-failed')
  }
  if (!participated) throw new NativeExecutionError('dispatch', 'persistence-unavailable')
}

/** Map one OAR turn outcome to the step executor's outcome or a safe rejection. */
function settledOutcome(outcome: TurnOutcome): AgentStepExecutionOutcome {
  switch (outcome.kind) {
    case 'completed':
      return { kind: 'completed' }
    case 'aborted':
      throw nativeAbort()
    case 'failed':
      throw new NativeExecutionError('turn', outcome.failure)
    /* v8 ignore next -- OAR supplies the closed TurnOutcome union. */
    default:
      throw new NativeExecutionError('turn', 'unexpected-turn-outcome')
  }
}

/** One cancellation the loop turned into an aborted turn. */
function nativeAbort(): Error {
  const error = new Error('native step aborted')
  error.name = 'AbortError'
  return error
}

/** Whether an abort signal has fired; a function call keeps async cancellation visible to type-aware lint. */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted
}

/** Built-in tool names allowed without a rule argument. */
const NATIVE_BUILTIN_TOOLS = new Set(['Read', 'Grep', 'Glob', 'Edit', 'Write', 'WebFetch', 'WebSearch'])
/** One narrow Bash command rule, e.g. `Bash(pnpm test:*)`. */
const NATIVE_BASH_RULE = /^Bash\((?![*])([A-Za-z0-9._/@+:= -]{1,150})(?::\*)?\)$/u

/**
 * Normalize the host-only built-in allowlist. Served Team tools are added by
 * the executor itself, so MCP patterns, wildcards, and bare Bash are refused.
 * @param rules - deployment-provided built-in tool rules.
 * @returns sorted, de-duplicated rules for binding identity and the CLI argv.
 */
function resolveNativeToolAllowlist(rules: readonly string[] | undefined): readonly string[] {
  const normalized = new Set<string>()
  for (const raw of rules ?? []) {
    const rule = raw.trim()
    if (rule === '') throw new Error('experimental-subagent-oar-execution: nativeToolAllowlist entries must not be empty')
    if (rule.includes(',')) throw new Error(`experimental-subagent-oar-execution: nativeToolAllowlist entry ${JSON.stringify(rule)} must not contain a comma (the CLI list separator)`)
    if (rule === 'Bash' || rule.includes('mcp__') || (rule.includes('*') && !NATIVE_BASH_RULE.test(rule))) {
      throw new Error(`experimental-subagent-oar-execution: nativeToolAllowlist refuses wildcard, MCP, or bare tool rule ${JSON.stringify(rule)}`)
    }
    if (NATIVE_BUILTIN_TOOLS.has(rule) || NATIVE_BASH_RULE.test(rule)) {
      normalized.add(rule)
      continue
    }
    throw new Error(`experimental-subagent-oar-execution: nativeToolAllowlist rule ${JSON.stringify(rule)} is not a supported narrow built-in rule`)
  }
  return [...normalized].sort()
}

/** The shared preset-scoped OAR native step executor, one instance per Agent. */
class OarNativeStepExecutor implements AgentStepExecutor {
  private activation: NativeActivation | undefined
  private disposed = false
  /** Aborted by dispose() so an in-flight execute releases its resources. */
  private readonly lifecycle = new AbortController()
  /** Serializes mid-step steer dispatches without a second queue. */
  private steerChain: Promise<void> = Promise.resolve()
  /** Whether the current execute invocation may still claim/dispatch steers. */
  private steerActive = false
  private steerFailure: Error | undefined
  /** Invalidates a steer task when its invocation ends or quiesces. */
  private steerGeneration = 0
  /** The steer currently awaiting the native runtime, for timeout revocation. */
  private pendingSteer: { readonly generation: number; readonly ids: readonly MessageId[] } | undefined

  constructor(
    private readonly ctx: Context,
    private readonly config: ExecutionConfig,
    private readonly runtime: Runtime,
    private readonly evidenceProvider: string,
    private readonly nativeToolAllowlist: readonly string[],
    private readonly readState: (session: DshSession) => Promise<NativeOarExecutionState>,
  ) {}

  async execute(agent: Agent, input: AgentStepExecutionInput): Promise<AgentStepExecutionOutcome> {
    if (this.disposed) throw new NativeExecutionError('disposed', 'executor-disposed')
    input.signal.throwIfAborted()
    const signal = AbortSignal.any([input.signal, this.lifecycle.signal])
    const assertLive = (): void => {
      if (this.disposed) throw new NativeExecutionError('disposed', 'executor-disposed')
      signal.throwIfAborted()
    }
    const native = await this.open(agent, signal)
    const steerGeneration = ++this.steerGeneration
    this.resetPendingSteer()
    try {
      assertLive()
      assertNativeSelection(this.config, native.session, 'dispatch')
      const state = await this.readState(agent.session)
      let reconciled
      try {
        reconciled = reconcileNativeInputs(state)
      } catch {
        throw new NativeExecutionError('resume', 'invalid-native-state')
      }
      const { undispatched, ambiguous } = reconciled
      if (ambiguous.length > 0) {
        for (const messageId of ambiguous) {
          recordDispatch(agent.session, messageId, 'ambiguous', {
            failure: 'host restart left the native dispatch outcome unknown',
          })
        }
        throw new NativeExecutionError('ambiguous', 'dispatch-outcome-unknown')
      }

      const contributions = this.ctx.get('nativeExecutionContext')
      const systemPrompt = contributions?.systemPrompt?.(agent)
      const instructions = contributions?.instructions?.(agent)
      if (systemPrompt !== undefined || instructions !== undefined) {
        agent.session.append('native/system-instruction', {
          version: NATIVE_EXECUTION_EVENT_VERSION,
          turn: input.turn,
          step: input.step,
          ...systemPrompt === undefined ? {} : { systemPrompt },
          ...instructions === undefined ? {} : { instructions },
        })
      }

      // The loop logs this step's claimed input before execute, so it also
      // appears as an undispatched surface message. Recover only earlier
      // interrupted-turn inputs, then dispatch the current batch once.
      const currentIds = input.messages.map(message => message.id)
      const current = new Set<MessageId>(currentIds)
      const prior = undispatched.filter(id => !current.has(id))
      const recovered = prior.map((id) => {
        const content = surfaceUserContent(state, id)
        if (content.some(block => block.type !== 'text')) {
          throw new NativeExecutionError('dispatch', 'unsupported-content')
        }
        return content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
      }).filter(text => text.length > 0)
      const prompt = [...recovered, messageText(input)].filter(text => text.length > 0).join('\n')
      const dispatchIds = [...new Set<MessageId>([...prior, ...currentIds])]
      if (prompt.length === 0) return { kind: 'completed' }
      for (const messageId of dispatchIds) recordDispatch(agent.session, messageId, 'dispatching')
      await flushDurableDependency(agent)
      assertLive()

      const nativeInputId = randomUUID()
      let admitted
      try {
        admitted = await raceCancellation(
          native.session.prompt(prompt, { inputId: nativeInputId }),
          signal,
          async () => { await native.session.abort().catch(() => {}) },
          this.config.timeoutMs,
        )
      } catch (error: unknown) {
        if (error instanceof NativeExecutionError && error.stage === 'timeout') stopNative(native.session)
        // The prompt call may have reached the runtime before failing or being
        // cancelled; only an explicit `rejected` result proves no write, so an
        // unknown handoff records ambiguity rather than losing uncertain input.
        for (const messageId of dispatchIds) recordDispatch(agent.session, messageId, 'ambiguous', { failure: 'native prompt outcome unknown' })
        await flushDurableDependency(agent)
        if (isAborted(signal)) throw nativeAbort()
        if (error instanceof NativeExecutionError) throw error
        throw new NativeExecutionError('dispatch', 'prompt-failed')
      }
      if (admitted.kind === 'rejected') {
        for (const messageId of dispatchIds) recordDispatch(agent.session, messageId, 'rejected', { failure: admitted.code })
        await flushDurableDependency(agent)
        throw new NativeExecutionError('dispatch', admitted.code)
      }
      if (isAborted(signal) || this.isDisposed()) {
        // The runtime admitted the prompt, but the caller cancelled before any
        // terminal marker or turn subscription: the outcome is unknown.
        for (const messageId of dispatchIds) recordDispatch(agent.session, messageId, 'ambiguous', {
          failure: 'cancelled after native admission before turn settlement',
        })
        await flushDurableDependency(agent)
        throw nativeAbort()
      }
      for (const messageId of dispatchIds) recordDispatch(agent.session, messageId, 'accepted', { nativeInputId })
      // The terminal acceptance marker is part of the durable handoff; a failure
      // here is visible (the dispatching marker later resumes as ambiguous).
      await flushDurableDependency(agent)
      if (isAborted(signal) || this.isDisposed()) {
        // The runtime admitted the prompt, but the turn never reached its
        // subscription/settlement: the processing outcome is unknown.
        for (const messageId of dispatchIds) recordDispatch(agent.session, messageId, 'ambiguous', {
          failure: 'cancelled after native admission before turn settlement',
        })
        await flushDurableDependency(agent)
        throw nativeAbort()
      }

      let streamed = ''
      // Read only this admission's native events; afterSeq -1 would replay every
      // earlier turn's text into later steps.
      const unsubscribe = native.session.events((event) => {
        if (event.agentPath.length === 0 && event.kind === 'text_delta') streamed += event.text
      }, { cursor: { sessionId: native.session.id, afterSeq: admitted.seq } })
      // OAR's Antigravity ACP steers supersede the active prompt and may report
      // input_dropped after admission. Leave those messages in DSH's durable
      // next-step inbox rather than claiming them as consumed by this turn.
      this.steerActive = !isAgy(this.config)
      this.steerFailure = undefined
      this.steerChain = Promise.resolve()
      const stopNext = input.onNextStep(() => {
        if (this.steerActive) this.steerNext(agent, native, input, steerGeneration)
      })
      let outcome: TurnOutcome | { readonly kind: 'handled' }
      try {
        outcome = await raceTurn(
          awaitTurnEnd(native.session, admitted.seq, nativeInputId),
          signal,
          this.config.timeoutMs,
          () => { stopNative(native.session) },
        )
      } catch (error: unknown) {
        const steerFailure = this.currentSteerFailure()
        if (steerFailure !== undefined) throw steerFailure
        if (isAborted(signal)) throw nativeAbort()
        if (error instanceof NativeExecutionError && error.stage === 'timeout') throw error
        throw new NativeExecutionError('turn', 'turn-wait-failed')
      } finally {
        stopNext()
        unsubscribe()
        // Disarm the invocation-owned steer chain before the turn settles: a
        // queued notification must not claim/dispatch after execute returns, and
        // an accepted steer response must be awaited before the step settles.
        this.steerActive = false
        const quiesced = await Promise.race([
          this.steerChain.then(() => true),
          new Promise<boolean>(resolve => setTimeout(() => { resolve(false) }, 2_000)),
        ])
        if (!quiesced) {
          const pending = this.pendingSteer
          this.pendingSteer = undefined
          this.steerGeneration += 1
          if (pending !== undefined) {
            for (const id of pending.ids) recordDispatch(agent.session, id, 'ambiguous', {
              failure: 'cancelled before the native steer settled',
            })
            await flushDurableDependency(agent)
          }
          this.steerFailure ??= new NativeExecutionError('dispatch', 'steer-quiesce-timeout')
          stopNative(native.session)
        }
      }
      assertLive()
      if (this.steerFailure !== undefined) throw this.steerFailure
      if (outcome.kind === 'handled') {
        throw new NativeExecutionError('turn', 'handled-without-model-turn')
      }
      assertNativeSelection(this.config, native.session, 'turn')
      const settled = settledOutcome(outcome)
      await this.settleAssistant(agent, input, streamed, false)
      return settled

    } catch (error: unknown) {
      await this.revokeActivation()
      throw error
    }
  }

  /** Append the single native assistant settlement the loop surfaces for this step. */
  private async settleAssistant(agent: Agent, input: AgentStepExecutionInput, text: string, interrupted: boolean): Promise<void> {
    if (text.trim().length === 0) return
    const model = this.activation?.session.model().value ?? 'unknown'
    agent.session.append('assistant/message', {
      turn: input.turn,
      step: input.step,
      message: createAssistantMessage({
        content: [{ type: 'text', text }],
        source: { provider: this.evidenceProvider, model },
      }),
      stream: [],
      ...interrupted ? { interrupted: true as const } : {},
    }, { surfaceOp: 'append' })
    // The assistant settlement is durable before the step reports success.
    await flushDurableDependency(agent)
  }

  /** Drop a completed or superseded steer record without narrowing later reads. */
  private resetPendingSteer(): void {
    this.pendingSteer = undefined
  }

  /** Forward one claimed batch of mid-step input into the running native turn. */
  private steerNext(agent: Agent, native: NativeActivation, input: AgentStepExecutionInput, generation: number): void {
    this.steerChain = this.steerChain.then(async () => {
      if (!this.steerActive || this.steerGeneration !== generation
        || this.disposed || this.steerFailure !== undefined || native.session.steer === undefined) return
      const claimed = input.claimNextStep().messages
      if (claimed.length === 0) return
      // Record the claim before any await so a quiesce timeout can still surface
      // these ids as ambiguous without waiting for the dispatch flush.
      this.pendingSteer = { generation, ids: claimed.map(message => message.id) }
      if (claimed.some(message => message.content.some(block => block.type !== 'text'))) {
        for (const message of claimed) recordDispatch(agent.session, message.id, 'rejected', { failure: 'unsupported-content' })
        await flushDurableDependency(agent)
        this.steerFailure = new NativeExecutionError('dispatch', 'unsupported-content')
        this.pendingSteer = undefined
        void native.session.abort().catch(() => {})
        return
      }
      const text = claimed.flatMap(message => message.content.flatMap(block => block.type === 'text' ? [block.text] : [])).join('\n')
      if (text.length === 0) {
        for (const message of claimed) recordDispatch(agent.session, message.id, 'rejected', { failure: 'empty-content' })
        await flushDurableDependency(agent)
        this.steerFailure = new NativeExecutionError('dispatch', 'empty-content')
        this.pendingSteer = undefined
        void native.session.abort().catch(() => {})
        return
      }
      for (const message of claimed) recordDispatch(agent.session, message.id, 'dispatching')
      await flushDurableDependency(agent)
      if (this.steerGeneration !== generation) return
      this.pendingSteer = { generation, ids: claimed.map(message => message.id) }
      try {
        const steered = await Promise.race([
          native.session.steer(text, { inputId: randomUUID() }),
          new Promise<never>((_resolve, reject) => {
            setTimeout(() => { reject(new NativeExecutionError('dispatch', 'steer-timeout')) }, this.config.timeoutMs ?? 10_000)
          }),
        ])
        if (steered.kind === 'rejected') {
          for (const message of claimed) recordDispatch(agent.session, message.id, 'rejected', { failure: steered.code })
          await flushDurableDependency(agent)
          this.steerFailure = new NativeExecutionError('dispatch', steered.code)
          this.pendingSteer = undefined
          void native.session.abort().catch(() => {})
          return
        }
        if (this.steerGeneration !== generation) return
        for (const message of claimed) recordDispatch(agent.session, message.id, 'accepted')
        await flushDurableDependency(agent)
        this.pendingSteer = undefined
      } catch (error: unknown) {
        if (this.steerGeneration !== generation) return
        const timedOut = error instanceof NativeExecutionError && error.category === 'steer-timeout'
        for (const message of claimed) {
          recordDispatch(agent.session, message.id, timedOut ? 'ambiguous' : 'rejected', {
            failure: timedOut ? 'native steer outcome unknown' : 'native steer failed',
          })
        }
        this.steerFailure = error instanceof NativeExecutionError ? error : new NativeExecutionError('dispatch', 'steer-failed')
        this.pendingSteer = undefined
        void native.session.abort().catch(() => {})
      }
    }).catch((error: unknown) => {
      this.steerFailure ??= error instanceof Error ? error : new NativeExecutionError('dispatch', 'steer-failed')
      this.resetPendingSteer()
      void native.session.abort().catch(() => {})
    })
  }

  /** Whether this executor has begun disposal; read through a method so async callers stay visible to type-aware lint. */
  private isDisposed(): boolean {
    return this.disposed
  }

  /** Current pending steer failure, if one was recorded. */
  private currentSteerFailure(): Error | undefined {
    return this.steerFailure
  }

  /** Open or resume the native activation for this Agent. */
  private async open(agent: Agent, signal: AbortSignal): Promise<NativeActivation> {
    if (this.activation !== undefined) return this.activation
    const assertLive = (): void => {
      if (this.disposed) throw new NativeExecutionError('disposed', 'executor-disposed')
      signal.throwIfAborted()
    }
    const binding = readNativeBinding(await this.readState(agent.session))
    if (binding !== null && !bindingMatchesConfig(binding, isAgy(this.config) ? this.config : {
      instance: this.config.instance,
      executable: this.config.executable,
      configDir: this.config.configDir,
      permissionMode: this.config.permissionMode,
      userConfiguration: this.config.userConfiguration,
      nativeToolAllowlist: this.nativeToolAllowlist,
      ...this.config.model === undefined ? {} : { model: this.config.model },
      ...this.config.effort === undefined ? {} : { effort: this.config.effort },
    })) {
      throw new NativeExecutionError('resume', 'instance-mismatch')
    }
    const contributions = this.ctx.get('nativeExecutionContext')
    const installation = await raceCancellation(
      probeInstallation(this.runtime, this.config),
      signal,
      () => {},
      this.config.timeoutMs,
    )
    assertLive()
    if (installation.kind === 'unsupported') throw new NativeExecutionError('installation', 'unsupported')
    if (installation.kind === 'not_found') throw new NativeExecutionError('installation', 'not-found')
    await raceCancellation(
      assertFirstPartyAuth(this.runtime, installation, this.config),
      signal,
      () => {},
      this.config.timeoutMs,
    )
    assertLive()
    // Everything from here owns a resource until the activation commits; any
    // failure or cancellation closes the served endpoint and disposes a late
    // native session.
    let served: ServedNativeTools | undefined
    let session: OarSession | undefined
    try {
      served = await raceCancellation(
        this.serveTools(contributions, agent),
        signal,
        async (late) => { await late?.close() },
        this.config.timeoutMs,
      )
      assertLive()
      const currentServed = served
      const serverTools = currentServed === undefined
        ? []
        : currentServed.toolNames.map(name => `mcp__${currentServed.serverName}__${name}`)
      const allowed = [...this.nativeToolAllowlist, ...serverTools]
      const allowedTools = allowed.length === 0 ? [] : ['--allowedTools', allowed.join(',')]
      const systemPrompt = contributions?.systemPrompt?.(agent)
      const options: SessionOptions = {
        cwd: agent.session.header.cwd ?? process.cwd(),
        env: nativeEnvironment(this.config),
        // OAR validates the mode, adds `--permission-prompts none`, and with an
        // explicit mode never adds its default `--dangerously-skip-permissions`.
        ...isAgy(this.config) ? {} : { launchArgs: [
          '--permission-mode', this.config.permissionMode,
          // `--permission-prompts none` denies anything that would prompt, so
          // pre-approve exactly the served Team tools; never a wildcard.
          ...allowedTools,
        ],
        userConfiguration: this.config.userConfiguration },
        ...this.config.model === undefined ? {} : { model: this.config.model },
        ...this.config.effort === undefined ? {} : { effort: this.config.effort },
        ...served === undefined ? {} : { mcpServers: [served.server] },
        ...systemPrompt === undefined ? {} : { appendSystemPrompt: systemPrompt },
        ...binding === null ? {} : { resume: binding.nativeSessionId },
      }
      session = await raceCancellation(
        this.runtime.session(installation, options),
        signal,
        async (late) => { await late.dispose().catch(() => {}) },
        this.config.timeoutMs,
      )
      assertLive()
      if (binding !== null && session.id !== binding.nativeSessionId) {
        throw new NativeExecutionError('resume', 'native-session-mismatch')
      }
      // OAR confirms Antigravity config-option updates through native ACP.
      assertNativeSelection(this.config, session, binding === null ? 'startup' : 'resume')
      if (binding === null) {
        const record: NativeAgentBinding = isAgy(this.config) ? {
          version: NATIVE_EXECUTION_EVENT_VERSION,
          runtime: 'antigravity',
          instance: this.config.instance,
          nativeSessionId: session.id,
          executable: this.config.executable,
          permissionMode: this.config.permissionMode,
          model: this.config.model,
          effort: this.config.effort,
        } : {
          version: NATIVE_EXECUTION_EVENT_VERSION,
          runtime: 'claude',
          instance: this.config.instance,
          nativeSessionId: session.id,
          executable: this.config.executable,
          configDir: this.config.configDir,
          permissionMode: this.config.permissionMode,
          userConfiguration: this.config.userConfiguration,
          nativeToolAllowlist: this.nativeToolAllowlist,
          ...this.config.model === undefined ? {} : { model: this.config.model },
          ...this.config.effort === undefined ? {} : { effort: this.config.effort },
        }
        agent.session.append('native/agent-binding', record)
        await flushDurableDependency(agent)
        assertLive()
      }
      const activation = { session, ...served === undefined ? {} : { served } }
      this.activation = activation
      return activation
    } catch (error: unknown) {
      // Bound both teardown steps: a noncooperative native dispose must not hold
      // the acquisition failure report after the endpoint is already revoked.
      if (served !== undefined) await boundedTeardown(served.close())
      if (session !== undefined) await boundedTeardown(session.dispose())
      if (isAborted(signal)) throw nativeAbort()
      if (error instanceof NativeExecutionError) throw error
      const missing = resumeFailure(error)
      if (missing !== undefined) throw new NativeExecutionError('resume', missing)
      throw new NativeExecutionError('startup', 'session-open-failed')
    }
  }

  /** Serve this Agent's contributed tools once per native activation. */
  private async serveTools(
    contributions: NativeExecutionContext | undefined,
    agent: Agent,
  ): Promise<ServedNativeTools | undefined> {
    const descriptors = contributions?.tools?.(agent) ?? []
    if (descriptors.length === 0) return undefined
    const SERVER_TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/u
    for (const descriptor of descriptors) {
      if (!SERVER_TOOL_NAME.test(descriptor.name) || descriptor.name.includes(',')) {
        throw new NativeExecutionError('startup', 'unsafe-mcp-tool-name')
      }
    }
    const tools: HostTool[] = descriptors.map(descriptor => ({
      name: descriptor.name,
      description: descriptor.description,
      inputSchema: descriptor.inputSchema,
      ...descriptor.annotations === undefined ? {} : { annotations: descriptor.annotations },
      handler: async (input, context) => descriptor.handler(input, context),
    }))
    const serverName = 'dsh-team'
    if (!/^[A-Za-z0-9_.-]{1,64}$/u.test(serverName)) throw new NativeExecutionError('startup', 'unsafe-mcp-server-name')
    const served = await serveMcpTools({
      name: serverName,
      tools,
      ...contributions?.instructions?.(agent) === undefined
        ? {}
        : { instructions: contributions.instructions(agent) as string },
    })
    const url = new URL(served.server.url)
    const authorization = served.server.headers?.['Authorization'] ?? served.server.headers?.['authorization']
    if (url.hostname !== '127.0.0.1'
      || typeof authorization !== 'string'
      || !authorization.startsWith('Bearer ')
      || authorization.slice('Bearer '.length).length < 32) {
      await served.close()
      throw new NativeExecutionError('startup', 'unsafe-mcp-transport')
    }
    if (isAgy(this.config)) {
      try {
        const bridge = await wrapAgyMcp(served.server)
        return {
          server: bridge.server,
          serverName,
          toolNames: descriptors.map(descriptor => descriptor.name),
          async close() {
            try { await bridge.close() } finally { await served.close() }
          },
        }
      } catch (error: unknown) {
        await served.close()
        throw error
      }
    }
    return { ...served, serverName, toolNames: descriptors.map(descriptor => descriptor.name) }
  }

  /** Revoke the cached native activation while its durable binding stays resumable. */
  private async revokeActivation(): Promise<void> {
    const activation = this.activation
    this.activation = undefined
    if (activation === undefined) return
    stopNative(activation.session)
    if (activation.served !== undefined) await boundedTeardown(activation.served.close())
    await boundedTeardown(activation.session.dispose())
  }

  /** Close the native process and its served MCP transport. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.lifecycle.abort()
    await this.revokeActivation()
  }
}

/**
 * Preset-owned executor service. The preset registry shares one service
 * instance across every Agent selecting the preset, so this wrapper owns one
 * `OarNativeStepExecutor` per exact Agent and disposes it with that Agent's
 * scope; preset unload disposes the remaining executors.
 */
class OarNativeExecutorService implements AgentStepExecutor {
  private readonly executors = new Map<Agent, OarNativeStepExecutor>()
  private projection: Promise<ProjectionHandle<NativeOarExecutionState>> | undefined

  constructor(
    private readonly ctx: Context,
    private readonly config: ExecutionConfig,
    private readonly runtime: Runtime,
    private readonly evidenceProvider: string,
    private readonly nativeToolAllowlist: readonly string[],
  ) {}

  async execute(agent: Agent, input: AgentStepExecutionInput): Promise<AgentStepExecutionOutcome> {
    let executor = this.executors.get(agent)
    if (executor === undefined) {
      executor = new OarNativeStepExecutor(
        this.ctx,
        this.config,
        this.runtime,
        this.evidenceProvider,
        this.nativeToolAllowlist,
        session => this.readNativeState(session),
      )
      const owned = executor
      this.executors.set(agent, executor)
      agent.ctx.effect(() => () => {
        this.executors.delete(agent)
        return owned.dispose()
      }, 'oar-native-executor.agent')
    }
    return await executor.execute(agent, input)
  }

  /** Await the one-time projection registration before callers publish this executor. */
  async ready(): Promise<void> {
    await this.projectionHandle()
  }

  /** Obtain the one-time projection registration from the required service. */
  private async projectionHandle(): Promise<ProjectionHandle<NativeOarExecutionState>> {
    if (this.projection === undefined) {
      const projections = this.ctx.get('sessionProjections')
      if (projections === undefined) throw new NativeExecutionError('startup', 'projection-unavailable')
      this.projection = projections.register(nativeOarProjectionDefinition)
    }
    try {
      return await this.projection
    } catch {
      throw new NativeExecutionError('startup', 'projection-registration-failed')
    }
  }

  /** Fold the native execution records for one Session through the service-owned projection. */
  private async readNativeState(session: DshSession): Promise<NativeOarExecutionState> {
    const handle = await this.projectionHandle()
    try {
      return handle.stateOf(session)
    } catch {
      throw new NativeExecutionError('resume', 'invalid-native-state')
    }
  }

  /** Dispose every per-Agent native executor and the service-owned projection registration. */
  async dispose(): Promise<void> {
    const executors = [...this.executors.values()]
    this.executors.clear()
    await Promise.all(executors.map(async executor => executor.dispose()))
    const projection = this.projection
    this.projection = undefined
    if (projection === undefined) return
    try {
      await (await projection).dispose()
    } catch {
      // A rejected registration has no live handle to release; teardown stays best-effort.
    }
  }
}

/**
 * Build one OAR Claude step executor bound to an explicit runtime.
 * Production composition uses the default-registry `claude` runtime; tests and
 * host embedders supply an equivalent runtime (for example OAR's scripted
 * runtime) without changing the executor's durable behavior.
 * @param ctx - the preset group context that owns the executor and its native process.
 * @param config - configured instance, executable, authentication directory, and permission policy.
 * @param runtime - explicit OAR runtime implementing the same session contract.
 * @returns the executor to provide as `agentStepExecutor`.
 */
export function createOarClaudeExecutor(
  ctx: Context,
  config: Config,
  runtime: Runtime,
): OarClaudeExecutor {
  if (!isAbsolute(config.executable) || (config.configDir !== null && !isAbsolute(config.configDir))) {
    throw new Error('experimental-subagent-oar-execution: executable must be absolute; configDir must be null or an absolute path')
  }
  if (!NATIVE_CLAUDE_PERMISSION_MODES.includes(config.permissionMode)) {
    throw new Error(`experimental-subagent-oar-execution: permissionMode must be one of ${NATIVE_CLAUDE_PERMISSION_MODES.join(', ')}`)
  }
  if (config.timeoutMs !== undefined) {
    assertPositiveFinite('subagent-oar-execution', 'timeoutMs', config.timeoutMs)
    if (config.timeoutMs > MAX_TIMER_DELAY_MS) {
      throw new Error(`experimental-subagent-oar-execution: timeoutMs must be no greater than ${MAX_TIMER_DELAY_MS}`)
    }
  }
  return new OarNativeExecutorService(ctx, config, runtime, config.evidenceProvider ?? 'native-claude', resolveNativeToolAllowlist(config.nativeToolAllowlist))
}

/** Validate runtime configuration values without relying on their declared literal types. */
function assertAgyPolicy(config: { readonly permissionMode: unknown; readonly model: unknown; readonly effort: unknown }): void {
  if (config.permissionMode !== 'dangerously-skip-permissions' || config.model !== 'gemini-4-neon'
    || (config.effort !== 'high' && config.effort !== 'xhigh')) throw new Error('invalid Antigravity execution policy')
}

/**
 * Create the shared native executor with runtime-specific startup validation.
 * @param ctx - preset owner.
 * @param config - explicit native runtime policy.
 * @param runtime - selected OAR runtime; no inference provider is involved.
 * @returns lifecycle-owned executor.
 */
export function createOarNativeExecutor(ctx: Context, config: ExecutionConfig, runtime: Runtime): OarClaudeExecutor {
  if (!isAgy(config)) return createOarClaudeExecutor(ctx, config, runtime)
  if (!isAbsolute(config.executable) || config.instance.trim() === '') throw new Error('invalid Antigravity instance or executable')
  assertAgyPolicy(config)
  if (runtime.id !== 'antigravity') throw new Error('Antigravity runtime required')
  if (config.timeoutMs !== undefined) {
    assertPositiveFinite('subagent-oar-execution', 'timeoutMs', config.timeoutMs)
    if (config.timeoutMs > MAX_TIMER_DELAY_MS) throw new Error('Antigravity timeoutMs exceeds timer range')
  }
  return new OarNativeExecutorService(ctx, config, runtime, 'native-antigravity', [])
}

/** The preset-scoped executor handle, including lifecycle and registration readiness. */
export interface OarClaudeExecutor extends AgentStepExecutor {
  /** Await the required Session-projection registration before publishing this executor. */
  ready(): Promise<void>
  /** Stop every owned native activation and the executor's lifecycle. */
  dispose(): Promise<void>
}

/**
 * Register one preset-scoped OAR Claude step executor.
 * @param ctx - the preset group context that owns the executor and its native process.
 * @param config - configured instance, executable, authentication directory, and permission policy.
 */
export async function apply(ctx: Context, config: ExecutionConfig): Promise<void> {
  const executor = createOarNativeExecutor(ctx, config, defaultRuntimes.require(isAgy(config) ? 'antigravity' : 'claude'))
  await executor.ready()
  ctx.provide('agentStepExecutor', executor)
  ctx.effect(() => () => executor.dispose(), 'experimental-subagent-oar-execution.dispose()')
}
