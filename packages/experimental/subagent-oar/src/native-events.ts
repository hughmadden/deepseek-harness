/**
 * Durable records for one OAR-native child execution: the native instance
 * binding, every accepted input's dispatch lifecycle, and the surface user
 * messages a resumed native turn must recover. These are required-on-read
 * Session events, not ignorable plugin records, because cold resume reconstructs
 * native execution from them and must refuse unusable state.
 *
 * A host-only Session projection (`nativeOarExecution`) folds those records
 * once per committed event, so production readers consume authoritative
 * projection state instead of synchronous historical event scans.
 *
 * @module @deepseek-ai/dsh-experimental-subagent-oar/native-events
 */

import type { ContentBlock, MessageId } from '@deepseek-ai/dsh-llm'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z as zod } from 'zod'

/** Format version stamped into every native execution record. */
export const NATIVE_EXECUTION_EVENT_VERSION = 1

/** The native runtime that owns one child's execution. */
export type NativeRuntimeId = 'claude' | 'antigravity'

/** One durable native instance binding for a native child Session. */
export interface NativeClaudeBinding {
  /** Record format version ({@link NATIVE_EXECUTION_EVENT_VERSION}). */
  readonly version: typeof NATIVE_EXECUTION_EVENT_VERSION
  /** Native runtime family. */
  readonly runtime: 'claude'
  /** Host-configured instance alias; evidence only, never an account identity. */
  readonly instance: string
  /** Runtime-assigned native conversation id used by a later resume. */
  readonly nativeSessionId: string
  /** Absolute native executable path selected by the host. */
  readonly executable: string
  /** Absolute CLAUDE_CONFIG_DIR, or null when deleted to select native defaults. */
  readonly configDir: string | null
  /** Explicit native non-interactive permission mode. */
  readonly permissionMode: string
  /** Whether the selected live Claude configuration was loaded for this instance. */
  readonly userConfiguration: 'include' | 'exclude'
  /** Normalized host-only built-in allowlist bound to this native instance. */
  readonly nativeToolAllowlist?: readonly string[]
  /** Native model id when the instance configuration fixed one. */
  readonly model?: string
  /** Native reasoning effort when the instance configuration fixed one. */
  readonly effort?: string
}

/** Antigravity binding excludes Claude-only account and tool policy fields. */
export interface NativeAgyBinding {
  readonly version: typeof NATIVE_EXECUTION_EVENT_VERSION
  readonly runtime: 'antigravity'
  readonly instance: string
  readonly nativeSessionId: string
  readonly executable: string
  readonly permissionMode: 'dangerously-skip-permissions'
  readonly model: 'gemini-4-neon'
  readonly effort: 'high' | 'xhigh'
}

/** Runtime-tagged native identity; historical Claude records remain unchanged. */
export type NativeAgentBinding = NativeClaudeBinding | NativeAgyBinding

/**
 * One logical input's native dispatch state:
 * `dispatching` is durably committed before the native write, `accepted` means
 * the native adapter took the input (not that the model consumed it),
 * `rejected` means the adapter refused it, and `ambiguous` marks a dispatch
 * whose native outcome cannot be established after a host restart.
 */
export type NativeDispatchState = 'dispatching' | 'accepted' | 'rejected' | 'ambiguous'

/** One durable dispatch marker for a surface user message. */
export interface NativeInputDispatch {
  /** Record format version ({@link NATIVE_EXECUTION_EVENT_VERSION}). */
  readonly version: typeof NATIVE_EXECUTION_EVENT_VERSION
  /** Surface message identity this dispatch carries. */
  readonly messageId: MessageId
  /** Current native dispatch state. Latest record wins. */
  readonly state: NativeDispatchState
  /** Native input correlation when the adapter reports or receives one. */
  readonly nativeInputId?: string
  /** Safe failure summary for a rejected or ambiguous dispatch. */
  readonly failure?: string
}

/** Native system/instruction text the CLI received for one step. Log-only. */
export interface NativeSystemInstruction {
  /** Payload format version ({@link NATIVE_EXECUTION_EVENT_VERSION}). */
  readonly version: typeof NATIVE_EXECUTION_EVENT_VERSION
  /** Turn whose native prompt received the text. */
  readonly turn: number
  /** Step whose native prompt received the text. */
  readonly step: number
  /** Exact appended system prompt text, when one was supplied. */
  readonly systemPrompt?: string
  /** Exact MCP server instructions, when one was supplied. */
  readonly instructions?: string
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * The durable native instance binding of one OAR-native child Session.
     * Appended before the session's first native dispatch. Cold resume requires
     * it and refuses a missing native target instead of opening a new one.
     */
    'native/agent-binding': NativeAgentBinding
    /**
     * One logical input's native dispatch state. `dispatching` is committed and
     * flushed before the native write; a restart that observes it without a
     * later terminal state must surface an ambiguous dispatch, never replay it.
     */
    'native/input-dispatch': NativeInputDispatch
    /**
     * The appended native system prompt and MCP instructions the CLI received
     * for one step. Log-only evidence: the native runtime owns its own context.
     */
    'native/system-instruction': NativeSystemInstruction
  }
}

