package felt

import (
	"errors"
	"fmt"
	"maps"
	"os"
	"path"
	"path/filepath"
	"slices"
	"sort"
)

// heldStores opens every named store on this machine, s's own included.
func (s *Storage) heldStores() []Peer {
	var held []Peer
	for _, r := range s.RegisteredStores() {
		if st, err := s.NamedStore(r.Name); err == nil {
			held = append(held, Peer{r.Name, st})
		}
	}
	return held
}

// movedDocument is where f's document is once its address is to: carried along
// in directory form when a named store holds it, and where it was when f is
// only reached through a link to a repository no store names.
func (s *Storage) movedDocument(f *Felt, to storeAddr) string {
	if _, held := s.addressOfFile(f.Path); !held {
		return f.Path
	}
	return s.documentAt(to)
}

// documentAt is the directory-form document path of a named store's fiber.
func (s *Storage) documentAt(addr storeAddr) string {
	for _, r := range s.RegisteredStores() {
		if r.Name == addr.Store {
			return filepath.Join(r.root, filepath.FromSlash(addr.ID), path.Base(addr.ID)+FileExt)
		}
	}
	return ""
}

// planStoreRewrites plans the rewrites of store:path references to the
// subtree moving from one address to another, in every named store. The
// documents in seen already have a plan and are passed over.
func (s *Storage) planStoreRewrites(from, to storeAddr, seen map[string]bool) ([]pendingWrite, error) {
	var writes []pendingWrite
	for _, held := range s.heldStores() {
		felts, err := held.Mentioning(StoreRef(from.Store, from.ID))
		if err != nil {
			return nil, err
		}
		for _, f := range felts {
			source, ok := s.addressOfFile(f.Path)
			if !ok || seen[f.Path] {
				continue
			}
			seen[f.Path] = true
			source, moved := source.remap(from, to)
			targets := map[string]string{}
			eachRef(f, nil, func(target string, _ *bodyRefSite) {
				if store, id, ok := SplitStoreRef(target); ok {
					if next, ok := (storeAddr{store, id}).remap(from, to); ok {
						targets[target] = next.from(source.Store)
					}
				}
			})
			if len(targets) == 0 {
				continue
			}
			file := f.Path
			if moved {
				file = s.documentAt(source)
			}
			writes = append(writes, pendingWrite{id: StoreRef(source.Store, source.ID), path: file, targets: targets})
		}
	}
	return writes, nil
}

// eachRef visits the target of every reference f makes to a fiber: the body's
// and the outcome's, each with its site, then inputs.from.
func eachRef(f *Felt, skip func(*Felt, bodyRefSite) bool, visit func(target string, site *bodyRefSite)) {
	for _, text := range []string{f.Body, f.Outcome} {
		for _, site := range bodyRefSites(text) {
			if skip == nil || !skip(f, site) {
				visit(site.ref.Target, &site)
			}
		}
	}
	for _, input := range f.DataFlowInputs() {
		if target, _ := splitDataFlowRef(input.From); target != "" {
			visit(target, nil)
		}
	}
}

// rewriteTargets respells f's references by targets, old spelling to new. A
// markdown link is a path on disk, which store:path is not, so one is never
// given that spelling.
func rewriteTargets(f *Felt, targets map[string]string) {
	f.RewriteDataFlowRefs(func(ref string) (string, bool) {
		target, fragment := splitDataFlowRef(ref)
		next, ok := targets[target]
		if ok && fragment != "" {
			next += "." + fragment
		}
		return next, ok
	})
	f.Body = rewriteProse(f.Body, targets)
	f.Outcome = rewriteProse(f.Outcome, targets)
}

// rewriteProse is rewriteTargets for one Markdown text.
func rewriteProse(text string, targets map[string]string) string {
	text, _ = rewriteBodyRefs(text, func(site bodyRefSite) bool {
		_, _, qualified := SplitStoreRef(targets[site.ref.Target])
		return qualified && site.markdownTarget != ""
	}, func(target string) (string, bool) {
		next, ok := targets[target]
		return next, ok
	})
	return text
}

// moveSide is one store of a move between two: what its ids resolve to before
// the move and after it, and where each id physically lives.
type moveSide struct {
	store         *Storage
	felts         []*Felt
	before, after *scopedIDResolver
	addrBefore    map[string]storeAddr
	addrAfter     map[string]storeAddr
}

func newMoveSide(store *Storage, name string) (*moveSide, error) {
	felts, err := store.List()
	if err != nil {
		return nil, err
	}
	side := &moveSide{store: store, felts: felts, addrBefore: map[string]storeAddr{}}
	for _, f := range felts {
		addr, ok := store.addressListed(store, f)
		if !ok {
			addr = storeAddr{name, f.ID}
		}
		side.addrBefore[f.ID] = addr
	}
	side.addrAfter = maps.Clone(side.addrBefore)
	return side, nil
}

