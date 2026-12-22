package feltsetup

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/spf13/cobra"

	"github.com/cailmdaley/felt/internal/clistreams"
	"github.com/cailmdaley/felt/internal/sysenv"
	"github.com/cailmdaley/felt/internal/sysenv/sysenvtest"
)

// Shorthands for the environment every test runs in; see sysenvtest.
var (
	testEnv     = sysenvtest.Isolated
	homeOf      = sysenvtest.HomeOf
	fakeCommand = sysenvtest.FakeCommand
	fakeCallLog = sysenvtest.FakeCallLog
	linkScript  = sysenvtest.LinkScript
)

// testApp is one invocation of an unreleased felt bound to env, for a test that
// calls a command's helper directly instead of through a command line.
func testApp(t *testing.T, env *sysenv.Env) *app {
	t.Helper()
	return newApp(env, "dev", "")
}

// testRoot is a felt command line that has only a's commands: this package
// cannot import feltcli, which serves them.
func testRoot(a *app) *cobra.Command {
	root := &cobra.Command{Use: "felt", Version: a.displayVersion, SilenceErrors: true, SilenceUsage: true}
	root.PersistentFlags().BoolP("json", "j", false, "Output in JSON format")
	root.AddCommand(a.commands()...)
	clistreams.Bind(root, a.env.Stdin, a.env.Stdout, a.env.Stderr)
	return root
}

// executeIn runs one `felt …` invocation from dir in a copy of env, so the
// invocation's output is its own and env stays unchanged for the next one.
func executeIn(t *testing.T, env *sysenv.Env, dir string, args ...string) (stdout, stderr string, err error) {
	t.Helper()
	run := env.Clone()
	streams := sysenvtest.Capture(run)
	run.Stdin = env.Stdin
	root := testRoot(testApp(t, run))
	root.SetArgs(args)
	err = root.Execute()
	return streams.Stdout.String(), streams.Stderr.String(), err
}

// asFeltVersionEnv names the version this test binary serves felt at when
// TestMain finds it set.
const asFeltVersionEnv = "FELT_TEST_AS_FELT_VERSION"

// asFeltExecutable is a felt executable for env, built at version: a launcher
// that runs this test binary as felt (see TestMain), in a separate process,
// without a go build.
func asFeltExecutable(t *testing.T, env *sysenv.Env, version string) string {
	t.Helper()
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	env.Set("FELT_TEST_BINARY", binary)
	env.Set(asFeltVersionEnv, version)
	path := filepath.Join(t.TempDir(), "felt")
	linkScript(t, path, "exec \"$FELT_TEST_BINARY\" \"$@\"\n")
	return path
}

func repoRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatal("could not find repo root (no go.mod)")
		}
		dir = parent
	}
}
