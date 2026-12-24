//go:build !integration

package shuttlecli

import (
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"

	"github.com/cailmdaley/felt/internal/daemonclient"
	"github.com/cailmdaley/felt/internal/shuttle"
	"github.com/cailmdaley/felt/internal/sysenv"
	"github.com/cailmdaley/felt/internal/sysenv/sysenvtest"
)

// testFenceDir is the throwaway root TestMain points every machine-level path
// at; TestTestMainFencesLiveMachineState asserts the fence holds.
var testFenceDir string

// testEnv is the TestMain fence as a per-test value: an isolated copy of the
// fenced process environment whose machine-level paths point into a fresh
// t.TempDir() of its own, with captured streams. A test configures it with
// env.Set and runs commands in it, so it can run in parallel with every other.
func testEnv(t testing.TB) *sysenv.Env {
	t.Helper()
	dir := t.TempDir()
	home := filepath.Join(dir, "home")
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatal(err)
	}
	env, _ := sysenvtest.FromProcess(t, fenceOverrides(dir, home))
	return env
}

// fenceOverrides points HOME, the XDG roots and every shuttle config file at
// dir. SHUTTLE_DAEMON_URL is not among them: the process fence's closed
// loopback port carries over.
func fenceOverrides(dir, home string) map[string]string {
	return map[string]string{
		"HOME":                          home,
		"XDG_CACHE_HOME":                filepath.Join(dir, "cache"),
		"XDG_CONFIG_HOME":               filepath.Join(dir, "config"),
		"SHUTTLE_HOST_FILE":             filepath.Join(dir, "host"),
		"SHUTTLE_HOST_CONFIG_FILE":      filepath.Join(dir, "host.json"),
		"SHUTTLE_REMOTES_FILE":          filepath.Join(dir, "remotes.json"),
		"SHUTTLE_STORES_FILE":           filepath.Join(dir, "stores.json"),
		"SHUTTLE_AGENTS_FILE":           filepath.Join(dir, "agents.json"),
		"SHUTTLE_PROJECTS_FILE":         filepath.Join(dir, "projects.json"),
		"SHUTTLE_TRANSCRIPT_CACHE_DIR":  filepath.Join(dir, "transcripts"),
		"SHUTTLE_TRANSCRIPT_INDEX":      filepath.Join(dir, "transcript-index.sqlite"),
		"SHUTTLE_CLAUDE_PROJECTS_DIR":   filepath.Join(dir, "claude-projects"),
		"SHUTTLE_CODEX_SESSIONS_DIR":    filepath.Join(dir, "codex-sessions"),
		"SHUTTLE_PI_SESSIONS_DIR":       filepath.Join(dir, "pi-sessions"),
		"SHUTTLE_ANTIGRAVITY_BRAIN_DIR": filepath.Join(dir, "antigravity-brain"),
	}
}

// fencedEnv lists the variables TestMain clears because the developer's shell
// (often a live shuttle worker) carries them and they select real machine
// state: the daemon listener, identity, ledgers, worker context and harness
// homes. A test that needs one sets it on its testEnv.
var fencedEnv = []string{
	"SHUTTLE_HOST", "SHUTTLE_HOST_FILE", "SHUTTLE_HOST_CONFIG_FILE", "SHUTTLE_LISTEN",
	"SHUTTLE_PORT", "SHUTTLE_DATA_DIR", "SHUTTLE_RELEASE", "SHUTTLE_DAEMON_URL",
	"SHUTTLE_EVENTS", "SHUTTLE_EVENTS_FILE", "SHUTTLE_EVENTS_MAX_BYTES", "SHUTTLE_COMMITS_FILE", "SHUTTLE_VISITS_FILE",
	"SHUTTLE_MESSAGES", "SHUTTLE_SESSIONS_FILE", "SHUTTLE_FIBER_PATH", "SHUTTLE_TMUX_SESSION",
	"SHUTTLE_CONFER_STATE_DIR", "SHUTTLE_LIFECYCLE_OFFLINE",
	"SHUTTLE_AGENTS_FILE", "SHUTTLE_REMOTES_FILE", "SHUTTLE_STORES", "SHUTTLE_STORES_FILE",
	"SHUTTLE_PROJECTS", "SHUTTLE_PROJECTS_FILE", "SHUTTLE_TRANSCRIPT_CACHE_DIR",
	"SHUTTLE_TRANSCRIPT_INDEX", "SHUTTLE_CLAUDE_PROJECTS_DIR", "SHUTTLE_CODEX_SESSIONS_DIR", "SHUTTLE_PI_SESSIONS_DIR",
	"SHUTTLE_ANTIGRAVITY_BRAIN_DIR", "ANTIGRAVITY_CONVERSATION_ID",
	"SHUTTLE_BRIDGE_READY_FD", "SHUTTLE_BRIDGE_PARENT_PID", "SHUTTLE_BRIDGE_SOCKET",
	"SHUTTLE_BRIDGE_ENV_FILE", "SHUTTLE_BRIDGE_ARGS_FILE", "SHUTTLE_BRIDGE_ERROR_FILE",
	"TMUX", "TMUX_PANE", "REX_SESSION", "REX_BLOCK", "REX_SERVER", "SHUTTLE_REX_BIN", "SHUTTLE_REX_SERVER", "SSH_CONNECTION", "SSH_TTY", "CODEX_THREAD_ID", "CODEX_HOME", "CODEX_APP_TOOLS_PIPE_PATH",
	"CLAUDE_CONFIG_DIR", "CLAUDE_CODE_MESSAGING_SOCKET",
	"CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "PI_SESSION_ID", "AI_AGENT", "SHUTTLE_HOOK_HARNESS",
}

