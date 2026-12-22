package sysenvtest

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/cailmdaley/felt/internal/sysenv"
)

// Isolated is an environment for one test: the fenced process environment (see
// FenceProcess) with HOME and the XDG cache and config homes pointed at fresh
// directories of its own, and captured streams. A test configures it with Set,
// Chdir and FakeCommand, never by touching the process.
func Isolated(t testing.TB) (*sysenv.Env, *Streams) {
	t.Helper()
	dir := t.TempDir()
	home := filepath.Join(dir, "home")
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatal(err)
	}
	return FromProcess(t, homes(dir))
}

func homes(dir string) map[string]string {
	return map[string]string{
		"HOME":            filepath.Join(dir, "home"),
		"XDG_CACHE_HOME":  filepath.Join(dir, "cache"),
		"XDG_CONFIG_HOME": filepath.Join(dir, "config"),
	}
}

// FenceProcess is the felt packages' TestMain fence: it points this process's
// homes into dir, clears the variables a developer's agent session carries,
// and turns off fsync.
func FenceProcess(dir string) error {
	if err := os.MkdirAll(filepath.Join(dir, "home"), 0o755); err != nil {
		return err
	}
	for _, key := range []string{
		"CLAUDE_CONFIG_DIR", "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_SESSION_ID",
		"CODEX_HOME", "CODEX_THREAD_ID", "PI_SESSION_ID", "AI_AGENT",
	} {
		if err := os.Unsetenv(key); err != nil {
			return err
		}
	}
	values := homes(dir)
	values["FELT_TEST_FSYNC"] = "0"
	for key, value := range values {
		if err := os.Setenv(key, value); err != nil {
			return err
		}
	}
	return nil
}

// HomeOf is env's HOME.
func HomeOf(t testing.TB, env *sysenv.Env) string {
	t.Helper()
	home, err := env.UserHomeDir()
	if err != nil {
		t.Fatal(err)
	}
	return home
}

// FakeCallLog fakes name first on env's PATH with a script that appends each
// invocation's arguments, one line per call, to a log and then runs body
// (exiting 0 unless body exits first). It returns a reader of the log.
func FakeCallLog(t testing.TB, env *sysenv.Env, name, body string) func() string {
	t.Helper()
	log := filepath.Join(t.TempDir(), name+"-calls.log")
	env.Set("FAKE_CALL_LOG_"+name, log)
	FakeCommand(t, env, name, "echo \"$@\" >> \"$FAKE_CALL_LOG_"+name+"\"\n"+body+"exit 0\n")
	return func() string {
		b, _ := os.ReadFile(log)
		return string(b)
	}
}
