// gate hook 本体。PostToolUse（rules フェーズ）と Stop / SubagentStop（checks フェーズ）の両方から
// 呼ばれ、gate.yaml の glob ルールに従って変更ファイルに対応するコマンドを実行する。
//
// 二相構造:
//   - rules フェーズ（PostToolUse、phase=rules）: マッチしたルールの run だけを実行する。ブロックしない
//     （PostToolUse の exit 2 はツール実行後の stderr フィードバックであり、会話は止まらない）。マッチした
//     ルールが run_checks で参照した consistency_checks の名前を、checks フェーズが後で実行するための
//     「予約」として永続化する。
//     失敗したファイルは FAILED（gate_failed.<state_id>.txt）に控える。
//   - checks フェーズ（Stop / SubagentStop、phase=checks、デフォルト）: FAILED に残っているファイルの rules を
//     最新の内容で再実行し、続けて予約された consistency_checks を実行する。rules が直っていない、または
//     check が失敗なら exit 2 で会話の終了をブロックし（成功報告も出さない）、MAX_ATTEMPTS で
//     打ち切る。実際に 1 件以上実行してすべて成功したときは、結果の要約を reason にして 1 回だけ
//     ブロックする（report_success: false で無効。stop_hook_active のときは報告しない）。その直後の
//     Stop は印（gate_reported）を消して、コマンドを走らせずに通す。
//
// FAILED・予約・控えがすべて空なら checks フェーズは即 exit 0（諦めたときは FAILED も消す）。run_checks を持たない
// ルールで通ったファイルは、それ以上待つものが無いので rules フェーズの時点で完了扱いになり、CHANGED
// からも SIDECAR からも外れる。以後そのファイルが別の変更で壊れても検出されない（run_checks がパッケージ
// 跨ぎ検証の唯一の手段）。
//
// 状態ファイル（CHANGED/COUNT/SIDECAR/PENDING/ログディレクトリ）の ID は、agentId があれば
// "<session_id>--<agent_id>"、無ければ session_id そのもの。changed_files の各行は実パスが
// <projectDir>/.claude/worktrees/<name>/ 配下ならそのディレクトリを「ルート」として扱い、ルートごとに cwd と
// そのルート自身の .claude/gate.yaml（無ければメインの cfg にフォールバック）で独立にチェックする。
// worktree が既に消えている場合は警告して対象から外す。予約（PENDING）もルート単位で持つ（あるルートの
// rule がマッチして予約した check を、別のルートで実行してはいけない）。
//
// rule は通ったが consistency_checks の確認待ちのファイルは changed_files から間引き
// gate_passed.<state_id>.txt (SIDECAR) へ退避する。checks フェーズで対応する consistency_checks が全て
// 成功したら SIDECAR から確定除去する。失敗し MAX_ATTEMPTS で諦めたときは、黙って確認済み扱いにはせず
// CHANGED へ戻す（次の編集で rules フェーズが再度拾えるようにするため）。
//
// gate.yaml の書式（scripts/gate.schema.json も参照）:
//
// match:       glob（文字列 or リスト）。* は / を跨がない、** は跨ぐ、{a,b} 展開可。
// dir:         コマンドを実行する作業ディレクトリ（省略時はプロジェクトルート）。
//              per_file_dir が設定されているときは無視される。
// per_file_dir: dir を無視し、match にマッチした各ファイルからルートを決めて、ルートごとに run を実行する
//              （ルート単位で重複排除、実行順はルート名の昇順）。値は true / "file" / "pattern_root" の
//              いずれか（true は "file" の別名）。
//              - "file"（true と同義）: マッチした各ファイル自身のディレクトリをルートにする。match の
//                パターン文字列（** の位置）は一切見ない。ディレクトリ＝パッケージという構成（Go の1ディレクトリ
//                1パッケージなど）向け。
//              - "pattern_root": マッチしたパターンの最初の ** セグメントの直前までに対応する実パス部分を
//                ルートにする（** を含まないパターンではファイル自身の dirname にフォールバック）。
//                ネストした階層のファイルを触っても package.json / pyproject.toml があるパッケージルートで
//                まとめて実行したい構成（pnpm workspace 等）向け。
//              上記以外の値（false・未設定を含む）は per_file_dir を使わない指定として扱われるが、
//              true/false のいずれでもない不正な文字列が指定された場合はルールをスキップした上で rules
//              フェーズを失敗扱いにする（黙って無視しない）。
// run:         マッチしたとき実行するコマンド列。1つでも非0なら失敗＝rules フェーズでは stderr 通知（会話は
//              止めない。ただし FAILED に控え、直るまで checks フェーズで再実行して停止をブロックする）、
//              checks フェーズでは停止をブロック。各要素は文字列、{cmd, name, timeout} 形式、
//              または {parallel: [...]} 形式。timeout はそのコマンドのタイムアウト秒数（省略時 300 秒）。
//              超過したら強制終了して失敗扱い。rule / consistency_check レベルの timeout: はデフォルト値になる。
//              どの timeout: もトップレベルの max_timeout で切り詰める。
//              name はログファイル名に使う識別名（省略時は cmd から生成）。share: false を書くと、他のエージェントが
//              同じキー（root・cwd・cmd・渡す環境変数。エージェント識別用の変数と CLAUDE_GATE_FILES は除く）を
//              実行中でも待たずに自分で実行する（既定は共有: 進行中の実行があれば起動せず完了を待って同じ結果を
//              受け取る。ただし進行中の実行の対象ファイルが自分の対象ファイルをすべて含むときだけ。含まないときや
//              環境変数・root・cwd が違うときも、name（無ければ cmd）が同じ実行が走っている間は起動せず、終わるのを待って
//              から実行する＝同じコマンドは直列。待っている間に自分の対象ファイル一覧を置いておき、次に実行側になった
//              エージェントが待っている分をまとめて（対象ファイルの和集合で）1 回走らせるので、待っていた側はその結果を
//              受け取る（エージェントの数だけ順に走らせない）。同じリポジトリの別の git worktree で動くエージェントの間でも直列になる
//              （ロックは ~/.claude/.gate-status/shared/<project_id>/ に置く）。src/shared-run.ts）。
//              files: false を書くと、そのコマンドは対象ファイルを使わないものとして、共有の判定上の対象ファイルを
//              空として扱う（対象ファイルが違っても共有される）。CLAUDE_GATE_FILES 自体は従来どおり渡る。
//              share: false と併記した場合は share: false が優先される。
// max_parallel: トップレベル。プロジェクト全体（全エージェント・全 worktree）で同時に走らせる gate コマンドの数の上限
//              （既定 2。false で無制限）。実行側になるエージェントは先に枠（~/.claude/.gate-status/shared/<project_id>/slot.<i>/）
//              を 1 つ取り、空いていなければ空くのを待つ。共有の結果を受け取るだけなら枠は要らない。parallel の中の
//              コマンドや share: false のコマンドにも効く。重いコマンドをエージェントの数だけ同時に走らせて CPU を取り合い、
//              全員が何倍も遅くなる（タイムアウトする）のを防ぐため。
// max_timeout: トップレベル。コマンド 1 本の timeout: の上限（秒。既定 600、最大 3600。超える値は 3600、0 以下や数値でない値は
//              既定値）。600 秒を超えて走らせるには timeout: も長くする。session_start の timeout: にも効く。例:
//                max_timeout: 1800
//                rules: [{match: "**/*.py", run: [{cmd: pytest, timeout: 1500}]}]
//              settings hook（バイナリ）の経路では、hook 全体（枠待ちと全コマンドの合計）が 3600 秒で打ち切られる。
// CLAUDE_GATE_FILES:
//              run / consistency_checks の各コマンドには、そのとき対象になっているファイルのルート相対
//              パスが環境変数 CLAUDE_GATE_FILES で渡る。値は shlex 引用済み・重複排除・昇順で、空白区切りの
//              1行。パスに空白が無ければ `cmd $CLAUDE_GATE_FILES` で渡せる。空白を含みうるなら
//              `eval "set -- $CLAUDE_GATE_FILES"` で位置パラメータに戻して使う。
// parallel:    run の要素として {parallel: [文字列 or {cmd, timeout}, ...]} を書くと、その中のコマンドは
//              並行実行される（全て完了してから次の要素へ進む）。parallel の中に parallel はネストできない
//              （失敗扱い）。
// policy:      dogwood のポリシーファイル（.dw）のパス。トップレベルに書くと全ルール / 全
//              consistency_checks の既定値になり、rules[] / consistency_checks[] 側に書くとそのルールだけ
//              上書きする。root_dir（projectDir または worktree ルート）からの相対パス（絶対パスと ~ 展開も
//              可）。設定されている間は run の各コマンドを実行前に dogwood replay で判定し、deny なら実行せず
//              控えに積む。スキップは失敗ではない。未設定なら同梱の既定ポリシー scripts/dogwood/gate.default.dw
//              が適用される。false を書くと判定せず従来どおり毎回実行する。パスを明示したのにそのファイルが
//              存在しない場合は、既定へフォールバックせず判定を無効にしてログを出す（設定ミスを黙って
//              埋めないため）。ポリシーはあるのに replay が非0・出力が壊れている場合、そのコマンドは実行せず
//              控えに積む。dogwood が見つからない場合も同じだが、既定ポリシー（policy: を書いていない）の
//              ときだけは従来どおり実行する。
// policy_schema: policy の検証に使う Cedar スキーマ（.cedarschema）のパス。省略時は同梱の
//              scripts/dogwood/gate.cedarschema。ポリシーに渡る入力は name と cmd の2つだけ。
//
// ポリシー判定の実行履歴は ${projectDir}/.claude/.gate-status/gate_trace.{state_id}.jsonl に、スキップした
// コマンドの控えは同じ場所の gate_deferred.{state_id}.json に溜まる。控えは rules フェーズで allow された
// コマンドが1つでも実行された回に、ポリシー判定をバイパスして消化される。ただし消化されるのはその回が
// 始まる前から控えにあった分だけ。checks フェーズ（Stop / SubagentStop）では、その回が始まる前から
// あった控えを全件消化し、失敗した分は控えに戻して停止をブロックする。各プロジェクトの .gitignore には
// .claude/.gate-status/ を足すこと。
//
// 各コマンドの出力は ${projectDir}/.claude/.gate-status/logs/{state_id}/{name もしくは cmd}.{uid}.log に
// 書き出される（コマンドの完了時にまとめて。実行中の開始行だけは先に書く）。フック起動時に自動削除:
// 現セッションのログは1時間（LOG_MAX_AGE）超で、過去セッションのログは最終書き込みから5分
// （LOG_STALE_GRACE）超で消える。
// run_checks:  このルールがマッチしたとき、rules フェーズが checks フェーズへ予約する consistency_checks の
//              名前一覧。実際に実行されるのは checks フェーズで、マッチしたルールが参照した名前だけが動く。
// consistency_checks: name/dir/run を持つ名前付きチェック定義集（match は持たない）。checks フェーズでしか
//              実行されない。
// disabled_subagent: consistency_checks[] の要素に true を書くと、そのチェックはサブエージェントの checks フェーズ
//              （SubagentStop）では実行しない。予約はメインのセッションの状態ファイル（PENDING / SIDECAR）へ引き渡し、
//              メインの Stop で実行する（サブエージェントの変更が確認されないまま終わらないように）。既定は false
//              （従来どおりサブエージェントでも実行する）。
import { findConfigPath, findGateYaml } from './config-dir.ts'
import { matchPatterns, type PatternPair } from './glob.ts'
import { type Lang, type Translate, tr } from './i18n.ts'
import type { Io, ScriptResult } from './io.ts'
import { parseYaml } from './load-yaml.ts'
import { basename, dirname, expandUser, isAbsolute, join, normpath, relpath } from './path.ts'
import { type Dict, isDict, pyRepr, truthy } from './pyutil.ts'
import { splitRoot as splitRootOf } from './roots.ts'
import {
  clearSummary,
  finishedSummary,
  gateStatusDir,
  listRunning,
  publishRunning,
  type RunningEntry,
  saveSummary,
  withdrawRunning,
} from './running-registry.ts'
import { holdsSlot, runShared, runWithSlot, sharedDir } from './shared-run.ts'
import { shellQuote, shellSplit } from './shell.ts'
import { DEFAULT_MAX_TIMEOUT, maxTimeoutOf } from './timeouts.ts'
import { which } from './which.ts'

