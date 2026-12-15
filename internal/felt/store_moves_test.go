package felt

import (
	"fmt"
	"math/rand"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func bodyOf(t *testing.T, st *Storage, id string) string {
	t.Helper()
	f, err := NewStorage(filepath.Dir(st.Root())).Read(id)
	if err != nil {
		t.Fatal(err)
	}
	return strings.TrimSpace(f.Body)
}

func TestMoveAcrossKeepsEveryLinkOnItsFiber(t *testing.T) {
	t.Parallel()
	stores := siblingStores(t, "loom", "pando", "wiki")
	loom, pando, wiki := stores["loom"], stores["pando"], stores["wiki"]
	putFiber(t, loom, "work/cov", "[[work/cov/mock]] [[mock]] [[work/plan]] [[old/plan]] [[pando:cmbx/data]] [[wiki:a]] [p](work/plan) [f](../plan/fig.png) [own](note.txt)")
	putFiber(t, loom, "work/cov/mock", "[[cov]]")
	putFiber(t, loom, "work/plan", "[[work/cov#x|label]] [[cov/mock]] [f](../cov/note.txt)")
	putFiber(t, loom, "work/covering", "[[covering]]")
	putFiber(t, pando, "cmbx", "[[loom:work/cov/mock]] [[cov]]")
	putFiber(t, pando, "cmbx/data", "")
	putFiber(t, pando, "other/cov-note", "")
	putFiber(t, wiki, "a", "[[loom:work/cov]] [[loom:work/covering]] [[pando:cmbx]]")
	for _, file := range []string{"work/plan/fig.png", "work/cov/note.txt"} {
		if err := os.WriteFile(filepath.Join(loom.Root(), file), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}

	result, err := loom.MoveAcross("work/cov", pando, "cmbx/cov")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []struct {
		st       *Storage
		id, body string
	}{
		{pando, "cmbx/cov", "[[cmbx/cov/mock]] [[mock]] [[loom:work/plan]] [[loom:work/plan]] [[cmbx/data]] [[wiki:a]] [p](work/plan) [f](../plan/fig.png) [own](note.txt)"},
		{pando, "cmbx/cov/mock", "[[cov]]"},
		{loom, "work/plan", "[[pando:cmbx/cov#x|label]] [[pando:cmbx/cov/mock]] [f](../cov/note.txt)"},
		{loom, "work/covering", "[[covering]]"},
		{pando, "cmbx", "[[cmbx/cov/mock]] [[cov]]"},
		{wiki, "a", "[[pando:cmbx/cov]] [[loom:work/covering]] [[pando:cmbx]]"},
	} {
		if got := bodyOf(t, want.st, want.id); got != want.body {
			t.Errorf("%s:\n got %s\nwant %s", want.id, got, want.body)
		}
	}
	for _, want := range []string{"[p](work/plan) now names loom:work/plan", "file link ../plan/fig.png", "loom:work/plan: file link ../cov/note.txt"} {
		if !strings.Contains(strings.Join(result.ByHand, "\n"), want) {
			t.Errorf("by hand lacks %q: %v", want, result.ByHand)
		}
	}
	if _, err := os.Stat(filepath.Join(loom.Root(), "work/cov")); !os.IsNotExist(err) {
		t.Errorf("source remains: %v", err)
	}
}

// Whatever the stores and the move, each reference that named a fiber names
// the same one after it.
func TestMovesPreserveReferencesAcrossStores(t *testing.T) {
	t.Parallel()
	for seed := range int64(40) {
		t.Run(fmt.Sprint(seed), func(t *testing.T) {
			t.Parallel()
			r := rand.New(rand.NewSource(seed))
			names := []string{"loom", "pando", "wiki"}
			stores := siblingStores(t, names...)
			ids := map[string][]string{}
			for _, name := range names {
				for range 7 {
					id := string(rune('a' + r.Intn(5)))
					if parents := ids[name]; len(parents) > 0 && r.Intn(3) > 0 {
						id = path.Join(parents[r.Intn(len(parents))], id)
					}
					if !slices.Contains(ids[name], id) {
						ids[name] = append(ids[name], id)
					}
				}
			}
			for _, name := range names {
				for _, id := range ids[name] {
					var links []string
					for range 5 {
						to := names[r.Intn(3)]
						target := ids[to][r.Intn(len(ids[to]))]
						switch {
						case to != name:
							target = StoreRef(to, target)
						case r.Intn(2) == 0:
							target = path.Base(target)
						}
						links = append(links, "[["+target+"]]")
					}
					if err := stores[name].Write(&Felt{ID: id, Name: name + "/" + id, Body: strings.Join(links, " ")}); err != nil {
						t.Fatal(err)
					}
				}
			}
			before := namedFibers(t, stores)

			from, to := stores["loom"], stores[names[r.Intn(2)]]
			oldID := ids["loom"][r.Intn(len(ids["loom"]))]
			newID := "moved-" + path.Base(oldID)
			if parents := ids["pando"]; to == stores["pando"] && r.Intn(2) == 0 {
				newID = path.Join(parents[r.Intn(len(parents))], newID)
			}
			var err error
			if from == to {
				_, err = from.MoveSubtree(oldID, newID)
			} else {
				// The basename is the document's, so a move between stores keeps it.
				newID = path.Join(path.Dir(newID), path.Base(oldID))
				if to.holdsFiber(newID) {
					t.Skip("destination taken")
				}
				_, err = from.MoveAcross(oldID, to, newID)
			}
			if err != nil {
				t.Fatalf("%s -> %s: %v", oldID, newID, err)
			}
			after := namedFibers(t, stores)
			for name, links := range before {
				for i, target := range links {
					// A link that named nothing may come to name something.
					if target != "" && (i >= len(after[name]) || after[name][i] != target) {
						t.Errorf("%s -> %s: %s linked %q, now %q", oldID, newID, name, links, after[name])
						break
					}
				}
			}
		})
	}
}

// namedFibers maps each fiber's name, which a move leaves alone, to the names
// its body links resolve to by path, "" for one that names nothing.
func namedFibers(t *testing.T, stores map[string]*Storage) map[string][]string {
	t.Helper()
	out := map[string][]string{}
	for _, st := range stores {
		st = NewStorage(filepath.Dir(st.Root()))
		felts, err := st.List()
		if err != nil {
			t.Fatal(err)
		}
		resolver, err := st.linkResolver()
		if err != nil {
			t.Fatal(err)
		}
		for _, f := range felts {
			named := []string{}
			for _, ref := range bodyRefSites(f.Body) {
				target := ""
				if store, id, ok := SplitStoreRef(ref.ref.Target); ok {
					if f, err := stores[store].Read(id); err == nil {
						target = f.Name
					}
				} else if id, ok := resolver.ResolvePath(f.ID, ref.ref.Target); ok {
					f, err := st.Read(id)
					if err != nil {
						t.Fatal(err)
					}
					target = f.Name
				}
				named = append(named, target)
			}
			out[f.Name] = named
		}
	}
	return out
}

func TestInterruptedMoveAcrossIsFinished(t *testing.T) {
	t.Parallel()
	stores := siblingStores(t, "loom", "pando")
	loom, pando := stores["loom"], stores["pando"]
	putFiber(t, loom, "a/x", "[[a]]")
	putFiber(t, loom, "a", "[[a/x]]")
	putFiber(t, pando, "b", "[[loom:a/x]]")
	// A citing document that cannot be written stops the rewrites midway.
	blocked := filepath.Join(pando.Root(), "b")
	if err := os.Chmod(blocked, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(blocked, 0o755) })
	if _, err := loom.MoveAcross("a/x", pando, "x"); err == nil {
		t.Skip("permissions do not bind here")
	}
	if err := os.Chmod(blocked, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := loom.MoveSubtree("a", "c"); err == nil || !strings.Contains(err.Error(), "recover-move") {
		t.Fatalf("another move over a pending one: %v", err)
	}
	if _, err := pando.MoveSubtree("x", "y"); err == nil || !strings.Contains(err.Error(), "store loom: unfinished move") {
		t.Fatalf("a move in the destination over a pending arrival: %v", err)
	}
	if _, err := loom.RecoverMove(); err != nil {
		t.Fatal(err)
	}
	for _, want := range []struct {
		st       *Storage
		id, body string
	}{{pando, "x", "[[loom:a]]"}, {loom, "a", "[[pando:x]]"}, {pando, "b", "[[x]]"}} {
		if got := bodyOf(t, want.st, want.id); got != want.body {
			t.Errorf("%s = %s, want %s", want.id, got, want.body)
		}
	}
	if pending, err := loom.PendingMove(); pending != nil || err != nil {
		t.Errorf("journal remains: %+v, %v", pending, err)
	}
}

// A repository no store names stays where it is when the link reaching it
// moves, and its own fibers' links are rewritten there.
func TestMoveAcrossCarriesALinkToAnUnnamedRepository(t *testing.T) {
	t.Parallel()
	stores := siblingStores(t, "loom", "pando")
	loom, pando := stores["loom"], stores["pando"]
	foo := NewStorage(t.TempDir())
	if err := foo.Init(); err != nil {
		t.Fatal(err)
	}
	entry := filepath.Join(foo.Root(), "foo.md")
	if err := os.WriteFile(entry, []byte("---\nname: Foo\n---\n\n[[plan]]\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	putFiber(t, loom, "work", "")
	putFiber(t, loom, "plan", "")
	if err := os.Symlink(foo.Root(), filepath.Join(loom.Root(), "work", "foo")); err != nil {
		t.Fatal(err)
	}
	if _, err := loom.MoveAcross("work", pando, "work"); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(entry); err != nil || !strings.Contains(string(data), "[[loom:plan]]") {
		t.Errorf("foo.md: %s, %v", data, err)
	}
	if pending, err := loom.PendingMove(); pending != nil || err != nil {
		t.Errorf("journal remains: %+v, %v", pending, err)
	}
}

func TestMoveAcrossReportsFilesTheDestinationIgnores(t *testing.T) {
	t.Parallel()
	stores := siblingStores(t, "loom", "pando")
	loom, pando := stores["loom"], stores["pando"]
	putFiber(t, loom, "work", "")
	if err := os.WriteFile(filepath.Join(loom.Root(), "work", "fig.pdf"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("git", "-C", filepath.Dir(loom.Root()), "add", ".felt").CombinedOutput(); err != nil {
		t.Fatalf("git add: %v\n%s", err, out)
	}
	if err := os.WriteFile(filepath.Join(filepath.Dir(pando.Root()), ".gitignore"), []byte("*.pdf\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	result, err := loom.MoveAcross("work", pando, "work")
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(result.ByHand, "\n"); !strings.Contains(got, "work/fig.pdf: tracked in loom, ignored by git in pando") {
		t.Errorf("by hand: %s", got)
	}
}

func TestMoveAcrossCarriesOutcomeLinks(t *testing.T) {
	t.Parallel()
	stores := siblingStores(t, "loom", "pando")
	loom, pando := stores["loom"], stores["pando"]
	putFiber(t, loom, "plan", "")
	if err := loom.Write(&Felt{ID: "x", Name: "X", Outcome: "Follows [[plan]]."}); err != nil {
		t.Fatal(err)
	}
	if err := pando.Write(&Felt{ID: "b", Name: "B", Outcome: "Uses [[loom:x]]."}); err != nil {
		t.Fatal(err)
	}
	if _, err := loom.MoveAcross("x", pando, "x"); err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string]string{"x": "Follows [[loom:plan]].", "b": "Uses [[x]]."} {
		if f, err := NewStorage(filepath.Dir(pando.Root())).Read(id); err != nil || f.Outcome != want {
			t.Errorf("%s: %+v, %v; want %s", id, f, err, want)
		}
	}
}
