import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'

const driver = fileURLToPath(new URL('./fixtures/native-loader/native-lead-session.driver.ts', import.meta.url))
const configPath = fileURLToPath(new URL('./fixtures/native-loader/native-lead-session.patch.yml', import.meta.url))

it('runs a native Team Lead turn through the real Loader and Team tools', { timeout: 75_000, retry: 0 }, async () => {
  const evidenceDir = await mkdtemp(join(tmpdir(), 'dsh-team-native-lead-session-'))
  try {
    const evidencePath = join(evidenceDir, 'evidence.jsonl')
    const { stdout, stderr } = await runLoaderSmoke({
      label: 'experimental Team native Lead session composition',
      tempDirPrefix: 'dsh-team-native-lead-',
      binScript: driver,
      libBinScript: driver,
      configPath,
      tsconfigPath: fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url)),
      processTimeoutMs: 60_000,
      env: {
        DEEPSEEK_API_KEY: '',
        DSH_NATIVE_FIXTURE_EVIDENCE: evidencePath,
      },
    })
    expect(stderr).toBe('')
    const output = JSON.parse(stdout) as {
      readonly finalAssistantText?: string
      readonly assistantTexts?: readonly string[]
      readonly rootHasRequestHeader: boolean
      readonly rootNativeBindings: number
      readonly selectedPreset?: string
      readonly leadTools?: readonly string[]
      readonly spawnedTarget?: string
      readonly rosterTargets?: readonly string[]
      readonly interrupted?: string
      readonly memberTools?: readonly string[]
      readonly memberAborted: boolean
      readonly memberCount: number
      readonly memberNativeBindings: number
      readonly memberHasRequestHeader: boolean
    }
    // A queued settlement notice may start a later native turn; the staged Lead
    // turn itself must have completed with its own assistant text.
    expect(output.assistantTexts).toContain('NATIVE_LEAD_DONE')
    // The native root never enters the DSH model loop.
    expect(output.rootHasRequestHeader).toBe(false)
    expect(output.rootNativeBindings).toBe(1)
    expect(output.selectedPreset).toBe('native-fixture-lead')
    expect(output.leadTools).toHaveLength(9)
    expect(output.leadTools).toEqual(expect.arrayContaining(['spawn_teammate', 'interrupt_agent']))
    expect(output.spawnedTarget).toBe('native-worker')
    expect(output.rosterTargets).toEqual(['lead', 'native-worker'])
    expect(output.interrupted).toBe('running')
    expect(output.memberTools).toHaveLength(7)
    expect(output.memberTools).not.toEqual(expect.arrayContaining(['spawn_teammate']))
    expect(output.memberAborted).toBe(true)
    expect(output.memberCount).toBe(1)
    expect(output.memberNativeBindings).toBe(1)
    expect(output.memberHasRequestHeader).toBe(false)
  } finally {
    await rm(evidenceDir, { recursive: true, force: true })
  }
})
