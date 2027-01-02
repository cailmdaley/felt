package felt

import (
	"path/filepath"
	"strings"
	"time"
)

// UntendedAfter is how long a fiber goes untouched before it can count as
// untended, unless the caller says otherwise.
const UntendedAfter = 60 * 24 * time.Hour

// Untended picks out of felts, fibers of s, the ids nobody looks after: not
// closed, last touched before touchedBefore (see RecencyAnchor; a fiber with
// no date at all counts as old), holding no fibers of their own, and referred
// to by no other fiber, in this store, the one enclosing it or a named one. The
// store's entry point and the role charters are found without a link, so they
// are never untended.
//
// This is the one definition: `felt ls --untended` lists by it, and other
// readers of a store take the answer from the `untended` JSON field.
func (s *Storage) Untended(felts []*Felt, touchedBefore time.Time) (map[string]bool, error) {
	untended := map[string]bool{}
	for _, f := range felts {
		if !f.IsClosed() && !f.EntryPoint && f.RecencyAnchor().Before(touchedBefore) {
			untended[f.ID] = true
		}
	}
	if len(untended) == 0 {
		return untended, nil
	}
	// The caller's own read of the store has named the files that do not parse.
	defer func(quiet bool) { s.quietWalk = quiet }(s.quietWalk)
	s.quietWalk = true
	files, err := s.listFiberFiles()
	if err != nil {
		return nil, err
	}
	for _, file := range files {
		for parent := ParentPath(file.id); parent != ""; parent = ParentPath(parent) {
			delete(untended, parent)
		}
	}
	charters, _, err := s.RoleCharters()
	if err != nil {
		return nil, err
	}
	for _, f := range felts {
		if untended[f.ID] && isRoleDocument(f, charters) {
			delete(untended, f.ID)
		}
	}
	if err := s.dropReferredTo(untended, files); err != nil {
		return nil, err
	}
	return untended, nil
}

// isRoleDocument reports whether f is an office's charter or one person's
// instance of it, a fiber `role:` leads to.
func isRoleDocument(f *Felt, charters map[string]*Felt) bool {
	dir := filepath.Dir(f.Path)
	for _, charter := range charters {
		office := filepath.Dir(charter.Path)
		if dir == office || filepath.Dir(dir) == office {
			return true
		}
	}
	return false
}

// dropReferredTo deletes from ids every one another fiber refers to, by the
// links --citations and --consumers report.
func (s *Storage) dropReferredTo(ids map[string]bool, files []fiberFile) error {
	absent, err := s.AbsentNeighbors()
	if err != nil {
		return err
	}
	if s.cacheDir != "" {
		snap, err := s.loadStoreSnapshot(false)
		if err != nil {
			return err
		}
		if !s.memoWalk {
			defer snap.close()
		}
		resolver := newScopedIDResolverIn(sortedFileIDs(files), s.ExternalRefs(), absent)
		s.iterAllIndexedReferences(snap, "", resolver, func(sourceID, resolvedID string) {
			if resolvedID != sourceID {
				delete(ids, resolvedID)
			}
		})
		if external := s.ExternalRefs(); external != nil {
			prefix := external.Prefix()
			outer := s.openRoot(external.root)
			outerSnap, err := outer.loadStoreSnapshot(false)
			if err != nil {
				return err
			}
			defer outerSnap.close()
			outerAbsent, err := outer.AbsentNeighbors()
			if err != nil {
				return err
			}
			outerFiles := outerSnap.fiberFiles()
			outerResolver := newScopedIDResolverIn(sortedFileIDs(outerFiles), nil, outerAbsent)
			outer.iterAllIndexedReferences(outerSnap, prefix, outerResolver, func(_, resolvedID string) {
				if id, inside := strings.CutPrefix(resolvedID, prefix+"/"); inside {
					delete(ids, id)
				}
			})
		}
	} else {
		s.iterReferences(files, newScopedIDResolverIn(sortedFileIDs(files), s.ExternalRefs(), absent), func(r resolvedRef) {
			if r.ResolvedID != r.Source.ID {
				delete(ids, r.ResolvedID)
			}
		})
		if err := s.iterOuterReferences(func(r resolvedRef, id string) { delete(ids, id) }); err != nil {
			return err
		}
	}

	byStore := map[string]map[string]string{}
	for id := range ids {
		if at, ok := s.addressOf(id); ok {
			if byStore[at.Store] == nil {
				byStore[at.Store] = map[string]string{}
			}
			byStore[at.Store][at.ID] = id
		}
	}
	for store, local := range byStore {
		if err := s.iterStoreRefs(store, func(r resolvedRef) { delete(ids, local[r.ResolvedID]) }); err != nil {
			return err
		}
	}
	return nil
}
