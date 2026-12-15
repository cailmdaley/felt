package felt

import (
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// LinkMigration is what MigratePeerLinks respelled in one named store, and
// what it left for a person.
type LinkMigration struct {
	Store string `json:"store"`
	// Links counts respelled links by the store they name, this one's name for
	// a link into itself.
	Links map[string]int `json:"links"`
	// Dead counts respelled links that name no fiber, by store. Their
	// spelling moves so that check judges them where they point.
	Dead map[string]int `json:"dead"`
	// Fibers are the documents respelled.
	Fibers []string `json:"fibers"`
	// Unsure are links only a guess resolves, left as written; Candidate is
	// the spelling to write if the guess is right.
	Unsure []LinkCandidate `json:"unsure"`
	// Both are links left as written whose path names a fiber in this store
	// and another: this store's answers, as it did before.
	Both []LinkCandidate `json:"both"`
	// Markdown are markdown links naming a fiber in another store, left as
	// written: only a wikilink can spell store:path.
	Markdown []LinkCandidate `json:"markdown"`
}

// LinkCandidate is one link as written and the store:path it may mean.
type LinkCandidate struct {
	Fiber     string `json:"fiber"`
	Link      string `json:"link"`
	Candidate string `json:"candidate"`
}

// mountedView opens the named store r as it resolves while a symlink in
// another named store mounts it, or plainly when none does.
func (s *Storage) mountedView(r RegisteredStore) *Storage {
	st := &Storage{root: r.root, quietWalk: true}
	for _, outer := range s.RegisteredStores() {
		if !outer.Mounted || outer.root == r.root {
			continue
		}
		if root, prefix, ok := mountIn(outer.Dir, r.root); ok {
			st.enclosingOnce.Do(func() {
				st.external = &ExternalRefs{root: root, prefix: prefix, cache: map[string]string{}, via: map[string]resolution{}}
			})
			break
		}
	}
	return st
}

// MigratePeerLinks respells the links of the named store that holds s from
// the one namespace symlink mounts make to store:path. It reads the mounts to
// learn what each link names, so it runs while they still exist; without them
// it finds nothing to change. A link whose spelling already means the same
// fiber in the store alone is left as it is, and a link only a guess resolves
// is never written.
func (s *Storage) MigratePeerLinks(dryRun bool) (*LinkMigration, error) {
	var own RegisteredStore
	real := s.resolvedRoot()
	for _, r := range s.RegisteredStores() {
		if r.Mounted && r.root == real {
			own = r
		}
	}
	if own.Name == "" {
		return nil, fmt.Errorf("%s is not a named store: name it and its siblings first, git config --global %s<name> <dir>", s.root, StoreConfigPrefix)
	}
	view := s.mountedView(own)
	external := view.ExternalRefs()
	absent, err := view.AbsentNeighbors()
	if err != nil {
		return nil, err
	}
	addresses := func(st *Storage) ([]*Felt, map[string]storeAddr, error) {
		felts, err := st.List()
		byID := make(map[string]storeAddr, len(felts))
		for _, f := range felts {
			if addr, ok := s.addressOfFile(f.Path); ok {
				byID[f.ID] = addr
			}
		}
		return felts, byID, err
	}
	felts, inner, err := addresses(view)
	if err != nil {
		return nil, err
	}
	outer := map[string]storeAddr{}
	if external != nil {
		if _, outer, err = addresses(&Storage{root: external.Root(), quietWalk: true}); err != nil {
			return nil, err
		}
	}
	mounted := newScopedIDResolverIn(slices.Collect(maps.Keys(inner)), external, absent)
	var alone []string
	for _, addr := range inner {
		if addr.Store == own.Name {
			alone = append(alone, addr.ID)
		}
	}
	standalone := newScopedIDResolverIn(alone, nil)

	result := &LinkMigration{Store: own.Name, Links: map[string]int{}, Dead: map[string]int{}}
	for _, f := range felts {
		if inner[f.ID].Store != own.Name {
			continue
		}
		targets := map[string]string{}
		visit := func(target string, site *bodyRefSite) {
			if _, _, qualified := SplitStoreRef(target); qualified {
				return
			}
			candidate := func(addr storeAddr) LinkCandidate {
				return LinkCandidate{f.ID, target, addr.from(own.Name)}
			}
			id, via, err := mounted.resolve(f.ID, target)
			addr, guessed := inner[id], via.guess()
			if ref, ok := AsExternalReference(err); ok {
				addr, guessed = outer[ref.ID], ref.Guessed
			} else if err != nil {
				addr, ok := s.shapeOf(view, own.Name, target, absent)
				if !ok {
					return
				}
				next := addr.from(own.Name)
				if next == target {
					return
				}
				targets[target] = next
				result.Dead[addr.Store]++
				return
			}
			if addr.Store == own.Name {
				// A path through this store's own mount survives alone only as a
				// guess by its last segment, so it is respelled.
				if got, via, err := standalone.resolve(f.ID, target); err == nil && got == addr.ID && (guessed || !via.guess()) {
					if there, ok := outer[cleanLookupID(target)]; ok && there != addr {
						result.Both = append(result.Both, candidate(there))
					}
					return
				}
			}
			next := addr.from(own.Name)
			_, _, qualified := SplitStoreRef(next)
			switch {
			case guessed:
				result.Unsure = append(result.Unsure, candidate(addr))
			case qualified && site != nil && site.markdownTarget != "":
				result.Markdown = append(result.Markdown, candidate(addr))
			default:
				targets[target] = next
				result.Links[addr.Store]++
			}
		}
		eachRef(f, view.isCompanionLink, visit)
		// No other felt verb reads an outcome's links, but the board opens them.
		for _, site := range bodyRefSites(f.Outcome) {
			visit(site.ref.Target, &site)
		}
		if len(targets) == 0 {
			continue
		}
		result.Fibers = append(result.Fibers, f.ID)
		if !dryRun {
			if _, err := UpdateFiberFile(f.Path, f.ID, func(f *Felt) error {
				rewriteTargets(f, targets)
				f.Outcome = rewriteProse(f.Outcome, targets)
				return nil
			}); err != nil {
				return result, fmt.Errorf("respelling links in %s: %w", f.ID, err)
			}
		}
	}
	return result, nil
}

// shapeOf is where a dead link points by its path alone, when that is another
// store or a longer way round to this one: through a mount in view, or from
// the root of the store mounting view into a top-level directory that stands
// there or that view declares a neighbor. ok is false for a link simply dead
// where it is.
func (s *Storage) shapeOf(view *Storage, own, target string, absent map[string]int) (addr storeAddr, ok bool) {
	target = cleanLookupID(target)
	first, _, nested := strings.Cut(target, "/")
	if !nested || !validLookupID(target) {
		return storeAddr{}, false
	}
	stands := func(root string) bool {
		_, err := os.Stat(filepath.Join(root, first))
		return err == nil
	}
	if external := view.ExternalRefs(); external != nil && !stands(view.root) {
		if _, declared := absent[first]; declared || stands(external.Root()) {
			return s.addressIn(external.Root(), target)
		}
		return storeAddr{}, false
	}
	addr, ok = s.addressIn(view.root, target)
	return addr, ok && addr.Store != own
}
