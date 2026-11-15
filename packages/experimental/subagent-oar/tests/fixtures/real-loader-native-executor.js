/**
 * Real-Loader test fixture for the production OAR executor ownership service.
 *
 * Only the external OAR runtime is scripted: `createOarClaudeExecutor` and its
 * preset-owned per-Agent service are the production implementation imported from
 * the built package. Session disposal is recorded so the spec can prove which
 * exact Agent scope triggered teardown.
 */
import { createOarClaudeExecutor } from '../../lib/execution.js'
import { scriptedRuntime } from '../../node_modules/@botiverse/oar/dist/testing/index.js'

export const name = 'real-loader-native-executor'

/** Exposed evidence shared with the spec through globalThis. */
export function state() {
  globalThis.__realLoaderOwnership ??= { sessions: [], disposed: [] }
  return globalThis.__realLoaderOwnership
}

export async function apply(ctx) {
  const evidence = state()
  const base = scriptedRuntime({
    id: 'real-loader-scripted',
    model: 'real-loader-model',
    turn: turn => { turn.say(`answer:${turn.input}`) },
  })
  const runtime = Object.assign(Object.create(base), {
    authStatus: async () => ({
      kind: 'logged_in',
      source: 'real-loader-test',
      account: { credential: 'account', method: 'claude.ai', metering: 'plan' },
    }),
    session: async (...args) => {
      const session = await base.session(...args)
      const originalDispose = session.dispose.bind(session)
      evidence.sessions.push(session.id)
      session.dispose = async () => {
        evidence.disposed.push(session.id)
        await originalDispose()
      }
      return session
    },
  })
  const service = createOarClaudeExecutor(ctx, {
    instance: 'real-loader',
    executable: '/real-loader/claude',
    configDir: '/real-loader/.claude',
    permissionMode: 'dontAsk',
    userConfiguration: 'exclude',
  }, runtime)
  ctx.provide('agentStepExecutor', service)
  ctx.effect(() => () => service.dispose())
}
