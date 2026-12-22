package hookgate

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type execResult struct {
	code           int
	stdout, stderr string
}

func execEnviron(home string, extra ...string) map[string]string {
	env := map[string]string{"HOME": home, "PATH": os.Getenv("PATH"), "LANG": "ja_JP.UTF-8"}
	for i := 0; i+1 < len(extra); i += 2 {
		env[extra[i]] = extra[i+1]
	}
	return env
}

func runExec(environ map[string]string, cwd, stdin string, args ...string) execResult {
	var stdout, stderr strings.Builder
	code := ExecCli(args, environ, cwd, strings.NewReader(stdin), &stdout, &stderr)
	return execResult{code, stdout.String(), stderr.String()}
}

// execProj は gate.yaml を持つプロジェクトと、空の HOME を作る。cfg が nil なら gate.yaml は書かない。
func execProj(t *testing.T, cfg Dict) (string, string) {
	t.Helper()
	proj, home := TmpDir(), TmpDir()
	t.Cleanup(func() { RmTree(proj); RmTree(home) })
	if cfg != nil {
		WriteGateYaml(proj, cfg)
	}
	return proj, home
}

// holdSlot は slot.<i> を pid の持ち物にする。
func holdSlot(dir string, i, pid int) {
	slot := slotPath(dir, i)
	writeText(filepath.Join(slot, "info.json"), JSONStringify(OMap{{"started", time.Now().UnixMilli()}, {"timeoutMs", int64(600_000)}}))
	writeText(filepath.Join(slot, "pid"), strconv.Itoa(pid))
}

func slotsIn(dir string) []string {
	m, err := filepath.Glob(filepath.Join(dir, "slot.*"))
	must(err)
	return m
}

func startSleep(t *testing.T, seconds string) *exec.Cmd {
	t.Helper()
	cmd := exec.CommandContext(context.Background(), "sleep", seconds)
	require.NoError(t, cmd.Start())
	return cmd
}

func TestExecCli(t *testing.T) {
	one := Dict{"max_parallel": 1}

	t.Run("passes stdin, stdout, stderr and the exit code through", func(t *testing.T) {
		proj, home := execProj(t, one)
		r := runExec(execEnviron(home), proj, "in\n", "--", "sh", "-c", "cat; echo out; echo err >&2; exit 3")
		assert.Equal(t, execResult{3, "in\nout\n", "err\n"}, r)
		assert.Empty(t, slotsIn(SharedDirOf(proj, home)))
	})

	t.Run("the command may follow the options without --", func(t *testing.T) {
		proj, home := execProj(t, one)
		r := runExec(execEnviron(home), proj, "", "--name=x", "--timeout=5", "echo", "--timeout", "0")
		assert.Equal(t, execResult{0, "--timeout 0\n", ""}, r)
	})

	t.Run("a signal death is 128+signal", func(t *testing.T) {
		proj, home := execProj(t, one)
		assert.Equal(t, 128+15, runExec(execEnviron(home), proj, "", "--", "sh", "-c", "kill -TERM $$").code)
	})

	t.Run("a command that cannot be started", func(t *testing.T) {
		proj, home := execProj(t, one)
		assert.Equal(t, 127, runExec(execEnviron(home), proj, "", "--", "no-such-command-for-exec").code)
		assert.Equal(t, 126, runExec(execEnviron(home), proj, "", "--", proj).code)
		assert.Empty(t, slotsIn(SharedDirOf(proj, home)))
	})

	t.Run("usage errors", func(t *testing.T) {
		proj, home := execProj(t, one)
		for _, args := range [][]string{
			{},
			{"--"},
			{"--name", "x"},
			{"--name"},
			{"--bogus", "--", "true"},
			{"--timeout", "0", "--", "true"},
			{"--timeout=-1", "--", "true"},
			{"--timeout", "abc", "--", "true"},
			{"--timeout", "NaN", "--", "true"},
			{"--timeout", "--", "true"},
		} {
			r := runExec(execEnviron(home), proj, "", args...)
			assert.Equal(t, 2, r.code, args)
			assert.Contains(t, r.stderr, "usage: feedback-gate exec", args)
		}
	})

	t.Run("waits for a busy slot and says so once", func(t *testing.T) {
		for _, c := range []struct{ lang, line, hold string }{
			{"ja_JP.UTF-8", "[gate] 待機中: lint\n", "6"}, // 1 回の待ち（slotWaitMs）を超えても通知は 1 回だけ
			{"en_US.UTF-8", "[gate] waiting: lint\n", "0.5"},
		} {
			proj, home := execProj(t, one)
			dir := SharedDirOf(proj, home)
			holder := startSleep(t, c.hold)
			holdSlot(dir, 0, holder.Process.Pid)
			released := make(chan time.Time, 1)
			go func() {
				_ = holder.Wait()
				released <- time.Now()
			}()
			r := runExec(execEnviron(home, "LANG", c.lang), proj, "", "--name", "lint", "--", "echo", "ran")
			finished := time.Now()
			assert.Equal(t, execResult{0, "ran\n", c.line}, r)
			assert.True(t, finished.After(<-released))
			assert.Empty(t, slotsIn(dir))
		}
	})

	t.Run("takes over the slot of a dead process", func(t *testing.T) {
		proj, home := execProj(t, one)
		dead := startSleep(t, "0")
		require.NoError(t, dead.Wait())
		dir := SharedDirOf(proj, home)
		holdSlot(dir, 0, dead.Process.Pid)
		started := time.Now()
		r := runExec(execEnviron(home), proj, "", "--", "echo", "ran")
		assert.Equal(t, "ran\n", r.stdout)
		assert.Less(t, time.Since(started), 5*time.Second)
		assert.Empty(t, slotsIn(dir))
	})

	t.Run("holds a slot with the child's pid and the lease length", func(t *testing.T) {
		for _, c := range []struct {
			args []string
			ms   string
		}{
			{nil, `"timeoutMs":1800000`},
			{[]string{"--timeout", "2400"}, `"timeoutMs":2400000`},
		} {
			proj, home := execProj(t, one)
			dir := SharedDirOf(proj, home)
			// PID は起動の直後に書かれるので、少し待ってから読む
			script := `sleep 0.3; cat "$1/info.json"; echo; [ "$(cat "$1/pid")" = "$$" ] && echo same`
			r := runExec(execEnviron(home), proj, "", append(c.args, "--", "sh", "-c", script, "sh", slotPath(dir, 0))...)
			assert.Contains(t, r.stdout, c.ms)
			assert.Contains(t, r.stdout, "same\n")
			assert.Empty(t, slotsIn(dir))
		}
	})

	t.Run("--timeout does not kill the command", func(t *testing.T) {
		proj, home := execProj(t, one)
		r := runExec(execEnviron(home), proj, "", "--timeout", "0.1", "--", "sh", "-c", "sleep 0.5; echo done")
		assert.Equal(t, execResult{0, "done\n", ""}, r)
	})

	t.Run("runs at once without taking a slot", func(t *testing.T) {
		for name, c := range map[string]struct {
			cfg   Dict
			extra []string
		}{
			"no gate.yaml":        {nil, nil},
			"max_parallel: false": {Dict{"max_parallel": false}, nil},
			"nested exec":         {one, []string{envInExec, "1"}},
		} {
			t.Run(name, func(t *testing.T) {
				proj, home := execProj(t, c.cfg)
				dir := SharedDirOf(proj, home)
				holder := startSleep(t, "30")
				t.Cleanup(func() { _ = holder.Process.Kill(); _ = holder.Wait() })
				holdSlot(dir, 0, holder.Process.Pid)
				holdSlot(dir, 1, holder.Process.Pid)
				started := time.Now()
				r := runExec(execEnviron(home, c.extra...), proj, "", "--", "sh", "-c", `echo "$FEEDBACK_GATE_IN_EXEC"`)
				assert.Equal(t, execResult{0, "1\n", ""}, r)
				assert.Less(t, time.Since(started), 5*time.Second)
				assert.Len(t, slotsIn(dir), 2)
			})
		}
	})

	t.Run("runs when gate.yaml cannot be parsed or the shared directory cannot be made", func(t *testing.T) {
		proj, home := execProj(t, nil)
		writeText(filepath.Join(proj, ".claude", "gate.yaml"), "max_parallel: [")
		assert.Equal(t, execResult{0, "ran\n", ""}, runExec(execEnviron(home), proj, "", "echo", "ran"))

		proj, home = execProj(t, one)
		Touch(home, ".claude", ".gate-status") // ディレクトリを作る場所がファイル
		assert.Equal(t, execResult{0, "ran\n", ""}, runExec(execEnviron(home), proj, "", "echo", "ran"))
	})
}

