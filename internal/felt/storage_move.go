package felt

import (
	"fmt"

	"os"
	"path"
	"path/filepath"

	"sort"

	"strings"
)

// MoveResult names the fibers whose files a move rewrote, by their ids after
// the move. Outside holds fibers of the enclosing store, outside this view,
// by their ids there; Stores holds fibers of any named store whose store:path
// references changed, as store:path. ByHand lists links no spelling can carry
// between two stores.
type MoveResult struct {
	Rewritten []string
	Outside   []string
	Stores    []string
	ByHand    []string
}

// MoveSubtree moves a fiber and any nested descendants to a new path, rewriting
// the references whose meaning the move would otherwise change.
//
// A reference — body link or inputs.from — is rewritten when its path resolved
// before the move and no longer resolves to the same fiber after it: one left
// pointing at the old path, or one the moved fibers would capture (see
// rewriteMovedRef). When this store is a view into an
// enclosing store, the enclosing store's fibers outside the view are rewritten
// the same way, in its own coordinates: links from other projects are the ones
// a move inside a view would otherwise leave behind. Only files whose content
// changes are written; a moved fiber's id is its location, not its content,
// so the rename alone moves it. References by store:path to what moved are
// rewritten in every named store.
func (s *Storage) MoveSubtree(oldID, newID string) (*MoveResult, error) {
	// Namespace entry points have no subtree directory to move. Refuse before
	// creating recovery state rather than leaving their documents behind.
	document := s.Path(oldID)
	directoryDocument := filepath.Join(s.root, filepath.FromSlash(oldID), path.Base(oldID)+FileExt)
	if document != directoryDocument {
		return nil, fmt.Errorf("cannot move bare-form fiber %s: put its document in directory form before moving it", oldID)
	}
	if path.Base(oldID) != path.Base(newID) {
		companion := filepath.Join(s.root, filepath.FromSlash(oldID), path.Base(newID)+".md")
		if _, err := os.Stat(companion); err == nil {
			return nil, fmt.Errorf("destination document %s already exists as a companion file", companion)
		} else if !os.IsNotExist(err) {
			return nil, err
		}
	}
	ensureGitignoreCoversSupportFiles(s.root)
	unlock, err := LockFiberFile(s.moveJournalPath())
	if err != nil {
		return nil, err
	}
	defer unlock()
	oldID = filepath.ToSlash(filepath.Clean(strings.TrimSpace(oldID)))
	newID = filepath.ToSlash(filepath.Clean(strings.TrimSpace(newID)))
	if result, recovered, err := s.recoverMove(oldID, newID); recovered || err != nil {
		return result, err
	}
	if err := s.refusePendingMoves(); err != nil {
		return nil, err
	}
	if oldID == "." || oldID == "" || newID == "." || newID == "" {
		return nil, fmt.Errorf("invalid felt id")
	}
	if oldID == newID {
		return nil, fmt.Errorf("source and destination are the same")
	}
	if strings.HasPrefix(newID, oldID+"/") {
		return nil, fmt.Errorf("cannot move %s into its own subtree %s", oldID, newID)
	}
	if _, err := os.Stat(s.Path(newID)); err == nil {
		return nil, fmt.Errorf("destination %s already exists", newID)
	} else if !os.IsNotExist(err) {
		return nil, fmt.Errorf("checking destination %s: %w", newID, err)
	}

	felts, err := s.List()
	if err != nil {
		return nil, err
	}
	movedAny := false
	for _, f := range felts {
		if _, ok := remapIDPrefix(f.ID, oldID, newID); ok {
			movedAny = true
			break
		}
	}
	if !movedAny {
		return nil, fmt.Errorf("no fiber found at %s", oldID)
	}

	external := s.ExternalRefs()
	absent, err := s.AbsentNeighbors()
	if err != nil {
		return nil, err
	}
	writes, err := planMoveRewrites(s.root, felts, felts, external, oldID, newID, absent)
	if err != nil {
		return nil, err
	}
	var outsideWrites []pendingWrite
	if external != nil {
		outsideWrites, err = s.planOutsideRewrites(external, oldID, newID)
		if err != nil {
			return nil, err
		}
	}

	oldRoot := filepath.Join(s.root, filepath.FromSlash(oldID))
	newRoot := filepath.Join(s.root, filepath.FromSlash(newID))
	if _, err := os.Lstat(newRoot); err == nil {
		return nil, fmt.Errorf("destination %s already exists", newID)
	} else if !os.IsNotExist(err) {
		return nil, fmt.Errorf("checking destination directory %s: %w", newID, err)
	}
	// A link moved from place to place leaves the fibers behind it where they
	// physically are, and so their store:path addresses.
	var storeWrites []pendingWrite
	from, fromNamed := s.addressOf(oldID)
	to, toNamed := s.addressOf(newID)
	if info, err := os.Lstat(oldRoot); err == nil && info.Mode()&os.ModeSymlink == 0 && fromNamed && toNamed {
		if storeWrites, err = s.planStoreRewrites(from, to, map[string]bool{}); err != nil {
			return nil, err
		}
	}
	symlinks, err := planMovedSymlinks(oldRoot, newRoot)
	if err != nil {
		return nil, fmt.Errorf("inspecting symlinks under %s: %w", oldID, err)
	}
	if err := os.MkdirAll(filepath.Dir(newRoot), 0755); err != nil {
		return nil, fmt.Errorf("creating destination parent %s: %w", filepath.Dir(newRoot), err)
	}
	gitTracked, sameRepo := planTrackedIgnoredMove(oldRoot, newRoot, oldID, newID)
	if !sameRepo {
		gitTracked = nil
	}
	journal := newMoveJournal(oldID, newID, symlinks, gitTracked, writes, outsideWrites, storeWrites)
	if err := s.writeMoveJournal(journal); err != nil {
		return nil, err
	}
	return s.resumeMove(journal)
}