// ---- 定数 ----
export const MAX_ATTEMPTS = 5
export const DEFAULT_TIMEOUT = 300 // 秒。rule / consistency_check の timeout: で上書き可
export const LOG_MAX_AGE = 3600 // 秒。現セッションのログでもこれより古ければ削除
export const LOG_STALE_GRACE = 300 // 秒。他セッションのログは最終書き込みからこれだけ経てば削除
export const TRACE_WINDOW = 86400 // 秒。dogwood の時間窓の上限（既定 24h）を超えた履歴は判定に使えない
export const POLICY_TIMEOUT = 30 // 秒。dogwood replay 自体のタイムアウト
export const FILES_ENV_KEY = 'CLAUDE_GATE_FILES' // run のコマンドへ「今回 match した対象ファイル」を渡す環境変数名
const DOGWOOD_FALLBACKS = ['~/.cargo/bin/dogwood', '~/.local/share/mise/shims/dogwood']
const GATE_PRINCIPAL = 'Gate::Agent::"gate"'
const STATUS_CMD_MAX = 100 // 文字。1 行ログに載せるコマンドの最大長
const FAIL_TAIL_LINES = 20 // 失敗コマンド1本あたりに載せる出力の末尾行数
const FAIL_TAIL_CHARS = 2000 // 失敗コマンド1本あたりに載せる出力の末尾の最大文字数（長い行が並ぶ出力向け）
const FAIL_DETAIL_MAX = 12000 // 失敗詳細全体の最大文字数
const UNMATCHED_SHOWN = 5 // どのルールにもマッチしなかったファイルを 1 行に列挙する最大数
/** プロジェクト全体（全エージェント・全 worktree）で同時に走らせる gate コマンドの数の既定値。gate.yaml の max_parallel で上書き可（false で無制限）。 */
export const DEFAULT_MAX_PARALLEL = 2

// ---- 設定の型（YAML はユーザー入力なので、実行時は緩く扱う） ----
export type RunItem = string | { cmd?: string; name?: string; timeout?: number; share?: boolean; files?: boolean } | { parallel?: RunItem[] }
type Setting = { policy?: unknown; policy_schema?: unknown }
export type GateRule = Setting & {
  match?: unknown
  dir?: string
  per_file_dir?: unknown
  run?: RunItem[]
  run_checks?: string[]
  timeout?: number
}
export type GateCheck = Setting & { name: string; dir?: string; run?: RunItem[]; timeout?: number; disabled_subagent?: boolean }
export type GateConfig = Setting & {
  report_success?: boolean
  max_parallel?: number | false
  max_timeout?: number
  rules?: GateRule[]
  consistency_checks?: GateCheck[]
  session_start?: unknown[]
}

/** gate.yaml の max_parallel（同時実行枠の数）。省略時は DEFAULT_MAX_PARALLEL、false か 0 以下は無制限（0）。数値でない値は既定値として扱う。 */
export function maxParallelOf(cfg: GateConfig | null | undefined): number {
  const v = cfg?.max_parallel
  if (v === undefined || v === null) return DEFAULT_MAX_PARALLEL
  if (v === false) return 0
  if (typeof v !== 'number' || !Number.isFinite(v)) return DEFAULT_MAX_PARALLEL
  return Math.max(0, Math.trunc(v))
}
type Key = string // `${root}\0${rel}`
type Env = Record<string, string>
type Pending = Record<string, Record<string, string[]>>
type Entry = Dict & { root?: string; cwd?: string; name?: string; cmd?: string; timeout?: number; label?: string; env?: Env }

const mk = (root: string, rel: string): Key => `${root}\0${rel}`
const unmk = (k: Key): [string, string] => {
  const i = k.indexOf('\0')
  return [k.slice(0, i), k.slice(i + 1)]
}
const sortedKeys = (s: Iterable<Key>): Key[] => [...s].sort()

// ---- 純粋関数（glob とルート抽出） ----
export function normalizePerFileDirMode(value: unknown): 'file' | 'pattern_root' | null {
  if (value === true || value === 'file') return 'file'
  if (value === 'pattern_root') return 'pattern_root'
  return null
}

/** per_file_dir: "file"（true の別名）のときの実行ルート。マッチしたファイル自身のディレクトリ。 */
export const fileRoot = (relPath: string): string => dirname(relPath)

/** pattern を "/" で区切ったとき、最初に現れる ** 単独セグメントの位置（0始まり）。無ければ null。 */
export function patternRootSegmentCount(pattern: string): number | null {
  const segs = pattern.split('/')
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i] as string
    if (seg.length >= 2 && /^\*+$/.test(seg)) return i
  }
  return null
}

/** per_file_dir: "pattern_root" のときの実行ルート。最初の ** セグメントの直前までのパス部分。 */
export function globMatchRoot(pattern: string, relPath: string): string {
  const idx = patternRootSegmentCount(pattern)
  if (idx === null) return dirname(relPath)
  return relPath.split('/').slice(0, idx).join('/')
}

/** matched の各ファイルについて、mode に応じたルートを求める（per_file_dir のルート単位の重複排除に使う）。 */
export function computePerFileRoots(mode: 'file' | 'pattern_root', patternPairs: PatternPair[], matched: string[]): Record<string, string> {
  const roots: Record<string, string> = {}
  if (mode === 'file') {
    for (const rp of matched) roots[rp] = fileRoot(rp)
    return roots
  }
  for (const rp of matched) {
    for (const [text, rx] of patternPairs) {
      if (rx.test(rp)) {
        roots[rp] = globMatchRoot(text, rp)
        break
      }
    }
  }
  return roots
}

/** コマンド文字列をログファイル名に使える形へ（英数と ._- 以外を _ に、80文字まで）。 */
export const slug = (cmd: string): string =>
  cmd
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[_.]+|[_.]+$/g, '')
    .slice(0, 80) || 'cmd'

/** 複数行のコマンドは最初の非空行 + " ..." にし、長すぎるものは切り詰める（1 コマンド 1 行）。 */
export function oneLine(cmd: unknown): string {
  const lines = String(cmd)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '')
  let text = lines[0] ?? ''
  if (lines.length > 1) text += ' ...'
  return text.length <= STATUS_CMD_MAX ? text : `${text.slice(0, STATUS_CMD_MAX - 3)}...`
}

/** match したファイル（ルート相対パス）を run のコマンドへ渡す env。`for f in $CLAUDE_GATE_FILES` と単語分割して使えるよう引用する。 */
export const filesEnv = (rels: Iterable<string>): Env => ({ [FILES_ENV_KEY]: [...new Set(rels)].sort().map(shellQuote).join(' ') })

/** 2つの env の CLAUDE_GATE_FILES を和集合にする（他のキーは a を優先して残す）。 */
export function mergeFilesEnv(a: Env | undefined, b: Env | undefined): Env {
  const rels = new Set<string>()
  for (const env of [a, b]) if (env?.[FILES_ENV_KEY]) for (const r of shellSplit(env[FILES_ENV_KEY])) rels.add(r)
  return { ...b, ...a, ...filesEnv(rels) }
}

const sameEnv = (a: Env | undefined, b: Env | undefined): boolean =>
  JSON.stringify(Object.entries(a ?? {}).sort()) === JSON.stringify(Object.entries(b ?? {}).sort())

/** Cedar の文字列リテラルにする。 */
export const cedarString = (value: unknown): string =>
  `"${String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')}"`

/** 実行履歴1件を dogwood のトレース行にする。判定を生むのは request だけで、response / error は履歴専用イベント。 */
export function traceLine(rec: Dict, project: string, index: number): string {
  const resource = `Gate::Project::${cedarString(project)}`
  const payload = `{ name: ${cedarString(rec.name || '')}, cmd: ${cedarString(rec.cmd || '')} }`
  return (
    `@${Math.trunc(Number(rec.ts) || 0)} scope(principal: ${GATE_PRINCIPAL}, resource: ${resource}) request_context(input: ${payload}) ` +
    `Gate::Action::"Run"::${rec.kind || 'request'}(input: ${payload}, callerPrincipal: ${GATE_PRINCIPAL}, callerResource: ${resource}, ` +
    `requestId: ${cedarString(`r${index}`)})`
  )
}

/** run の要素（文字列 or {cmd, name, timeout}）から [コマンド文字列, タイムアウト秒, ログ名] を取り出す。 */
export function parseCmd(item: unknown, defaultTimeout: number): [cmd: string, timeout: number, name: string | null] {
  if (isDict(item)) {
    return [
      (truthy(item.cmd) ? item.cmd : '') as string,
      (truthy(item.timeout) ? item.timeout : defaultTimeout) as number,
      truthy(item.name) ? String(item.name) : null,
    ]
  }
  return [item as string, defaultTimeout, null]
}

/** run の要素が他のエージェントとの実行共有を許すか。{cmd, share: false} だけが無効化で、既定は共有する。 */
export const parseShare = (item: unknown): boolean => !(isDict(item) && item.share === false)

/** run の要素が対象ファイル（CLAUDE_GATE_FILES）を共有の判定に使うか。{cmd, files: false} だけが「使わない」で、既定は使う。 */
export const parseFiles = (item: unknown): boolean => !(isDict(item) && item.files === false)

/** gate がエージェントを識別するために子プロセスへ付ける環境変数。共有キーからはこれを除く（エージェントごとに必ず異なるため）。 */
export const agentEnv = (agentId: string): Env => (agentId ? { CLAUDE_AGENT_ID: agentId } : {})
const AGENT_ENV_KEYS = Object.keys(agentEnv('-'))

/**
 * 実行共有のキー。root・cwd・cmd・コマンドに渡す環境変数（エージェント識別用と対象ファイル一覧を除く）が
 * すべて一致するものだけが同じ実行になる。対象ファイル一覧は shareFiles で別に扱う。
 */
export function shareKey(root: string, cwd: string, cmd: string, env: Env): string {
  const shared = Object.entries(env)
    .filter(([k]) => !AGENT_ENV_KEYS.includes(k) && k !== FILES_ENV_KEY)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return JSON.stringify([root, cwd, cmd, shared])
}

/**
 * 直列化の単位。name があれば name、無ければ cmd。同じものは、root・cwd・環境変数（フェーズなど）・対象ファイルが
 * 違っても、プロジェクト（.gate-status）の中で同時に 1 本しか走らせない。重いコマンドをエージェントの数だけ同時に
 * 走らせると CPU の取り合いで全員が何倍も遅くなるため。
 */
export const serialKey = (name: string | null | undefined, cmd: string): string => (name ? `name:${name}` : `cmd:${cmd}`)

/** 共有の判定に使う対象ファイル一覧。files が false（対象ファイルを使わないコマンド）なら空。 */
export const shareFiles = (env: Env, files: boolean): string[] => (files && env[FILES_ENV_KEY] ? shellSplit(env[FILES_ENV_KEY]) : [])

const isParallel = (item: unknown): item is { parallel?: RunItem[] } => isDict(item) && 'parallel' in item

/** run_cmds は1つ失敗しても後続を実行し続ける（&& ではなく ; 相当）ので、表示もそれに合わせる。 */
export function summarizeCmds(cmds: RunItem[]): string {
  const parts: string[] = []
  for (const c of cmds) {
    if (isParallel(c)) parts.push(`(${summarizeCmds(c.parallel || []).replaceAll(' ; ', ' & ')})`)
    else if (isDict(c)) parts.push(truthy(c.cmd) ? String(c.cmd) : '')
    else parts.push(c as string)
  }
  return parts.join(' ; ')
}