/** One surface user message retained for resume recovery. */
export interface NativeOarUserMessage {
  /** Surface message identity. */
  readonly id: MessageId
  /** Logged content blocks. */
  readonly content: readonly ContentBlock[]
}

/** Host-only state folded from the native execution records. */
export interface NativeOarExecutionState {
  /** First child-owned event seq; earlier fork-inherited events are excluded. */
  readonly foldFrom: number
  /** Latest native instance binding, or null before native execution began. */
  readonly binding: NativeAgentBinding | null
  /** Every durable dispatch marker in log order. */
  readonly dispatches: readonly NativeInputDispatch[]
  /** Every surface user message in log order. */
  readonly userMessages: readonly NativeOarUserMessage[]
}

function isBinding(value: unknown): value is NativeAgentBinding {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  if (record['version'] !== NATIVE_EXECUTION_EVENT_VERSION) return false
  if (record['runtime'] !== 'claude' && record['runtime'] !== 'antigravity') return false
  if (!['instance', 'nativeSessionId', 'executable', 'permissionMode']
    .every(field => typeof record[field] === 'string' && (record[field]).length > 0)) return false
  if (record['runtime'] === 'antigravity') {
    return record['permissionMode'] === 'dangerously-skip-permissions'
      && record['model'] === 'gemini-4-neon'
      && (record['effort'] === 'high' || record['effort'] === 'xhigh')
      && !['configDir', 'userConfiguration', 'nativeToolAllowlist'].some(key => key in record)
  }
  const configDir = record['configDir']
  if (configDir !== null && (typeof configDir !== 'string' || configDir.length === 0)) return false
  if (record['userConfiguration'] !== 'include' && record['userConfiguration'] !== 'exclude') return false
  for (const optional of ['model', 'effort']) {
    const field = record[optional]
    if (field !== undefined && (typeof field !== 'string' || field.length === 0)) return false
  }
  const allowlist = record['nativeToolAllowlist']
  if (allowlist !== undefined
    && (!Array.isArray(allowlist)
      || allowlist.some(rule => typeof rule !== 'string' || rule.length === 0))) return false
  return true
}

function isDispatch(value: unknown): value is NativeInputDispatch {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  if (record['version'] !== NATIVE_EXECUTION_EVENT_VERSION) return false
  if (typeof record['messageId'] !== 'string' || record['messageId'].length === 0) return false
  const state = record['state']
  if (typeof state !== 'string' || !['dispatching', 'accepted', 'rejected', 'ambiguous'].includes(state)) return false
  for (const optional of ['nativeInputId', 'failure']) {
    const field = record[optional]
    if (field !== undefined && (typeof field !== 'string' || field.length === 0)) return false
  }
  return true
}

const CORE_CONTENT_BLOCK_TYPES = new Set(['text', 'reasoning', 'image', 'file', 'tool-call', 'tool-addition', 'tool-removal'])
const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const

const textBlockSchema = zod.object({ type: zod.literal('text'), text: zod.string() }).strict()
const reasoningBlockSchema = zod.object({ type: zod.literal('reasoning'), text: zod.string() }).strict()
const imageBlockSchema = zod.object({
  type: zod.literal('image'),
  attachment: zod.object({
    attachmentId: zod.string().min(1),
    mediaType: zod.enum(IMAGE_MEDIA_TYPES),
    bytes: zod.number().int().nonnegative(),
    width: zod.number().int().nonnegative(),
    height: zod.number().int().nonnegative(),
  }).loose(),
  offloaded: zod.literal(true).optional(),
}).strict()
const fileBlockSchema = zod.object({
  type: zod.literal('file'),
  attachment: zod.object({
    attachmentId: zod.string().min(1),
    name: zod.string(),
    bytes: zod.number().int().nonnegative(),
  }).loose(),
}).strict()
const toolCallBlockSchema = zod.object({
  type: zod.literal('tool-call'),
  id: zod.string().min(1),
  name: zod.string(),
  arguments: zod.string(),
}).strict()
const extensionBlockSchema = zod.custom<ContentBlock>((value) => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const type = (value as { type?: unknown }).type
  return typeof type === 'string' && type.length > 0 && !CORE_CONTENT_BLOCK_TYPES.has(type)
})

/** Content blocks valid in a cached surface message; tool-change blocks belong to developer messages. */
const userContentBlockSchema: zod.ZodType<ContentBlock> = zod.lazy(() => zod.union([
  textBlockSchema,
  reasoningBlockSchema,
  imageBlockSchema,
  fileBlockSchema,
  toolCallBlockSchema,
  extensionBlockSchema,
])) as zod.ZodType<ContentBlock>

/** One cached child-owned surface message with canonical content-block validation. */
const messageIdSchema = zod.custom<MessageId>(value => typeof value === 'string' && value.length > 0)
const userMessageSchema: zod.ZodType<NativeOarUserMessage> = zod.object({
  id: messageIdSchema,
  content: zod.array(userContentBlockSchema),
}).strict()

