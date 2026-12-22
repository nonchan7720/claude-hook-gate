// gate と `feedback-gate exec` の入れ子: 枠を持って走らせるコマンドには FEEDBACK_GATE_IN_EXEC=1 を渡し、その中の gate は枠を取らない。
import { describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { runGate } from '../src/gate.ts'
import { sessionStartGate } from '../src/gate-session-start.ts'
import { read, writeChangedFiles, writeGateYaml } from './helpers/gate.ts'
import { makeIo, rmTree, sharedDirOf, tmpDir, withTmp } from './helpers/node-io.ts'

// biome-ignore lint/suspicious/noTemplateCurlyInString: シェルの展開
const RECORD = 'echo "${FEEDBACK_GATE_IN_EXEC:-unset}" > seen'

const cases = [
  { name: 'a shared run with a slot', maxParallel: 1, share: true, want: '1\n' },
  { name: 'an unshared run with a slot', maxParallel: 1, share: false, want: '1\n' },
  { name: 'a shared run without a limit', maxParallel: false, share: true, want: 'unset\n' },
  { name: 'an unshared run without a limit', maxParallel: false, share: false, want: 'unset\n' },
]

describe('the command of a gate that holds a slot', () => {
  for (const c of cases) {
    test(`rules: ${c.name}`, () =>
      withTmp(async (proj) => {
        writeGateYaml(proj, { policy: false, max_parallel: c.maxParallel, rules: [{ match: '**/*.py', run: [{ cmd: RECORD, share: c.share }] }] })
        writeChangedFiles(proj, 'sess1', 'x.py')
        await runGate(makeIo({ projectDir: proj }), { sessionId: 'sess1', phase: 'rules' })
        expect(read(path.join(proj, 'seen'))).toBe(c.want)
      }))

    test(`session_start: ${c.name}`, () =>
      withTmp(async (proj) => {
        writeGateYaml(proj, { max_parallel: c.maxParallel, session_start: [{ name: 'a', cmd: RECORD }] })
        await sessionStartGate(makeIo({ projectDir: proj }), { source: 'startup' })
        expect(read(path.join(proj, 'seen'))).toBe(c.want)
      }))
  }
})

describe('a gate inside exec takes no slot', () => {
  /** 全部の枠が埋まった状態で body を走らせる。枠を待つ不具合があっても、sleep の終了で抜ける。 */
  async function withBusySlot(cfg: Record<string, unknown>, body: (proj: string, io: ReturnType<typeof makeIo>) => Promise<void>): Promise<void> {
    const home = tmpDir()
    const proj = tmpDir()
    const holder = spawn('sleep', ['12'])
    try {
      writeGateYaml(proj, { max_parallel: 1, ...cfg })
      const slot = path.join(await sharedDirOf(proj, home), 'slot.0')
      fs.mkdirSync(slot, { recursive: true })
      fs.writeFileSync(path.join(slot, 'info.json'), JSON.stringify({ started: Date.now(), timeoutMs: 600_000 }))
      fs.writeFileSync(path.join(slot, 'pid'), String(holder.pid))
      const started = Date.now()
      await body(proj, makeIo({ projectDir: proj, env: { HOME: home, FEEDBACK_GATE_IN_EXEC: '1' } }))
      expect(Date.now() - started).toBeLessThan(5000)
      expect(fs.existsSync(path.join(proj, 'seen'))).toBe(true)
    } finally {
      holder.kill('SIGKILL')
      rmTree(proj)
      rmTree(home)
    }
  }

  for (const share of [true, false]) {
    test(`rules (share: ${share})`, () =>
      withBusySlot({ policy: false, rules: [{ match: '**/*.py', run: [{ cmd: 'echo ran > seen', share }] }] }, async (proj, io) => {
        writeChangedFiles(proj, 'sess1', 'x.py')
        await runGate(io, { sessionId: 'sess1', phase: 'rules' })
      }))
  }

  test('session_start', () =>
    withBusySlot({ session_start: [{ name: 'a', cmd: 'echo ran > seen' }] }, async (_proj, io) => {
      await sessionStartGate(io, { source: 'startup' })
    }))
})