// moveRewriteContext is what a journaled rewrite needs to replay the plan.
type moveRewriteContext struct {
	OldIDs          []string
	NewIDs          []string
	OldID           string
	NewID           string
	ExternalRoot    string
	ExternalPrefix  string
	AbsentNeighbors map[string]int
	// Existing holds the file links, in id coordinates, that reached a file or
	// directory when the move was planned. A link's fate is decided then, once:
	// after the move a path may exist that did not before.
	Existing map[string]bool
}

// pendingWrite applies the move's reference semantics to the current document.
// An empty path names a moved fiber, found by its destination id after rename.
// sourceDir is the directory holding the source's document before the move, in
// id coordinates, against which its markdown file links resolve.
type pendingWrite struct {
	id         string
	path       string
	sourceOld  string
	sourceDir  string
	stationary bool
	context    *moveRewriteContext
	targets    map[string]string // the whole rewrite when set; context is then nil
}

func (w pendingWrite) writeJournaled(s *Storage, task *moveRewrite, journal *moveJournal) error {
	path := w.path
	if path == "" {
		path = s.Path(w.id)
	}
	rewrite := func(f *Felt) { rewriteTargets(f, w.targets) }
	if context := w.context; w.targets == nil {
		var external *ExternalRefs
		if context.ExternalRoot != "" {
			external = &ExternalRefs{root: context.ExternalRoot, prefix: context.ExternalPrefix,
				cache: map[string]string{}, via: map[string]resolution{}}
		}
		before := newScopedIDResolverIn(context.OldIDs, external, context.AbsentNeighbors)
		after := newScopedIDResolverIn(context.NewIDs, external, context.AbsentNeighbors)
		exists := func(linked string) bool { return context.Existing[linked] }
		rewrite = func(f *Felt) {
			rewriteMovedFiber(f, before, after, exists, w.sourceOld, w.id, w.sourceDir, w.stationary, context.OldID, context.NewID)
		}
	}
	_, err := updateFiberFile(path, w.id, func(f *Felt) error {
		if task != nil && task.BeforeSHA256 != "" {
			current, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			digest := moveDigest(current)
			if digest == task.AfterSHA256 {
				return nil
			}
			if digest != task.BeforeSHA256 {
				return fmt.Errorf("move rewrite conflict in %s: document changed after the recorded write intent", path)
			}
		}
		rewrite(f)
		return nil
	}, func(path string, original, updated []byte) error {
		if task != nil {
			beforeSHA, afterSHA := moveDigest(original), moveDigest(updated)
			if task.BeforeSHA256 == "" {
				task.BeforeSHA256, task.AfterSHA256 = beforeSHA, afterSHA
				if err := s.writeMoveJournal(journal); err != nil {
					return err
				}
			} else if task.BeforeSHA256 != beforeSHA || task.AfterSHA256 != afterSHA {
				return fmt.Errorf("move rewrite conflict in %s: write intent changed", path)
			}
		}
		return WriteFiberFile(path, updated)
	})
	if err != nil {
		return fmt.Errorf("writing file %s: %w", path, err)
	}
	return nil
}

