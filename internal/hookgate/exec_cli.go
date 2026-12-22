package hookgate

// `feedback-gate exec [--name <name>] [--timeout <秒>] -- <command> [args...]`: gate 以外のコマンド（git の pre-push hook の
// lint / テストなど）も、gate のコマンドと同じ同時実行枠（max_parallel。shared_run.go の slot.<i>/）に入れて走らせる。
// 枠が空くまで待ってから起動し、標準入出力はそのまま通して、コマンドの終了コードを返す。
//
// --timeout は枠の貸出期限で、コマンドは止めない（過ぎると他の実行に枠を奪われうる）。枠の都合でコマンドを失敗させないので、
// 枠を使えないとき（gate.yaml が無い・読めない、共有ディレクトリに書けない）は待たずにそのまま走らせる。

import (
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
)

const (
	execUsage          = "usage: feedback-gate exec [--name <name>] [--timeout <sec>] -- <command> [args...]"
	execDefaultSeconds = 1800
	execMaxSeconds     = 1e9 // ミリ秒にしても期限の計算があふれない上限
	// envInExec が立っていれば、外側の exec が枠を持っているので枠を取らない（入れ子で待ち合うのを防ぐ）。
	envInExec = "FEEDBACK_GATE_IN_EXEC"
)

// gitLocationEnv は、git が操作するリポジトリを差し替える環境変数（git hook の中では設定されていることがある）。
var gitLocationEnv = []string{"GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_NAMESPACE", "GIT_PREFIX"}

// execIo は git を呼ぶときだけ gitLocationEnv を外す Io。SharedDir が gate（これらが無い環境で動く）と同じ場所になるように。
// 走らせるコマンドの環境は変えない。
type execIo struct{ Io }

func (e execIo) Run(argv []string, opts RunOptions) RunResult {
	if len(argv) > 0 && argv[0] == "git" {
		opts.UnsetEnv = gitLocationEnv
	}
	return e.Io.Run(argv, opts)
}

type execArgs struct {
	name      string
	timeoutMs int64
	argv      []string
}

func parseExecArgs(args []string) (execArgs, error) {
	parsed := execArgs{timeoutMs: execDefaultSeconds * 1000}
	i := 0
	for ; i < len(args); i++ {
		if args[i] == "--" {
			i++
			break
		}
		if !strings.HasPrefix(args[i], "-") {
			break
		}
		option, value, hasValue := strings.Cut(args[i], "=")
		if option != "--name" && option != "--timeout" {
			return parsed, fmt.Errorf("unknown option: %s", args[i])
		}
		if !hasValue {
			if i+1 >= len(args) || args[i+1] == "--" {
				return parsed, fmt.Errorf("%s needs a value", option)
			}
			i++
			value = args[i]
		}
		if option == "--name" {
			parsed.name = value
			continue
		}
		seconds, err := strconv.ParseFloat(value, 64)
		if err != nil || !(seconds > 0 && seconds <= execMaxSeconds) {
			return parsed, fmt.Errorf("--timeout needs a positive number of seconds: %q", value)
		}
		parsed.timeoutMs = int64(math.Ceil(seconds * 1000))
	}
	parsed.argv = args[i:]
	if len(parsed.argv) == 0 {
		return parsed, errors.New("no command")
	}
	if parsed.name == "" {
		parsed.name = strings.Join(parsed.argv, " ")
	}
	// 待機の表示は 1 行にする（sh -c のスクリプトは改行を含みうる）。
	parsed.name = strings.NewReplacer("\r", " ", "\n", " ").Replace(parsed.name)
	return parsed, nil
}

// execMaxParallel は gate.yaml の max_parallel。gate.yaml が無い・読めないときは 0（枠を使わない）。
func execMaxParallel(io Io) int {
	path, ok := FindGateYaml(io)
	if !ok {
		return 0
	}
	text, ok := io.ReadFile(path)
	if !ok {
		return 0
	}
	v, err := ParseYaml(text)
	if err != nil {
		return 0
	}
	d, _ := AsDict(v) // 空のファイルは gate と同じく既定値
	return MaxParallelOf(d)
}