// TestMain fences the Shuttle CLI unit-test binary away from the machine it runs
// on. Without it a test inherits the developer's live daemon (127.0.0.1:4000
// or its socket) and fleet file, so a lifecycle verb on a remote-owned test
// fiber is forwarded to a real host; and resolveOwnHost's last tier seeds the
// host file, which would rename the developer's machine.
//
// HOME and XDG paths move to a temp dir, the shuttle config files and the
// host identity file point inside it, and SHUTTLE_DAEMON_URL names a loopback
// port nothing listens on. A test that exercises a daemon starts an httptest
// server and sets SHUTTLE_DAEMON_URL itself.
func TestMain(m *testing.M) {
	os.Exit(runFenced(m))
}

func runFenced(m *testing.M) int {
	// Re-executed event-hook helpers must append to the parent test's stream,
	// not to a fresh fence directory of their own.
	helperEventFile := ""
	if os.Getenv("SHUTTLE_EVENT_HELPER") == "1" {
		helperEventFile = os.Getenv("SHUTTLE_EVENTS_FILE")
	}
	dir, err := os.MkdirTemp("", "shuttle-cli-test-*")
	if err != nil {
		panic(err)
	}
	defer os.RemoveAll(dir)
	testFenceDir = dir

	// Tests that build helper binaries keep the developer's Go caches: pin them
	// before HOME and XDG_CACHE_HOME move, or every such build starts cold.
	pinGoCaches()

	home := filepath.Join(dir, "home")
	if err := os.MkdirAll(home, 0o755); err != nil {
		panic(err)
	}
	for _, key := range fencedEnv {
		if err := os.Unsetenv(key); err != nil {
			panic(err)
		}
	}
	overrides := fenceOverrides(dir, home)
	overrides["SHUTTLE_DAEMON_URL"] = "http://" + closedLoopbackAddr()
	// A test's files need no durability; on macOS every fsync is a full
	// flush. The CLIs and helpers this process runs inherit it.
	overrides["FELT_TEST_FSYNC"] = "0"
	for key, value := range overrides {
		if err := os.Setenv(key, value); err != nil {
			panic(err)
		}
	}
	if helperEventFile != "" {
		if err := os.Setenv("SHUTTLE_EVENTS_FILE", helperEventFile); err != nil {
			panic(err)
		}
	}
	return m.Run()
}

// pinGoCaches exports the Go settings resolved against the real home (the
// build and module caches, the go env file, the toolchain), so a helper
// binary built under the moved HOME reuses them. Without go on PATH nothing
// is pinned and those tests build cold.
//
// A re-executed helper inherits the pinned values and the marker, and skips
// the go invocation: under a test's moved XDG_CONFIG_HOME, go's telemetry
// would write into that test's TempDir, from a detached upload process that
// can outlive the helper and race the TempDir cleanup.
func pinGoCaches() {
	const pinned = "SHUTTLE_TEST_GO_CACHES_PINNED"
	if os.Getenv(pinned) == "1" {
		return
	}
	_ = os.Setenv(pinned, "1")
	keys := []string{"GOCACHE", "GOPATH", "GOMODCACHE", "GOENV", "GOTOOLCHAIN"}
	out, err := exec.Command("go", append([]string{"env", "-json"}, keys...)...).Output()
	if err != nil {
		return
	}
	var env map[string]string
	if json.Unmarshal(out, &env) != nil {
		return
	}
	for _, key := range keys {
		if value := env[key]; value != "" {
			_ = os.Setenv(key, value)
		}
	}
}

