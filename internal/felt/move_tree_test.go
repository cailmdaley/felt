package felt

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestMoveAcrossFallsBackOnCrossDeviceRename(t *testing.T) {
	stores := siblingStores(t, "loom", "pando")
	loom, pando := stores["loom"], stores["pando"]
	putFiber(t, loom, "work/cov", "[[work/cov/mock]] [[work/plan]]")
	putFiber(t, loom, "work/cov/mock", "[[cov]]")
	putFiber(t, loom, "work/plan", "[[work/cov]]")

	companion := filepath.Join(loom.Root(), "work/cov/plot.txt")
	if err := os.WriteFile(companion, []byte("figure data\n"), 0o640); err != nil {
		t.Fatal(err)
	}
	linkPath := filepath.Join(loom.Root(), "work/cov/latest.txt")
	if err := os.Symlink("plot.txt", linkPath); err != nil {
		t.Fatal(err)
	}
	roDir := filepath.Join(loom.Root(), "work/cov/frozen")
	if err := os.MkdirAll(roDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(roDir, "data.txt"), []byte("immutable\n"), 0o444); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(roDir, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = os.Chmod(roDir, 0o755)
		_ = os.Chmod(filepath.Join(pando.Root(), "cmbx/renamed-cov/frozen"), 0o755)
	})

	origRename := renamePath
	exdevTriggered := 0
	renamePath = func(oldpath, newpath string) error {
		exdevTriggered++
		return &os.LinkError{Op: "rename", Old: oldpath, New: newpath, Err: syscall.EXDEV}
	}
	t.Cleanup(func() { renamePath = origRename })

	if _, err := loom.MoveAcross("work/cov", pando, "cmbx/renamed-cov"); err != nil {
		t.Fatalf("MoveAcross across devices failed: %v", err)
	}
	if exdevTriggered == 0 {
		t.Fatalf("expected simulated EXDEV rename path to run")
	}

	// Source directory is cleanly removed.
	if _, err := os.Lstat(filepath.Join(loom.Root(), "work/cov")); !os.IsNotExist(err) {
		t.Fatalf("source dir remained after cross-device move: %v", err)
	}

	// Destination holds the moved subtree, renamed basename, companion file, symlink, and rewritten links.
	if got, want := bodyOf(t, pando, "cmbx/renamed-cov"), "[[cmbx/renamed-cov/mock]] [[loom:work/plan]]"; got != want {
		t.Fatalf("moved body = %q, want %q", got, want)
	}
	if got, want := bodyOf(t, pando, "cmbx/renamed-cov/mock"), "[[cmbx/renamed-cov]]"; got != want {
		t.Fatalf("child body = %q, want %q", got, want)
	}
	if got, want := bodyOf(t, loom, "work/plan"), "[[pando:cmbx/renamed-cov]]"; got != want {
		t.Fatalf("referrer body = %q, want %q", got, want)
	}
	data, err := os.ReadFile(filepath.Join(pando.Root(), "cmbx/renamed-cov/plot.txt"))
	if err != nil || string(data) != "figure data\n" {
		t.Fatalf("companion file = %q %v", string(data), err)
	}
	target, err := os.Readlink(filepath.Join(pando.Root(), "cmbx/renamed-cov/latest.txt"))
	if err != nil || target != "plot.txt" {
		t.Fatalf("moved symlink target = %q %v, want plot.txt", target, err)
	}
	roData, err := os.ReadFile(filepath.Join(pando.Root(), "cmbx/renamed-cov/frozen/data.txt"))
	if err != nil || string(roData) != "immutable\n" {
		t.Fatalf("read-only subdir file = %q %v", string(roData), err)
	}
	roInfo, err := os.Stat(filepath.Join(pando.Root(), "cmbx/renamed-cov/frozen"))
	if err != nil || roInfo.Mode().Perm() != 0o555 {
		t.Fatalf("read-only subdir perm = %o %v, want 0555", roInfo.Mode().Perm(), err)
	}
}
