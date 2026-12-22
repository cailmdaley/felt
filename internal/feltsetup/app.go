// Package feltsetup installs, updates and removes felt's integrations (the
// hooks, skills and plugins that Claude Code, Codex, Antigravity and Pi load)
// and updates the felt binary itself. It reads no fibers.
package feltsetup

import (
	"time"

	"github.com/spf13/cobra"

	"github.com/cailmdaley/felt/internal/sysenv"
)

// app is one felt invocation of an installation command. Commands read env
// vars, the home and working directories, executables and the standard streams
// through env, never through package os.
type app struct {
	env            *sysenv.Env
	version        string // the release version this binary reports and pins plugins to
	displayVersion string // what --version prints
	// probeTimeout bounds how long felt update waits for a sibling shuttle or
	// brew to report its version or prefix.
	probeTimeout time.Duration
	// trustTimeout bounds each private Codex App Server session the hook-trust
	// step opens; zero means defaultCodexTrustTimeout.
	trustTimeout time.Duration
	// harnessListTimeout bounds a harness CLI's package or plugin listing;
	// zero means defaultHarnessListTimeout.
	harnessListTimeout time.Duration
}

func newApp(env *sysenv.Env, version, displayVersion string) *app {
	return &app{env: env, version: version, displayVersion: displayVersion, probeTimeout: 3 * time.Second}
}

// Commands returns the setup, update and uninstall commands bound to env, for
// a binary of the given versions.
func Commands(env *sysenv.Env, version, displayVersion string) []*cobra.Command {
	return newApp(env, version, displayVersion).commands()
}

func (a *app) commands() []*cobra.Command {
	return []*cobra.Command{a.setupCmd(), a.updateCmd(), a.uninstallCmd()}
}
