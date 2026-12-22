package hookgate

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
)

// stealSlot は、期限が過ぎて別の実行が slot を奪った状態を作るシェルのスクリプト（$1 は slot のディレクトリ）。
const stealSlot = `rm -rf "$1"; mkdir "$1"; echo '{"started":1,"timeoutMs":1}' > "$1/info.json"; echo 999999 > "$1/pid"`

func TestSlotOwnership(t *testing.T) {
	t.Run("exec does not remove a slot that another run took over", func(t *testing.T) {
		proj, home := execProj(t, Dict{"max_parallel": 1})
		slot := slotPath(SharedDirOf(proj, home), 0)
		r := runExec(execEnviron(home), proj, "", "--", "sh", "-c", "sleep 0.3; "+stealSlot, "sh", slot)
		assert.Equal(t, 0, r.code, r.stderr)
		assert.FileExists(t, filepath.Join(slot, "pid"))
	})

	for name, share := range map[string]bool{"a shared run": true, "an unshared run": false} {
		t.Run(name+" does not remove it either", func(t *testing.T) {
			proj, home := execProj(t, nil)
			io := MakeIo(IoOpts{ProjectDir: proj, Env: EnvVars{Home: home}})
			slot := slotPath(SharedDirOf(proj, home), 0)
			execute := func([]string) SharedOutcome {
				io.Run([]string{"sh", "-c", stealSlot, "sh", slot}, RunOptions{})
				return SharedOutcome{Ok: true}
			}
			if share {
				RunShared(io, "k", nil, 10_000, func(p []string, _ []string) SharedOutcome { return execute(p) }, SharedHooks{MaxParallel: 1})
			} else {
				RunWithSlot(io, 1, 10_000, execute)
			}
			assert.True(t, Exists(filepath.Join(slot, "pid")))
		})
	}
}

func TestSlotTakenOverAfterExpiry(t *testing.T) {
	proj, home := execProj(t, nil)
	dir := SharedDirOf(proj, home)
	io := MakeIo(IoOpts{ProjectDir: proj, Env: EnvVars{Home: home}})
	later := MakeIo(IoOpts{ProjectDir: proj, Env: EnvVars{Home: home}, Now: func() int64 { return time.Now().UnixMilli() + 60_000 }})
	old, ok := takeSlot(io, dir, 1, 1000)
	assert.True(t, ok)
	taken, ok := takeSlot(later, dir, 1, 1000)
	assert.True(t, ok)
	assert.Equal(t, old.path, taken.path)
	assert.NotEqual(t, old.token, taken.token)
	writeText(filepath.Join(taken.path, "pid"), "999999")

	// 奪われた側は、起動が遅れても相手の pid を上書きせず、返すときにも消さない
	newCmd := func(name string, args ...string) *exec.Cmd {
		return exec.CommandContext(context.Background(), name, args...)
	}
	assert.Equal(t, 0, runForwarding(newCmd, []string{"true"}, io, old, nil, os.Stderr))
	assert.Equal(t, "999999", Read(filepath.Join(taken.path, "pid")))
	releaseSlot(io, old)
	assert.DirExists(t, taken.path)
	releaseSlot(later, taken)
	assert.NoDirExists(t, taken.path)
}

func TestExecCliStart(t *testing.T) {
	t.Run("a command found through a relative PATH entry", func(t *testing.T) {
		proj, home := execProj(t, Dict{"max_parallel": 1})
		writeText(filepath.Join(proj, "bin", "rel-cmd"), "#!/bin/sh\necho rel\n")
		must(os.Chmod(filepath.Join(proj, "bin", "rel-cmd"), 0o755))
		t.Chdir(proj)
		t.Setenv("PATH", "bin"+string(os.PathListSeparator)+os.Getenv("PATH"))
		r := runExec(execEnviron(home), proj, "", "rel-cmd")
		assert.Equal(t, execResult{0, "rel\n", ""}, r)
	})

	t.Run("a script without a shebang runs with sh", func(t *testing.T) {
		proj, home := execProj(t, Dict{"max_parallel": 1})
		writeText(filepath.Join(proj, "plain"), `cat; echo "$1|$2|$FEEDBACK_GATE_IN_EXEC|$(pwd)"; exit 5`+"\n")
		must(os.Chmod(filepath.Join(proj, "plain"), 0o755))
		t.Chdir(proj)
		r := runExec(execEnviron(home), proj, "in\n", "--", "./plain", "a b", "-c")
		assert.Equal(t, execResult{5, "in\na b|-c|1|" + proj + "\n", ""}, r)
		assert.Empty(t, slotsIn(SharedDirOf(proj, home)))
	})
}

