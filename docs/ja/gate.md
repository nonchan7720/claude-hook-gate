# gate.yaml のフェーズと挙動

[← README](../../README_ja.md) · [English](../gate.md)

`gate.yaml` の各フェーズが、いつ動いて、失敗するとどうなるかの説明です。全項目の一覧は [`skills/gate/reference.md`](../../skills/gate/reference.md) と [`scripts/gate.schema.json`](../../scripts/gate.schema.json) にあります。

| キー | 動くとき | 失敗すると |
| --- | --- | --- |
| `rules` | ファイルの編集直後。`match` に一致したルールをすべて実行 | ターンは止めない。停止時に再実行し、まだ失敗なら止まれない |
| `consistency_checks` | 停止時。一致したルールが `run_checks` で名前を挙げたものだけ | 直すまで止まれない（5 回連続で打ち切り） |
| `session_start` | セッション開始時 | セッションは止めない |
| `stop_review` | 停止時、上のチェックが通ったあと | 失敗はない（コマンドを実行せず、見直しを 1 回求めるだけ） |

```mermaid
sequenceDiagram
    participant C as Claude
    participant H as feedback-gate
    C->>H: ファイルを編集した
    H->>H: match に一致した rules を実行
    H-->>C: 結果（失敗してもターンは止めない）
    C->>H: 止まろうとする
    H->>H: 失敗した rules の再実行と consistency_checks
    alt 失敗
        H-->>C: ブロック: 失敗した出力の末尾とログのパス
        C->>H: 直して、また止まろうとする
    else すべて成功
        H-->>C: ブロック（1 回だけ）: 結果の要約
        C->>C: 結果を報告して止まる
    end
```

コマンドには、対象ファイルが環境変数 `CLAUDE_GATE_FILES` で渡ります（例: `rubocop $CLAUDE_GATE_FILES`）。既定のタイムアウトは 300 秒です。

## 600 秒を超えるタイムアウト（max_timeout）

`timeout:` はコマンド 1 本を走らせてよい時間です（既定 300 秒、`session_start` は 10 秒）。トップレベルの `max_timeout`（秒）は、すべての `timeout:` の上限です。既定は 600、最大は 3600 です。3600 を超える値は 3600 に切り詰め、0 以下や数値でない値は既定値になります。600 秒を超えて走らせるには、両方を上げます。

```yaml
max_timeout: 1800        # コマンド 1 本の上限（既定 600、最大 3600）
rules:
  - match: "**/*.py"
    run:
      - cmd: "pytest"
        timeout: 1500    # このコマンドの制限（書かなければ 300 のまま）
      - "ruff check ."   # 300
```

- `max_parallel` と同じく、プロジェクトルートの `gate.yaml` の値を使います（worktree 側の値は使いません）。
- hook をバイナリで走らせる経路（`hooks/hooks.json`）では、枠待ちと全コマンドを合わせた hook 全体が 3600 秒で打ち切られます。
- Codex の hook の `timeout` は 600 秒のままなので、Codex では `max_timeout` に関係なくそこで打ち切られます。

## 失敗したとき

- **編集直後（`rules`）。** 失敗しても何もブロックしません。変更の途中ではチェックが落ちるのが普通のこともあるので、Claude への情報（`additionalContext`）として返すだけです。失敗したファイルは控えられ、停止時にそのルールを最新の内容で再実行します。まだ失敗なら停止をブロックします。lint の失敗を直さずに終えることはできません。
- **停止時。** 失敗したコマンドを理由として返し、Claude に直させます。5 回連続でブロックしたら打ち切ります。
- **フィードバックの中身。** 失敗したコマンドごとに、`[gate] fail: ...` の 1 行、出力の末尾（最後の 20 行、最大 2,000 文字）、全文が入ったログのパス（`.claude/.gate-status/logs/...`）を返します。成功したコマンドは `[gate] ok: ...` の 1 行だけで、出力は載せません。会話を圧迫しないためです。

## サブエージェント