/**
 * 失敗したコマンドの出力を末尾 FAIL_TAIL_LINES 行・FAIL_TAIL_CHARS 文字に切り詰める。行を切ったときは先頭に省略表示を、
 * 文字で切ったときは … を付ける。エラーは出力の末尾に出ることが多いので末尾を残す（全文はログファイルにある）。
 */
export function tailOutput(lang: Lang, out: string): string {
  let lines = out.trimEnd().split(/\r?\n/)
  const head: string[] = []
  if (lines.length > FAIL_TAIL_LINES) {
    head.push(tr(lang)('gate.headOmitted', { n: lines.length - FAIL_TAIL_LINES }))
    lines = lines.slice(-FAIL_TAIL_LINES)
  }
  let tail = lines.join('\n')
  if (tail.length > FAIL_TAIL_CHARS) tail = `…${tail.slice(-FAIL_TAIL_CHARS)}`
  return [...head, tail].join('\n')
}

/** 失敗詳細を1つの文字列にまとめる。全体が上限を超えたら残りは省略して log を見るよう促す。 */
export function failureDetails(lang: Lang, failures: string[]): string {
  if (failures.length === 0) return ''
  const t = tr(lang)
  let text = ''
  let used = 0
  let omitted = 0
  for (const [i, original] of failures.entries()) {
    let d = original
    if (used + d.length + 1 > FAIL_DETAIL_MAX && used) {
      omitted = failures.length - i
      break
    }
    if (used + d.length + 1 > FAIL_DETAIL_MAX) d = `${d.slice(0, FAIL_DETAIL_MAX)}\n${t('gate.restOmitted')}`
    text += `${d}\n`
    used += d.length + 1
  }
  if (omitted) text += `${t('gate.failuresOmitted', { n: omitted })}\n`
  return text.trimEnd()
}

// ---- ファイル単位の排他（同一プロセス内。flock の代わり） ----
const locks = new Map<string, Promise<unknown>>()
function withLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(path) ?? Promise.resolve()
  const run = prev.then(fn)
  locks.set(
    path,
    run.then(
      () => undefined,
      () => undefined,
    ),
  )
  return run
}

let logSeq = 0

type Chunk = { lines: string[]; detail?: string }
/** コマンドをどのルートで・共有を許して実行するか。 */
type ExecScope = { root: string; share?: boolean; files?: boolean }
type PolicyResolved = { policy: string; schema: string; isDefault: boolean }
const UNSET = Symbol('unset')

/** フェーズ1回分の共有状態。executed は「ポリシー判定の結果として実際に実行されたコマンドがあったか」。 */
export class PolicyState {
  executed = false
  /** この回の中で deferCmd() したキー。allow されて undefer された後に別ルールで再度 deny されて積み直された分を消化対象にしない。 */
  deferredThisRun = new Set<string>()
  /** この回の中で allow されて実行に進んだキー。checks フェーズで同じコマンドの控えを再実行しないために使う。 */
  allowedThisRun = new Set<string>()
}

export class Gate {
  readonly io: Io
  /** io.lang で引く翻訳関数。 */
  readonly t: Translate
  readonly projectDir: string
  readonly sessionId: string
  readonly agentId: string
  readonly stateId: string
  readonly phase: string
  readonly stopHookActive: boolean
  action: string
  readonly stateDir: string
  readonly changed: string
  readonly count: string
  readonly sidecar: string
  readonly pending: string
  readonly reported: string
  readonly trace: string
  readonly deferred: string
  readonly failed: string
  readonly logRoot: string
  readonly logDir: string
  defaultPolicy: string
  readonly defaultPolicySchema: string
  /** 実行するコマンドに渡す環境変数（元の hook スクリプトが子プロセスへ引き継いでいたもの）。 */
  readonly baseEnv: Env
  /** 通過・スキップ・失敗の 1 行ログ（通ったのか実行されなかったのかを区別するため）。 */
  status: string[] = []
  /** 失敗したコマンドだけの詳細（ヘッダ・出力末尾・タイムアウト文言・log パス）。 */
  failures: string[] = []
  stdout = ''
  stderr = ''
  /** 成功報告の印を消費して、検証を走らせずに Stop を通したとき true。 */
  reportConsumed = false
  /** checks フェーズの最終結果の要約（サブエージェントの結果を呼び出し元へ渡すのに使う。src/subagent-report.ts）。報告するものが無ければ undefined。 */
  report: string | undefined
  /** 帯に出すコマンド（実行開始順）。完了後も runGate が終わるまで ✓/✗ 付きで残す。 */
  private readonly running: RunningEntry[] = []
  private stopTicking: (() => void) | undefined
  /** 全エージェントの実行中一覧（running-registry）の中での、この Gate の持ち分の名前。 */
  private readonly runningOwner: string
  /** 同時実行枠の数（gate.yaml の max_parallel。loadAction が設定する。0 は無制限）。 */
  maxParallel = DEFAULT_MAX_PARALLEL

  /** コマンド 1 本の実行時間の上限（秒。gate.yaml の max_timeout。loadAction が設定する）。 */
  maxTimeout = DEFAULT_MAX_TIMEOUT

  /** timeout（秒）を max_timeout で切り詰めたミリ秒。 */
  timeoutMsOf(timeout: number): number {
    return Math.min(Math.round(timeout * 1000), Math.round(this.maxTimeout * 1000))
  }

  /** この Gate が使う同時実行枠の数。外側（exec か gate のコマンド）が枠を持っている中で走るときは、自分の枠を待ち合わないよう 0。 */
  get slotLimit(): number {
    return this.io.env.FEEDBACK_GATE_IN_EXEC ? 0 : this.maxParallel
  }
  /** この Gate が実行した（または共有で結果を受け取った）コマンドの (root, cwd, cmd) キー。同じ回で控えを二重に走らせないために使う。 */
  private readonly ranThisRun = new Set<string>()
  /** この Gate が実際に実行した（または共有で結果を受け取った）コマンドの表示名。成功報告に使う。 */
  private readonly executedLabels: string[] = []

  constructor(io: Io, opts: { sessionId?: string; agentId?: string; phase?: string; stopHookActive?: boolean } = {}) {
    this.io = io
    this.t = tr(io.lang)
    this.projectDir = io.projectDir || io.cwd
    this.sessionId = opts.sessionId || 'unknown'
    this.agentId = opts.agentId || ''
    this.stateId = this.agentId ? `${this.sessionId}--${this.agentId}` : this.sessionId
    // 未指定時は checks（この hook の唯一の呼び出し元が長らく Stop だったため）。
    this.phase = (opts.phase || 'checks').trim().toLowerCase()
    this.stopHookActive = opts.stopHookActive === true
    this.action = join(io.projectConfigDir, 'gate.yaml')
    this.stateDir = gateStatusDir(io) // 状態ファイルとログの置き場所（gate.yaml は動かさない）
    this.runningOwner = `${this.stateId}.${Math.random().toString(36).slice(2, 10)}`
    this.changed = join(this.stateDir, `changed_files.${this.stateId}.txt`)
    this.count = join(this.stateDir, `gate_attempts.${this.stateId}.txt`)
    this.sidecar = join(this.stateDir, `gate_passed.${this.stateId}.txt`) // rule通過・checks確認待ち
    this.pending = join(this.stateDir, `gate_pending_checks.${this.stateId}.json`) // checksフェーズへの予約
    this.reported = join(this.stateDir, `gate_reported.${this.stateId}.txt`) // 成功報告でブロックした印
    this.trace = join(this.stateDir, `gate_trace.${this.stateId}.jsonl`) // ポリシー判定に食わせる実行履歴
    this.deferred = join(this.stateDir, `gate_deferred.${this.stateId}.json`) // ポリシーでスキップした分の控え
    this.failed = join(this.stateDir, `gate_failed.${this.stateId}.txt`) // rules で失敗したまま直っていないファイル
    this.logRoot = join(this.stateDir, 'logs')
    this.logDir = join(this.logRoot, this.stateId)
    this.defaultPolicy = join(io.pluginRoot, 'scripts', 'dogwood', 'gate.default.dw')
    this.defaultPolicySchema = join(io.pluginRoot, 'scripts', 'dogwood', 'gate.cedarschema')
    this.baseEnv = {
      CLAUDE_PROJECT_DIR: this.projectDir,
      CLAUDE_SESSION_ID: this.sessionId,
      CLAUDE_STOP_HOOK_ACTIVE: this.stopHookActive ? 'true' : 'false',
      CLAUDE_GATE_PHASE: this.phase,
      ...agentEnv(this.agentId),
    }
  }

  private print(obj: unknown): void {
    this.stdout += `${JSON.stringify(obj)}\n`
  }

  private writeErr(text: string): void {
    this.stderr += text
  }

  /** 状態ファイルを削除する。only を渡すと、その集合だけを消す。 */
  async cleanup(only?: string[]): Promise<void> {
    await this.io.removeFiles(only ?? [this.changed, this.count, this.sidecar, this.pending, this.reported, this.failed])
  }

  private async rm(path: string): Promise<void> {
    await this.io.removeFiles([path])
  }

  // ---- ログ掃除 ----
  private async pruneDir(dirpath: string, maxAge: number, rmdir = false): Promise<void> {
    const cutoff = (await this.io.now()) - maxAge * 1000
    const entries = await this.io.list(dirpath)
    const old = entries.filter((e) => e.name.endsWith('.log') && e.kind === 'file' && e.mtimeMs < cutoff).map((e) => join(dirpath, e.name))
    if (old.length > 0) await this.io.removeFiles(old)
    if (rmdir) await this.io.removeDir(dirpath)
  }

  /** 受け取り手が読み終えた共有結果と、落ちたプロセスが残した実行中一覧を掃除する。 */
  private async pruneShared(): Promise<void> {
    const now = await this.io.now()
    const stale = async (dir: string, suffix: string, maxAge: number): Promise<void> => {
      const old = (await this.io.list(dir))
        .filter((e) => e.kind === 'file' && e.name.endsWith(suffix) && e.mtimeMs < now - maxAge * 1000)
        .map((e) => join(dir, e.name))
      if (old.length > 0) await this.io.removeFiles(old)
    }
    await stale(await sharedDir(this.io), '.result.json', LOG_STALE_GRACE)
    await stale(join(this.stateDir, 'running'), '.json', LOG_MAX_AGE)
  }

  /** 現セッション分は LOG_MAX_AGE、他セッション分は LOG_STALE_GRACE を超えたら削除。 */
  async pruneLogs(): Promise<void> {
    await this.pruneShared()
    for (const e of await this.io.list(this.logRoot)) {
      const path = join(this.logRoot, e.name)
      if (e.kind === 'dir') {
        if (e.name === this.stateId) await this.pruneDir(path, LOG_MAX_AGE)
        else await this.pruneDir(path, LOG_STALE_GRACE, true)
      } else if (e.name.endsWith('.log') && e.kind === 'file') {
        // セッション別ディレクトリ導入前の直下ログも掃除
        if (e.mtimeMs < (await this.io.now()) - LOG_STALE_GRACE * 1000) await this.rm(path)
      }
    }
  }

  // ---- 通過・スキップ・失敗の 1 行ログ ----
  note(kind: string, label: string, cmd: unknown, detail = ''): void {
    this.status.push(`[gate] ${kind}: ${label} $ ${oneLine(cmd)}${detail ? ` ${detail}` : ''}`)
  }

  statusBlock(fallback = ''): string {
    return this.status.length > 0 ? this.status.join('\n') : fallback
  }

