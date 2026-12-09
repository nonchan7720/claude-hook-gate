# グローバルルール

## フィードバック管理ルール

ユーザーからの指摘（フィードバック・訂正・好み）はルールファイルとして残す。次の会話はこの会話の文脈を持たずに始まるので、残さないとユーザーが同じ指摘を繰り返すことになる。保存・更新・棚卸しの手順は `feedback` スキル（`/feedback-gate:feedback`）にある。使えるときはそれに従う。

### ルールの置き場所

- `~/.claude/feedback/`
  - グローバルルール
- `.claude/feedback/`、`.agents/feedback/`
  - プロジェクト固有ルール（両方を読む。同じ `name` なら `.claude/` 側が優先）

確定ルール（`count >= 3`）は hook がコンテキストに入れる（毎回のプロンプトで。`files` 付きのルールは、該当するファイルを読んだり編集したりしたときに）。作業前にこれらのディレクトリを読んでおく必要はない。

### 指摘を受けたとき

指摘をルールとして保存するかをユーザーに確認する（ユーザーがすでに「覚えておいて」と言っているなら不要）。保存することになったら、会話が終わっても失われないよう、作業を続ける前に保存する。
**`.claude/` に書けないとき**: 書き込みが「保護された場所」などの理由で拒否されたら（Claude Cowork は作業フォルダの `.claude/` を保護する）、プロジェクトのルールは `.agents/feedback/` に保存する（hook はここも読む）。hook が読まない別の場所に置いて終わりにしない。`~/.claude/feedback/` に書けないときは、完成したファイルの内容と置き場所をユーザーに伝える。
**ファイルを作る前に既存のファイルを探す**: 両方のディレクトリの全ファイルの `name` / `description` を読み、近いものは本文も読む。同じ種類の状況を扱うルールがあれば（言い回し・ファイル・コマンドが違っても）新しいファイルは作らず、そのルールの `count` を 1 上げて本文に今回のケースを足して更新する。新規作成はどれにも当てはまらないときだけにする（作ろうとすると hook が近いルールを示す）。
記録する際は、具体的な内容をそのまま書くのではなく抽象的な指摘に変換して残す。
記録する際は言い訳を記述し、その言い訳に対して指摘事項を残す。

- **count が 3 未満**：暫定ルール。状況と照らして判断する材料
- **count が 3 以上**：確定ルール。ユーザーが繰り返し指摘してきたことなので従う。目の前のケースに合わないときは、黙って外さずにそう伝える

`/correct` を実行すると、違反ログ（`.violations.jsonl`）を集計して count の引き上げ・enforce の追加・期限切れルールの整理の候補を出せる。`/correct apply` は count の引き上げだけをファイルに書き込む（enforce の追加は提案のみで、書き換える前にユーザーに確認する）。

### フィードバックファイルのフォーマット

```markdown
---
name: （フィードバックの名前）
description: （1行の説明）
type: feedback
count: 1
expires: 2026-12-31          # 任意。この日付を過ぎたらルールは無効
projects: ['~/src/myorg/**']  # 任意。マッチするプロジェクトでだけ適用
when_exists: ['go.mod']      # 任意。この glob が存在するプロジェクトでだけ適用
files: ['**/*.go']           # 任意。毎プロンプトではなく、この glob にマッチするファイルを読んだ・編集したときに注入
---

（ルール本文）

**Why:** （ユーザーが指摘した理由）

**How to apply:** （いつ・どこでこのルールを適用するか）
```

`expires` / `projects` / `when_exists` は任意で、3つすべてを満たしたときだけルールが有効になる。

- `expires`：有効期限。`YYYY-MM-DD` ならその日の終わり（UTC）まで、それ以外は ISO 8601 日時。過ぎたルールは注入も強制もされない。解釈できない値は無視（無期限）
- `projects`：文字列または配列。プロジェクトディレクトリの絶対パスにマッチする glob（`**` は `/` を跨ぐ。先頭の `~` は HOME に展開）。1つでもマッチすれば適用
- `when_exists`：文字列または配列。プロジェクトルート相対の glob。1つでも存在すれば適用

一時的なルールや組織・プロジェクトを絞るルールに使う。グローバルとプロジェクトで同名のルールがあるとき、プロジェクト側が無効ならグローバル側も使われない。

`files`（任意。文字列または配列。プロジェクトルート相対の glob。`exclude_files` で除外）を書いたルールは、毎プロンプトには注入されず、マッチするファイルを Read / Edit / Write した直後（PostToolUse）に、そのファイル名を添えて注入される（ターンごと・ルールごとに 1 回）。特定の言語やファイル種別についてのルールはこれを使い、本文の第 1 段落はその言語での具体的な書き方まで書いてよい。`files` 付きルールの `pre_edit` / `post_edit` では `path` を省略でき、`files` が使われる。