// gate は、枠を持って走らせるコマンドにだけ FEEDBACK_GATE_IN_EXEC=1 を渡す。
func TestGateMarksSlotHolders(t *testing.T) {
	const record = `echo "${FEEDBACK_GATE_IN_EXEC:-unset}" > seen`
	for name, c := range map[string]struct {
		maxParallel any
		share       bool
		want        string
	}{
		"a shared run with a slot":     {1, true, "1\n"},
		"an unshared run with a slot":  {1, false, "1\n"},
		"a shared run without a limit": {false, true, "unset\n"},
		"an unshared run, no limit":    {false, false, "unset\n"},
	} {
		t.Run(name, func(t *testing.T) {
			proj := tmpProj(t)
			WriteGateYaml(proj, Dict{
				"policy": false, "max_parallel": c.maxParallel,
				"rules": gList(Dict{"match": "**/*.py", "run": gList(Dict{"cmd": record, "share": c.share})}),
			})
			WriteChangedFiles(proj, "sess1", "x.py")
			assert.Equal(t, 0, rules(proj).ExitCode)
			assert.Equal(t, c.want, Read(filepath.Join(proj, "seen")))
		})
		t.Run("session_start: "+name, func(t *testing.T) {
			proj := tmpProj(t)
			WriteGateYaml(proj, Dict{"max_parallel": c.maxParallel, "session_start": gList(Dict{"name": "a", "cmd": record})})
			SessionStartGate(MakeIo(IoOpts{ProjectDir: proj}), Dict{"source": "startup"})
			assert.Equal(t, c.want, Read(filepath.Join(proj, "seen")))
		})
	}
}

// exec の中で走る gate は、外側が枠を持っているので枠を取らない。
func TestGateInsideExecTakesNoSlot(t *testing.T) {
	setup := func(t *testing.T, cfg Dict) (string, Io) {
		t.Helper()
		proj, home := execProj(t, cfg)
		// 死んだら回収する（ゾンビは kill -0 で生きて見える）。枠を待つ不具合があっても、sleep の終了で抜ける
		holder := startSleep(t, "12")
		done := make(chan struct{})
		go func() { _ = holder.Wait(); close(done) }()
		t.Cleanup(func() { _ = holder.Process.Kill(); <-done })
		holdSlot(SharedDirOf(proj, home), 0, holder.Process.Pid)
		return proj, MakeIo(IoOpts{ProjectDir: proj, Env: EnvVars{Home: home, FeedbackGateInExec: "1"}})
	}
	for name, share := range map[string]bool{"a shared run": true, "an unshared run": false} {
		t.Run(name, func(t *testing.T) {
			proj, io := setup(t, Dict{
				"policy": false, "max_parallel": 1,
				"rules": gList(Dict{"match": "**/*.py", "run": gList(Dict{"cmd": "echo ran > seen", "share": share, "timeout": 5})}),
			})
			WriteChangedFiles(proj, "sess1", "x.py")
			started := time.Now()
			RunGate(io, GateOptions{SessionID: "sess1", Phase: "rules"})
			assert.Less(t, time.Since(started), 5*time.Second)
			assert.True(t, Exists(filepath.Join(proj, "seen")))
		})
	}
	t.Run("session_start", func(t *testing.T) {
		proj, io := setup(t, Dict{"max_parallel": 1, "session_start": gList(Dict{"name": "a", "cmd": "echo ran > seen", "timeout": 5})})
		started := time.Now()
		SessionStartGate(io, Dict{"source": "startup"})
		assert.Less(t, time.Since(started), 5*time.Second)
		assert.True(t, Exists(filepath.Join(proj, "seen")))
	})
}
