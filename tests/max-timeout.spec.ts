// gate.yaml の max_timeout（コマンド 1 本の timeout の上限）と、600 秒を超える実行。長い時間は待たず、上限の値・時計・
// タイマーを注入して確かめる。
import { describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { createIo } from '../src/engine-io.ts'
import { runGate } from '../src/gate.ts'
import { parseItem, sessionStartGate } from '../src/gate-session-start.ts'
import type { Io, RunOptions } from '../src/io.ts'
import { listRunning, publishRunning } from '../src/running-registry.ts'
import { hashKey, runShared } from '../src/shared-run.ts'
import { maxTimeoutOf } from '../src/timeouts.ts'
import { type FakeEngineOptions, makeEngine } from './helpers/fake-engine.ts'
import { writeChangedFiles, writeGateYaml } from './helpers/gate.ts'
import { makeIo, sharedDirOf, withTmp } from './helpers/node-io.ts'

/** sh -c で走らせたコマンドの timeoutMs を控える Io。 */
function recordingIo(proj: string, seen: Map<string, number | undefined>): Io {
  const io = makeIo({ projectDir: proj })
  return {
    ...io,
    run: (argv: readonly string[], options?: RunOptions) => {
      const script = argv[0] === 'sh' ? (argv[2] ?? '') : ''
      const marker = /echo (m\d)/.exec(script)?.[1]
      if (marker) seen.set(marker, options?.timeoutMs)
      return io.run(argv, options)
    },
  }
}

describe('max_timeout', () => {
  test('default, above 600, above 3600 and invalid values', () => {
    expect(maxTimeoutOf(null)).toBe(600)
    expect(maxTimeoutOf({})).toBe(600)
    expect(maxTimeoutOf({ max_timeout: 1800 })).toBe(1800)
    expect(maxTimeoutOf({ max_timeout: 30 })).toBe(30)
    expect(maxTimeoutOf({ max_timeout: 3600 })).toBe(3600)
    expect(maxTimeoutOf({ max_timeout: 3601 })).toBe(3600)
    for (const bad of [0, -1, '900', false, true, Number.NaN, Number.POSITIVE_INFINITY, [900]]) {
      expect(maxTimeoutOf({ max_timeout: bad })).toBe(600)
    }
  })

  test('the ceiling applies to each command; timeout: defaults stay', async () => {
    for (const [maxTimeout, long, plain] of [
      [undefined, 600_000, 300_000],
      [1800, 1_800_000, 300_000],
      [9999, 3_600_000, 300_000],
      [100, 100_000, 100_000],
    ] as const) {
      await withTmp(async (proj) => {
        writeGateYaml(proj, {
          policy: false,
          ...(maxTimeout === undefined ? {} : { max_timeout: maxTimeout }),
          rules: [{ match: '*.py', run: [{ cmd: 'echo m1', timeout: 5000 }, 'echo m2'] }],
        })
        fs.writeFileSync(path.join(proj, 'x.py'), '')
        writeChangedFiles(proj, 's1', 'x.py')
        const seen = new Map<string, number | undefined>()
        await runGate(recordingIo(proj, seen), { sessionId: 's1', phase: 'rules' })
        expect(Object.fromEntries(seen)).toEqual({ m1: long, m2: plain })
      })
    }
  })

  test('session_start: the ceiling replaces the fixed 600', () =>
    withTmp(async (proj) => {
      expect(parseItem({ cmd: 'x', timeout: 9999 }, 1800)?.timeout).toBe(1800)
      expect(parseItem({ cmd: 'x' }, 1800)?.timeout).toBe(10)
      expect(parseItem({ cmd: 'x' }, 5)?.timeout).toBe(5)
      writeGateYaml(proj, { max_timeout: 900, session_start: [{ cmd: 'echo m1', timeout: 5000 }] })
      const seen = new Map<string, number | undefined>()
      await sessionStartGate(recordingIo(proj, seen), { session_id: 's1', source: 'startup' })
      expect(seen.get('m1')).toBe(900_000)
    }))
})

const LONG_MS = 700_000

const engineIo = async (proj: string, extra: Partial<FakeEngineOptions> = {}) => {
  const log = { runLog: [] as string[][], spawnLog: [] as string[][], afterLog: [] as number[] }
  const io = await createIo(makeEngine({ projectDir: proj, ...log, ...extra }).$)
  return { io, ...log }
}

/** 子と孫の PID を書いて待ち続けるコマンド。 */
const TREE = 'echo $$ > p1; sleep 30 & echo $! > p2; echo started; wait'
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  // 回収前のゾンビは終わったものとみなす。
  try {
    return !/\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'))
  } catch {
    return true
  }
}
const pids = (proj: string): number[] => ['p1', 'p2'].map((f) => Number(fs.readFileSync(path.join(proj, f), 'utf8')))

