// Package procs caps the CLIs' Go scheduler, imported for its side effect.
//
// felt and shuttle are short-lived CLIs that need a few threads. On a
// many-core login node, Go's default GOMAXPROCS (one per core) lets the
// runtime start enough OS threads to hit a per-user process cap (a cgroup
// pids.max shared with every other process the user runs) and crash with
// "failed to create new OS thread". An explicit GOMAXPROCS still wins.
package procs

import (
	"os"
	"runtime"
)

// Max is the scheduler width the CLIs run with when GOMAXPROCS is unset.
const Max = 4

func init() {
	if os.Getenv("GOMAXPROCS") == "" && runtime.GOMAXPROCS(0) > Max {
		runtime.GOMAXPROCS(Max)
	}
}
