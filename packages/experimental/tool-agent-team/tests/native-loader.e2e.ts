import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'

const driver = fileURLToPath(new URL('./fixtures/native-loader/driver.ts', import.meta.url))
const configPath = fileURLToPath(new URL('./fixtures/native-loader/composition.patch.yml', import.meta.url))

it('composes configured Team backends and the native Team projection through Loader', { timeout: 75_000, retry: 0 }, async () => {
  const { stdout, stderr } = await runLoaderSmoke({
    label: 'experimental Team configured-backend and native projection composition',
    tempDirPrefix: 'dsh-team-native-loader-',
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
  expect(JSON.parse(stdout)).toEqual({
    backend: {
      enum: ['claude-native'],
      describesFixture: true,
    },
    nativeToolNames: [
      'send_message',
      'list_agents',
      'wait_agent',
      'team_task_create',
      'team_task_list',
      'team_task_get',
      'team_task_update',
    ],
    memberTargets: ['lead', 'native-worker'],
    task: { id: 'task-1', revision: 1, status: 'pending' },
  })
})