func (side *moveSide) index() error {
	absent, err := side.store.AbsentNeighbors()
	if err != nil {
		return err
	}
	side.before = newScopedIDResolverIn(slices.Collect(maps.Keys(side.addrBefore)), nil, absent)
	side.after = newScopedIDResolverIn(slices.Collect(maps.Keys(side.addrAfter)), nil, absent)
	return nil
}

// MoveAcross moves the fiber at oldID in s, with its descendants, to newID in
// another named store.
//
// Every reference keeps the fiber it named: bare inside a store, store:path
// across the boundary. That covers the fibers left behind that cited a moved
// one, the moved fibers' links to those left behind (one held up only by its
// final segment included, since nothing would hold it up from outside), the
// destination's and every other named store's links to what moved, and a link
// in the destination that a new id would capture. Relative links to files that
// cross the boundary have no portable spelling; MoveResult.ByHand lists them.
func (s *Storage) MoveAcross(oldID string, dest *Storage, newID string) (*MoveResult, error) {
	from, fromOK := s.addressOf(oldID)
	to, toOK := dest.addressOf(newID)
	if !fromOK || !toOK {
		return nil, fmt.Errorf("a move between stores needs both named: git config --global %s<name> <dir>", StoreConfigPrefix)
	}
	oldRoot := filepath.Join(s.resolvedRoot(), filepath.FromSlash(oldID))
	destRoot := dest.resolvedRoot()
	newRoot := filepath.Join(destRoot, filepath.FromSlash(newID))
	if _, at, mounted := mountIn(s.root, destRoot); mounted {
		return nil, fmt.Errorf("%s mounts %s at %s: until that link is removed, move the fiber inside %s, as %s", from.Store, to.Store, at, from.Store, path.Join(at, newID))
	}
	if _, at, mounted := mountIn(dest.root, s.resolvedRoot()); mounted {
		return nil, fmt.Errorf("%s mounts %s at %s: until that link is removed, move the fiber inside %s, from %s", to.Store, from.Store, at, to.Store, path.Join(at, oldID))
	}
	if s.Path(oldID) != filepath.Join(s.root, filepath.FromSlash(oldID), path.Base(oldID)+FileExt) {
		return nil, fmt.Errorf("cannot move bare-form fiber %s: put its document in directory form before moving it", oldID)
	}
	if _, err := os.Lstat(newRoot); err == nil {
		return nil, fmt.Errorf("destination %s already exists", StoreRef(to.Store, newID))
	} else if !os.IsNotExist(err) {
		return nil, err
	}

	ensureGitignoreCoversSupportFiles(s.root)
	ensureGitignoreCoversSupportFiles(dest.root)
	// Two moves in opposite directions lock the same pair in the same order.
	journals := []string{s.moveJournalPath(), dest.moveJournalPath()}
	sort.Strings(journals)
	for _, journal := range journals {
		unlock, err := LockFiberFile(journal)
		if err != nil {
			return nil, err
		}
		defer unlock()
	}
	if err := s.refusePendingMoves(); err != nil {
		return nil, err
	}

	left, err := newMoveSide(s, from.Store)
	if err != nil {
		return nil, err
	}
	arrived, err := newMoveSide(dest, to.Store)
	if err != nil {
		return nil, err
	}
	movedAny := false
	for _, f := range left.felts {
		id, moves := remapIDPrefix(f.ID, oldID, newID)
		if !moves {
			continue
		}
		addr, physically := left.addrBefore[f.ID].remap(from, to)
		if !physically {
			return nil, fmt.Errorf("%s is linked into %s from another store; a move between stores carries only its own fibers", f.ID, oldID)
		}
		movedAny = true
		delete(left.addrAfter, f.ID)
		arrived.addrAfter[id] = addr
	}
	if !movedAny {
		return nil, fmt.Errorf("no fiber found at %s", oldID)
	}
	for _, side := range []*moveSide{left, arrived} {
		if err := side.index(); err != nil {
			return nil, err
		}
	}

	var writes []pendingWrite
	var byHand []string
	seen := map[string]bool{}
	for _, side := range []*moveSide{left, arrived} {
		for _, f := range side.felts {
			if seen[f.Path] {
				continue
			}
			seen[f.Path] = true
			readAfter, sourceAfter, moved := side, f.ID, false
			if side == left {
				if id, moves := remapIDPrefix(f.ID, oldID, newID); moves {
					readAfter, sourceAfter, moved = arrived, id, true
				}
			}
			source, _ := side.addrBefore[f.ID].remap(from, to)
			targets := map[string]string{}
			eachRef(f, side.store.isCompanionLink, func(target string, site *bodyRefSite) {
				next, changed := moveTarget(side, readAfter, f.ID, sourceAfter, target, source.Store, from, to, moved)
				if !changed {
					return
				}
				targets[target] = next
				if _, _, qualified := SplitStoreRef(next); qualified && site != nil && site.markdownTarget != "" {
					byHand = append(byHand, fmt.Sprintf("%s: %s now names %s", StoreRef(source.Store, source.ID), site.label, next))
				}
			})
			if side == left {
				for _, link := range filesAcross(s, f, oldID, moved) {
					byHand = append(byHand, fmt.Sprintf("%s: file link %s", StoreRef(source.Store, source.ID), link))
				}
			}
			if len(targets) == 0 {
				continue
			}
			file := f.Path
			if moved {
				file = s.movedDocument(f, source)
			}
			writes = append(writes, pendingWrite{id: StoreRef(source.Store, source.ID), path: file, targets: targets})
		}
	}
	others, err := s.planStoreRewrites(from, to, seen)
	if err != nil {
		return nil, err
	}
	symlinks, err := planMovedSymlinks(oldRoot, newRoot)
	if err != nil {
		return nil, fmt.Errorf("inspecting symlinks under %s: %w", oldID, err)
	}
	if err := os.MkdirAll(filepath.Dir(newRoot), 0755); err != nil {
		return nil, fmt.Errorf("creating destination parent %s: %w", filepath.Dir(newRoot), err)
	}
	journal := newMoveJournal(oldID, newID, symlinks, nil, nil, nil, append(writes, others...))
	journal.Destination, journal.DestinationStore = destRoot, to.Store
	if ignored, _ := planTrackedIgnoredMove(oldRoot, newRoot, oldID, newID); ignored != nil {
		for _, file := range ignored.Paths {
			byHand = append(byHand, fmt.Sprintf("%s: tracked in %s, ignored by git in %s: `git add -f` it there to keep it on other machines", filepath.Join(ignored.Repo, filepath.FromSlash(file)), from.Store, to.Store))
		}
	}
	if err := s.writeMoveJournal(journal); err != nil {
		return nil, err
	}
	// Until the subtree itself has moved nothing has happened; a failure
	// before newRoot exists leaves nothing to finish. If a cross-device move
	// already placed newRoot and failed removing oldRoot, keep the journal so
	// recoverMove can finish cleanly.
	if err := movePath(oldRoot, newRoot); err != nil {
		if _, statErr := os.Lstat(newRoot); os.IsNotExist(statErr) {
			_ = dest.pruneEmptyDirs(filepath.Dir(newRoot))
			return nil, errors.Join(err, s.finishMove())
		}
		return nil, fmt.Errorf("%w: %w", (&PendingMove{oldID, newID, journal.DestinationStore}).refusal(), err)
	}
	result, err := s.resumeMove(journal)
	if result != nil {
		result.ByHand = byHand
	}
	dest.forgetWalk()
	return result, err
}

