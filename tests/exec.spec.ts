// `feedback-gate exec`（Go 製の feedback-gate バイナリ）: 子プロセスへの標準入出力の受け渡しと、シグナルの扱い・枠の返却を確かめる。
import { describe, expect, test } from 'bun:test'
import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { writeGateYaml } from './helpers/gate.ts'
import { feedbackGateBin } from './helpers/go-binary.ts'
import { rmTree, sharedDirOf, tmpDir } from './helpers/node-io.ts'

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

function childEnv(env: Env): Record<string, string> {
  const { FEEDBACK_GATE_IN_EXEC: _i, CLAUDE_PROJECT_DIR: _p, ...base } = process.env as Record<string, string>
  return { ...base, HOME: env.home, LANG: 'en_US.UTF-8', LC_ALL: '', LC_MESSAGES: '', FEEDBACK_GATE_LANG: '' }
}

type Running = { proc: ChildProcessWithoutNullStreams; stderr: () => string; done: Promise<{ stdout: string; stderr: string; exitCode: number | null }> }

/** argv を新しいセッション（制御端末なし）で起動する。テストを端末から走らせても、SIGINT の扱いが変わらないように。 */
function run(env: Env, argv: string[], stdin = ''): Running {
  const proc = spawn(argv[0] as string, argv.slice(1), { cwd: env.proj, env: childEnv(env), detached: true })
  let stdout = ''
  let stderr = ''
  proc.stdout.on('data', (d) => {
    stdout += d
  })
  proc.stderr.on('data', (d) => {
    stderr += d
  })
  proc.stdin.end(stdin)
  const done = new Promise<{ stdout: string; stderr: string; exitCode: number | null }>((resolve) => {
    proc.on('close', (exitCode) => resolve({ stdout, stderr, exitCode }))
  })
  return { proc, stderr: () => stderr, done }
}

const start = (env: Env, script: string, stdin = '') => run(env, [feedbackGateBin(), 'exec', '--', 'sh', '-c', script], stdin)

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

const hasPython = spawnSync('python3', ['-c', 'import pty']).status === 0

// 子: 受けた SIGINT を数える。最初の 1 回の後も少し待って、2 回目が来ないかを見る。
const COUNT_SIGINT = `
import signal, sys, time
count = 0
def on_int(*_):
    global count
    count += 1
signal.signal(signal.SIGINT, on_int)
open('ready', 'w').close()
while count == 0:
    time.sleep(0.01)
end = time.time() + 1
while time.time() < end:
    time.sleep(0.01)
open('count', 'w').write(str(count))
`

// 親: argv を擬似端末で（制御端末のフォアグラウンドとして）起動し、ready ができたら Ctrl-C を 1 回打つ。
const PRESS_CTRL_C = `
import os, pty, sys, time
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
while not os.path.exists('ready'):
    time.sleep(0.02)
os.write(fd, b'\\x03')
while True:
    try:
        if not os.read(fd, 1024):
            break
    except OSError:
        break
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
`

describe('feedback-gate exec', () => {
  test('passes stdin, stdout, stderr and the exit code through', () =>
    withEnv(async (env) => {
      const r = await start(env, 'cat; echo err >&2; exit 3', 'in\n').done
      expect(r).toEqual({ stdout: 'in\n', stderr: 'err\n', exitCode: 3 })
      expect(slots(env)).toEqual([])
    }))

  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    test(`forwards ${signal} to the command, waits for it and returns the slot`, () =>
      withEnv(async (env) => {
        const ready = path.join(env.proj, 'ready')
        const name = signal.slice(3)
        // sleep は出力を継がせず trap で止める（残るとパイプが閉じない）
        const r = start(env, `sleep 20 >/dev/null 2>&1 & trap "kill $!; echo cleanup; sleep 0.2; exit 7" ${name}; : > ready; wait`)
        await waitFor(() => fs.existsSync(ready))
        expect(slots(env)).toEqual(['slot.0'])
        r.proc.kill(signal)
        const { stdout, exitCode } = await r.done
        expect({ stdout, exitCode }).toEqual({ stdout: 'cleanup\n', exitCode: 7 })
        expect(slots(env)).toEqual([])
      }))
  }

  test('an ignored SIGHUP (nohup) stops neither the wait nor the command', () =>
    withEnv(async (env) => {
      const holder = spawn('sleep', ['30'])
      try {
        const slot = path.join(await sharedDirOf(env.proj, env.home), 'slot.0')
        fs.mkdirSync(slot, { recursive: true })
        fs.writeFileSync(path.join(slot, 'info.json'), JSON.stringify({ started: Date.now(), timeoutMs: 600_000 }))
        fs.writeFileSync(path.join(slot, 'pid'), String(holder.pid))
        const script = ': > ready; sleep 1; echo done'
        const r = run(env, ['sh', '-c', 'trap "" HUP; exec "$@"', 'sh', feedbackGateBin(), 'exec', '--', 'sh', '-c', script])
        await waitFor(() => r.stderr().includes('waiting'))
        await Bun.sleep(200)
        r.proc.kill('SIGHUP')
        await Bun.sleep(200)
        expect(r.proc.exitCode ?? r.proc.signalCode).toBeNull()
        holder.kill('SIGKILL')
        await waitFor(() => fs.existsSync(path.join(env.proj, 'ready')))
        r.proc.kill('SIGHUP')
        const { stdout, exitCode } = await r.done
        expect({ stdout, exitCode }).toEqual({ stdout: 'done\n', exitCode: 0 })
        expect(slots(env)).toEqual([])
      } finally {
        holder.kill('SIGKILL')
      }
    }))

  test.skipIf(!hasPython)('Ctrl-C at the terminal reaches the command only once', () =>
    withEnv(async (env) => {
      fs.writeFileSync(path.join(env.proj, 'count_sigint.py'), COUNT_SIGINT)
      const r = await run(env, ['python3', '-c', PRESS_CTRL_C, feedbackGateBin(), 'exec', '--', '/usr/bin/env', 'python3', 'count_sigint.py']).done
      expect({ exitCode: r.exitCode, count: fs.readFileSync(path.join(env.proj, 'count'), 'utf8') }).toEqual({ exitCode: 0, count: '1' })
      expect(slots(env)).toEqual([])
    }),
  )
})
