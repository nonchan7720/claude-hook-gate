// Command feedback-gate is the single binary behind the Claude Code / Codex command hooks.
//
//	feedback-gate claude <Event>   Claude Code settings hook
//	feedback-gate codex  <Event>   Codex plugin hook
//	feedback-gate codex  install-hooks [...]   copy the Codex hooks into a hooks.json Codex reads (see internal/hookgate/codex_install_hooks.go)
//	feedback-gate <claude|codex> hook-list [--no-open]   write the hook list page and open it in a browser (see internal/hookgate/hook_list.go)
//	feedback-gate exec [--name <name>] [--timeout <sec>] -- <command> [args...]   run a command inside a gate slot (max_parallel; see internal/hookgate/exec_cli.go)
//	feedback-gate version          print the version
package main

import (
	"fmt"
	"os"

	"github.com/nonchan7720/claude-hook-gate/internal/hookgate"
)

// version is the plugin version (release-please rewrites the line marked x-release-please-version together with
// .claude-plugin/plugin.json); GoReleaser overrides it with -ldflags "-X main.version=<tag>" so a release build and the
// manifest always agree.
var version = "0.24.0" // x-release-please-version

func main() {
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	if len(args) >= 1 {
		switch args[0] {
		case "claude":
			if len(args) >= 2 && args[1] == "hook-list" {
				return hookgate.HookListCli(hookgate.ClaudeHost, args[2:], os.Stdout, os.Stderr)
			}
			return hookgate.CliMain(hookgate.ClaudeHost, args[1:], os.Stdin, os.Stdout, os.Stderr)
		case "codex":
			if len(args) >= 2 && args[1] == "hook-list" {
				return hookgate.HookListCli(hookgate.CodexHost, args[2:], os.Stdout, os.Stderr)
			}
			if len(args) >= 2 && args[1] == "install-hooks" {
				cwd, _ := os.Getwd()
				return hookgate.CodexInstallHooks(args[2:], hookgate.EnvironMap(), cwd, os.Stdout, os.Stderr)
			}
			return hookgate.CliMain(hookgate.CodexHost, args[1:], os.Stdin, os.Stdout, os.Stderr)
		case "exec":
			cwd, _ := os.Getwd()
			return hookgate.ExecCli(args[1:], hookgate.EnvironMap(), cwd, os.Stdin, os.Stdout, os.Stderr)
		case "version":
			if len(args) == 1 {
				fmt.Println(version)
				return 0
			}
		}
	}
	fmt.Fprintln(os.Stderr, "usage: feedback-gate <claude|codex> <Event> | feedback-gate <claude|codex> hook-list [--no-open] | feedback-gate codex install-hooks [...] | feedback-gate exec [--name <name>] [--timeout <sec>] -- <command> [args...] | feedback-gate version")
	return 1
}