// moveTarget is the new spelling of target, written in the fiber sourceBefore
// of before, once that fiber sits at sourceAfter of after. home is the store
// whose directory holds the source then. changed is false when the target as
// written still names the same fiber, or named none.
func moveTarget(before, after *moveSide, sourceBefore, sourceAfter, target, home string, from, to storeAddr, sourceMoves bool) (next string, changed bool) {
	if store, id, ok := SplitStoreRef(target); ok {
		dest, moved := (storeAddr{store, id}).remap(from, to)
		if next = dest.from(home); !moved && (!sourceMoves || next == target) {
			return "", false
		}
		return next, true
	}
	id, ok := before.before.ResolvePath(sourceBefore, target)
	if !ok && sourceMoves {
		var err error
		if id, _, err = before.before.resolve(sourceBefore, target); err != nil {
			return "", false
		}
	} else if !ok {
		return "", false
	}
	dest, _ := before.addrBefore[id].remap(from, to)
	if got, ok := after.after.ResolvePath(sourceAfter, target); ok && after.addrAfter[got] == dest {
		return "", false
	}
	return dest.from(home), true
}

// filesAcross lists f's relative markdown links to files on the other side of
// the boundary that moving oldID out of s draws.
func filesAcross(s *Storage, f *Felt, oldID string, moved bool) []string {
	var links []string
	RewriteMarkdownPaths(f.Body, func(target string, _ *BodyRef) (string, bool) {
		linked := path.Join(DocumentDir(f), target)
		_, inside := remapIDPrefix(linked, oldID, oldID)
		if inside != moved && isNonFiberDiskPath(filepath.Join(s.root, filepath.FromSlash(linked))) {
			links = append(links, target)
		}
		return "", false
	})
	return links
}