// ExecCli は exec サブコマンド。戻り値は終了コード（コマンドのもの。引数の誤りは 2、起動できなければ 126 / 127）。
func ExecCli(args []string, environ map[string]string, cwd string, stdin io.Reader, stdout, stderr io.Writer) int {
	// 無視されているシグナル（nohup の SIGHUP など）は受け取らない（子でも無視されたままになる）。io.Run を呼ぶ前に控える。
	wanted := notifiableSignals([]os.Signal{os.Interrupt, syscall.SIGTERM, syscall.SIGHUP})
	parsed, err := parseExecArgs(args)
	if err != nil {
		fmt.Fprintf(stderr, "feedback-gate exec: %v\n%s\n", err, execUsage)
		return 2
	}
	hookIo := execIo{MakeOsIo(OsIoInit{Environ: environ, PayloadCwd: cwd})}
	maxParallel := 0
	if environ[envInExec] == "" {
		maxParallel = execMaxParallel(hookIo)
	}

	// 通知は枠を取った後（execute の中）で始める。待っている間は既定の動き（終了する）のままにするため。
	// Stop は枠を返した後に呼ぶ（返す前に次のシグナルで終了しないように）。
	signals := make(chan os.Signal, 8)
	defer signal.Stop(signals)

	code := 0
	onWait := func() {
		fmt.Fprintln(stderr, Tr(hookIo.Lang())("exec.waiting", map[string]any{"name": parsed.name}))
	}
	runWithLease(hookIo, maxParallel, parsed.timeoutMs, onWait, func(lease slotLease) SharedOutcome {
		if len(wanted) > 0 { // 空で Notify すると全シグナルになる
			signal.Notify(signals, wanted...)
		}
		newCmd := func(name string, args ...string) *exec.Cmd {
			cmd := exec.CommandContext(context.Background(), name, args...)
			cmd.Dir = cwd
			cmd.Env = execChildEnv(environ)
			// 新しいプロセスグループは作らない（端末の Ctrl-C が子にも届くように）。
			cmd.Stdin, cmd.Stdout, cmd.Stderr = stdin, stdout, stderr
			return cmd
		}
		code = runForwarding(newCmd, parsed.argv, hookIo, lease, signals, stderr)
		return SharedOutcome{Ok: code == 0}
	})
	return code
}

func execChildEnv(environ map[string]string) []string {
	env := make([]string, 0, len(environ)+1)
	for k, v := range environ {
		if k != envInExec {
			env = append(env, k+"="+v)
		}
	}
	return append(env, envInExec+"=1")
}

// startCommand は argv を起動する。シェルと同じく、PATH の相対の項目で見つかったコマンドも、shebang の無い
// スクリプト（sh で実行する）も起動する。
func startCommand(newCmd func(name string, args ...string) *exec.Cmd, argv []string) (*exec.Cmd, error) {
	cmd := newCmd(argv[0], argv[1:]...)
	if errors.Is(cmd.Err, exec.ErrDot) {
		cmd.Err = nil
	}
	err := cmd.Start()
	if errors.Is(err, syscall.ENOEXEC) {
		script := cmd.Path
		if strings.HasPrefix(script, "-") {
			script = "./" + script // sh のオプションと読まれないように
		}
		cmd = newCmd("sh", append([]string{script}, argv[1:]...)...)
		err = cmd.Start()
	}
	return cmd, err
}

// runForwarding は argv を起動して PID を枠に書き、終了まで signals を子へ転送する。戻り値は終了コード。
func runForwarding(newCmd func(name string, args ...string) *exec.Cmd, argv []string, hookIo Io, lease slotLease, signals <-chan os.Signal, stderr io.Writer) int {
	cmd, err := startCommand(newCmd, argv)
	if err != nil {
		fmt.Fprintf(stderr, "feedback-gate exec: %v\n", err)
		if errors.Is(err, exec.ErrNotFound) {
			return 127
		}
		return 126
	}
	// 起動が遅れて枠を奪われていたら、相手の pid を上書きしない。
	if lease.owns(hookIo) {
		for _, f := range lease.pidFiles() {
			_ = hookIo.WriteFile(f, strconv.Itoa(cmd.Process.Pid))
		}
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	for {
		select {
		case sig := <-signals:
			// 端末の Ctrl-C は子にも直接届いているので、重ねて送らない（2 回目で強制終了するコマンドがある）。
			if sig == os.Interrupt && inForeground() {
				continue
			}
			_ = cmd.Process.Signal(sig)
		case err := <-done:
			return exitCodeOf(cmd, err, stderr)
		}
	}
}

// exitCodeOf は終了したコマンドの終了コード。シグナルで終了したら 128+シグナル番号（シェルと同じ）。
func exitCodeOf(cmd *exec.Cmd, waitErr error, stderr io.Writer) int {
	state := cmd.ProcessState
	if state == nil {
		fmt.Fprintf(stderr, "feedback-gate exec: %v\n", waitErr)
		return 1
	}
	if ws, ok := state.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
		return 128 + int(ws.Signal())
	}
	return state.ExitCode()
}