サブエージェントも、止まるとき（SubagentStop）に checks フェーズを実行します。`consistency_checks` のチェックに `disabled_subagent: true` を書くと、そこでは実行しません。サブエージェントの変更がそのチェックに入れた予約はメインのセッションへ引き渡され、メインのセッションが止まるときに実行されます。プロジェクト全体のテストやビルドのような重いチェックを、サブエージェントごとではなく最後に 1 回だけ走らせたいときに使います。書かなければ、これまでどおりサブエージェントでもすべてのチェックを実行します。

```yaml
consistency_checks:
  - name: test
    run: ["go test ./..."]
    disabled_subagent: true   # メインのセッションの停止時だけ実行する
```

## 成功報告

停止時にコマンドが 1 件以上実行され、すべて成功すると、停止を 1 回だけブロックして結果の要約を返します。

```
[gate] 検証がすべて通りました: lint ✓ / typecheck ✓ / test ✓。この結果をユーザーに報告して終了してください。
```

Claude はこれを受けて完了を報告して止まります。止めたいときは `gate.yaml` のトップレベルに `report_success: false` を書きます。

## session_start

セッション開始時にコマンドを走らせ、その標準出力をコンテキストに足します（コードグラフの要約を渡す、など）。メインのセッションだけが対象です。

```yaml
session_start:
  - name: depgraph
    cmd: "command -v depgraph >/dev/null || exit 0; depgraph hook session-start --format text"
    timeout: 10                             # 秒。既定 10、上限 max_timeout（600）
    on: [startup, resume, clear, compact]   # 省略時はすべて
    background: false                       # true なら起動するだけで待たない
```

- コマンドは並列に走り、exit 0 で終わったものの出力が宣言順に `[gate] session_start: <name>` の見出しつきで足されます。合計の上限は 8 KiB です。
- 失敗やタイムアウトでセッションは止まりません。終了コードとログのパスを 1 回だけ知らせます。
- `background: true` の出力はログにだけ残り、コンテキストには入りません。
- コマンドには `CLAUDE_PROJECT_DIR`、`CLAUDE_SESSION_ID`、`CLAUDE_SESSION_SOURCE` が渡ります。

## stop_review

止まる直前に、変更したファイルを Claude 自身に見直させます。既定は無効です。

