/**
 * Declares the keyless Agent presets for the native-execution SDK fixture.
 *
 * A host row is needed because preset rows resolve module specifiers from the
 * registry's own Loader base; this fixture registers both compositions with
 * absolute file URLs derived from its own module location, keeping the test
 * fixture inside the SDK snapshot tree.
 * @module native-execution/fixtures/preset-author
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'

const EXECUTOR = new URL('./scripted-executor.ts', import.meta.url).href

export const name = 'native-execution-preset-author'
export const inject = ['agentPresets']

/** Register the native and missing-executor preset definitions for this scenario. */
export async function apply(ctx: Context): Promise<void> {
  await ctx.agentPresets.register({
    id: 'native-fixture-claude',
    name: 'Native fixture Claude member',
    plugins: [{
      id: 'native-fixture-group',
      name: 'cordis:group',
      group: true,
      isolate: { agentStepExecutor: true, nativeExecutionContext: true },
      config: [
        { id: 'native-fixture-executor', name: EXECUTOR },
        { id: 'native-fixture-context', name: '@deepseek-ai/dsh-experimental-agent-team/native-context' },
      ],
    }],
  })
  await ctx.agentPresets.register({
    id: 'native-fixture-noexecutor',
    name: 'Native fixture member without executor',
    plugins: [{
      id: 'native-fixture-broken-group',
      name: 'cordis:group',
      group: true,
      isolate: { nativeExecutionContext: true },
      config: [
        { id: 'native-fixture-broken-context', name: '@deepseek-ai/dsh-experimental-agent-team/native-context' },
      ],
    }],
  })
}