### ファイル命名規則

`.claude/feedback/<topic>.md`, `~/.claude/feedback/<topic>.md` — トピックを英語のスネークケースで命名する（例: `tsconfig_rootdir.md`, `test_mocking.md`）

### enforce（count に応じた強制力）

hook（`src/feedback-guard.ts` / `src/feedback-post-edit.ts` / `src/feedback-stop-check.ts`）が
実際にルールを検知・強制できる場合は、frontmatter に `enforce:` を追記できる。`src/feedback-rules.ts`
がこれを読み、PreToolUse（Bash / Edit・Write・MultiEdit）・PostToolUse（Edit・Write・MultiEdit）・Stop で評価する。

```yaml
enforce:
  - event: pre_bash          # PreToolUse(Bash) でコマンド文字列を検査
    when: '正規表現'          # 必須。command にマッチしたら候補
    unless: '正規表現'        # 任意。これにマッチするなら違反ではない
    check: 'shell cmd'       # 任意。非0終了で違反確定（when と AND）
    message: '違反時に出す指示文'
    severity: deny           # 任意。省略時は count から自動決定

  - event: pre_edit          # PreToolUse(Edit|Write|MultiEdit) で対象と内容を検査
    path: 'glob'             # 必須。file_path にマッチ
    exclude_path: 'glob'     # 任意。文字列または配列。path にマッチしても
                             # これにマッチしたら検査対象外
    when: '正規表現'          # 任意。new_string / content / new_source に対して
    unless: '正規表現'        # 任意
    absent_sibling: 'name'   # 任意。同ディレクトリにこの名前のファイルが無ければ違反
                             # ({stem} はファイル名（拡張子抜き）に置換される)
    absent_glob: 'glob'      # 任意。文字列または配列。プロジェクトルート起点の glob で、
                             # どれか1つでも存在すれば違反にしない（spec/ や tests/ など
                             # 別ツリーのテストを拾う）。{stem} と {dir}（プロジェクト相対
                             # ディレクトリ）を展開する。absent_sibling とは OR

  - event: post_edit         # PostToolUse(Edit|Write|MultiEdit) で、編集後のファイル全体を検査
                             # （pre_edit は差分しか見ないので「console.log を残さない」のような
                             # 編集後の状態の検査はこちらを使う）
    path: 'glob'             # 必須。file_path（プロジェクト相対）にマッチ
    exclude_path: 'glob'     # 任意。文字列または配列。マッチしたら検査対象外
    when: '正規表現'          # 任意。編集後のファイル内容（ディスク上の全文）に対して（m フラグ）
    unless: '正規表現'        # 任意。これにマッチするなら違反ではない
    check: 'shell cmd'       # 任意。$FILE に絶対パス、cwd はそのファイルのルート。非0終了で違反
                             # when と check の少なくとも一方が必要（どちらも無い要素は無視）。
                             # 両方あれば AND（when がマッチし、かつ check が非0）
    message: '...'
    severity: block          # 任意。省略時は count から自動決定

  - event: stop_check        # Stop 時、そのセッションの変更ファイルを検査
    changed: 'glob'          # 必須
    check: 'shell cmd'       # 任意。$FILE に該当ファイルパスが入る。非0で違反
    require_sibling: 'name'  # 任意。同ディレクトリにこのファイルが無ければ違反
    message: '...'
```

glob は `*` が `/` を跨がない、`**` が跨ぐ、`{a,b}` 展開に対応する（`src/glob.ts`
の `globToRegex` と同じ挙動）。

`severity` を省略した場合、`count` から自動決定される（`event` が `stop_check` / `post_edit`
かどうかで count 3・4 の扱いが変わる）。

| count | pre_bash / pre_edit | stop_check / post_edit |
| ----- | ------------------- | ---------------------- |
| >= 5  | `deny`              | `deny`                 |
| 3〜4  | `ask`               | `block`                |
| 1〜2  | `warn`              | `warn`                 |

- `deny` / `block`：ツール呼び出しを止める（PreToolUse は `permissionDecision: deny`、Stop は exit 2、
  PostToolUse（`post_edit`）は `decision: block` でフィードバックを返して修正を促す）
- `ask`：ユーザーに確認を求める（PreToolUse `permissionDecision: ask`。PostToolUse には ask が無いので
  `post_edit` で明示した場合は `block` 扱い）
- `warn`：stderr に警告を出すのみで、処理は継続する

違反は `~/.claude/feedback/.violations.jsonl` に追記され、`/correct` がそのログから count の引き上げを提案する。プラグイン設定 `autoCount: true`（既定は無効）なら、hook がそのルールの `count` も 1 上げる（同じセッションでは同じルールにつき 1 回、5 まで）。hook が検出した違反について、自分で `count` を上げない。
