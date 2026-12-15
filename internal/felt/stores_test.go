package felt

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// siblingStores creates one Git-held store per name and registers every name
// in each of them.
func siblingStores(t *testing.T, names ...string) map[string]*Storage {
	t.Helper()
	stores := map[string]*Storage{}
	for _, name := range names {
		dir := filepath.Join(t.TempDir(), name)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if out, err := exec.Command("git", "-C", dir, "init", "-q").CombinedOutput(); err != nil {
			t.Fatalf("git init: %v\n%s", err, out)
		}
		stores[name] = NewStorage(dir)
		if err := stores[name].Init(); err != nil {
			t.Fatal(err)
		}
	}
	for _, st := range stores {
		for _, name := range names {
			registerStore(t, st, name, filepath.Dir(stores[name].Root()))
		}
	}
	return stores
}

func registerStore(t *testing.T, in *Storage, name, dir string) {
	t.Helper()
	if out, err := exec.Command("git", "-C", in.Root(), "config", StoreConfigPrefix+name, dir).CombinedOutput(); err != nil {
		t.Fatalf("git config: %v\n%s", err, out)
	}
}

func putFiber(t *testing.T, st *Storage, id, body string) {
	t.Helper()
	if err := st.Write(&Felt{ID: id, Name: id, Body: body}); err != nil {
		t.Fatal(err)
	}
}

func checkMessages(t *testing.T, st *Storage) string {
	t.Helper()
	st = NewStorage(filepath.Dir(st.Root()))
	felts, err := st.List()
	if err != nil {
		t.Fatal(err)
	}
	issues, err := st.Check(felts)
	if err != nil {
		t.Fatal(err)
	}
	var lines []string
	for _, issue := range issues {
		lines = append(lines, issue.String())
	}
	return strings.Join(lines, "\n")
}

func TestSplitStoreRef(t *testing.T) {
	t.Parallel()
	for ref, want := range map[string][2]string{
		"pando:cmbx/x": {"pando", "cmbx/x"}, " pando:x/ ": {"pando", "x"},
		"cmbx/x": {}, "https://x.org/y": {}, "pando:": {}, "pando:../x": {}, "Pando:x": {}, "pando:/x": {},
	} {
		store, id, ok := SplitStoreRef(ref)
		if ok != (want[0] != "") || ok && (store != want[0] || id != want[1]) {
			t.Errorf("SplitStoreRef(%q) = %q, %q, %v", ref, store, id, ok)
		}
	}
}

// A store:path link is judged in the store it names, and a same-named local
// fiber never answers for it; a store absent from the machine is one line.
func TestCheckJudgesStoreLinksInTheStoreTheyName(t *testing.T) {
	t.Parallel()
	stores := siblingStores(t, "loom", "pando")
	putFiber(t, stores["pando"], "cmbx/covariance", "")
	putFiber(t, stores["loom"], "work/gone", "")
	putFiber(t, stores["loom"], "work/note", "[[pando:cmbx/covariance]]")
	if got := checkMessages(t, stores["loom"]); got != "" {
		t.Fatalf("sound link: %s", got)
	}
	putFiber(t, stores["loom"], "work/note", "[[pando:cmbx/gone]] [[pando:old/covariance]] [[grove:a]] [[grove:b/c]]")
	got := checkMessages(t, stores["loom"])
	for _, want := range []string{
		`ERROR: work/note body: broken body reference "pando:cmbx/gone"`,
		`WARNING: work/note body: stale path in reference "pando:old/covariance"`,
		"resolves to pando:cmbx/covariance", "INFO: grove: not mounted, 2 links",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q in:\n%s", want, got)
		}
	}
	if n := strings.Count(got, "\n") + 1; n != 3 {
		t.Errorf("%d issues, want 3:\n%s", n, got)
	}
}

func TestResolveRefReachesANamedStore(t *testing.T) {
	t.Parallel()
	stores := siblingStores(t, "loom", "pando")
	putFiber(t, stores["pando"], "cmbx/covariance", "")
	putFiber(t, stores["loom"], "covariance", "")
	for _, query := range []string{"pando:cmbx/covariance", "pando:covariance"} {
		ref, err := ResolveRef(stores["loom"], "", query)
		if err != nil || ref.ID != "cmbx/covariance" || !ref.Elsewhere || ref.Storage.Root() != stores["pando"].Root() {
			t.Errorf("%s: %+v, %v", query, ref, err)
		}
	}
	if ref, err := ResolveRef(stores["pando"], "", "pando:cmbx/covariance"); err != nil || ref.Elsewhere {
		t.Errorf("own name: %+v, %v", ref, err)
	}
	if _, err := ResolveAddressRef(stores["loom"], "pando:covariance"); err == nil {
		t.Error("an exact address completed a tail")
	}
	_, err := ResolveRef(stores["loom"], "", "grove:x")
	var unmounted *UnmountedStoreError
	var missing *NoFiberMatchError
	if !errors.As(err, &unmounted) || !errors.As(err, &missing) {
		t.Errorf("unregistered store: %v", err)
	}
}

// A fiber whose own id holds a colon is reached by it, so it can be renamed.
func TestALocalIDWithAColonIsNotAStore(t *testing.T) {
	t.Parallel()
	st := siblingStores(t, "loom")["loom"]
	putFiber(t, st, "note:old", "")
	for name, resolve := range map[string]func() (Ref, error){
		"ref":     func() (Ref, error) { return ResolveRef(st, "", "note:old") },
		"exact":   func() (Ref, error) { return ResolveExactRef(st, "", "note:old") },
		"address": func() (Ref, error) { return ResolveAddressRef(st, "note:old") },
	} {
		if ref, err := resolve(); err != nil || ref.ID != "note:old" {
			t.Errorf("%s: %+v, %v", name, ref, err)
		}
	}
}
