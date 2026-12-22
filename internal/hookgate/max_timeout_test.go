package hookgate

// gate.yaml の max_timeout（コマンド 1 本の timeout の上限）。長い時間は待たず、上限の値と時計を注入して確かめる。

import (
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// timeoutIo は sh -c で走らせたコマンドの TimeoutMs を控える。
type timeoutIo struct {
	Io
	mu   *sync.Mutex
	seen map[string]int64
}

func (r timeoutIo) Run(argv []string, opts RunOptions) RunResult {
	if argv[0] == "sh" && len(argv) > 2 {
		for _, marker := range []string{"echo m1", "echo m2"} {
			if strings.Contains(argv[2], marker) {
				r.mu.Lock()
				r.seen[marker[5:]] = opts.TimeoutMs
				r.mu.Unlock()
			}
		}
	}
	return r.Io.Run(argv, opts)
}

func recordTimeouts(proj string) timeoutIo {
	return timeoutIo{Io: MakeIo(IoOpts{ProjectDir: proj}), mu: &sync.Mutex{}, seen: map[string]int64{}}
}

func TestMaxTimeout(t *testing.T) {
	t.Run("default, above 600, above 3600 and invalid values", func(t *testing.T) {
		assert.InDelta(t, 600, MaxTimeoutOf(nil), 0)
		for _, c := range []struct {
			in   any
			want float64
		}{
			{1800, 1800}, {float64(30), 30}, {3600, 3600}, {3601, 3600}, {0, 600}, {-1, 600}, {"900", 600},
			{false, 600}, {true, 600}, {math.NaN(), 600}, {math.Inf(1), 600}, {[]any{900}, 600},
		} {
			assert.InDelta(t, c.want, MaxTimeoutOf(Dict{"max_timeout": c.in}), 0, "%v", c.in)
		}
	})

	t.Run("the ceiling applies to each command and timeout: defaults stay", func(t *testing.T) {
		for _, c := range []struct {
			max         any
			long, plain int64
		}{{nil, 600_000, 300_000}, {1800, 1_800_000, 300_000}, {9999, 3_600_000, 300_000}, {100, 100_000, 100_000}} {
			WithTmp(func(proj string) {
				cfg := Dict{"policy": false, "rules": gList(Dict{"match": "*.py", "run": gList(Dict{"cmd": "echo m1", "timeout": 5000}, "echo m2")})}
				if c.max != nil {
					cfg["max_timeout"] = c.max
				}
				WriteGateYaml(proj, cfg)
				require.NoError(t, os.WriteFile(filepath.Join(proj, "x.py"), nil, 0o644))
				WriteChangedFiles(proj, "s1", "x.py")
				io := recordTimeouts(proj)
				RunGate(io, GateOptions{SessionID: "s1", Phase: "rules"})
				assert.Equal(t, map[string]int64{"m1": c.long, "m2": c.plain}, io.seen, "max_timeout %v", c.max)
			})
		}
	})

	t.Run("session_start: the ceiling replaces the fixed 600", func(t *testing.T) {
		it, _ := parseSessionStartItem(Dict{"cmd": "x", "timeout": float64(9999)}, 1800)
		assert.InDelta(t, 1800, it.timeout, 0)
		it, _ = parseSessionStartItem(Dict{"cmd": "x"}, 1800)
		assert.InDelta(t, 10, it.timeout, 0)
		it, _ = parseSessionStartItem(Dict{"cmd": "x"}, 5)
		assert.InDelta(t, 5, it.timeout, 0)
		WithTmp(func(proj string) {
			WriteGateYaml(proj, Dict{"max_timeout": 900, "session_start": gList(Dict{"cmd": "echo m1", "timeout": 5000})})
			io := recordTimeouts(proj)
			SessionStartGate(io, Dict{"session_id": "s1", "source": "startup"})
			assert.Equal(t, int64(900_000), io.seen["m1"])
		})
	})

	t.Run("leftovers are not judged dead while a long run can still be going", func(t *testing.T) {
		WithTmp(func(proj string) {
			at := func(now int64) Io { return MakeIo(IoOpts{ProjectDir: proj, Now: func() int64 { return now }}) }
			require.NoError(t, PublishRunning(at(t0), "s.long", []RunningEntry{{Name: "long", Cmd: "x", Started: t0, TimeoutMs: 3_600_000}}))
			require.NoError(t, PublishRunning(at(t0), "s.wait", []RunningEntry{{Name: "wait", Cmd: "x", Started: t0, Waiting: true}}))
			require.NoError(t, PublishRunning(at(t0), "s.short", []RunningEntry{{Name: "short", Cmd: "x", Started: t0}}))
			listed := func(now int64) []string { return names(ListRunning(at(now), "s")) }
			assert.ElementsMatch(t, []string{"long", "short", "wait"}, listed(t0+660_000))
			assert.ElementsMatch(t, []string{"long", "wait"}, listed(t0+660_001))
			assert.ElementsMatch(t, []string{"long", "wait"}, listed(t0+3_660_000))
			assert.Empty(t, listed(t0+3_660_001))
		})
		WithTmp(func(proj string) {
			queue := filepath.Join(SharedDirOf(proj), HashKey("k")+".queue")
			require.NoError(t, os.MkdirAll(queue, 0o755))
			old := JSONStringify(OMap{{"started", time.Now().UnixMilli() - 3_000_000}, {"key", "k"}, {"files", []string{"b.py"}}})
			require.NoError(t, os.WriteFile(filepath.Join(queue, "w.json"), []byte(old), 0o644))
			var got []string
			RunShared(MakeIo(IoOpts{ProjectDir: proj}), "k", []string{"a.py"}, 10_000, func(_, files []string) SharedOutcome {
				got = files
				return SharedOutcome{Ok: true}
			}, SharedHooks{})
			assert.Equal(t, []string{"a.py", "b.py"}, got)
		})
	})
}
