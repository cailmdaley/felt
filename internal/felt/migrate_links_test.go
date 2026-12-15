package felt

import (
	"maps"
	"os"
	"path/filepath"
	"testing"
)

// A store mounted in another reads both as one namespace. Migration spells
// each link so that it names the same fiber once the mount is gone.
func TestMigratePeerLinksOutlivesTheMount(t *testing.T) {
	t.Parallel()
	stores := siblingStores(t, "loom", "pando")
	loom, pando := stores["loom"], stores["pando"]
	mount := filepath.Join(loom.Root(), "pando")
	if err := os.Symlink(pando.Root(), mount); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"work/plan", "commons", "shared/note", "roles/desk"} {
		putFiber(t, loom, id, "")
	}
	for _, id := range []string{"cmbx", "shared/note", "unique-slug"} {
		putFiber(t, pando, id, "")
	}
	// The board opens an outcome's links, so they move too.
	for _, st := range []*Storage{loom, pando} {
		if err := st.Write(&Felt{ID: "concluded", Name: "Concluded", Outcome: "Settled in [[pando/cmbx]]; see `[[pando/cmbx]]`."}); err != nil {
			t.Fatal(err)
		}
	}
	putFiber(t, loom, "from-loom", "[[pando/cmbx#f|l]] [[work/plan]] [[unique-slug]] [[pando/gone]] [[pando/old/cmbx]] [[gone]] [t](pando/cmbx) [[pando:cmbx]]")
	putFiber(t, pando, "from-pando", "[[cmbx]] [[pando/cmbx]] [[work/plan]] [[commons/gone]] [[shared/note]] [[pando/gone]] [[gone/x]] [[old/plan]]")

	wants := map[string]string{
		"loom":  "[[pando:cmbx#f|l]] [[work/plan]] [[pando:unique-slug]] [[pando:gone]] [[pando/old/cmbx]] [[gone]] [t](pando/cmbx) [[pando:cmbx]]",
		"pando": "[[cmbx]] [[cmbx]] [[loom:work/plan]] [[loom:commons/gone]] [[shared/note]] [[gone]] [[gone/x]] [[old/plan]]",
	}
	fresh := func(name string) *Storage { return NewStorage(filepath.Dir(stores[name].Root())) }
	for name, body := range wants {
		before := bodyOf(t, stores[name], "from-"+name)
		plan, err := fresh(name).MigratePeerLinks(true)
		if err != nil {
			t.Fatal(err)
		}
		if got := bodyOf(t, stores[name], "from-"+name); got != before {
			t.Errorf("%s: a dry run wrote %s", name, got)
		}
		done, err := fresh(name).MigratePeerLinks(false)
		if err != nil {
			t.Fatal(err)
		}
		if got := bodyOf(t, stores[name], "from-"+name); got != body {
			t.Errorf("%s:\n got %s\nwant %s", name, got, body)
		}
		want := map[string]string{"loom": "[[pando:cmbx]]", "pando": "[[cmbx]]"}[name]
		if f, err := fresh(name).Read("concluded"); err != nil || f.Outcome != "Settled in "+want+"; see `[[pando/cmbx]]`." {
			t.Errorf("%s: outcome %+v, %v", name, f, err)
		}
		if !maps.Equal(plan.Links, done.Links) {
			t.Errorf("%s: planned %v, did %v", name, plan.Links, done.Links)
		}
		if again, err := fresh(name).MigratePeerLinks(true); err != nil || len(again.Fibers) != 0 {
			t.Errorf("%s: a second run would change %v, %v", name, again.Fibers, err)
		}
		if len(done.Unsure) != 1 {
			t.Errorf("%s: unsure %v", name, done.Unsure)
		}
	}
	if plan, err := fresh("pando").MigratePeerLinks(true); err != nil || len(plan.Both) != 1 || plan.Both[0].Candidate != "loom:shared/note" {
		t.Errorf("a link naming a fiber in both stores: %+v, %v", plan, err)
	}
	if err := os.Remove(mount); err != nil {
		t.Fatal(err)
	}
	if ref, err := ResolveRef(fresh("loom"), "", "pando:cmbx"); err != nil || ref.ID != "cmbx" {
		t.Errorf("after the mount: %+v, %v", ref, err)
	}
}

// A repository no store names is known by the store that mounts it, so a link
// to its fibers is neither lost nor taken for a namesake in the named stores.
func TestMigratePeerLinksThroughAnUnnamedMount(t *testing.T) {
	t.Parallel()
	stores := siblingStores(t, "loom", "pando")
	loom, pando := stores["loom"], stores["pando"]
	foo := NewStorage(t.TempDir())
	if err := foo.Init(); err != nil {
		t.Fatal(err)
	}
	putFiber(t, foo, "note", "")
	putFiber(t, foo, "only", "")
	for at, st := range map[string]*Storage{"pando": pando, "lib": foo} {
		if err := os.Symlink(st.Root(), filepath.Join(loom.Root(), at)); err != nil {
			t.Fatal(err)
		}
	}
	putFiber(t, pando, "lib/note", "")
	putFiber(t, pando, "from-pando", "[[lib/only]] [[lib/note]]")
	putFiber(t, loom, "from-loom", "[[lib/note]] [[pando/lib/note]]")
	for name, want := range map[string]string{"pando": "[[loom:lib/only]] [[lib/note]]", "loom": "[[lib/note]] [[pando:lib/note]]"} {
		st := NewStorage(filepath.Dir(stores[name].Root()))
		if _, err := st.MigratePeerLinks(false); err != nil {
			t.Fatal(err)
		}
		if got := bodyOf(t, stores[name], "from-"+name); got != want {
			t.Errorf("%s:\n got %s\nwant %s", name, got, want)
		}
	}
}
