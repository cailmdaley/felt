package feltcli

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/cailmdaley/felt/internal/felt"
)

// namedStores creates a Git-held store per name; each names them all.
func namedStores(t *testing.T, names ...string) map[string]string {
	t.Helper()
	dirs := map[string]string{}
	git := func(dir string, args ...string) {
		if out, err := exec.Command("git", append([]string{"-C", dir}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	for _, name := range names {
		dirs[name], _ = newStore(t)
		git(dirs[name], "init", "-q")
	}
	for _, dir := range dirs {
		for _, name := range names {
			git(dir, "config", felt.StoreConfigPrefix+name, dirs[name])
		}
	}
	return dirs
}

// TestNamedStoresFromEveryVerb walks one fiber through the verbs that reach
// another store: created there, found, cited, renamed, moved home, with the
// links between the stores sound after each step.
func TestNamedStoresFromEveryVerb(t *testing.T) {
	t.Parallel()
	dirs := namedStores(t, "loom", "pando")
	loom, pando := dirs["loom"], dirs["pando"]
	run := func(dir string, args ...string) string {
		t.Helper()
		out, err := runCommand(t, dir, args...)
		if err != nil {
			t.Fatalf("felt %v: %v\n%s", args, err, out)
		}
		return out
	}
	contains := func(out string, wants ...string) {
		t.Helper()
		for _, want := range wants {
			if !strings.Contains(out, want) {
				t.Fatalf("missing %q in:\n%s", want, out)
			}
		}
	}
	sound := func() {
		t.Helper()
		for _, dir := range dirs {
			contains(run(dir, "check"), "Check OK")
		}
	}

	contains(run(pando, "add", "cmbx", "Cmbx"), "cmbx")
	contains(run(loom, "add", "pando:cmbx/cov", "Jackknife covariance"), "pando:cmbx/cov")
	run(loom, "add", "work", "Work", "-b", "[[pando:cmbx/cov]]")
	run(pando, "add", "roles/analyst", "Analyst")
	sound()

	contains(run(loom, "find", "jackknife"), "pando:cmbx/cov")
	contains(run(loom, "find", "jackknife", "--json"), `"id": "cmbx/cov"`, `"store_name": "pando"`)
	contains(run(pando, "show", "cmbx/cov", "--citations"), "loom:work")
	contains(run(loom, "roles", "--json"), `"pando:roles/analyst"`)
	contains(run(loom, "stores"), "loom\t"+loom, "pando\t"+pando)
	if out, err := runCommand(t, loom, "show", "pando/cmbx/cov"); err == nil || !strings.Contains(err.Error(), "did you mean pando:cmbx/cov?") {
		t.Fatalf("a path through a store's name: %v\n%s", err, out)
	}

	contains(run(pando, "rename", "cmbx/cov", "covariance"), "Rewrote references in loom:work")
	contains(run(loom, "show", "work", "--body"), "[[pando:cmbx/covariance]]")
	sound()
	contains(run(pando, "nest", "cmbx/covariance", "loom:work"), "Rewrote references in loom:work")
	contains(run(loom, "show", "work", "--body"), "[[work/covariance]]")
	contains(run(loom, "nest", "work/covariance", "pando:"), filepath.Join(pando, felt.DirName))
	contains(run(loom, "show", "work", "--body"), "[[pando:covariance]]")
	sound()
}

// A store that mounts another may link to a fiber there by the mount's path or
// by store:path, and its own --citations finds both.
func TestCitationsOfAMountedStore(t *testing.T) {
	t.Parallel()
	dirs := namedStores(t, "loom", "pando")
	loom, pando := dirs["loom"], dirs["pando"]
	if err := os.Symlink(filepath.Join(pando, felt.DirName), filepath.Join(loom, felt.DirName, "pando")); err != nil {
		t.Fatal(err)
	}
	for _, add := range [][]string{
		{pando, "cov", "Covariance"},
		{loom, "by-mount", "By mount", "-b", "[[pando/cov]]"},
		{loom, "by-name", "By name", "-b", "[[pando:cov]]"},
	} {
		if out, err := runCommand(t, add[0], append([]string{"add"}, add[1:]...)...); err != nil {
			t.Fatalf("felt add %v: %v\n%s", add, err, out)
		}
	}
	out, err := runCommand(t, loom, "show", "pando/cov", "--citations")
	if want := "by-mount  By mount\nby-name  By name\n"; err != nil || out != want {
		t.Fatalf("citations = %v\n%s\nwant\n%s", err, out, want)
	}
}

// Names live in git config, so a directory that holds no store lists them too.
func TestStoresListsNamesOutsideAStore(t *testing.T) {
	t.Parallel()
	dirs := namedStores(t, "loom", "pando")
	repo := t.TempDir()
	for _, args := range [][]string{{"init", "-q"}, {"config", felt.StoreConfigPrefix + "pando", dirs["pando"]}} {
		if out, err := exec.Command("git", append([]string{"-C", repo}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	out, err := runCommand(t, repo, "stores")
	if err != nil || !strings.Contains(out, "pando\t"+dirs["pando"]) {
		t.Fatalf("felt stores outside a store: %v\n%s", err, out)
	}
}

// A document one store lists under two ids is matched by either.
func TestFindMatchesEveryIDOfADocument(t *testing.T) {
	t.Parallel()
	dir, _ := newStore(t)
	if out, err := runCommand(t, dir, "add", "archive", "Archive"); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	if out, err := runCommand(t, dir, "add", "archive/cov", "Covariance"); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	if err := os.Symlink("archive", filepath.Join(dir, ".felt", "shear")); err != nil {
		t.Fatal(err)
	}
	if out, err := runCommand(t, dir, "find", "shear"); err != nil || !strings.Contains(out, "shear/cov") {
		t.Errorf("find by the linked id: %v\n%s", err, out)
	}
}

func TestSyncPeersPassesOverAStoreOutsideGit(t *testing.T) {
	t.Parallel()
	dirs := namedStores(t, "loom", "plain")
	if err := os.RemoveAll(filepath.Join(dirs["plain"], ".git")); err != nil {
		t.Fatal(err)
	}
	if out, _ := runCommand(t, dirs["loom"], "sync", "--peers"); strings.Contains(out, "not a git repository") || strings.Contains(out, "plain") {
		t.Errorf("sync --peers:\n%s", out)
	}
}