// planOutsideRewrites plans the rewrites in the enclosing store's fibers
// outside this view. Addresses there are outer ids, so the move is lifted by
// this store's prefix; the outer resolvers see every outer id, the view's
// included, but only the fibers outside it are sources — the view's own were
// planned in its coordinates.
func (s *Storage) planOutsideRewrites(external *ExternalRefs, oldID, newID string) ([]pendingWrite, error) {
	prefix := external.Prefix()
	outer := &Storage{root: external.Root()}
	all, err := outer.List()
	if err != nil {
		return nil, err
	}
	outside := make([]*Felt, 0, len(all))
	for _, f := range all {
		if f.ID != prefix && !strings.HasPrefix(f.ID, prefix+"/") {
			outside = append(outside, f)
		}
	}
	absent, err := outer.AbsentNeighbors()
	if err != nil {
		return nil, err
	}
	return planMoveRewrites(outer.root, all, outside, nil, path.Join(prefix, oldID), path.Join(prefix, newID), absent)
}

// planMoveRewrites plans the file rewrites for sources when oldID moves to
// newID within the id space of all, the store at root.
func planMoveRewrites(root string, all, sources []*Felt, external *ExternalRefs, oldID, newID string, absent ...map[string]int) ([]pendingWrite, error) {
	oldIDs := make([]string, 0, len(all))
	newIDs := make([]string, 0, len(all))
	for _, f := range all {
		oldIDs = append(oldIDs, f.ID)
		remapped, _ := remapIDPrefix(f.ID, oldID, newID)
		newIDs = append(newIDs, remapped)
	}
	sort.Strings(oldIDs)
	sort.Strings(newIDs)
	before := newScopedIDResolverIn(oldIDs, external, absent...)
	after := newScopedIDResolverIn(newIDs, external, absent...)
	context := &moveRewriteContext{OldIDs: oldIDs, NewIDs: newIDs,
		OldID: oldID, NewID: newID, ExternalRoot: external.Root(), ExternalPrefix: external.Prefix(), AbsentNeighbors: before.absent,
		Existing: map[string]bool{}}
	var writes []pendingWrite
	for _, f := range sources {
		sourceNew, moved := remapIDPrefix(f.ID, oldID, newID)
		sourceDir := DocumentDir(f)
		stationary := moved && !documentPhysicallyMoved(root, oldID, f)
		exists := func(linked string) bool {
			var abs string
			if stationary {
				docPath := f.Path
				if docPath == "" {
					docPath = filepath.Join(root, filepath.FromSlash(f.ID), path.Base(f.ID)+FileExt)
				}
				if realDocDir, err := filepath.EvalSymlinks(filepath.Dir(docPath)); err == nil {
					if rel, relErr := filepath.Rel(filepath.FromSlash(sourceDir), filepath.FromSlash(linked)); relErr == nil {
						abs = filepath.Join(realDocDir, rel)
					}
				}
			}
			if abs == "" {
				abs = filepath.Join(root, filepath.FromSlash(linked))
			}
			if !isNonFiberDiskPath(abs) {
				return false
			}
			context.Existing[linked] = true
			return true
		}
		clone := *f
		clone.ID = sourceNew
		if !rewriteMovedFiber(&clone, before, after, exists, f.ID, sourceNew, sourceDir, stationary, oldID, newID) {
			continue
		}

		w := pendingWrite{id: sourceNew, path: f.Path, sourceOld: f.ID, sourceDir: sourceDir, stationary: stationary, context: context}
		if moved {
			w.path = ""
		}
		writes = append(writes, w)
	}
	return writes, nil
}

