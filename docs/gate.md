# gate.yaml phases and behavior

[← README](../README.md) · [日本語](ja/gate.md)

When each phase of `gate.yaml` runs and what a failure does. Every key is listed in [`skills/gate/reference.md`](../skills/gate/reference.md) and [`scripts/gate.schema.json`](../scripts/gate.schema.json).

| Key | Runs | On failure |
| --- | --- | --- |
| `rules` | Right after a file is edited; every rule whose `match` hits | The turn goes on. Rerun when Claude stops; a rule that still fails blocks the stop |
| `consistency_checks` | When Claude stops; only the ones a matched rule named in `run_checks` | Claude cannot stop until it is fixed (gives up after 5 in a row) |
| `session_start` | When a session starts | The session is not stopped |
| `stop_review` | When Claude stops, after the checks above passed | Cannot fail (it runs no command and only asks for one review) |

```mermaid
sequenceDiagram
    participant C as Claude
    participant H as feedback-gate
    C->>H: edited a file
    H->>H: runs the rules whose match hits
    H-->>C: the result (a failure does not stop the turn)
    C->>H: tries to stop
    H->>H: reruns the failed rules and runs consistency_checks
    alt something failed
        H-->>C: block: the end of each failed output and its log path
        C->>H: fixes it and tries to stop again
    else everything passed
        H-->>C: block (once): a summary of the result
        C->>C: reports the result and stops
    end
```

Commands get the files concerned in the environment variable `CLAUDE_GATE_FILES` (for example `rubocop $CLAUDE_GATE_FILES`). The default timeout is 300 seconds.

## Timeouts longer than 600 seconds (max_timeout)

`timeout:` is how long one command may run (default 300 seconds, 10 in `session_start`). The top-level `max_timeout` is the ceiling on every `timeout:`, in seconds: default 600, at most 3600. A larger value is cut to 3600; `0`, a negative number or anything that is not a number means the default. To run a command for more than 600 seconds, raise both.

```yaml
max_timeout: 1800        # ceiling for one command (default 600, at most 3600)
rules:
  - match: "**/*.py"
    run:
      - cmd: "pytest"
        timeout: 1500    # this command's own limit (without it, still 300)
      - "ruff check ."   # 300
```

- Like `max_parallel`, it is read from the project root's `gate.yaml`, not from a worktree's own.
- When the hooks run as the binary (`hooks/hooks.json`), the whole hook, including the wait for a slot and all its commands together, is cut off after 3600 seconds.
- Codex's hook `timeout` is still 600 seconds, so a Codex hook is cut off there whatever `max_timeout` says.

## When something fails

- **After an edit (`rules`).** A failure does not block anything: it goes back to Claude as information (`additionalContext`), since a change that is still in progress often fails its checks. The failed files are remembered and the rule is rerun, on the current content, when Claude stops. If it still fails the stop is blocked, so a lint failure cannot be left behind.
- **On stop.** The failed commands are returned as the reason and Claude fixes them. After 5 blocks in a row it gives up.
- **What the feedback carries.** For each failed command: a `[gate] fail: ...` line, the end of its output (the last 20 lines, at most 2,000 characters) and the log path (`.claude/.gate-status/logs/...`) with the full output. Commands that passed get one `[gate] ok: ...` line and no output, to keep the conversation small.

## Subagents

Subagents run the checks phase too, when they stop (SubagentStop). Put `disabled_subagent: true` on a check in `consistency_checks` to skip it there: what the subagent's changes reserved for it is handed to the main session, and the check runs when the main session stops. Use it for heavy whole-project checks (the full test suite, the build) that should run once at the end rather than once per subagent. Without it, subagents run every check as before.

```yaml
consistency_checks:
  - name: test
    run: ["go test ./..."]
    disabled_subagent: true   # run at the stop of the main session only
```

## Success report

When at least one command ran on stop and all of them passed, the stop is blocked once with a summary:

```
[gate] All checks passed: lint ✓ / typecheck ✓ / test ✓. Report this result to the user and finish.
```

Claude then reports and stops. Put `report_success: false` at the top level of `gate.yaml` to turn it off.

## session_start

Runs commands when a session starts and adds their stdout to the context (a code-graph summary, for example). Main session only.