**有効にする場面。** いまのモデルは自分の作業を自分で確かめるので、同じモデルにもう一度見直させても、増えるのはほぼコストだけです。[Unhobbling agent harnesses](https://claude.dev/blog/unhobbling-agent-harnesses/) の計測では、こうした手順でコストが 4 分の 1 ほど増え、精度は上がりませんでした。`rules` と `consistency_checks` が変更を検査している（lint・テスト・ビルド）なら、それが完了時の検査なので無効のままにします。コマンドで検査できない変更に `match` で絞って有効にし、有効・無効でコストと結果を比べてください。

```mermaid
sequenceDiagram
    participant C as Claude
    participant H as feedback-gate
    C->>H: 止まろうとする
    H->>H: ゲートと stop_check を実行（通った）
    Note over H: 前回の見直し以降に変更したファイルがある
    H-->>C: ブロック: [stop-review] 変更ファイルの一覧と手順
    C->>C: effort スキルを呼ぶ（effort が切り替わる）
    C->>C: 変更ファイルを依頼とプロジェクトの確認事項に照らして確かめる
    alt 問題があった
        C->>C: 直す
    else 問題なし
        C->>C: 確かめた内容を短く報告する
    end
    C->>H: もう一度止まろうとする
    H->>H: 直したファイルがあればゲートを再実行
    H-->>C: 通す（見直しは max_rounds 回まで）
```

ファイルを変更していないターン（質問に答えただけなど）では何もしません。

```yaml
stop_review: true          # すべて既定値で有効
# または
stop_review:
  effort: xhigh            # low / medium / high / xhigh / max。false で effort は変えない
  match: ['src/**', '**/*.go']   # 対象の変更ファイル（省略時はすべて）
  max_rounds: 1            # 見直し中の修正を続けて見直す回数（最大 5）
  subagents: true          # サブエージェントの停止時にも行う
  prompt: |                # プロジェクト固有の確認事項（2000 文字まで）
    マイグレーションを足したら down も確認する。
```

- **見直しの手順。** Claude に返す手順は次の 2 つで、独自のチェックリストは持ちません（モデルは自分の作業をすでに確かめるので、見直しは依頼と下の `prompt` に照らして行います。プロジェクトの基準は `prompt` に書きます）。
  1. 変更ファイルが依頼とプロジェクト固有の確認事項を満たしているかを確かめ、満たしていない点を直す。
  2. 直すものが無ければ、その旨を 1 行で伝えて止まる。
- **effort の切り替え。** hook は effort を直接変えられないので、手順の最初で同梱スキル [`effort-<level>`](commands-and-skills.md#feedback-gateeffort-level) を Claude に呼ばせます。効くのはそのターンの残りだけです。Claude がスキルを呼ばなかったとき、スキルの `effort` を扱わない環境（Codex など）では、effort は変わらず見直しだけが行われます。
- **繰り返さない。** 見直し中の修正を続けて見直すのは `max_rounds` 回までです。既定の 1 では、見直しは 1 ターンに 1 回です。
- **信頼できないリポジトリへの備え。** `max_rounds` は 5、`prompt` は 2000 文字で打ち切ります。`prompt` は `gate.yaml` 由来と分かる見出しをつけて出します。

## エージェント間の実行共有

メインとサブエージェントが同時に同じコマンドを走らせようとしたとき、重いコマンドが人数分走らないようにします。

| 状況 | 動き |
| --- | --- |
| 同じコマンド（同じ場所・同じ環境）が実行中で、その対象ファイルが自分の分を含む | 起動せず、その結果を受け取る |
| 同じ `name` のコマンドが実行中だが、結果は受け取れない | 終わるのを待ってから実行する（表示は `待機中`） |
| 複数のエージェントが同じ `name` を待っている | 対象ファイルをまとめて 1 回だけ実行し、全員がその結果を受け取る |

- 同時に走るゲートのコマンド数は、プロジェクト全体で `max_parallel`（既定 2）までです。同じリポジトリの別の worktree も含みます。
- Claude Code、Codex、[`exec`](#外部のコマンドも同時実行枠に入れるfeedback-gate-exec) は同じ枠を取り合います。枠の場所は `~/.claude/.gate-status/shared/<project_id>/` です（`~/.agents` しか無いときは `~/.agents/...`）。
- `.claude/gate.yaml` と `.agents/gate.yaml` の `max_parallel` が違う場合は、それぞれが自分の設定の数を使います（Claude Code と `exec` は `.claude/` を、Codex は `.agents/` を先に読みます）。自分の数の分の枠しか見ないので、合計は大きい方の数まで増えることがあります。
- まとめて実行した場合、他のエージェントのファイルでの失敗も、受け取った全員の失敗になります。
- 完了済みの結果は使い回しません。まとめるのは重なった実行だけです。

```yaml
max_parallel: 2            # false で無制限

rules:
  - match: ['**/*.go']
    run:
      - { cmd: "go test ./...", name: test, files: false }
      - { cmd: "bun test", name: unit, share: false }
```

- `files: false`: ファイル一覧に関係なく全体を走らせるコマンドに付けます。対象ファイルが違っても共有します。
- `share: false`: 共有も待ち合わせもせず、常にすぐ自分で実行します。

## 外部のコマンドも同時実行枠に入れる（feedback-gate exec）

git の `pre-push` hook（lefthook など）で走る lint やテストは、ゲートのコマンドと CPU を取り合います。`exec` を使うと、任意のコマンドを同じ `max_parallel` の枠に入れて走らせられます。

```bash
feedback-gate exec [--name <name>] [--timeout <秒>] -- <command> [args...]
```

| オプション | 意味 |
| --- | --- |
| `--name <name>` | 待機中の表示に使う名前（省略時はコマンドライン） |
| `--timeout <秒>` | 枠の貸出期限（既定 1800）。枠を取ってから数え、ゲートの `max_timeout` では切り詰めません。**コマンドは止めません**。過ぎると、コマンドが走ったまま他の実行に枠を奪われることがあります |

lefthook での例:

```yaml
pre-push:
  parallel: true
  jobs:
    - name: ts-lint
      run: feedback-gate exec --name ts-lint -- pnpm lint
    - name: go-test
      run: feedback-gate exec --name go-test -- go test ./...
```

- 枠が空くまで待ってからコマンドを起動します。待っている間は、標準エラーに 1 行だけ `[gate] 待機中: <name>` と出します。
- 標準入出力はそのまま通し、終了コードはコマンドのものを返します（シグナルで終了したときは 128 + シグナル番号）。
- 枠を使えないとき（`gate.yaml` が無い・読めない、`max_parallel: false`、共有ディレクトリに書けない）は、待たずにそのまま実行します。Codex がサンドボックスの中で実行するコマンドは `~/.claude` に書けないので、そこでの `exec` は数に入りません。Codex の hook はサンドボックスの外で動くので、Codex のゲートは数に入ります。
- Windows では、`exec` の同時実行数の制限は効かない見込みです（枠の判定は Linux と macOS 向けで、Windows では試していません）。
- `gate.yaml` は `CLAUDE_PROJECT_DIR`、無ければ現在のディレクトリから探します。親ディレクトリはたどらないので、worktree のルートで実行してください（git hook はルートで始まります）。
- `exec` の入れ子では、内側は枠を取りません（外側が `FEEDBACK_GATE_IN_EXEC=1` を渡します）。
- ゲートとの入れ子も同じです。枠を持って走るゲートのコマンドには `FEEDBACK_GATE_IN_EXEC=1` が渡るので、その中の `exec`（`lefthook run pre-push` を経由するなど）は枠を取りません。`exec` の中で走るゲートも枠を取りません。
- SIGINT / SIGTERM / SIGHUP を受けると、コマンドに同じシグナルを転送し、終了を待って枠を返します。ただし `exec` が端末のフォアグラウンドにあるときは SIGINT を転送しません。Ctrl-C はコマンドにも直接届いていて、2 回目のシグナルで後片付けをせずに終了するツールがあるためです。無視されているシグナル（`nohup` の SIGHUP）は、無視されたままにします。SIGKILL で枠が残っても、コマンドが終わっていれば奪い直されます。
- 期限が過ぎて他の実行が枠を取った場合、`exec` は終了時にその枠に触れません。
- シェルから実行するときと同じく、`PATH` の相対の項目で見つかるコマンドも、shebang の無いスクリプト（`sh` で実行）も動きます。

### バイナリの場所

プラグインは `feedback-gate` を `PATH` に置きません。場所は `${FEEDBACK_GATE_CACHE_DIR:-${XDG_CACHE_HOME:-~/.cache}/feedback-gate}/<version>/feedback-gate` です。プラグインの無い環境（他の人、CI）でも同じ `lefthook.yml` が動くように、`scripts/gate-exec.sh` のような薄いラッパーをプロジェクトに置いてください。バイナリがあれば `exec` 経由で、無ければ直接実行します。

```sh
#!/bin/sh
# 使い方: scripts/gate-exec.sh <name> <command> [args...]
name=$1
shift
cache=${FEEDBACK_GATE_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/feedback-gate}
bin=$(ls -d "$cache"/[0-9]*/feedback-gate 2>/dev/null | sort -V | tail -1)
# exec の無い版やバイナリが無い場合は、この確認が失敗する（確認では枠を取らない）。
if FEEDBACK_GATE_IN_EXEC=1 "$bin" exec -- true >/dev/null 2>&1; then
  exec "$bin" exec --name "$name" -- "$@"
fi
exec "$@"
```

lefthook では `run: sh scripts/gate-exec.sh go-test go test ./...` のように書きます。
