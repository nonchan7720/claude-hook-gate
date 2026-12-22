// Claude の mod（TS）と `feedback-gate exec`（Go）が HOME の設定ディレクトリの組み合わせごとに同じ枠を使うことと、
// 共有ディレクトリに書けないときに枠を待たないことを確かめる。Codex の gate との一致は internal/hookgate の Go のテストで見る。
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { Io } from '../src/io.ts'
import { runWithSlot } from '../src/shared-run.ts'
import { writeGateYaml } from './helpers/gate.ts'
import { feedbackGateBin } from './helpers/go-binary.ts'
import { makeIo, rmTree, sharedDirOf, tmpDir, withTmp } from './helpers/node-io.ts'

describe('the shared directory of the mod and of exec', () => {
  for (const dirs of [['.claude', '.agents'], ['.claude'], ['.agents'], []]) {
    test(`HOME with ${dirs.join(' and ') || 'neither'}`, async () => {
      const proj = tmpDir()
      const home = tmpDir()
      try {
        writeGateYaml(proj, { max_parallel: 1 })
        for (const d of dirs) fs.mkdirSync(path.join(home, d))
        const want = await sharedDirOf(proj, home)
        const { FEEDBACK_GATE_IN_EXEC: _i, CLAUDE_PROJECT_DIR: _p, ...env } = process.env as Record<string, string>
        const r = spawnSync(feedbackGateBin(), ['exec', '--', 'sh', '-c', 'ls -d "$HOME"/.*/.gate-status/shared/*/slot.*'], {
          cwd: proj,
          env: { ...env, HOME: home },
          encoding: 'utf8',
        })
        expect(r.stdout).toBe(`${path.join(want, 'slot.0')}\n`)
      } finally {
        rmTree(proj)
        rmTree(home)
      }
    })
  }
})

describe('an unwritable shared directory', () => {
  for (const [name, started] of [
    ['a busy slot', Date.now()],
    ['a stale slot', 1],
  ] as const) {
    test(`does not wait for ${name}`, () =>
      withTmp(async (proj) => {
        const home = tmpDir()
        try {
          const slot = path.join(await sharedDirOf(proj, home), 'slot.0')
          fs.mkdirSync(slot, { recursive: true })
          fs.writeFileSync(path.join(slot, 'info.json'), JSON.stringify({ started, timeoutMs: 600_000 }))
          fs.writeFileSync(path.join(slot, 'pid'), String(process.pid))
          const base = makeIo({ projectDir: proj, env: { HOME: home } })
          // root で走るテストでは chmod が効かないので、mkdir を失敗させる Io に差し替える。
          const io: Io = {
            ...base,
            run: (argv, options) =>
              argv[2]?.startsWith('mkdir ') ? Promise.resolve({ exitCode: 1, stdout: '', stderr: '', timedOut: false }) : base.run(argv, options),
            removeTree: async () => undefined,
          }
          let pidFiles: string[] | undefined
          await runWithSlot(io, 1, 1000, async (files) => {
            pidFiles = files
            return { out: '', ok: true, timedOut: false, logpath: '' }
          })
          expect(pidFiles).toEqual([])
        } finally {
          rmTree(home)
        }
      }))
  }
})