/** Validate persisted native projection state before it seeds a fold. */
const stateSchema: zod.ZodType<NativeOarExecutionState> = zod.object({
  foldFrom: zod.number().int().nonnegative(),
  binding: zod.custom<NativeAgentBinding | null>(value => value === null || isBinding(value)),
  dispatches: zod.array(zod.custom<NativeInputDispatch>(isDispatch)),
  userMessages: zod.array(userMessageSchema),
})

/** Projection folding native binding, dispatch, and surface message records. */
export const nativeOarProjectionDefinition = {
  key: 'nativeOarExecution',
  stateVersion: 3,
  stateSchema,
  init: (_header, inheritedEventCount) => ({
    foldFrom: inheritedEventCount,
    binding: null,
    dispatches: [],
    userMessages: [],
  }),
  apply: (state, event) => {
    if (event.seq < state.foldFrom) return state
    switch (event.type) {
      case 'native/agent-binding':
        if (!isBinding(event.data)) throw new Error('persisted native binding is malformed')
        return { ...state, binding: event.data }
      case 'native/input-dispatch':
        if (!isDispatch(event.data)) throw new Error('persisted native dispatch is malformed')
        return { ...state, dispatches: [...state.dispatches, event.data] }
      case 'user/message': {
        const retained = { id: event.data.id, content: event.data.content }
        if (!userMessageSchema.safeParse(retained).success) throw new Error('persisted native user message is malformed')
        return { ...state, userMessages: [...state.userMessages, retained] }
      }
      default:
        return state
    }
  },
} satisfies ProjectionDefinition<'nativeOarExecution', NativeOarExecutionState>

/**
 * Read the child's durable native binding from projection state.
 * @param state - folded native execution state for the child Session.
 * @returns the latest binding, or null before native execution began.
 */
export function readNativeBinding(state: NativeOarExecutionState): NativeAgentBinding | null {
  return state.binding
}

/**
 * Compare a persisted native binding with the configured immutable instance.
 * @param binding - the durable binding read from the child Session.
 * @param config - the executor instance configuration for this activation.
 * @returns whether every binding field matches the configured instance.
 */
export function bindingMatchesConfig(binding: NativeAgentBinding, config: {
  readonly instance: string
  readonly executable: string
  readonly configDir: string | null
  readonly permissionMode: string
  /** Whether the selected live Claude configuration was loaded for this native instance. */
  readonly userConfiguration: 'include' | 'exclude'
  /** Normalized host-only built-in allowlist bound to this native instance. */
  readonly nativeToolAllowlist?: readonly string[]
  readonly model?: string
  readonly effort?: string
} | Omit<NativeAgyBinding, 'version' | 'nativeSessionId'>): boolean {
  if (binding.instance !== config.instance || binding.executable !== config.executable
    || binding.permissionMode !== config.permissionMode || binding.model !== config.model
    || binding.effort !== config.effort) return false
  if ('runtime' in config) return binding.runtime === 'antigravity'
  return binding.runtime === 'claude'
    && binding.configDir === config.configDir
    && binding.userConfiguration === config.userConfiguration
    && JSON.stringify(binding.nativeToolAllowlist ?? []) === JSON.stringify(config.nativeToolAllowlist ?? [])
}

/**
 * Read every durable dispatch marker in log order from projection state.
 * @param state - folded native execution state for the child Session.
 * @returns committed dispatch markers.
 */
export function readNativeDispatches(state: NativeOarExecutionState): readonly NativeInputDispatch[] {
  return state.dispatches
}

/**
 * Derive the input state a resumed native execution must act on.
 * @param state - folded native execution state for the child Session.
 * @returns surface messages never dispatched, and messages whose dispatch is ambiguous.
 */
export function reconcileNativeInputs(state: NativeOarExecutionState): {
  readonly undispatched: readonly MessageId[]
  readonly ambiguous: readonly MessageId[]
} {
  const latest = new Map<MessageId, NativeInputDispatch>()
  for (const dispatch of readNativeDispatches(state)) latest.set(dispatch.messageId, dispatch)
  const undispatched: MessageId[] = []
  const ambiguous: MessageId[] = []
  for (const message of state.userMessages) {
    const dispatch = latest.get(message.id)
    if (dispatch === undefined) {
      undispatched.push(message.id)
      continue
    }
    if (dispatch.state === 'dispatching' || dispatch.state === 'ambiguous') ambiguous.push(dispatch.messageId)
  }
  return { undispatched, ambiguous }
}

/**
 * Read the content blocks of one surface user message by identity.
 * @param state - folded native execution state for the child Session.
 * @param id - identity of the claimed surface user message.
 * @returns the logged content blocks; empty when the message is absent.
 */
export function surfaceUserContent(state: NativeOarExecutionState, id: MessageId): readonly ContentBlock[] {
  return state.userMessages.find(message => message.id === id)?.content ?? []
}
