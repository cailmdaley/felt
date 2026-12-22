package feltsetup

import (
	"fmt"
	"os"
	"testing"

	"github.com/cailmdaley/felt/internal/clistreams"
	"github.com/cailmdaley/felt/internal/sysenv"
	"github.com/cailmdaley/felt/internal/sysenv/sysenvtest"
)

// testScratch is a directory for fixtures built once per test binary and
// shared read-only by the tests that copy them.
var testScratch string

func TestMain(m *testing.M) {
	// A test that needs a real felt executable runs this binary as one (see
	// asFeltExecutable): it serves the command line at the version a release
	// build would carry instead of running tests.
	if version := os.Getenv(asFeltVersionEnv); version != "" {
		if err := testRoot(newApp(sysenv.OS(), version, clistreams.FormatVersion(version, "", "unknown"))).Execute(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		os.Exit(0)
	}
	dir, err := os.MkdirTemp("", "felt-setup-test-*")
	if err != nil {
		panic(err)
	}
	testScratch = dir
	if err := sysenvtest.FenceProcess(dir); err != nil {
		panic(err)
	}
	code := m.Run()
	_ = os.RemoveAll(dir)
	os.Exit(code)
}
