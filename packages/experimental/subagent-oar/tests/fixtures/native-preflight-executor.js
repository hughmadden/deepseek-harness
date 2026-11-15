/**
 * Keyless preflight fixture: the production OAR Claude step executor over
 * OAR's external scripted runtime. Only the external runtime is mocked; MCP
 * serving, native binding/dispatch logging, the Agent step contract, and the
 * real Lead/Team composition are production code.
 * @module dsh-experimental-subagent-oar/tests/fixtures/native-preflight-executor
 */
import { createOarClaudeExecutor } from '../../lib/execution.js'
import { scriptedRuntime } from '../../node_modules/@botiverse/oar/dist/testing/index.js'

export const name = 'native-preflight-executor'

export async function apply(ctx) {
  const base = scriptedRuntime({
    id: 'preflight-scripted',
    model: 'preflight-model',
    turn: turn => { turn.say(`PREFLIGHT_DONE:${turn.input.slice(0, 24)}`) },
  })
  const runtime = Object.assign(Object.create(base), {
    authStatus: async () => ({
      kind: 'logged_in',
      source: 'preflight',
      account: { credential: 'account', method: 'claude.ai', metering: 'plan' },
    }),
    session: async (...args) => await base.session(...args),
  })
  const executor = createOarClaudeExecutor(ctx, {
    instance: 'preflight',
    executable: '/usr/local/bin/claude',
    configDir: '/tmp/claude-preflight',
    permissionMode: 'dontAsk',
    userConfiguration: 'exclude',
  }, runtime)
  await executor.ready()
  ctx.provide('agentStepExecutor', executor)
}