  // ---- 実行履歴と控え（スキップ分）の永続化 ----
  private async loadTrace(): Promise<Dict[]> {
    const text = (await this.io.readFile(this.trace)) ?? ''
    const records: Dict[] = []
    for (const line of text.split('\n')) {
      const t = line.trim()
      if (!t) continue
      try {
        const rec: unknown = JSON.parse(t)
        if (isDict(rec)) records.push(rec)
      } catch {
        // 壊れた行は読み飛ばす
      }
    }
    return records
  }

  /** 実行履歴のうち root のものだけを ts 昇順で返す。 */
  async readTrace(root: string): Promise<Dict[]> {
    if (!(await this.io.exists(this.trace))) return []
    const records = await withLock(this.trace, () => this.loadTrace())
    return records.filter((r) => r.root === root).sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0))
  }

  /**
   * 実行履歴を1件追記し、書き込んだ ts を返す。dogwood のトレースは時系列順である必要があるので ts は
   * root 内で単調非減少にする。書き込みのたびに TRACE_WINDOW より古いレコードを間引く。
   */
  async appendTrace(root: string, cwd: string, name: string, cmd: string, kind: string): Promise<number> {
    const now = Math.floor((await this.io.now()) / 1000)
    return withLock(this.trace, async () => {
      const records = await this.loadTrace()
      const last = Math.max(0, ...records.filter((r) => r.root === root).map((r) => Number(r.ts) || 0))
      const ts = Math.max(now, last)
      records.push({ ts, root, cwd, name, cmd, kind })
      const kept = records.filter((r) => (Number(r.ts) || 0) >= now - TRACE_WINDOW)
      await this.io.writeFile(this.trace, kept.map((r) => `${JSON.stringify(r)}\n`).join(''))
      return ts
    })
  }

  private async loadDeferred(): Promise<Entry[]> {
    const text = (await this.io.readFile(this.deferred)) || '[]'
    try {
      const entries: unknown = JSON.parse(text)
      return Array.isArray(entries) ? (entries as Entry[]) : []
    } catch {
      return []
    }
  }

  private dumpDeferred(entries: Entry[]): Promise<void> {
    return this.io.writeFile(this.deferred, JSON.stringify(entries))
  }

  /**
   * スキップしたコマンドを控えへ積む。(root, cwd, cmd) が同じものは積み直さないが、対象ファイルの env
   * （CLAUDE_GATE_FILES）だけは既存の控えへマージする。控えを消化するのは後の回なので、その間に積まれた
   * 別の match ファイルを取りこぼさないため。
   */
  async deferCmd(root: string, cwd: string, name: string, cmd: string, timeout: number, label: string, extraEnv?: Env): Promise<void> {
    await withLock(this.deferred, async () => {
      const entries = await this.loadDeferred()
      for (const e of entries) {
        if (e.root === root && e.cwd === cwd && e.cmd === cmd) {
          const merged = mergeFilesEnv(e.env, extraEnv)
          if (!sameEnv(merged, e.env)) {
            e.env = merged
            await this.dumpDeferred(entries)
          }
          return
        }
      }
      entries.push({ root, cwd, name, cmd, timeout, label, env: extraEnv ?? {} })
      await this.dumpDeferred(entries)
    })
  }

  /** 今から実行するコマンドが控えにも残っていれば取り除く（前回 deny された分を消化と実行で二重に走らせないため）。 */
  async undeferCmd(root: string, cwd: string, cmd: string): Promise<void> {
    if (!(await this.io.exists(this.deferred))) return
    await withLock(this.deferred, async () => {
      const entries = await this.loadDeferred()
      const kept = entries.filter((e) => !(e.root === root && e.cwd === cwd && e.cmd === cmd))
      if (kept.length !== entries.length) await this.dumpDeferred(kept)
    })
  }

  /** 控えを全件取り出して空にする。 */
  async takeDeferred(): Promise<Entry[]> {
    if (!(await this.io.exists(this.deferred))) return []
    return withLock(this.deferred, async () => {
      const entries = await this.loadDeferred()
      await this.dumpDeferred([])
      return entries
    })
  }

  private static deferKey = (e: Entry): string => `${e.root}\0${e.cwd}\0${e.cmd}`

  /** 控えの現在の内容を (root, cwd, cmd) キーの集合として返す（消化しない）。 */
  async deferredKeys(): Promise<Set<string>> {
    if (!(await this.io.exists(this.deferred))) return new Set()
    const entries = await withLock(this.deferred, () => this.loadDeferred())
    return new Set(entries.map(Gate.deferKey))
  }

  /** 控えのうち渡されたキーに一致するものだけを取り出す。一致しなかったエントリ（この呼び出し中に新しく積まれた分）は控えに残す。 */
  async takeDeferredMatching(keys: Set<string>): Promise<Entry[]> {
    if (!(await this.io.exists(this.deferred))) return []
    return withLock(this.deferred, async () => {
      const entries = await this.loadDeferred()
      const matched: Entry[] = []
      const kept: Entry[] = []
      for (const e of entries) (keys.has(Gate.deferKey(e)) ? matched : kept).push(e)
      if (matched.length > 0) await this.dumpDeferred(kept)
      return matched
    })
  }

  // ---- dogwood ポリシー評価 ----
  /** dogwood バイナリのパス。DOGWOOD_BIN が指定されているときは PATH へ落ちない。見つからなければ undefined。 */
  async resolveDogwood(): Promise<string | undefined> {
    const explicit = this.io.env.DOGWOOD_BIN
    if (explicit) return (await this.io.isExecutable(explicit)) ? explicit : undefined
    const found = await which(this.io, 'dogwood')
    if (found) return found
    for (const candidate of DOGWOOD_FALLBACKS) {
      const path = expandUser(candidate, this.io.env.HOME)
      if (await this.io.isExecutable(path)) return path
    }
    return undefined
  }

  /** policy / policy_schema の値を絶対パスにする（~ 展開、rootDir からの相対）。 */
  resolvePolicyPath(rootDir: string, value: unknown): string | null {
    if (!truthy(value)) return null
    const path = expandUser(String(value), this.io.env.HOME)
    return isAbsolute(path) ? path : normpath(join(rootDir, path))
  }

  /** owner（rule / consistency_check）→ cfg（トップレベル）の順に、値ではなく「キーの有無」で設定値を選ぶ。false が無効化の指定なので真偽値では選べない。 */
  private inheritedSetting(cfg: Setting | null | undefined, owner: Setting | null | undefined, key: keyof Setting): unknown {
    for (const src of [owner || {}, cfg || {}]) if (key in src) return src[key]
    return UNSET
  }

  /**
   * policy / policy_schema / 既定ポリシーかどうか を解決する。owner 側の指定がトップレベル（cfg）を上書きする。
   * 未設定なら同梱の既定ポリシーを使い、false を指定した場合と、明示したファイルが存在しない場合は null
   * ＝ポリシー機構は無効で従来どおり実行する（明示指定の取りこぼしは設定ミスなので既定へフォールバック
   * せずログに残す）。
   */
  async policyPaths(cfg: Setting | null | undefined, owner: Setting | null | undefined, rootDir: string, logs?: string[]): Promise<PolicyResolved | null> {
    const value = this.inheritedSetting(cfg, owner, 'policy')
    if (value === false) return null
    const isDefault = value === UNSET || value === null || value === undefined
    const policy = isDefault ? this.defaultPolicy : this.resolvePolicyPath(rootDir, value)
    if (!policy || !(await this.io.exists(policy))) {
      if (!isDefault && policy && logs) {
        logs.push(this.t('gate.policyNotFound', { policy }))
      }
      return null
    }
    const schema = this.resolvePolicyPath(rootDir, owner?.policy_schema || cfg?.policy_schema)
    return { policy, schema: schema || this.defaultPolicySchema, isDefault }
  }

  /**
   * 今回のコマンドの verdict を dogwood replay で求め、[verdict, null] を返す。dogwood には単発の許可判定
   * コマンドが無いので、root の実行履歴をトレースへ変換し、末尾に今回の request を足して頭から食わせ、最後の
   * verdict を今回の判定として使う。評価できなかったときは [null, 理由] を返す。
   */
  async dogwoodVerdict(policy: string, schema: string, rootDir: string, name: string, cmd: string): Promise<[string | null, string | null]> {
    const binpath = await this.resolveDogwood()
    if (!binpath) return [null, this.t('dogwood.notFound')]
    const history = await this.readTrace(rootDir)
    const lastTs = history.length > 0 ? Number(history[history.length - 1]?.ts) || 0 : 0
    const now = await this.io.now()
    const request = { ts: Math.max(Math.floor(now / 1000), lastTs), name, cmd, kind: 'request' }
    const project = basename(normpath(rootDir)) || 'project'
    const tracefile = join(this.stateDir, `.dogwood-${now}-${logSeq++}.trace`)
    let r: Awaited<ReturnType<Io['run']>>
    try {
      await this.io.writeFile(tracefile, [...history, request].map((rec, i) => `${traceLine(rec, project, i)}\n`).join(''))
      r = await this.io.run([binpath, 'replay', policy, '--policy-schema', schema, '--trace', tracefile, '--format', 'json'], {
        timeoutMs: POLICY_TIMEOUT * 1000,
      })
    } finally {
      await this.rm(tracefile)
    }
    if (r.error !== undefined || r.timedOut) {
      return [null, this.t('dogwood.runFailed', { error: r.error ?? 'timed out' })]
    }
    if (r.exitCode !== 0) {
      const detail = (r.stderr || r.stdout || '').trim().replaceAll('\n', ' ').slice(0, 200)
      return [null, this.t('dogwood.exited', { code: r.exitCode, detail })]
    }
    let verdicts: unknown[]
    try {
      const parsed: unknown = JSON.parse(r.stdout)
      const v = isDict(parsed) ? parsed.verdicts : undefined
      verdicts = Array.isArray(v) ? v : []
    } catch {
      return [null, this.t('dogwood.badJson')]
    }
    if (verdicts.length === 0) return [null, this.t('dogwood.noVerdict')]
    const last = verdicts[verdicts.length - 1]
    const verdict = String((isDict(last) ? last.verdict : '') || '').toLowerCase()
    if (verdict !== 'allow' && verdict !== 'deny') return [null, this.t('dogwood.badVerdict', { verdict: pyRepr(verdict) })]
    return [verdict, null]
  }

  /** rule / consistency_check のポリシー設定を解決する。無効なら null を返し、呼び出し側は従来どおり無条件にコマンドを実行する。 */
  async makePolicyContext(
    cfg: Setting | null | undefined,
    owner: Setting | null | undefined,
    rootDir: string,
    state: PolicyState | undefined,
    logs?: string[],
  ): Promise<PolicyContext | null> {
    if (!state) return null
    const resolved = await this.policyPaths(cfg, owner, rootDir, logs)
    if (!resolved) return null
    return new PolicyContext(this, rootDir, resolved.policy, resolved.schema, resolved.isDefault, state)
  }

  // ---- コマンド実行 ----
  /** logDir/{name もしくは cmd}.{uid}.log の新しいパス（session_start のログ用。runCmd と同じ命名）。 */
  async newLogPath(name: string | null | undefined, cmd: string): Promise<string> {
    const uid = `${Math.floor((await this.io.now()) / 1000)}-${logSeq++}`
    return join(this.logDir, `${slug(name || cmd)}.${uid}.log`)
  }

  /**
   * コマンドを実行し { out, ok, timedOut, logpath } を返す。出力（stdout と stderr を混ぜたもの）は
   * logDir/{name もしくは cmd}.{uid}.log に書き出す。タイムアウト時は強制終了して失敗扱い。
   */
  async runCmd(
    cmd: string,
    cwd: string,
    timeout: number,
    name?: string | null,
    extraEnv?: Env,
    pidFiles: readonly string[] = [],
  ): Promise<{ out: string; ok: boolean; timedOut: boolean; logpath: string }> {
    const uid = `${Math.floor((await this.io.now()) / 1000)}-${logSeq++}`
    const logpath = join(this.logDir, `${slug(name || cmd)}.${uid}.log`)
    const header = `$ ${cmd}  (cwd: ${cwd})\n`
    await this.io.writeFile(logpath, header).catch(() => undefined)
    const started = await this.io.now()
    // pidFiles には、コマンドを走らせるシェルの PID を書く（コマンドはこのシェルの中で走るので、PID はコマンドの終了まで
    // 変わらない）。共有・直列化のロックの生死を、hook ではなくコマンドの生死で判定するため（src/shared-run.ts）。
    // 書けなくても（ロックが消えた後など）コマンドの出力は汚さない。コマンドの位置引数（$@）は変えない。
    const writePid = pidFiles.map((f) => `{ echo $$ > ${shellQuote(f)}; } 2>/dev/null; `).join('')
    const r = await this.io.run(['sh', '-c', `${writePid}exec 2>&1; ${cmd}`], {
      cwd,
      env: { ...this.baseEnv, ...extraEnv, ...(holdsSlot(pidFiles) ? { FEEDBACK_GATE_IN_EXEC: '1' } : {}) },
      timeoutMs: this.timeoutMsOf(timeout),
    })
    // エンジンの process.run はタイムアウトを「起動できなかった」と同じ拒否で返すので、経過時間で見分ける。
    const elapsed = (await this.io.now()) - started
    const timedOut = r.timedOut || (r.error !== undefined && elapsed >= Math.min(timeout, this.maxTimeout) * 1000 - 1000)
    let out = r.stdout + r.stderr
    if (r.error !== undefined && !timedOut) out += `${out && !out.endsWith('\n') ? '\n' : ''}${r.error}\n`
    await this.io.writeFile(logpath, header + out).catch(() => undefined)
    return { out, ok: r.exitCode === 0 && !timedOut && r.error === undefined, timedOut, logpath }
  }

  /**
   * runCmd を、同じキーの実行が他のエージェントで進行中ならその完了を待って結果を受け取る形で呼ぶ。受け取った
   * 側も自分の logDir にログを書く（出力を複製し、実行側のログのパスを添える）。scope.share が false なら
   * 共有せず従来どおり自分で実行する。onWait は待機側になったときに呼ばれる。
   */
  private async runCmdShared(
    cmd: string,
    cwd: string,
    timeout: number,
    name: string | null | undefined,
    extraEnv: Env | undefined,
    scope: ExecScope,
    onWait: () => Promise<void>,
  ): Promise<Awaited<ReturnType<Gate['runCmd']>>> {
    const timeoutMs = this.timeoutMsOf(timeout)
    if (scope.share === false) return runWithSlot(this.io, this.slotLimit, timeoutMs, (pidFiles) => this.runCmd(cmd, cwd, timeout, name, extraEnv, pidFiles))
    const env = { ...this.baseEnv, ...extraEnv }
    const key = shareKey(scope.root, cwd, cmd, env)
    const r = await runShared(
      this.io,
      key,
      shareFiles(env, scope.files !== false),
      timeoutMs,
      (pidFiles, files) => {
        // 実行側になったときの対象ファイルは、待っている側の分をまとめた和集合（自分の分だけなら元のまま）。
        const runEnv = scope.files !== false && files.length > 0 ? mergeFilesEnv(extraEnv ?? {}, filesEnv(files)) : extraEnv
        return this.runCmd(cmd, cwd, timeout, name, runEnv, pidFiles)
      },
      {
        onWait,
        serial: serialKey(name, cmd),
        maxParallel: this.slotLimit,
      },
    )
    if (!r.shared) return r.outcome
    const uid = `${Math.floor((await this.io.now()) / 1000)}-${logSeq++}`
    const logpath = join(this.logDir, `${slug(name || cmd)}.${uid}.log`)
    const header = `$ ${cmd}  (cwd: ${cwd})\n${this.t('gate.sharedResult', { logpath: r.outcome.logpath })}\n`
    await this.io.writeFile(logpath, header + r.outcome.out).catch(() => undefined)
    return { ...r.outcome, logpath }
  }

  /**
   * 実行中のコマンドを、プロンプトの上の帯に出す（描画は register.ts の ui.render。ここでは全エージェントの実行中
   * 一覧に自分の分を公開して、帯を描き直させる）。戻り値の waiting は他のエージェントの実行の完了待ちになったとき、
   * done は完了時に呼ぶ（成否を渡すと ✓/✗ 付きで残る）。経過秒を更新するため、実行中は 1 秒ごとに描き直す。
   * 全エージェントの実行が終わったら帯は消え、その回の結果を 1 行にまとめてステータス行に残す。次のコマンドが
   * 走り始めたらそのステータス行を消す。
   */
  private async showRunning(
    name: string | null | undefined,
    cmd: string,
    started: number,
    timeoutMs: number,
  ): Promise<{ waiting: () => Promise<void>; done: (ok: boolean) => Promise<void> }> {
    if (!this.io.redraw) return { waiting: async () => undefined, done: async () => undefined }
    const entry: RunningEntry = { name: name || undefined, cmd, started, ...(timeoutMs > DEFAULT_MAX_TIMEOUT * 1000 ? { timeoutMs } : {}) }
    this.running.push(entry)
    if (!this.stopTicking) this.stopTicking = this.io.every?.(1000, () => this.io.redraw?.())
    this.io.result?.(undefined)
    await clearSummary(this.io, this.sessionId)
    await this.publishAndRedraw()
    return {
      waiting: async () => {
        entry.waiting = true
        await this.publishAndRedraw()
      },
      done: async (ok) => {
        entry.result = ok ? 'ok' : 'fail'
        entry.ended = await this.io.now()
        entry.waiting = false
        if (this.running.every((r) => r.result)) this.stopTicker()
        await this.publishAndRedraw()
        const summary = finishedSummary(await listRunning(this.io, this.sessionId), this.io.lang)
        if (summary !== undefined) {
          this.io.result?.(summary)
          await saveSummary(this.io, this.sessionId, summary)
        }
      },
    }
  }

  private stopTicker(): void {
    this.stopTicking?.()
    this.stopTicking = undefined
  }

  /** runGate の終わりに呼ぶ。自分の分を一覧から外して再描画を止め、帯を描き直させる（他のエージェントが実行中ならその一覧が残る）。 */
  async finishProgress(): Promise<void> {
    this.stopTicker()
    this.running.length = 0
    await withdrawRunning(this.io, this.runningOwner)
    this.io.redraw?.()
  }

  private async publishAndRedraw(): Promise<void> {
    await publishRunning(this.io, this.runningOwner, this.running)
    this.io.redraw?.()
  }

  /** 1コマンド実行して [ログ行リスト, ok] を返す。並行実行時もログを混ぜないため一旦まとめる。 */
  async execOne(
    label: string,
    cmd: string,
    cwd: string,
    timeout: number,
    mark = '',
    name?: string | null,
    extraEnv?: Env,
    scope: ExecScope = { root: this.projectDir },
  ): Promise<[Chunk, boolean]> {
    const title = name ? `${name}: ${cmd}` : cmd
    const chunk: Chunk = { lines: [`=== [gate] (${label})${mark} $ ${title} ===`] }
    const started = await this.io.now()
    const progress = await this.showRunning(name, cmd, started, this.timeoutMsOf(timeout))
    let ran: Awaited<ReturnType<Gate['runCmd']>>
    let passed = false
    try {
      ran = await this.runCmdShared(cmd, cwd, timeout, name, extraEnv, scope, progress.waiting)
      passed = ran.ok
    } finally {
      await progress.done(passed)
    }
    // 実行した（または共有で受け取った）コマンドは、控えに同じものが残っていれば消化済みとして外す。
    this.ranThisRun.add(Gate.deferKey({ root: scope.root, cwd, cmd }))
    await this.undeferCmd(scope.root, cwd, cmd)
    const { out, ok, timedOut, logpath } = ran
    this.executedLabels.push(name || oneLine(cmd))
    this.note(ok ? 'ok' : 'fail', label, cmd, `(${(((await this.io.now()) - started) / 1000).toFixed(1)}s)`)
    // 成功したコマンドの出力は返さない（1 行ログ（status）だけ）。失敗したコマンドは、見出し・タイムアウトの文言・log のパスに
    // 加えて、失敗詳細（detail）にだけ出力の末尾（tailOutput）を載せる。どこで何が落ちたかを、ログを開かずに分かるようにするため。
    // 全文を返すとトランスクリプトを圧迫するので、全文はログファイルにだけ残す。
    if (ok) {
      chunk.lines.length = 0
      return [chunk, ok]
    }
    const detail = [chunk.lines[0] as string]
    if (out.trim()) detail.push(tailOutput(this.io.lang, out))
    if (timedOut) {
      const msg = this.t('gate.timeout', { seconds: timeout })
      chunk.lines.push(msg)
      detail.push(msg)
    }
    chunk.lines.push(`[gate] log: ${logpath}`)
    detail.push(`[gate] log: ${logpath}`)
    chunk.detail = detail.join('\n')
    return [chunk, ok]
  }

  private collectFailure(chunk: Chunk): void {
    if (chunk.detail) this.failures.push(chunk.detail)
  }

  withDetails(prefix: string): string {
    const details = failureDetails(this.io.lang, this.failures)
    return prefix + (details ? `\n\n${this.t('gate.failedOutputHeader')}\n${details}` : '')
  }

  /** parallel ブロック内のコマンドを並行実行。ログは定義順で出力。失敗があれば true。 */
  async runParallel(
    label: string,
    items: RunItem[],
    cwd: string,
    defaultTimeout: number,
    logs: string[],
    policy?: PolicyContext | null,
    extraEnv?: Env,
    root: string = policy?.rootDir ?? this.projectDir,
  ): Promise<boolean> {
    let failed = false
    const tasks: Array<[string, number, string | null, ExecScope]> = []
    for (const item of items) {
      if (isParallel(item)) {
        logs.push(this.t('gate.nestedParallel', { label }))
        failed = true
        continue
      }
      const [cmd, timeout, name] = parseCmd(item, defaultTimeout)
      if (!cmd) continue
      if (policy && !(await policy.allows(label, cwd, cmd, timeout, name, logs, extraEnv))) continue
      tasks.push([cmd, timeout, name, { root, share: parseShare(item), files: parseFiles(item) }])
    }
    if (tasks.length === 0) return failed
    const results = await Promise.all(tasks.map((t) => this.execOne(label, t[0], cwd, t[1], ' [parallel]', t[2], extraEnv, t[3])))
    for (const [i, [chunk, ok]] of results.entries()) {
      const [cmd, , name] = tasks[i] as [string, number, string | null, ExecScope]
      logs.push(...chunk.lines)
      this.collectFailure(chunk)
      if (policy) await policy.record(cwd, cmd, name, ok)
      if (!ok) failed = true
    }
    return failed
  }

  /** コマンド列を順に実行してログを蓄積。1つでも失敗/タイムアウトなら true を返す。 */
  async runCmds(
    label: string,
    cmds: RunItem[],
    cwd: string,
    defaultTimeout: number,
    logs: string[],
    policy?: PolicyContext | null,
    extraEnv?: Env,
    root: string = policy?.rootDir ?? this.projectDir,
  ): Promise<boolean> {
    let failed = false
    for (const item of cmds) {
      if (isParallel(item)) {
        if (await this.runParallel(label, item.parallel || [], cwd, defaultTimeout, logs, policy, extraEnv, root)) failed = true
        continue
      }
      const [cmd, timeout, name] = parseCmd(item, defaultTimeout)
      if (!cmd) continue
      if (policy && !(await policy.allows(label, cwd, cmd, timeout, name, logs, extraEnv))) continue
      const [chunk, ok] = await this.execOne(label, cmd, cwd, timeout, '', name, extraEnv, { root, share: parseShare(item), files: parseFiles(item) })
      logs.push(...chunk.lines)
      this.collectFailure(chunk)
      if (policy) await policy.record(cwd, cmd, name, ok)
      if (!ok) failed = true
    }
    return failed
  }

  /**
   * 控えに溜まったコマンドを実行する。ここではポリシー判定をバイパスする。判定していないので request は
   * 残さず、結果だけを実行履歴に残す。cwd が消えているエントリは実行せずに捨てる。
   * 戻り値: [summary, 失敗したエントリのリスト]。
   */
  async runDeferred(entries: Entry[], logs: string[]): Promise<[string[], Entry[]]> {
    const summary: string[] = []
    const failed: Entry[] = []
    for (const entry of entries) {
      const cmd = entry.cmd || ''
      const cwd = entry.cwd || ''
      if (!cmd) continue
      const label = `deferred:${entry.label || '.'}`
      if ((await this.io.stat(cwd))?.kind !== 'dir') {
        logs.push(this.t('gate.deferredNoCwd', { label, cwd }))
        continue
      }
      const name = entry.name || slug(cmd)
      summary.push(`(${label}) ${cmd}`)
      const [chunk, ok] = await this.execOne(label, cmd, cwd, entry.timeout || DEFAULT_TIMEOUT, '', name, entry.env, { root: entry.root || this.projectDir })
      logs.push(...chunk.lines)
      this.collectFailure(chunk)
      await this.appendTrace(entry.root || this.projectDir, cwd, name, cmd, ok ? 'response' : 'error')
      if (!ok) failed.push(entry)
    }
    return [summary, failed]
  }

  /** 失敗した控えを積み直す（次の checks フェーズ・commit / push でも消化を求めるため）。 */
  async requeueDeferred(entries: Entry[]): Promise<void> {
    for (const e of entries)
      await this.deferCmd(e.root as string, e.cwd as string, e.name as string, e.cmd as string, e.timeout as number, e.label as string, e.env)
  }

  // ---- ルート（worktree）と変更ファイル一覧 ----
  splitRoot(raw: string): [string, string] {
    return splitRootOf(this.projectDir, raw)
  }

  /** path（無ければ空扱い）を読み、(root, rel) キーの出現順リストと、キーごとの元表記を返す。 */
  async loadChangedFlat(path: string): Promise<{ order: Key[]; rawByKey: Map<Key, string> }> {
    const text = await this.io.readFile(path)
    const order: Key[] = []
    const rawByKey = new Map<Key, string>()
    if (text === undefined) return { order, rawByKey }
    for (const raw of text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== '')) {
      const key = mk(...this.splitRoot(raw))
      if (!rawByKey.has(key)) {
        rawByKey.set(key, raw)
        order.push(key)
      }
    }
    return { order, rawByKey }
  }

  /** keys（重複除去済み前提）を raw 表記で書き出す。空なら削除する。 */
  async writeChangedFlat(path: string, keys: Key[], rawByKey: Map<Key, string>): Promise<void> {
    if (keys.length === 0) return this.rm(path)
    await this.io.writeFile(path, keys.map((k) => `${rawByKey.get(k)}\n`).join(''))
  }

  private groupKeysByRoot(keys: Key[]): { order: string[]; relsByRoot: Map<string, string[]> } {
    const order: string[] = []
    const relsByRoot = new Map<string, string[]>()
    for (const k of keys) {
      const [root, rel] = unmk(k)
      let list = relsByRoot.get(root)
      if (!list) {
        list = []
        relsByRoot.set(root, list)
        order.push(root)
      }
      list.push(rel)
    }
    return { order, relsByRoot }
  }

  /** root 自身の gate.yaml を読む。無ければメインの cfg にフォールバックする。 */
  private async loadRootCfg(root: string, mainCfg: GateConfig | null): Promise<GateConfig | null> {
    const path = await findGateYaml(this.io, root)
    return path ? await this.loadAction(path) : mainCfg
  }

  async loadAction(path: string): Promise<GateConfig | null> {
    const text = await this.io.readFile(path)
    if (text === undefined) throw new Error(this.t('gate.cannotReadYaml', { path }))
    const cfg = parseYaml(text) as GateConfig | null
    if (path === this.action) {
      this.maxParallel = maxParallelOf(cfg)
      this.maxTimeout = maxTimeoutOf(cfg)
    }
    return cfg
  }

  // ---- rules フェーズ ----
  /** どのルールにもマッチせず何も実行されなかったファイルを、スキップとして 1 行で残す。 */
  private noteUnmatchedFiles(rels: string[], triggered: Array<{ matched: string[] }>): void {
    const covered = new Set<string>()
    for (const t of triggered) for (const m of t.matched) covered.add(m)
    const unmatched = [...new Set(rels)].filter((r) => !covered.has(r)).sort()
    if (unmatched.length === 0) return
    const shown = unmatched.slice(0, UNMATCHED_SHOWN).join(', ')
    const more = unmatched.length > UNMATCHED_SHOWN ? this.t('gate.andMore', { n: unmatched.length - UNMATCHED_SHOWN }) : ''
    this.status.push(this.t('gate.skipUnmatched', { files: `${shown}${more}` }))
  }

  /**
   * rels に対してマッチしたルールの run だけを実行する。consistency_checks には一切触れない。
   * 戻り値の checkNames はマッチしたルールが run_checks で参照した名前（出現順・重複排除）、checkRefFiles は
   * その名前ごとの参照元マッチファイル集合。
   */
  async runRules(cfg: GateConfig | null, rels: string[], logs: string[], rootDir: string, policyState?: PolicyState) {
    const rules = cfg?.rules || []

    const triggered: Array<{ rule: GateRule; matched: string[]; pairs: PatternPair[] }> = []
    for (const rule of rules) {
      const m = rule.match
      const pats = (typeof m === 'string' ? [m] : truthy(m) ? m : []) as Iterable<string>
      const pairs = matchPatterns(pats)
      const matched = [...new Set(rels.filter((rp) => pairs.some(([, rx]) => rx.test(rp))))].sort()
      if (matched.length > 0) triggered.push({ rule, matched, pairs })
    }

    const summary: string[] = []
    let failed = false
    const successFiles = new Set<string>()
    const failFiles = new Set<string>()
    const checkNames: string[] = []
    const checkRefFiles = new Map<string, Set<string>>()
    for (const { rule, matched, pairs } of triggered) {
      const cmds = rule.run || []
      const timeout = rule.timeout || DEFAULT_TIMEOUT
      const policy = await this.makePolicyContext(cfg, rule, rootDir, policyState, logs)
      const ruleFiles = new Set(matched)
      for (const name of rule.run_checks || []) {
        let set = checkRefFiles.get(name)
        if (!set) {
          set = new Set()
          checkRefFiles.set(name, set)
        }
        for (const f of ruleFiles) set.add(f)
        if (!checkNames.includes(name)) checkNames.push(name)
      }
      const rawPerFileDir = rule.per_file_dir
      if (truthy(rawPerFileDir)) {
        const mode = normalizePerFileDirMode(rawPerFileDir)
        if (mode === null) {
          logs.push(this.t('gate.badPerFileDir', { value: pyRepr(rawPerFileDir) }))
          summary.push(`${summarizeCmds(cmds)}  ${this.t('gate.skipBadPerFileDir')}`)
          failed = true
          for (const f of ruleFiles) failFiles.add(f)
          continue
        }
        // mode == "file": マッチした各ファイル自身のディレクトリをルートに、
        // mode == "pattern_root": マッチしたパターンの最初の ** 直前をルートにし、
        // いずれもルート単位で重複排除して実行（ルート名の昇順）
        const rootsByRel = computePerFileRoots(mode, pairs, matched)
        for (const d of [...new Set(Object.values(rootsByRel))].sort()) {
          const cwd = d ? join(rootDir, d) : rootDir
          const label = d || '.'
          const dirFiles = matched.filter((rp) => rootsByRel[rp] === d)
          if ((await this.io.stat(cwd))?.kind !== 'dir') {
            logs.push(this.t('gate.rootNoCwd', { label, cwd }))
            summary.push(`(${label}) ${summarizeCmds(cmds)}  ${this.t('gate.skipNoCwd')}`)
            this.note('skip', label, summarizeCmds(cmds), this.t('gate.noteNoCwd'))
            continue
          }
          summary.push(`(${label}) ${summarizeCmds(cmds)}`)
          if (await this.runCmds(label, cmds, cwd, timeout, logs, policy, filesEnv(dirFiles), rootDir)) {
            failed = true
            for (const f of dirFiles) failFiles.add(f)
          } else {
            for (const f of dirFiles) successFiles.add(f)
          }
        }
      } else {
        const cwd = rule.dir ? join(rootDir, rule.dir) : rootDir
        const label = rule.dir ?? '.'
        if ((await this.io.stat(cwd))?.kind !== 'dir') {
          logs.push(this.t('gate.ruleNoCwd', { label, cwd }))
          summary.push(`(${label}) ${summarizeCmds(cmds)}  ${this.t('gate.skipNoCwd')}`)
          this.note('skip', label, summarizeCmds(cmds), this.t('gate.noteNoCwd'))
          continue
        }
        summary.push(`(${label}) ${summarizeCmds(cmds)}`)
        if (await this.runCmds(label, cmds, cwd, timeout, logs, policy, filesEnv(ruleFiles), rootDir)) {
          failed = true
          for (const f of ruleFiles) failFiles.add(f)
        } else {
          for (const f of ruleFiles) successFiles.add(f)
        }
      }
    }

    this.noteUnmatchedFiles(rels, triggered)
    return { summary, failed, successFiles, failFiles, checkNames, checkRefFiles }
  }

  /** root ごとに runRules を実行し、結果をキー (root, rel) 単位にまとめて返す。 */
  private async runRulesAllRoots(
    rootOrder: string[],
    relsByRoot: Map<string, string[]>,
    mainCfg: GateConfig | null,
    logs: string[],
    policyState?: PolicyState,
  ) {
    const summary: string[] = []
    let failed = false
    const successKeys = new Set<Key>()
    const failKeys = new Set<Key>()
    const consumedKeys = new Set<Key>()
    const checkNamesByRoot = new Map<string, string[]>()
    const checkRefKeysByRoot = new Map<string, Map<string, Set<Key>>>()
    for (const root of rootOrder) {
      const rels = relsByRoot.get(root) || []
      if (rels.length === 0) continue
      if (root !== this.projectDir && (await this.io.stat(root))?.kind !== 'dir') {
        logs.push(this.t('gate.worktreeNotFound', { root }))
        for (const rp of rels) consumedKeys.add(mk(root, rp))
        continue
      }
      const cfg = root === this.projectDir ? mainCfg : await this.loadRootCfg(root, mainCfg)
      const prefix = root === this.projectDir ? '' : `[${relpath(root, this.projectDir)}] `
      const r = await this.runRules(cfg, rels, logs, root, policyState)
      summary.push(...r.summary.map((s) => prefix + s))
      if (r.failed) failed = true
      for (const rp of r.successFiles) successKeys.add(mk(root, rp))
      for (const rp of r.failFiles) failKeys.add(mk(root, rp))
      if (r.checkNames.length > 0) {
        checkNamesByRoot.set(root, r.checkNames)
        const refs = new Map<string, Set<Key>>()
        for (const [name, files] of r.checkRefFiles) refs.set(name, new Set([...files].map((rp) => mk(root, rp))))
        checkRefKeysByRoot.set(root, refs)
      }
    }
    return { summary, failed, successKeys, failKeys, consumedKeys, checkNamesByRoot, checkRefKeysByRoot }
  }

  private async loadPending(path = this.pending): Promise<Pending> {
    const text = await this.io.readFile(path)
    if (text === undefined) return {}
    try {
      const v: unknown = JSON.parse(text)
      return isDict(v) && truthy(v) ? (v as Pending) : {}
    } catch {
      return {}
    }
  }

  private async savePending(data: Pending, path = this.pending): Promise<void> {
    if (Object.keys(data).length === 0) return this.rm(path)
    await this.io.writeFile(path, JSON.stringify(data))
  }

  /** rules フェーズで新たに参照された consistency_checks の予約を、ルートごとに既存の予約とユニオンして永続化する。 */
  private async mergePendingChecks(
    checkNamesByRoot: Map<string, string[]>,
    checkRefKeysByRoot: Map<string, Map<string, Set<Key>>>,
    rawByKey: Map<Key, string>,
  ): Promise<void> {
    if (checkNamesByRoot.size === 0) return
    const data = await this.loadPending()
    for (const [root, names] of checkNamesByRoot) {
      const rootChecks = data[root] ?? {}
      data[root] = rootChecks
      const ref = checkRefKeysByRoot.get(root)
      for (const name of names) {
        const raws = [...(ref?.get(name) ?? [])].map((k) => rawByKey.get(k) as string)
        rootChecks[name] = [...new Set([...(rootChecks[name] || []), ...raws])].sort()
      }
    }
    await this.savePending(data)
  }

  /**
   * runRulesAllRoots の結果を状態ファイルへ反映する。keys は今回 rules を走らせたキー。
   * - CHANGED: keys のうち、通らなかった（失敗・未判定の）ものだけを残す。keys 以外の行はそのまま。
   * - SIDECAR: 通ったキーのうち run_checks で参照されたものを、checks フェーズの確認待ちとして足す。
   * - PENDING: 参照された consistency_checks の予約を足す。
   * - FAILED: keys のうち失敗したものを足し、それ以外（通った・消えた・どのルールにも当たらない）は外す。
   *   checks フェーズはこれを見て、直っていないファイルの rules を最新の内容で再実行する。
   */
  private async applyRulesResult(keys: Key[], rawByKey: Map<Key, string>, res: Awaited<ReturnType<Gate['runRulesAllRoots']>>): Promise<void> {
    if (res.checkNamesByRoot.size > 0) await this.mergePendingChecks(res.checkNamesByRoot, res.checkRefKeysByRoot, rawByKey)

    // run_checks を参照したキーだけ checks フェーズの確認待ちとして SIDECAR へ退避する。run_checks を持たない
    // ルールで通ったキーは、それ以上待つものが無いので CHANGED からも SIDECAR からも完全に手を離す。
    const checkedKeys = new Set<Key>()
    for (const ref of res.checkRefKeysByRoot.values()) for (const ks of ref.values()) for (const k of ks) checkedKeys.add(k)

    const remaining: Key[] = []
    const seen = new Set<Key>()
    const sidecarAdd: Key[] = []
    const seenSidecar = new Set<Key>()
    for (const k of keys) {
      if (res.consumedKeys.has(k)) continue
      if (res.successKeys.has(k) && !res.failKeys.has(k)) {
        if (checkedKeys.has(k) && !seenSidecar.has(k)) {
          seenSidecar.add(k)
          sidecarAdd.push(k)
        }
        continue
      }
      if (seen.has(k)) continue
      seen.add(k)
      remaining.push(k)
    }
    const ran = new Set(keys)
    const changed = await this.loadChangedFlat(this.changed)
    const changedRaw = new Map([...changed.rawByKey, ...rawByKey])
    await this.writeChangedFlat(this.changed, [...new Set([...changed.order.filter((k) => !ran.has(k)), ...remaining])], changedRaw)

    if (sidecarAdd.length > 0) {
      const existing = await this.loadChangedFlat(this.sidecar)
      const merged = [...new Set([...existing.order, ...sidecarAdd])]
      const rawLookup = new Map([...existing.rawByKey, ...rawByKey])
      await this.writeChangedFlat(this.sidecar, merged, rawLookup)
    }

    const failedNow = keys.filter((k) => res.failKeys.has(k) && !res.consumedKeys.has(k))
    const prev = await this.loadChangedFlat(this.failed)
    const failedRaw = new Map([...prev.rawByKey, ...rawByKey])
    await this.writeChangedFlat(this.failed, [...new Set([...prev.order.filter((k) => !ran.has(k)), ...failedNow])], failedRaw)
  }

  private async runRulesPhase(): Promise<number> {
    if (!((await this.io.exists(this.action)) && (await this.io.exists(this.changed)))) return 0
    const { order, rawByKey } = await this.loadChangedFlat(this.changed)
    if (order.length === 0) {
      await this.rm(this.changed)
      return 0
    }

    const cfg = await this.loadAction(this.action)
    const rules = cfg?.rules || []
    if (rules.length === 0) {
      await this.rm(this.changed)
      return 0
    }

    const logs: string[] = []
    const policyState = new PolicyState()
    const keysBeforeThisRun = await this.deferredKeys()
    const { order: rootOrder, relsByRoot } = this.groupKeysByRoot(order)
    const res = await this.runRulesAllRoots(rootOrder, relsByRoot, cfg, logs, policyState)
    const summary = res.summary
    let failed = res.failed

    // ポリシー判定を通って実際に実行されたコマンドがあった回にだけ控えを消化する。消化するのはこの回が
    // 始まる前から控えにあった分だけ。この回の中で新しく積まれた分は次回以降に回す（間引きを1回分は
    // 効かせるため）。控えの失敗は failed には数えるが、元の match ファイル集合とは切れているので
    // success / fail のキーには影響させない。
    if (policyState.executed) {
      const keysToDrain = new Set([...keysBeforeThisRun].filter((k) => !policyState.deferredThisRun.has(k)))
      const [deferredSummary, deferredFailed] = await this.runDeferred(await this.takeDeferredMatching(keysToDrain), logs)
      summary.push(...deferredSummary)
      if (deferredFailed.length > 0) failed = true
    }

    await this.applyRulesResult(order, rawByKey, res)

    // 失敗してもブロックしない。編集の途中では落ちるのが普通のこともあるので、何が落ちたか（出力の末尾とログのパス）を
    // context として渡すだけにする。直っていなければ Stop の checks フェーズが同じ rule を再実行してブロックする。
    if (failed) {
      const context = this.withDetails([this.t('gate.rulesFailed'), ...this.status, ...logs].join('\n'))
      this.writeErr(`${context}\n`)
      this.print({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: context } })
      return 0
    }
    if (summary.length > 0 || this.status.length > 0) {
      const body = this.statusBlock(summary.map((s) => `✓ ${s}`).join('\n'))
      this.print({ systemMessage: this.t('gate.rulesPassed', { body }) })
    }
    return 0
  }

  // ---- checks フェーズ ----
  /** 予約された consistency_checks の名前だけを実行する。定義が見つからない／cwd が無いものはスキップ扱い（失敗にはしない）。 */
  private async runNamedChecks(
    checksByName: Map<string, GateCheck>,
    names: string[],
    logs: string[],
    rootDir: string,
    cfg: GateConfig | null,
    policyState: PolicyState,
    filesByName: Record<string, string[]>,
  ): Promise<[string[], boolean]> {
    const summary: string[] = []
    let failed = false
    for (const name of [...names].sort()) {
      const check = checksByName.get(name)
      if (!check) {
        logs.push(this.t('gate.checkNotFound', { name }))
        summary.push(this.t('gate.checkNotFoundSummary', { name }))
        this.status.push(this.t('gate.skipCheckUndefined', { name }))
        continue
      }
      const cwd = check.dir ? join(rootDir, check.dir) : rootDir
      const cmds = check.run || []
      const timeout = check.timeout || DEFAULT_TIMEOUT
      if ((await this.io.stat(cwd))?.kind !== 'dir') {
        logs.push(this.t('gate.checkNoCwd', { name, cwd }))
        summary.push(`(check:${name}) ${summarizeCmds(cmds)}  ${this.t('gate.skipNoCwd')}`)
        this.note('skip', `check:${name}`, summarizeCmds(cmds), this.t('gate.noteNoCwd'))
        continue
      }
      summary.push(`(check:${name}) ${summarizeCmds(cmds)}`)
      const policy = await this.makePolicyContext(cfg, check, rootDir, policyState, logs)
      const refs = filesByName[name] || []
      const env = filesEnv(refs.map((raw) => this.splitRoot(raw)[1]))
      if (await this.runCmds(`check:${name}`, cmds, cwd, timeout, logs, policy, env, rootDir)) failed = true
    }
    return [summary, failed]
  }

  /** pending（{root: {check名: [raw,...]}}）から参照されている全キーを返す。 */
  private pendingRefKeys(pending: Pending): Set<Key> {
    const keys = new Set<Key>()
    for (const checks of Object.values(pending)) for (const raws of Object.values(checks)) for (const raw of raws) keys.add(mk(...this.splitRoot(raw)))
    return keys
  }

  private pendingRawByKey(pending: Pending): Map<Key, string> {
    const m = new Map<Key, string>()
    for (const checks of Object.values(pending)) {
      for (const raws of Object.values(checks)) {
        for (const raw of raws) {
          const k = mk(...this.splitRoot(raw))
          if (!m.has(k)) m.set(k, raw)
        }
      }
    }
    return m
  }

  /** 予約された consistency_checks が全て成功したとき、対応するキーを SIDECAR から確定除去する。 */
  private async confirmPending(pending: Pending): Promise<void> {
    const keys = this.pendingRefKeys(pending)
    if (keys.size === 0) return
    const { order, rawByKey } = await this.loadChangedFlat(this.sidecar)
    await this.writeChangedFlat(
      this.sidecar,
      order.filter((k) => !keys.has(k)),
      rawByKey,
    )
  }

  /** consistency_checks の確認を諦めたとき、対応するキーを SIDECAR から取り除き CHANGED へ戻す。 */
  private async requeuePendingToChanged(pending: Pending): Promise<void> {
    const keys = this.pendingRefKeys(pending)
    if (keys.size === 0) return
    const sidecar = await this.loadChangedFlat(this.sidecar)
    await this.writeChangedFlat(
      this.sidecar,
      sidecar.order.filter((k) => !keys.has(k)),
      sidecar.rawByKey,
    )

    const changed = await this.loadChangedFlat(this.changed)
    const rawLookup = new Map([...this.pendingRawByKey(pending), ...sidecar.rawByKey, ...changed.rawByKey])
    const have = new Set(changed.order)
    const merged = [...new Set([...changed.order, ...sortedKeys([...keys].filter((k) => !have.has(k)))])]
    await this.writeChangedFlat(this.changed, merged, rawLookup)
  }

  /**
   * サブエージェントで実行しない（disabled_subagent）チェックの予約を、メインのセッションの PENDING / SIDECAR へ足す。
   * サブエージェント側からは、その予約と、残る予約（keep）が参照しないキーの SIDECAR の行を外す。メインの Stop の
   * checks フェーズがそれを実行し、通れば確定・失敗ならブロックする。
   */
  private async handOffToSession(handoff: Pending, keep: Pending): Promise<void> {
    if (Object.keys(handoff).length === 0) return
    const mainPending = join(this.stateDir, `gate_pending_checks.${this.sessionId}.json`)
    const mainSidecar = join(this.stateDir, `gate_passed.${this.sessionId}.txt`)
    const data = await this.loadPending(mainPending)
    for (const [root, checksMap] of Object.entries(handoff)) {
      const rootChecks = data[root] ?? {}
      data[root] = rootChecks
      for (const [name, raws] of Object.entries(checksMap)) rootChecks[name] = [...new Set([...(rootChecks[name] || []), ...raws])].sort()
    }
    await this.savePending(data, mainPending)

    const keys = this.pendingRefKeys(handoff)
    const existing = await this.loadChangedFlat(mainSidecar)
    const rawLookup = new Map([...this.pendingRawByKey(handoff), ...existing.rawByKey])
    await this.writeChangedFlat(mainSidecar, [...new Set([...existing.order, ...sortedKeys(keys)])], rawLookup)

    const kept = this.pendingRefKeys(keep)
    const own = await this.loadChangedFlat(this.sidecar)
    await this.writeChangedFlat(
      this.sidecar,
      own.order.filter((k) => !keys.has(k) || kept.has(k)),
      own.rawByKey,
    )
    await this.savePending(keep)
  }

  /** worktree が既に消えているルート分の予約は、SIDECAR からも静かに落とす。 */
  private async purgeRootsFromSidecar(droppedRoots: Set<string>): Promise<void> {
    if (droppedRoots.size === 0) return
    const { order, rawByKey } = await this.loadChangedFlat(this.sidecar)
    await this.writeChangedFlat(
      this.sidecar,
      order.filter((k) => !droppedRoots.has(unmk(k)[0])),
      rawByKey,
    )
  }

  private async runChecksPhase(): Promise<number> {
    // 成功報告でブロックした直後の Stop（stop_hook_active）は、報告の確認だけなので検証を走らせず通す。
    // 印は新しいユーザーターン起点の Stop でも消す（古い印が後の継続 Stop を素通しさせないように）。
    if (await this.io.exists(this.reported)) {
      await this.rm(this.reported)
      if (this.stopHookActive) {
        this.reportConsumed = true
        return 0
      }
    }
    const failedFiles = await this.loadChangedFlat(this.failed)
    if (failedFiles.order.length === 0) await this.rm(this.failed)
    if (failedFiles.order.length === 0 && !(await this.io.exists(this.pending)) && !(await this.io.exists(this.deferred))) return 0

    const mainCfg = await this.loadAction(this.action)

    const logs: string[] = []
    const summary: string[] = []
    let failed = false
    const policyState = new PolicyState()

    // rules フェーズで失敗したまま直っていないファイルは、最新の内容で rules をもう一度走らせる。直っていれば
    // 通常どおり CHANGED / SIDECAR / PENDING へ振り分け（ここで予約された check も下で走る）、まだ失敗なら
    // 停止をブロックする。直さずに終了・完了報告できてしまうのを防ぐため。
    if (failedFiles.order.length > 0) {
      const { order: rootOrder, relsByRoot } = this.groupKeysByRoot(failedFiles.order)
      const res = await this.runRulesAllRoots(rootOrder, relsByRoot, mainCfg, logs, policyState)
      summary.push(...res.summary)
      if (res.failed) failed = true
      await this.applyRulesResult(failedFiles.order, failedFiles.rawByKey, res)
    }

    const pending = (await this.io.exists(this.pending)) ? await this.loadPending() : {}
    if (Object.keys(pending).length === 0) await this.rm(this.pending)
    // rules フェーズの控えは、そこで実行が起きた回にしか消化されない。編集が止まると残り続け、未検証のまま
    // commit / 終了してしまうので、checks フェーズでも全件消化する。
    const deferred = await this.takeDeferred()
    if (failedFiles.order.length === 0 && Object.keys(pending).length === 0 && deferred.length === 0) return 0
    const activePending: Pending = {}
    // disabled_subagent のチェックの予約（サブエージェントでだけ使う）。メインのセッションへ引き渡す。
    const handoff: Pending = {}
    const droppedRoots = new Set<string>()
    for (const [root, checksMap] of Object.entries(pending)) {
      if (root !== this.projectDir && (await this.io.stat(root))?.kind !== 'dir') {
        logs.push(this.t('gate.worktreeNotFound', { root }))
        droppedRoots.add(root)
        continue
      }
      const cfg = root === this.projectDir ? mainCfg : await this.loadRootCfg(root, mainCfg)
      const checksByName = new Map(((cfg?.consistency_checks || []) as GateCheck[]).map((c) => [c.name, c]))
      const prefix = root === this.projectDir ? '' : `[${relpath(root, this.projectDir)}] `
      const names: string[] = []
      for (const name of Object.keys(checksMap)) {
        const check = checksByName.get(name)
        if (this.agentId && check?.disabled_subagent === true) {
          handoff[root] = { ...handoff[root], [name]: checksMap[name] as string[] }
          this.note('skip', `${prefix}check:${name}`, summarizeCmds(check.run || []), this.t('gate.noteSubagentHandoff'))
          continue
        }
        names.push(name)
      }
      if (names.length === 0) continue
      activePending[root] = Object.fromEntries(names.map((n) => [n, checksMap[n] as string[]]))
      const [rSummary, rFailed] = await this.runNamedChecks(checksByName, names, logs, root, cfg, policyState, checksMap)
      summary.push(...rSummary.map((s) => prefix + s))
      if (rFailed) failed = true
    }

    await this.handOffToSession(handoff, activePending)
    await this.purgeRootsFromSidecar(droppedRoots)

    // 予約チェックが実行した（または共有で結果を受け取った）コマンドは、ポリシーの有無にかかわらず、控えに同じものが
    // あっても消化済みとして扱う（同じフェーズで二重に走らせない）。
    const remaining = deferred.filter((e) => !this.ranThisRun.has(Gate.deferKey(e)))
    const [dSummary, dFailed] = await this.runDeferred(remaining, logs)
    summary.push(...dSummary)
    if (dFailed.length > 0) {
      await this.requeueDeferred(dFailed)
      failed = true
    }

    if (!failed) {
      await this.confirmPending(activePending)
      await this.cleanup([this.count, this.pending])
      const body = this.statusBlock(summary.length > 0 ? summary.map((s) => `✓ ${s}`).join('\n') : this.t('gate.nothingToRun'))
      if (this.executedLabels.length > 0 && !this.stopHookActive && mainCfg?.report_success !== false) {
        // 失敗ブロック後の続きではない（stop_hook_active でない）ときだけ、成功をエージェントへ 1 回届ける。
        await this.io.writeFile(this.reported, '1\n')
        const labels = this.executedLabels.map((l) => `${l} ✓`).join(' / ')
        const reason = this.t('gate.allPassed', { labels })
        this.report = this.t('gate.passedReport', { labels })
        this.writeErr(`${reason}\n`)
        this.print({ decision: 'block', reason })
        return 2
      }
      const title = Object.keys(pending).length > 0 ? 'consistency checks' : failedFiles.order.length > 0 ? 'rules' : this.t('gate.deferredTitle')
      this.report = this.t('gate.checksPassed', { title, body })
      this.print({ systemMessage: this.report })
      return 0
    }

    this.writeErr(`${[...this.status, ...logs].join('\n')}\n`)

    let attempts = 0
    const countText = await this.io.readFile(this.count)
    if (countText !== undefined && /^\s*[+-]?\d+\s*$/.test(countText)) attempts = Number.parseInt(countText.trim(), 10)
    // 前回の Stop hook がブロックして継続させた結果の Stop ではない = 新しいユーザーターン起点の Stop なので、リトライ回数を数え直す。
    if (!this.stopHookActive) attempts = 0
    attempts += 1
    await this.io.writeFile(this.count, String(attempts))

    if (attempts >= MAX_ATTEMPTS) {
      // 諦めたら FAILED も手放す（毎回の Stop をブロックし続けないため）。失敗したファイルは CHANGED に残っているので、
      // 次の編集で rules フェーズが再び拾う。
      await this.requeuePendingToChanged(activePending)
      await this.cleanup([this.count, this.pending, this.failed])
      this.writeErr(`${this.t('gate.checksGaveUpStderr', { max: MAX_ATTEMPTS })}\n`)
      const msg = `${this.t('gate.checksGaveUp', { max: MAX_ATTEMPTS })}\n${summary.map((s) => `✗ ${s}`).join('\n')}${this.withDetails('')}`
      this.report = msg
      this.print({ systemMessage: msg })
      return 0
    }

    const reason = `${this.t('gate.checksFailed', { attempt: attempts, max: MAX_ATTEMPTS })}\n${summary.map((s) => `✗ ${s}`).join('\n')}${this.withDetails('')}`
    this.writeErr(`${reason}\n`)
    this.report = reason
    // stdout が空だと harness 側の判定で exit 2 が non-blocking 扱いになる不具合があるため、stderr の内容に関わらず必ず JSON を出す。
    this.print({ decision: 'block', reason })
    return 2
  }

  async main(): Promise<number> {
    await this.pruneLogs()
    const action = await findGateYaml(this.io, this.projectDir)
    if (!action) {
      const yml = await findConfigPath(this.io, this.projectDir, 'gate.yml')
      if (yml) this.print({ systemMessage: this.t('gate.ymlTypo', { path: yml }) })
      await this.cleanup()
      return 0
    }
    this.action = action
    return this.phase === 'rules' ? this.runRulesPhase() : this.runChecksPhase()
  }
}