```yaml
session_start:
  - name: depgraph
    cmd: "command -v depgraph >/dev/null || exit 0; depgraph hook session-start --format text"
    timeout: 10                             # seconds; default 10, at most max_timeout (600)
    on: [startup, resume, clear, compact]   # default: all
    background: false                       # true: start it and do not wait
```

- The commands run in parallel. The output of each one that exits 0 is added in declaration order under `[gate] session_start: <name>`. The total is capped at 8 KiB.
- A failure or timeout does not stop the session; the exit status and log path are reported once.
- The output of a `background: true` command goes to the log only, not into the context.
- Commands get `CLAUDE_PROJECT_DIR`, `CLAUDE_SESSION_ID` and `CLAUDE_SESSION_SOURCE`.

## stop_review

Right before stopping, Claude reviews the files it changed. Off by default.

**When to turn it on.** Current models already check their own work, and a second review by the same model mostly adds cost: in the measurements of [Unhobbling agent harnesses](https://claude.dev/blog/unhobbling-agent-harnesses/), such a step raised the cost by about a quarter with no gain in accuracy. Where `rules` and `consistency_checks` already check the changes (lint, tests, build), leave it off: they are the completion check. Turn it on, limited with `match`, for changes no command can check, and compare the cost and the results with it on and off.

```mermaid
sequenceDiagram
    participant C as Claude
    participant H as feedback-gate
    C->>H: tries to stop
    H->>H: runs the gate and stop_check (passed)
    Note over H: files were changed since the last review
    H-->>C: block: [stop-review] the changed files and the steps
    C->>C: invokes the effort skill (the effort switches)
    C->>C: checks the changed files against the request and the project checks
    alt something is wrong
        C->>C: fixes it
    else nothing wrong
        C->>C: reports briefly what was checked
    end
    C->>H: tries to stop again
    H->>H: reruns the gate if files were fixed
    H-->>C: lets it stop (at most max_rounds reviews)
```

A turn that changed no file (one that only answered a question, for example) is not touched.

```yaml
stop_review: true          # enabled with all defaults
# or
stop_review:
  effort: xhigh            # low / medium / high / xhigh / max; false leaves the effort alone
  match: ['src/**', '**/*.go']   # changed files to review (default: all)
  max_rounds: 1            # how often fixes made during a review are reviewed again (at most 5)
  subagents: true          # also when a subagent stops
  prompt: |                # project-specific things to check (at most 2000 characters)
    When you add a migration, check the down migration too.
```

- **The review steps.** Claude is given two steps, with no checklist of its own: the model already checks its own work, so the review checks the changes against the request and the `prompt` below (write the project's criteria there).
  1. Check the changed files against the request and the project-specific checks, and fix what does not meet them.
  2. If nothing needs fixing, say so in one line and stop.
- **Switching the effort.** A hook cannot change the effort itself, so the first step has Claude invoke the bundled skill [`effort-<level>`](commands-and-skills.md#feedback-gateeffort-level). It lasts for the rest of that turn. When Claude does not invoke it, or where a skill's `effort` is not honored (Codex, for example), the effort stays as it was and only the review happens.
- **No loop.** Fixes made during a review are reviewed again at most `max_rounds` times. With the default of 1 there is one review per turn.
- **Untrusted repositories.** `max_rounds` is capped at 5 and `prompt` at 2000 characters. `prompt` is printed under a heading that names `gate.yaml` as its source.

## Sharing runs between agents

When the main agent and subagents want to run the same command at the same time, a heavy command does not run once per agent.

| Situation | What happens |
| --- | --- |
| The same command (same place, same environment) is running and its files include yours | It is not started again; you get its result |
| A command with the same `name` is running but its result cannot be taken | You wait for it to finish, then run (shown as `waiting`) |
| Several agents wait for the same `name` | Their files are combined into one run, and all of them get that result |

- At most `max_parallel` (default 2) gate commands run at once in the whole project, including other worktrees of the same repository.
- Claude Code, Codex and [`exec`](#counting-other-commands-in-max_parallel-feedback-gate-exec) take the same slots, kept in `~/.claude/.gate-status/shared/<project_id>/` (`~/.agents/...` when only `~/.agents` exists).
- When `.claude/gate.yaml` and `.agents/gate.yaml` set different `max_parallel` values, each side uses its own: Claude Code and `exec` read `.claude/` first, Codex `.agents/` first. A side only looks at as many slots as its own number, so the total can reach the larger one.
- In a combined run, a failure in another agent's file is a failure for everyone who took the result.
- Finished results are never reused; only overlapping runs are merged.

```yaml
max_parallel: 2            # false: no limit

rules:
  - match: ['**/*.go']
    run:
      - { cmd: "go test ./...", name: test, files: false }
      - { cmd: "bun test", name: unit, share: false }
```

- `files: false`: for a command that runs the whole project whatever the file list. It is shared even when the file lists differ.
- `share: false`: never shared and never waits; always runs at once.

## Counting other commands in max_parallel (feedback-gate exec)

Lint and tests run by a git `pre-push` hook (lefthook and the like) compete for CPU with the gate's commands. `exec` runs any command inside one of the same `max_parallel` slots.

```bash
feedback-gate exec [--name <name>] [--timeout <sec>] -- <command> [args...]
```

| Option | Meaning |
| --- | --- |
| `--name <name>` | The name shown while waiting (default: the command line) |
| `--timeout <sec>` | How long the slot is leased (default 1800). Counted from when the slot is taken, and not capped by the gate's `max_timeout`. **It does not stop the command**: once it has passed, another run may take the slot while the command keeps running |

With lefthook:

```yaml
pre-push:
  parallel: true
  jobs:
    - name: ts-lint
      run: feedback-gate exec --name ts-lint -- pnpm lint
    - name: go-test
      run: feedback-gate exec --name go-test -- go test ./...
```

- It waits for a free slot, then starts the command. While it waits, it prints one line to stderr: `[gate] waiting: <name>`.
- stdin, stdout and stderr are passed through, and the exit code is the command's (128 + signal number when a signal ended it).
- When a slot cannot be used (no `gate.yaml` or an unreadable one, `max_parallel: false`, a shared directory that cannot be written), the command runs at once. A command that Codex runs inside its sandbox cannot write to `~/.claude`, so an `exec` there is not counted. Codex's hooks run outside the sandbox, so its gate is.
- On Windows the limit is not expected to hold for `exec` (the slot checks are written for Linux and macOS; not tried on Windows).
- `gate.yaml` is looked up in `CLAUDE_PROJECT_DIR`, or else in the current directory. It is not searched for in parent directories, so run `exec` at the root of the worktree (git hooks start there).
- Nested `exec`: the inner one takes no slot (the outer one passes `FEEDBACK_GATE_IN_EXEC=1`).
- Nesting with the gate works the same way. A gate command that holds a slot gets `FEEDBACK_GATE_IN_EXEC=1`, so an `exec` inside it (for example through `lefthook run pre-push`) takes no slot. A gate that runs inside `exec` takes none either.
- On SIGINT, SIGTERM or SIGHUP the signal is forwarded to the command, and the slot is returned after it exits. SIGINT is not forwarded while `exec` is in the foreground of its terminal: Ctrl-C already reaches the command, and a second signal would make some tools quit without cleaning up. An ignored signal (SIGHUP under `nohup`) stays ignored. A slot left behind by SIGKILL is taken over once the command is gone.
- When the lease has passed and another run has taken the slot, `exec` leaves that slot alone when it finishes.
- A command found through a relative `PATH` entry runs, and so does a script without a shebang (with `sh`), as they would from a shell.

### Where the binary is

The plugin does not put `feedback-gate` on `PATH`. It is at `${FEEDBACK_GATE_CACHE_DIR:-${XDG_CACHE_HOME:-~/.cache}/feedback-gate}/<version>/feedback-gate`. So that the same `lefthook.yml` also works without the plugin (other people, CI), add a thin wrapper such as `scripts/gate-exec.sh` to your project: it goes through `exec` when the binary is there, and runs the command directly otherwise.

```sh
#!/bin/sh
# usage: scripts/gate-exec.sh <name> <command> [args...]
name=$1
shift
cache=${FEEDBACK_GATE_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/feedback-gate}
bin=$(ls -d "$cache"/[0-9]*/feedback-gate 2>/dev/null | sort -V | tail -1)
# A version without exec fails this probe (it takes no slot), and so does a missing binary.
if FEEDBACK_GATE_IN_EXEC=1 "$bin" exec -- true >/dev/null 2>&1; then
  exec "$bin" exec --name "$name" -- "$@"
fi
exec "$@"
```

Then write `run: sh scripts/gate-exec.sh go-test go test ./...`.
