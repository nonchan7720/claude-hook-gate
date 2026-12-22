package hookgate

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
)

// Claude の gate、Codex の gate、exec は、HOME の設定ディレクトリの組み合わせによらず同じ共有ディレクトリを使う。
func TestSharedDirAcrossHosts(t *testing.T) {
	for name, c := range map[string]struct {
		dirs []string
		want string
	}{
		"both":         {[]string{".claude", ".agents"}, ".claude"},
		"only .claude": {[]string{".claude"}, ".claude"},
		"only .agents": {[]string{".agents"}, ".agents"},
		"neither":      {nil, ".claude"},
	} {
		t.Run(name, func(t *testing.T) {
			proj, home := execProj(t, Dict{"max_parallel": 1})
			for _, d := range c.dirs {
				must(os.MkdirAll(filepath.Join(home, d), 0o755))
			}
			claude := MakeIo(IoOpts{ProjectDir: proj, Env: EnvVars{Home: home}})
			codex := MakeIo(IoOpts{ProjectDir: proj, Env: EnvVars{Home: home}, ConfigDirNames: CodexConfigDirs})
			dir := computeSharedDir(codex, proj, home)
			assert.Equal(t, computeSharedDir(claude, proj, home), dir)
			assert.Equal(t, filepath.Join(home, c.want, ".gate-status", "shared"), filepath.Dir(dir))
			// exec が実際に取る枠
			r := runExec(execEnviron(home), proj, "", "--", "sh", "-c", `ls -d "$HOME"/.*/.gate-status/shared/*/slot.*`)
			assert.Equal(t, filepath.Join(dir, "slot.0")+"\n", r.stdout, r.stderr)
		})
	}

	// HOME が無いときはプロジェクトの下。ここも host で分かれない
	t.Run("without HOME", func(t *testing.T) {
		proj, _ := execProj(t, nil)
		for _, d := range []string{".claude", ".agents"} {
			must(os.MkdirAll(filepath.Join(proj, d), 0o755))
		}
		claude := MakeIo(IoOpts{ProjectDir: proj, ClearHome: true})
		codex := MakeIo(IoOpts{ProjectDir: proj, ClearHome: true, ConfigDirNames: CodexConfigDirs})
		assert.Equal(t, computeSharedDir(claude, proj, ""), computeSharedDir(codex, proj, ""))
		assert.Equal(t, filepath.Join(proj, ".claude", ".gate-status", "shared"), computeSharedDir(codex, proj, ""))
	})
}

func TestExecWaitsForCodexGate(t *testing.T) {
	proj, home := execProj(t, nil)
	for _, d := range []string{".claude", ".agents"} {
		must(os.MkdirAll(filepath.Join(home, d), 0o755))
	}
	writeText(filepath.Join(proj, ".agents", "gate.yaml"), JSONStringify(Dict{
		"policy": false, "max_parallel": 1,
		"rules": gList(Dict{"match": "**/*.py", "run": gList(": > started; sleep 1; : > finished")}),
	}))
	writeText(filepath.Join(proj, ".claude", "gate.yaml"), JSONStringify(Dict{"max_parallel": 1}))
	writeText(filepath.Join(proj, ".agents", ".gate-status", "changed_files.sess1.txt"), "x.py\n")
	codex := MakeIo(IoOpts{ProjectDir: proj, Env: EnvVars{Home: home}, ConfigDirNames: CodexConfigDirs})
	done := make(chan struct{})
	go func() {
		defer close(done)
		RunGate(codex, GateOptions{SessionID: "sess1", Phase: "rules"})
	}()
	deadline := time.Now().Add(10 * time.Second)
	for !Exists(filepath.Join(proj, "started")) && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	// exec は別のプロセスなので、このプロセス内の SharedDir のキャッシュを持ち越さない
	sharedDirMu.Lock()
	clear(sharedDirCache)
	sharedDirMu.Unlock()
	r := runExec(execEnviron(home), proj, "", "--name", "push", "--", "sh", "-c", "ls finished")
	<-done
	assert.Equal(t, "finished\n", r.stdout)
	assert.True(t, strings.Contains(r.stderr, "[gate] 待機中: push"), r.stderr)
}

// 共有ディレクトリに書けない環境（Codex のサンドボックスの中など）では、枠が埋まって見えても待たずに走らせる。
func TestUnwritableSharedDirDoesNotWait(t *testing.T) {
	for name, stale := range map[string]bool{"a busy slot": false, "a stale slot": true} {
		t.Run(name, func(t *testing.T) {
			proj, home := execProj(t, nil)
			dir := SharedDirOf(proj, home)
			holder := startSleep(t, "12")
			done := make(chan struct{})
			go func() { _ = holder.Wait(); close(done) }()
			t.Cleanup(func() { _ = holder.Process.Kill(); <-done })
			holdSlot(dir, 0, holder.Process.Pid)
			if stale {
				writeText(filepath.Join(slotPath(dir, 0), "info.json"), `{"started":1,"timeoutMs":1}`)
			}
			io := readOnlyIo{MakeIo(IoOpts{ProjectDir: proj, Env: EnvVars{Home: home}})}
			result := make(chan bool, 1)
			go func() {
				RunWithSlot(io, 1, 1000, func(pidFiles []string) SharedOutcome { result <- len(pidFiles) == 0; return SharedOutcome{} })
			}()
			select {
			case noSlot := <-result:
				assert.True(t, noSlot)
			case <-time.After(5 * time.Second):
				t.Error("waited for a slot")
				<-result
			}
		})
	}
}

// readOnlyIo は共有ディレクトリに書けない Io（root で走るテストでは chmod が効かないので、差し替える）。
type readOnlyIo struct{ Io }

func (r readOnlyIo) Run(argv []string, opts RunOptions) RunResult {
	if len(argv) > 2 && strings.HasPrefix(argv[2], "mkdir ") {
		return RunResult{ExitCode: 1}
	}
	return r.Io.Run(argv, opts)
}

func (readOnlyIo) RemoveTree(string) {}
