//go:build !integration

package feltcli

import (
	"os"
	"testing"

	"github.com/cailmdaley/felt/internal/sysenv/sysenvtest"
)

// testScratch is a directory for fixtures built once per test binary and
// shared read-only by the tests that copy them.
var testScratch string

func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("", "felt-cli-test-*")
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
