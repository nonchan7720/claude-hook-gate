// エンジンの `$` から Io を作る。hook モジュールはここ経由でしかファイルやプロセスに触れない。
import type { Engine } from 'claude-code'
import { CLAUDE_CONFIG_DIRS, pickConfigDir } from './config-dir.ts'
import { resolveLang } from './i18n.ts'
import type { DirEntry, EnvVars, Io, RunOptions, RunResult, Stat } from './io.ts'

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** `$.env.get` は名前をソース上の文字列リテラルで書く必要があるので、参照する変数を1つずつ並べる。 */
async function readEnv($: Engine): Promise<EnvVars> {
  const [
    HOME,
    PATH,
    CLAUDE_FEEDBACK_DIR,
    DOGWOOD_BIN,
    TERM_PROGRAM,
    __CFBundleIdentifier,
    FEEDBACK_GATE_LANG,
    FEEDBACK_GATE_ASK_AGENT_TYPES,
    FEEDBACK_GATE_ALLOW_RECIPIENTS,
    FEEDBACK_GATE_IN_EXEC,
    LC_ALL,
    LC_MESSAGES,
    LANG,
  ] = await Promise.all([
    $.env.get('HOME'),
    $.env.get('PATH'),
    $.env.get('CLAUDE_FEEDBACK_DIR'),
    $.env.get('DOGWOOD_BIN'),
    $.env.get('TERM_PROGRAM'),
    $.env.get('__CFBundleIdentifier'),
    $.env.get('FEEDBACK_GATE_LANG'),
    $.env.get('FEEDBACK_GATE_ASK_AGENT_TYPES'),
    $.env.get('FEEDBACK_GATE_ALLOW_RECIPIENTS'),
    $.env.get('FEEDBACK_GATE_IN_EXEC'),
    $.env.get('LC_ALL'),
    $.env.get('LC_MESSAGES'),
    $.env.get('LANG'),
  ])
  return {
    HOME,
    PATH,
    CLAUDE_FEEDBACK_DIR,
    DOGWOOD_BIN,
    TERM_PROGRAM,
    __CFBundleIdentifier,
    FEEDBACK_GATE_LANG,
    FEEDBACK_GATE_ASK_AGENT_TYPES,
    FEEDBACK_GATE_ALLOW_RECIPIENTS,
    FEEDBACK_GATE_IN_EXEC,
    LC_ALL,
    LC_MESSAGES,
    LANG,
  }
}

/** options はプラグイン設定（userConfig）。`language` がメッセージの言語を決める（auto なら OS の言語設定）。
 * `autoCount` が true のときだけ違反時に count を自動で上げる（既定 false: 違反の検出だけでルールを強めない）。 */
export async function createIo($: Engine, options: Readonly<Record<string, unknown>> = {}): Promise<Io> {
  const [env, projectDir, cwd] = await Promise.all([readEnv($), $.session.root(), $.session.cwd()])
  const lang = resolveLang(env, options.language)
  const exists = (path: string): Promise<boolean> => $.fs.exists(path).catch(() => false)
  const [projectConfigDir, homeConfigDir] = await Promise.all([
    pickConfigDir(CLAUDE_CONFIG_DIRS, projectDir, exists),
    pickConfigDir(CLAUDE_CONFIG_DIRS, env.HOME || '~', exists),
  ])

  const stat = async (path: string): Promise<Stat | undefined> => {
    try {
      const s = await $.fs.stat(path)
      return { kind: s.kind, size: s.size, mtimeMs: s.mtimeMs }
    } catch {
      return undefined
    }
  }

  const run = async (argv: readonly string[], options: RunOptions = {}): Promise<RunResult> => {
    try {
      const r = await $.process.run(argv, {
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      })
      return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, timedOut: false }
    } catch (e) {
      // 起動できない・タイムアウトのどちらも process.run は拒否で返す（呼び出し側が経過時間で見分ける）。
      return { exitCode: 1, stdout: '', stderr: '', timedOut: false, error: errorText(e) }
    }
  }

  const existing = async (paths: readonly string[]): Promise<string[]> => {
    const found: string[] = []
    for (const p of paths) if (await $.fs.exists(p).catch(() => false)) found.push(p)
    return found
  }

  return {
    env,
    lang,
    autoCount: options.autoCount === true,
    projectDir,
    cwd,
    pluginRoot: $.plugin.root,
    configDirNames: CLAUDE_CONFIG_DIRS,
    projectConfigDir,
    homeConfigDir,
    readFile: (path) => $.fs.read(path).then(String, () => undefined),
    writeFile: (path, text) => $.fs.write(path, text),
    exists,
    stat,
    list: async (path): Promise<DirEntry[]> => {
      try {
        return (await $.fs.list(path)).map((e) => ({ name: e.name, kind: e.kind, mtimeMs: e.mtimeMs }))
      } catch {
        return []
      }
    },
    // エンジンの $.fs は実行権限ビットを返さないので、通常ファイルであることだけを確かめる。
    isExecutable: async (path) => (await stat(path))?.kind === 'file',
    // $.fs には削除が無いので、rm / rmdir を引数ベクタで直接呼ぶ（シェルは介さない）。
    removeFiles: async (paths) => {
      const found = await existing(paths)
      if (found.length > 0) await run(['rm', '-f', '--', ...found])
    },
    removeDir: async (path) => {
      if ((await stat(path))?.kind === 'dir') await run(['rmdir', '--', path])
    },
    removeTree: async (path) => {
      if (await $.fs.exists(path).catch(() => false)) await run(['rm', '-rf', '--', path])
    },
    run,
    now: () => $.clock.now(),
    progress: (text) => $.ui.status(text),
    result: (text) => $.ui.status(text),
    redraw: () => $.ui.invalidate('ui.render'),
    every: (ms, fn) => {
      const timer = $.clock.every(ms, fn)
      return () => timer.cancel()
    },
  }
}