/** rule / consistency_check 1つ分のポリシー設定。 */
export class PolicyContext {
  constructor(
    private readonly gate: Gate,
    readonly rootDir: string,
    readonly policy: string,
    readonly schema: string,
    readonly isDefault: boolean,
    readonly state: PolicyState,
  ) {}

  /**
   * 判定して実行してよければ true。deny・評価不能ならスキップして控えへ積む。スキップは失敗ではないので、
   * 呼び出し側は failed を立てない。ただし既定ポリシー（policy: 未設定）で dogwood 自体が入っていない環境では、
   * 判定せず素通しする。ポリシーを設定した覚えの無い利用者の全コマンドが黙って止まるのを避けるため。
   * dogwood が在るのに評価できない場合は素通ししない。
   */
  async allows(label: string, cwd: string, cmd: string, timeout: number, name: string | null | undefined, logs: string[], extraEnv?: Env): Promise<boolean> {
    if (this.isDefault && !(await this.gate.resolveDogwood())) return true
    const pname = name || slug(cmd)
    const [verdict, reason] = await this.gate.dogwoodVerdict(this.policy, this.schema, this.rootDir, pname, cmd)
    if (verdict === null) {
      logs.push(this.gate.t('gate.policyUnevaluated', { label, reason: reason ?? '', cmd }))
    } else {
      await this.gate.appendTrace(this.rootDir, cwd, pname, cmd, 'request')
      if (verdict === 'allow') {
        await this.gate.undeferCmd(this.rootDir, cwd, cmd)
        this.state.executed = true
        this.state.allowedThisRun.add(`${this.rootDir}\0${cwd}\0${cmd}`)
        return true
      }
      logs.push(this.gate.t('gate.policySkipped', { label, cmd }))
    }
    this.gate.note('skip', label, cmd, verdict ? this.gate.t('gate.notePolicySkipped') : this.gate.t('gate.notePolicyUnevaluated', { reason: reason ?? '' }))
    this.state.deferredThisRun.add(`${this.rootDir}\0${cwd}\0${cmd}`)
    await this.gate.deferCmd(this.rootDir, cwd, pname, cmd, timeout, label, extraEnv)
    return false
  }

  async record(cwd: string, cmd: string, name: string | null | undefined, ok: boolean): Promise<void> {
    await this.gate.appendTrace(this.rootDir, cwd, name || slug(cmd), cmd, ok ? 'response' : 'error')
  }
}

/** gate を1回実行する。内部エラーは握りつぶして作業を継続させる（stderr に詳細、systemMessage で通知）。 */
export async function runGate(io: Io, opts: { sessionId?: string; agentId?: string; phase?: string; stopHookActive?: boolean } = {}): Promise<ScriptResult> {
  const gate = new Gate(io, opts)
  let exitCode: number
  try {
    exitCode = await gate.main()
  } catch (e) {
    gate.stderr += `[gate] internal error:\n${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`
    gate.report = tr(io.lang)('gate.internalError')
    gate.stdout += `${JSON.stringify({ systemMessage: gate.report })}\n`
    exitCode = 0
  } finally {
    await gate.finishProgress()
  }
  return {
    exitCode,
    stdout: gate.stdout,
    stderr: gate.stderr,
    ...(gate.reportConsumed ? { reportConsumed: true } : {}),
    ...(gate.report !== undefined ? { report: gate.report } : {}),
  }
}