// git hook の中のように GIT_DIR などがあっても、gate と同じ共有ディレクトリを使う。
func TestExecCliSharedDirInGitHook(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git is not installed")
	}
	git := func(cwd string, args ...string) {
		t.Helper()
		cmd := exec.CommandContext(context.Background(), "git", append([]string{"-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t"}, args...)...)
		out, err := cmd.CombinedOutput()
		require.NoError(t, err, string(out))
	}
	base := TmpDir()
	t.Cleanup(func() { RmTree(base) })
	main, wt, other := filepath.Join(base, "repo"), filepath.Join(base, "wt"), filepath.Join(base, "other")
	for _, d := range []string{main, other} {
		require.NoError(t, os.Mkdir(d, 0o755))
		git(d, "init", "-q")
	}
	git(main, "commit", "-q", "--allow-empty", "-m", "init")
	git(main, "worktree", "add", "-q", "-b", "w", wt)
	WriteGateYaml(main, Dict{"max_parallel": 1})
	WriteGateYaml(wt, Dict{"max_parallel": 1})
	want := filepath.Base(SharedDirOf(main))
	wtGitDir := filepath.Join(main, ".git", "worktrees", "wt")
	require.DirExists(t, wtGitDir)

	for name, c := range map[string]struct {
		cwd string
		env map[string]string
	}{
		"worktree with its GIT_DIR":   {wt, map[string]string{"GIT_DIR": wtGitDir, "GIT_INDEX_FILE": filepath.Join(wtGitDir, "index")}},
		"main with a relative one":    {main, map[string]string{"GIT_DIR": ".git"}},
		"variables of something else": {wt, map[string]string{"GIT_DIR": filepath.Join(other, ".git"), "GIT_COMMON_DIR": filepath.Join(other, ".git"), "GIT_WORK_TREE": other}},
	} {
		t.Run(name, func(t *testing.T) {
			home := TmpDir()
			t.Cleanup(func() { RmTree(home) })
			environ := execEnviron(home)
			for k, v := range c.env {
				t.Setenv(k, v) // git はこのプロセスの環境で起動される
				environ[k] = v
			}
			r := runExec(environ, c.cwd, "", "--", "sh", "-c", `echo "$GIT_DIR"; ls -d "$HOME"/.claude/.gate-status/shared/*/slot.*`)
			// コマンドの環境は元のまま
			assert.Equal(t, c.env["GIT_DIR"]+"\n"+filepath.Join(home, ".claude", ".gate-status", "shared", want, "slot.0")+"\n", r.stdout, r.stderr)
		})
	}
}
