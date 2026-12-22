// hook モジュールの実行環境は Node も DOM も持たず、ファイルやプロセスには `$`（エンジン）経由でしか
// 触れない。ポートしたロジックはすべてこの Io インターフェースだけに依存し、実環境では
// engine-io.ts が `$` から、テストでは tests/helpers/node-io.ts が Node から実装する（command hook の Go 版は internal/hookgate/osio.go）。
import type { Lang } from './i18n.ts'

export type EnvVars = {
  HOME?: string
  PATH?: string
  CLAUDE_FEEDBACK_DIR?: string
  DOGWOOD_BIN?: string
  TERM_PROGRAM?: string
  __CFBundleIdentifier?: string
  /** メッセージの言語の判定に使う（i18n.ts）。FEEDBACK_GATE_LANG はこのプラグイン専用の上書き。 */
  FEEDBACK_GATE_LANG?: string
  /** agentLaunchGuard の確認対象にする subagent_type（`,` か `;` 区切り。未設定・空なら既定）。agent-launch-guard.ts の agentLaunchLists が読む。 */
  FEEDBACK_GATE_ASK_AGENT_TYPES?: string
  /** agentLaunchGuard が確認なしで送ってよい SendMessage の宛先（`,` か `;` 区切り。未設定・空なら既定）。 */
  FEEDBACK_GATE_ALLOW_RECIPIENTS?: string
  /** 外側（`feedback-gate exec` か gate のコマンド）が同時実行枠を持っている印。gate は枠を使わない。 */
  FEEDBACK_GATE_IN_EXEC?: string
  LC_ALL?: string
  LC_MESSAGES?: string
  LANG?: string
}

export type DirEntry = { name: string; kind: 'file' | 'dir' | 'other'; mtimeMs: number }
export type Stat = { kind: 'file' | 'dir' | 'other'; size: number; mtimeMs: number }

export type RunOptions = {
  cwd?: string
  /** ホストの環境変数の上に重ねる値。 */
  env?: Record<string, string>
  stdin?: string
  timeoutMs?: number
}

export type RunResult = {
  exitCode: number
  stdout: string
  stderr: string
  /** タイムアウトで打ち切られた。 */
  timedOut: boolean
  /** 起動できなかった、などの理由（exitCode は 1）。 */
  error?: string
}

export interface Io {
  /** フックが参照する環境変数のスナップショット。 */
  readonly env: Readonly<EnvVars>
  /** hook が出すメッセージの言語（プラグイン設定の language と OS の言語設定から resolveLang が決める）。 */
  readonly lang: Lang
  /** 違反を検出したら feedback ルールの count を自動で上げるか（プラグイン設定の autoCount）。undefined は true 扱い。 */
  readonly autoCount?: boolean
  /** CLAUDE_PROJECT_DIR 相当（セッションのルート）。 */
  readonly projectDir: string
  /** セッションの作業ディレクトリ。 */
  readonly cwd: string
  /** プラグインの同梱ファイルのルート（scripts/dogwood/ などを探す起点）。 */
  readonly pluginRoot: string
  /** 設定ディレクトリ名の候補（優先順）。Claude Code は ['.claude', '.agents']、Codex は ['.agents', '.claude']。 */
  readonly configDirNames: readonly string[]
  /** プロジェクトの設定ディレクトリ（候補のうち最初に存在するもの、無ければ先頭）。状態ファイル（.gate-status）の置き場所。 */
  readonly projectConfigDir: string
  /** HOME の設定ディレクトリ（同上）。feedback の状態ファイルの置き場所。 */
  readonly homeConfigDir: string
  /** デスクトップ通知の見出しに使うアプリ名。省略時は Claude Code（Codex プラグインは Codex）。 */
  readonly appName?: string
  readFile(path: string): Promise<string | undefined>
  /** 親ディレクトリも作って書き込む。 */
  writeFile(path: string, text: string): Promise<void>
  exists(path: string): Promise<boolean>
  stat(path: string): Promise<Stat | undefined>
  /** ディレクトリ直下のエントリ。無ければ空配列。 */
  list(path: string): Promise<DirEntry[]>
  isExecutable(path: string): Promise<boolean>
  /** 存在しなくてもよい。 */
  removeFiles(paths: readonly string[]): Promise<void>
  /** 空のディレクトリだけ消す。消せなければ黙って何もしない。 */
  removeDir(path: string): Promise<void>
  removeTree(path: string): Promise<void>
  /** シェルを介さず argv をそのまま実行する。例外は投げない。 */
  run(argv: readonly string[], options?: RunOptions): Promise<RunResult>
  /** エポックからのミリ秒。 */
  now(): Promise<number>
  /** プロンプト下のステータス行に、処理中だけの 1 行を出す。undefined で消す。表示手段が無い環境では何もしない。hook の終わりに消される。 */
  progress?(text: string | undefined): void
  /** プロンプト下のステータス行に、終わった結果の 1 行を残す。hook が終わっても消えない。undefined で消す。 */
  result?(text: string | undefined): void
  /** プロンプトの上の帯（実行中の一覧）を描き直させる。 */
  redraw?(): void
  /** ms ごとに fn を呼ぶ。戻り値で止める。経過時間表示の再描画に使う。 */
  every?(ms: number, fn: () => void): () => void
}

/** Hook スクリプト相当の結果（classic コマンド hook の終了コード・stdout・stderr）。 */
/** reportConsumed: gate が成功報告の印を消費し、検証を走らせずに Stop を通した（成功報告の直後の Stop だった）。 */
/** systemMessage: ユーザーに見せる 1 行以上のメッセージ（session_start の失敗通知など。outcome の systemMessage になり、classic の出力では最上位の systemMessage）。JSON の stdout からは読まない。 */
/** report: gate の checks フェーズの最終結果の要約（サブエージェントの結果を呼び出し元へ渡すのに使う）。 */
export type ScriptResult = { exitCode: number; stdout: string; stderr: string; reportConsumed?: boolean; report?: string; systemMessage?: string }

export const ok = (stdout = '', stderr = ''): ScriptResult => ({ exitCode: 0, stdout, stderr })