describe('runs longer than $.process.run allows (600 s)', () => {
  test('up to 600 s goes through process.run, above it through process.spawn', () =>
    withTmp(async (proj) => {
      const { io, runLog, spawnLog, afterLog } = await engineIo(proj)
      await io.run(['true'], { timeoutMs: 600_000 })
      expect(runLog).toEqual([['true']])
      expect(spawnLog).toEqual([])
      await io.run(['true'], { timeoutMs: 600_001 })
      expect(spawnLog).toEqual([['true']])
      expect(afterLog).toEqual([600_001])
    }))

  test('output, exit code, cwd, env, stdin and death by signal', () =>
    withTmp(async (proj) => {
      const { io } = await engineIo(proj)
      const r = await io.run(['sh', '-c', 'cat; echo "$X"; pwd; echo err >&2; exit 7'], { cwd: proj, env: { X: 'y' }, stdin: 'in\n', timeoutMs: LONG_MS })
      expect(r).toEqual({ exitCode: 7, stdout: `in\ny\n${proj}\n`, stderr: 'err\n', timedOut: false })
      expect((await io.run(['sh', '-c', 'kill -9 $$'], { timeoutMs: LONG_MS })).exitCode).toBe(1)
    }))

  test('each stream is cut at 4 MiB like process.run', () =>
    withTmp(async (proj) => {
      const { io } = await engineIo(proj)
      const r = await io.run(['sh', '-c', 'head -c 5000000 /dev/zero | tr "\\0" a; echo end >&2'], { timeoutMs: LONG_MS })
      expect(r.stdout.length).toBe(4_194_304)
      expect(r.stderr).toBe('end\n')
    }))

  test('timeout: the command and its descendants are killed, and it is reported as timed out', () =>
    withTmp(async (proj) => {
      const { io } = await engineIo(proj, { afterDelay: () => 500 })
      const r = await io.run(['sh', '-c', TREE], { cwd: proj, timeoutMs: LONG_MS })
      expect(r).toEqual({ exitCode: 1, stdout: '', stderr: '', timedOut: true })
      expect(pids(proj).filter(alive)).toEqual([])
    }))

  test('interrupt: the command and its descendants are killed and the run is an error, not a timeout', () =>
    withTmp(async (proj) => {
      const abort = new AbortController()
      const { io } = await engineIo(proj, { signal: abort.signal })
      setTimeout(() => abort.abort(), 500)
      const r = await io.run(['sh', '-c', TREE], { cwd: proj, timeoutMs: LONG_MS })
      expect(r.timedOut).toBe(false)
      expect(r.error).toContain('aborted')
      await new Promise((res) => setTimeout(res, 200))
      expect(pids(proj).filter(alive)).toEqual([])
    }))

  test('the gate runs a command with a long timeout through spawn and reports its failure', () =>
    withTmp(async (proj) => {
      writeGateYaml(proj, {
        policy: false,
        max_timeout: 1800,
        consistency_checks: [{ name: 'c', run: [{ cmd: 'echo boom; exit 3', timeout: 1500 }] }],
        rules: [{ match: '*.py', run: ['true'], run_checks: ['c'] }],
      })
      fs.writeFileSync(path.join(proj, 'x.py'), '')
      writeChangedFiles(proj, 's1', 'x.py')
      const { io, spawnLog, afterLog } = await engineIo(proj)
      await runGate(io, { sessionId: 's1', phase: 'rules' })
      const r = await runGate(io, { sessionId: 's1', phase: 'checks' })
      expect(r.exitCode).toBe(2)
      expect(r.stderr).toContain('boom')
      expect(spawnLog.length).toBe(1)
      expect(afterLog).toEqual([1_500_000])
    }))
})

describe('leftovers are not judged dead while a long run can still be going', () => {
  const T0 = 1_000_000

  test('running registry', () =>
    withTmp(async (proj) => {
      const at = (now: number) => makeIo({ projectDir: proj, now: () => now })
      await publishRunning(at(T0), 's.long', [{ name: 'long', cmd: 'x', started: T0, timeoutMs: 3_600_000 }])
      await publishRunning(at(T0), 's.wait', [{ name: 'wait', cmd: 'x', started: T0, waiting: true }])
      await publishRunning(at(T0), 's.short', [{ name: 'short', cmd: 'x', started: T0 }])
      const names = async (now: number) => (await listRunning(at(now), 's')).map((e) => e.name).sort()
      expect(await names(T0 + 660_000)).toEqual(['long', 'short', 'wait'])
      expect(await names(T0 + 660_001)).toEqual(['long', 'wait'])
      expect(await names(T0 + 3_660_000)).toEqual(['long', 'wait'])
      expect(await names(T0 + 3_660_001)).toEqual([])
    }))

  test('a request queued by a waiter long ago is still batched into the next run', () =>
    withTmp(async (proj) => {
      const queue = path.join(await sharedDirOf(proj), `${hashKey('k')}.queue`)
      fs.mkdirSync(queue, { recursive: true })
      fs.writeFileSync(path.join(queue, 'w.json'), JSON.stringify({ started: Date.now() - 3_000_000, key: 'k', files: ['b.py'] }))
      let got: string[] = []
      await runShared(makeIo({ projectDir: proj }), 'k', ['a.py'], 10_000, async (_pid, files) => {
        got = files
        return { out: '', ok: true, timedOut: false, logpath: '' }
      })
      expect(got).toEqual(['a.py', 'b.py'])
    }))
})
