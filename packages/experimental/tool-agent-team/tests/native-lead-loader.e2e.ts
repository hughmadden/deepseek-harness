import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'

const driver = fileURLToPath(new URL('./fixtures/native-loader/native-lead.driver.ts', import.meta.url))
const configPath = fileURLToPath(new URL('./fixtures/native-loader/composition.patch.yml', import.meta.url))

it('projects role-appropriate native Lead tools through the real Loader', { timeout: 75_000, retry: 0 }, async () => {
  const { stdout, stderr } = await runLoaderSmoke({
    label: 'experimental Team native Lead parity composition',
    tempDirPrefix: 'dsh-team-native-lead-loader-',
    binScript: driver,
    libBinScript: driver,
    configPath,
    tsconfigPath: fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url)),
    processTimeoutMs: 60_000,
    env: {
      DEEPSEEK_API_KEY: '',
    },
  })
  expect(stderr).toBe('')
  const output = JSON.parse(stdout) as {
    readonly leadToolNames: readonly string[]
    readonly hostBackend?: readonly string[]
    readonly nativeBackend?: readonly string[]
    readonly spawnParity: boolean
    readonly interruptParity: boolean
    readonly spawnDescriptionMatches: boolean
    readonly interruptDescriptionMatches: boolean
    readonly spawnedTarget: string
    readonly memberTargets: readonly string[]
    readonly listedTargetStatus?: string
    readonly interrupted: string
    readonly memberToolNames: readonly string[]
    readonly memberDenied: boolean
  }
  expect(output.leadToolNames).toEqual([
    'send_message',
    'list_agents',
    'wait_agent',
    'team_task_create',
    'team_task_list',
    'team_task_get',
    'team_task_update',
    'spawn_teammate',
    'interrupt_agent',
  ])
  expect(output.hostBackend).toEqual(['claude-native'])
  expect(output.nativeBackend).toEqual(['claude-native'])
  expect(output.spawnParity).toBe(true)
  expect(output.interruptParity).toBe(true)
  expect(output.spawnDescriptionMatches).toBe(true)
  expect(output.interruptDescriptionMatches).toBe(true)
  expect(output.spawnedTarget).toBe('native-lead-worker')
  expect(output.memberTargets).toEqual(['lead', 'native-lead-worker'])
  expect(output.listedTargetStatus).toBeDefined()
  expect(output.interrupted).toBe(output.listedTargetStatus)
  expect(output.memberToolNames).toEqual([
    'send_message',
    'list_agents',
    'wait_agent',
    'team_task_create',
    'team_task_list',
    'team_task_get',
    'team_task_update',
  ])
  expect(output.memberDenied).toBe(true)
})
