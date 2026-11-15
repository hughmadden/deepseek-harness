/**
 * Registers the keyless native Lead/member presets for the real-Loader
 * native-Lead session fixture. The executor fixture lives in the recorded
 * snapshot tree; these presets only point the isolated group at it.
 * @module native-loader/native-lead-session-presets
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'

const EXECUTOR = new URL('../../../../../../snapshots/sdk/native-execution/fixtures/scripted-executor.ts', import.meta.url).href

export const name = 'native-lead-loader-presets'
export const inject = ['agentPresets']

/** Register the native Lead and member preset definitions for this fixture. */
export async function apply(ctx: Context): Promise<void> {
  await ctx.agentPresets.register({
    id: 'native-fixture-lead',
    name: 'Native fixture Claude Team Lead',
    plugins: [{
      id: 'loader-native-lead-group',
      name: 'cordis:group',
      group: true,
      isolate: { agentStepExecutor: true, nativeExecutionContext: true },
      config: [
        { id: 'loader-native-lead-executor', name: EXECUTOR },
        { id: 'loader-native-lead-context', name: '@deepseek-ai/dsh-experimental-agent-team/native-context' },
      ],
    }],
  })
  await ctx.agentPresets.register({
    id: 'native-fixture-claude',
    name: 'Native fixture Claude member',
    plugins: [{
      id: 'loader-native-member-group',
      name: 'cordis:group',
      group: true,
      isolate: { agentStepExecutor: true, nativeExecutionContext: true },
      config: [
        { id: 'loader-native-member-executor', name: EXECUTOR },
        { id: 'loader-native-member-context', name: '@deepseek-ai/dsh-experimental-agent-team/native-context' },
      ],
    }],
  })
}
