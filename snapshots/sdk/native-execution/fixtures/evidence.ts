/**
 * Shared fixture evidence for the keyless native-execution SDK scenario.
 *
 * The scripted external model boundary and the scripted OAR child runtime write
 * observable facts to one JSONL file. The snapshot spec asserts those facts
 * after the real SDK subprocess, Loader containers, Agent loop, persistence, and
 * Team service have run; neither fixture stands in for a production component.
 * @module native-execution/fixtures/evidence
 */
import { appendFileSync } from 'node:fs'

/** One observable fact recorded by a fixture boundary. */
export interface NativeEvidenceRecord {
  readonly role: 'lead' | 'member'
  readonly phase: string
  readonly [key: string]: unknown
}

/** Append one evidence record to the scenario-owned JSONL file. */
export function recordEvidence(entry: NativeEvidenceRecord): void {
  const path = process.env['DSH_NATIVE_FIXTURE_EVIDENCE']
  if (path === undefined || path === '') return
  appendFileSync(path, `${JSON.stringify(entry)}\n`)
}

/** Read the evidence file as parsed records; missing file means no records yet. */
export function readEvidence(path: string): NativeEvidenceRecord[] {
  const { readFileSync, existsSync } = process.getBuiltinModule('node:fs')
  if (!existsSync(path)) return []
  const text = readFileSync(path, 'utf8') as string
  return text.split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line) as NativeEvidenceRecord)
}