// closedLoopbackAddr returns a loopback address that refuses connections for
// as long as the test binary runs. Its socket is bound and never listens, so
// the kernel refuses callers and gives the port to no server that a parallel
// test starts; a port merely closed again is free for the next one.
func closedLoopbackAddr() string {
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_STREAM, 0)
	if err != nil {
		panic(fmt.Sprintf("reserving a closed port: %v", err))
	}
	syscall.CloseOnExec(fd)
	if err := syscall.Bind(fd, &syscall.SockaddrInet4{Addr: [4]byte{127, 0, 0, 1}}); err != nil {
		panic(fmt.Sprintf("reserving a closed port: %v", err))
	}
	bound, err := syscall.Getsockname(fd)
	if err != nil {
		panic(fmt.Sprintf("reserving a closed port: %v", err))
	}
	return net.JoinHostPort("127.0.0.1", strconv.Itoa(bound.(*syscall.SockaddrInet4).Port))
}

// TestTestMainFencesLiveMachineState asserts both fences: the process
// environment TestMain scrubs, and the per-test env testEnv derives from it,
// whose machine-level paths sit inside that test's own temp dir.
func TestTestMainFencesLiveMachineState(t *testing.T) {
	t.Run("process", func(t *testing.T) {
		home, err := os.UserHomeDir()
		if err != nil {
			t.Fatal(err)
		}
		assertFenced(t, sysenv.OS(), testFenceDir)
		if !strings.HasPrefix(home, testFenceDir) {
			t.Fatalf("process home %q is outside the test fence %q", home, testFenceDir)
		}
	})
	t.Run("per-test env", func(t *testing.T) {
		t.Parallel()
		env := testEnv(t)
		home, err := env.UserHomeDir()
		if err != nil {
			t.Fatal(err)
		}
		root := filepath.Dir(home)
		if strings.HasPrefix(root, testFenceDir) || !strings.Contains(root, "TestTestMainFences") {
			t.Fatalf("per-test home %q is not under this test's temp dir", home)
		}
		assertFenced(t, env, root)
	})
}

// assertFenced checks that env reaches no live daemon and that every config
// path it resolves lies inside root.
func assertFenced(t *testing.T, env *sysenv.Env, root string) {
	t.Helper()
	a := newApp(env)
	endpoint, err := a.daemonEndpoint("/api/v1/lifecycle")
	if err != nil {
		t.Fatal(err)
	}
	if strings.HasSuffix(strings.SplitN(strings.TrimPrefix(endpoint, "http://"), "/", 2)[0], ":4000") {
		t.Fatalf("daemon endpoint %q escapes the test fence", endpoint)
	}
	if _, err := a.postDaemon(endpoint, []byte(`{}`), daemonReadTimeout); err == nil || daemonclient.MayHaveReached(err) {
		t.Fatalf("fenced daemon endpoint accepted a connection: %v", err)
	}
	for name, resolve := range map[string]func() (string, error){
		"remotes":       a.shuttleRemotesPath,
		"stores":        a.feltStoresRegistryPath,
		"agents":        func() (string, error) { return shuttle.ConfigPath(a.env, "SHUTTLE_AGENTS_FILE", "agents.json") },
		"projects":      func() (string, error) { return shuttle.ConfigPath(a.env, "SHUTTLE_PROJECTS_FILE", "projects.json") },
		"home":          env.UserHomeDir,
		"host config":   a.hostClassFilePath,
		"host identity": func() (string, error) { return a.hostConfigFilePath(), nil },
		"data dir":      func() (string, error) { return shuttle.DataDir(env) },
	} {
		path, err := resolve()
		if err != nil {
			t.Fatal(err)
		}
		if !strings.HasPrefix(path, root) {
			t.Fatalf("%s path %q is outside the test fence %q", name, path, root)
		}
	}
	remotes, err := a.loadRemotesFile()
	if err != nil || len(remotes.Remotes) != 0 {
		t.Fatalf("remotes file = %v, %v; want none", remotes.Remotes, err)
	}
}
