// `feedback-gate exec`（Go 製の feedback-gate バイナリ）: 子プロセスへの標準入出力の受け渡しと、シグナルの転送・枠の返却を確かめる。
import { describe, expect, test } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { writeGateYaml } from './helpers/gate.ts'
import { feedbackGateBin } from './helpers/go-binary.ts'
import { rmTree, tmpDir } from './helpers/node-io.ts'

type Env = { proj: string; home: string }

async function withEnv<T>(body: (env: Env) => Promise<T>): Promise<T> {
  const env = { proj: tmpDir(), home: tmpDir() }
  try {
    writeGateYaml(env.proj, { max_parallel: 1 })
    return await body(env)
  } finally {
    rmTree(env.proj)
    rmTree(env.home)
  }
}

function start(env: Env, script: string, stdin = '') {
  const { FEEDBACK_GATE_IN_EXEC: _i, CLAUDE_PROJECT_DIR: _p, ...base } = process.env as Record<string, string>
  return Bun.spawn([feedbackGateBin(), 'exec', '--', 'sh', '-c', script], {
    cwd: env.proj,
    env: { ...base, HOME: env.home },
    stdin: new TextEncoder().encode(stdin),
    stdout: 'pipe',
    stderr: 'pipe',
  })
}

/** HOME の下にある同時実行枠。 */
function slots(env: Env): string[] {
  const shared = path.join(env.home, '.claude', '.gate-status', 'shared')
  if (!fs.existsSync(shared)) return []
  return fs.readdirSync(shared).flatMap((id) => fs.readdirSync(path.join(shared, id)).filter((name) => name.startsWith('slot.')))
}

async function waitFor(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!done()) {
    if (Date.now() > deadline) throw new Error('timed out')
    await Bun.sleep(20)
  }
}

describe('feedback-gate exec', () => {
  test('passes stdin, stdout, stderr and the exit code through', () =>
    withEnv(async (env) => {
      const proc = start(env, 'cat; echo err >&2; exit 3', 'in\n')
      const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
      expect({ stdout, stderr, exitCode }).toEqual({ stdout: 'in\n', stderr: 'err\n', exitCode: 3 })
      expect(slots(env)).toEqual([])
    }))

  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    test(`forwards ${signal} to the command, waits for it and returns the slot`, () =>
      withEnv(async (env) => {
        const ready = path.join(env.proj, 'ready')
        const name = signal.slice(3)
        // sleep は出力を継がせず trap で止める（残るとパイプが閉じない）
        const proc = start(env, `sleep 20 >/dev/null 2>&1 & trap "kill $!; echo cleanup; sleep 0.2; exit 7" ${name}; : > ready; wait`)
        await waitFor(() => fs.existsSync(ready))
        expect(slots(env)).toEqual(['slot.0'])
        proc.kill(signal)
        const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
        expect({ stdout, exitCode }).toEqual({ stdout: 'cleanup\n', exitCode: 7 })
        expect(slots(env)).toEqual([])
      }))
  }
})