// documentPhysicallyMoved reports whether f's document sits physically inside
// the real directory oldRoot rather than behind a symlink whose target lies
// outside the moved subtree.
func documentPhysicallyMoved(root, oldID string, f *Felt) bool {
	oldRoot := filepath.Join(root, filepath.FromSlash(oldID))
	info, err := os.Lstat(oldRoot)
	if err != nil || info.Mode()&os.ModeSymlink != 0 {
		return false
	}
	realOldRoot, err := filepath.EvalSymlinks(oldRoot)
	if err != nil {
		return true
	}
	docPath := f.Path
	if docPath == "" {
		docPath = filepath.Join(root, filepath.FromSlash(f.ID), path.Base(f.ID)+FileExt)
	}
	realDocDir, err := filepath.EvalSymlinks(filepath.Dir(docPath))
	if err != nil {
		return true
	}
	return realDocDir == realOldRoot || strings.HasPrefix(realDocDir, realOldRoot+string(filepath.Separator))
}

// rewriteMovedFiber rewrites, in f, every reference whose meaning the move of
// oldID to newID would change: inputs.from, and the body's and the outcome's
// links to fibers and markdown links to files. The source sits at sourceOld
// before the move and sourceNew after it, its document in sourceDir before the
// move. exists says whether a file link, in id coordinates, reached a file or
// directory before the move. Planning and the journaled write both call it, so
// a replay rewrites what the plan saw.
//
// A relative markdown link that reaches an existing non-fiber file or
// directory on disk (such as ../../paper when project/paper/ holds main.tex)
// is a file link even when a fiber shares its basename, so it is carried with
// file-link geometry and left out of RewriteBodyRefs. Otherwise, a markdown
// link that spells a fiber reference resolving before the move is left to
// RewriteBodyRefs, and an unresolved ref-shaped path is carried only when it
// lands inside the moved subtree. File links are carried first, against the
// text as written.
func rewriteMovedFiber(f *Felt, before, after *scopedIDResolver, exists func(linked string) bool, sourceOld, sourceNew, sourceDir string, sourceStationary bool, oldID, newID string) bool {
	rewrite := func(target string) (string, bool) {
		return rewriteMovedRef(before, after, sourceOld, sourceNew, target, oldID, newID)
	}
	flowChanged := f.RewriteDataFlowRefs(func(ref string) (string, bool) {
		target, fragment := splitDataFlowRef(ref)
		next, ok := rewrite(target)
		if !ok {
			return ref, false
		}
		if fragment != "" {
			next += "." + fragment
		}
		return next, true
	})
	rewriteProse := func(text string) string {
		text, _, fileSpans := rewriteMarkdownPathsTracking(text, func(target string, ref *BodyRef) (string, bool, bool) {
			if sourceStationary {
				if ref != nil && sourceDir != "" && exists(path.Join(sourceDir, target)) {
					return "", false, true
				}
				return "", false, false
			}
			if ref != nil {
				linked := path.Join(sourceDir, target)
				if exists(linked) {
					next, changed := rewriteMovedFileLink(sourceDir, target, oldID, newID)
					return next, changed, true
				}
				if _, ok := before.ResolvePath(sourceOld, ref.Target); ok {
					return "", false, false
				}
				if _, inside := remapIDPrefix(linked, oldID, newID); !inside {
					return "", false, false
				}
			}
			next, changed := rewriteMovedFileLink(sourceDir, target, oldID, newID)
			return next, changed, false
		})
		text, _ = rewriteBodyRefsSkipping(text, func(site bodyRefSite) bool {
			if site.markdownTarget == "" {
				return false
			}
			for _, sp := range fileSpans {
				if site.start >= sp.start && site.start < sp.end {
					return true
				}
			}
			return false
		}, rewrite)
		return text
	}
	body, outcome := rewriteProse(f.Body), rewriteProse(f.Outcome)
	changed := flowChanged || body != f.Body || outcome != f.Outcome
	f.Body, f.Outcome = body, outcome
	return changed
}

// DocumentDir is the directory holding f's document, in id coordinates: the
// fiber's own directory in directory form, its parent's in bare form.
func DocumentDir(f *Felt) string {
	base := path.Base(f.ID)
	if filepath.Base(f.Path) == base+FileExt && filepath.Base(filepath.Dir(f.Path)) == base {
		return f.ID
	}
	if parent := ParentPath(f.ID); parent != "" {
		return parent
	}
	return "."
}

// rewriteMovedFileLink carries a relative markdown link to a file across the
// move of oldID to newID. The link resolves against sourceDir, the directory
// of the source's document before the move; the file it names moves with the
// subtree when it lies inside it, and the moved fiber's own document takes
// its new basename. A link is respelled, from the source's directory after
// the move, only when the file or the source moves and the spelling as
// written would no longer reach the file; every other link stays byte for
// byte. An unknown sourceDir leaves the link alone.
func rewriteMovedFileLink(sourceDir, target, oldID, newID string) (string, bool) {
	if sourceDir == "" {
		return "", false
	}
	oldFile := path.Join(sourceDir, target)
	file, fileMoves := remapIDPrefix(oldFile, oldID, newID)
	if oldFile == path.Join(oldID, path.Base(oldID)+FileExt) {
		file = path.Join(newID, path.Base(newID)+FileExt)
	}
	newDir, sourceMoves := remapIDPrefix(sourceDir, oldID, newID)
	if !fileMoves && !sourceMoves || path.Join(newDir, target) == file {
		return "", false
	}
	rel, err := filepath.Rel(filepath.FromSlash(newDir), filepath.FromSlash(file))
	if err != nil {
		return "", false
	}
	return filepath.ToSlash(rel), true
}

// rewriteMovedRef decides one reference's fate when oldID moves to newID. The
// source fiber sits at sourceOld before the move and sourceNew after it.
//
// A reference is rewritten only when its path resolved before the move and
// does not resolve by path to the same fiber after it — the same fiber being
// the one it named, at its new id if it moved. That covers a path into the
// moved subtree that the move leaves behind, and a path to a fiber that stays
// put but that the move would capture: [[x]] naming a/xy by prefix from a/sib
// comes to name a/x once x is nested under a, so it is pinned to a/xy. It
// leaves alone every spelling the move does not change — a bare slug or a
// suffix that still names its fiber uniquely, a scope-relative path that moved
// with its scope — as well as links that already resolved only by the
// basename rescue.
//
// The new spelling keeps the reference's shape where it can: a path written
// relative to a scope stays relative to that scope, and one written from the
// enclosing store's namespace stays in it. Failing that, it is the full id.
func rewriteMovedRef(before, after *scopedIDResolver, sourceOld, sourceNew, target, oldID, newID string) (string, bool) {
	target = cleanLookupID(target)
	resolved, ok := before.ResolvePath(sourceOld, target)
	if !ok {
		return "", false
	}
	destination, _ := remapIDPrefix(resolved, oldID, newID)
	if got, ok := after.ResolvePath(sourceNew, target); ok && got == destination {
		return "", false
	}

	var candidates []string
	if anchor, ok := strings.CutSuffix(resolved, "/"+target); ok {
		if rest, ok := strings.CutPrefix(destination, anchor+"/"); ok {
			candidates = append(candidates, rest)
		}
	} else if prefix := after.external.Prefix(); prefix != "" && target == prefix+"/"+resolved {
		candidates = append(candidates, prefix+"/"+destination)
	}
	for _, candidate := range candidates {
		if got, ok := after.ResolvePath(sourceNew, candidate); ok && got == destination {
			return candidate, true
		}
	}
	return destination, true
}
