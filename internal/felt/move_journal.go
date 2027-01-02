package felt

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"sort"
	"strings"

	"github.com/cailmdaley/felt/internal/atomicfile"
)

// A move journal retains reference-resolution context rather than document
// images. Replaying it patches current documents and cannot restore an old body.
type moveJournal struct {
	OldID string
	NewID string
	// Destination is the resolved .felt of the store NewID is in, and
	// DestinationStore its name, when the move leaves this one.
	Destination      string `json:",omitempty"`
	DestinationStore string `json:",omitempty"`

	Symlinks   []moveSymlink   `json:",omitempty"`
	GitTracked *moveGitTracked `json:",omitempty"`
	Inside     moveRewriteGroup
	Outside    moveRewriteGroup
	// Stores holds the store:path references rewritten in any named store.
	Stores moveRewriteGroup
}

// moveGitTracked records destination paths (relative to Repo) of files that
// were tracked in git before the move and match .gitignore at their new path.
// Re-marking them with `git add -N -f` keeps `git add .felt` from dropping them.
type moveGitTracked struct {
	Repo  string
	Paths []string
}

// moveSymlink records a relative symlink in the moved subtree whose target lies
// outside the subtree and must be rewritten for its new depth after the move.
// Rel is "" when the moved root itself is a symlink.
type moveSymlink struct {
	Rel    string
	Target string
}
type moveRewriteGroup struct {
	Context *moveRewriteContext
	Writes  []moveRewrite
}
type moveRewrite struct {
	ID         string
	Path       string
	SourceOld  string
	SourceDir  string
	Stationary bool `json:",omitempty"`
	// Targets, when set, is the whole rewrite: old spelling to new.
	Targets      map[string]string `json:",omitempty"`
	BeforeSHA256 string
	AfterSHA256  string
	Done         bool
}

func moveDigest(data []byte) string {
	digest := sha256.Sum256(data)
	return hex.EncodeToString(digest[:])
}

func (s *Storage) moveJournalPath() string { return filepath.Join(s.root, ".move-pending.json") }
func newMoveJournal(oldID, newID string, symlinks []moveSymlink, gitTracked *moveGitTracked, inside, outside, stores []pendingWrite) *moveJournal {
	convert := func(writes []pendingWrite) moveRewriteGroup {
		result := moveRewriteGroup{}
		for _, w := range writes {
			result.Context = w.context
			result.Writes = append(result.Writes, moveRewrite{ID: w.id, Path: w.path, SourceOld: w.sourceOld, SourceDir: w.sourceDir, Stationary: w.stationary, Targets: w.targets})
		}
		return result
	}
	return &moveJournal{OldID: oldID, NewID: newID, Symlinks: symlinks, GitTracked: gitTracked,
		Inside: convert(inside), Outside: convert(outside), Stores: convert(stores)}
}

func (s *Storage) writeMoveJournal(journal *moveJournal) error {
	data, err := json.Marshal(journal)
	if err != nil {
		return err
	}
	return atomicfile.Write(s.moveJournalPath(), data, 0644)
}
func (s *Storage) finishMove() error { return os.Remove(s.moveJournalPath()) }

// PendingMove is an unfinished move. Store names the store NewID is in when
// the move leaves the one that holds its journal.
type PendingMove struct {
	OldID string
	NewID string
	Store string
}

func (p *PendingMove) refusal() error {
	if p.Store != "" {
		return fmt.Errorf("unfinished move %s -> %s; run felt recover-move in the store it left to finish its rewrites", p.OldID, StoreRef(p.Store, p.NewID))
	}
	return fmt.Errorf("unfinished move %s -> %s; repeat that move to finish its rewrites", p.OldID, p.NewID)
}

// PendingMove returns the unfinished move recorded in this store, or nil.
func (s *Storage) PendingMove() (*PendingMove, error) {
	journal, err := s.readMoveJournal()
	if journal == nil || err != nil {
		return nil, err
	}
	return &PendingMove{journal.OldID, journal.NewID, journal.DestinationStore}, nil
}

// refusePendingMoves refuses a move while s or any named store on this machine
// has one unfinished: its recorded rewrites name documents by path, in every
// store, and another move would carry those away from it.
func (s *Storage) refusePendingMoves() error {
	if pending, err := s.PendingMove(); err != nil {
		return err
	} else if pending != nil {
		return pending.refusal()
	}
	for _, peer := range s.Peers() {
		if pending, err := peer.Storage.PendingMove(); err != nil {
			return fmt.Errorf("store %s: %w", peer.Name, err)
		} else if pending != nil {
			return fmt.Errorf("store %s: %w", peer.Name, pending.refusal())
		}
	}
	return nil
}

func (s *Storage) readMoveJournal() (*moveJournal, error) {
	data, err := os.ReadFile(s.moveJournalPath())
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var journal moveJournal
	if err := json.Unmarshal(data, &journal); err != nil {
		return nil, err
	}
	return &journal, nil
}

// RecoverMove finishes the move recorded in this store's journal.
func (s *Storage) RecoverMove() (*MoveResult, error) {
	unlock, err := LockFiberFile(s.moveJournalPath())
	if err != nil {
		return nil, err
	}
	defer unlock()
	journal, err := s.readMoveJournal()
	if err != nil {
		return nil, err
	}
	if journal == nil {
		return nil, fmt.Errorf("no pending move in this store")
	}
	return s.resumeMove(journal)
}

// AbandonMove removes only the recovery journal. It neither rolls back the
// subtree nor edits references; the caller takes responsibility for those.
func (s *Storage) AbandonMove() error {
	unlock, err := LockFiberFile(s.moveJournalPath())
	if err != nil {
		return err
	}
	defer unlock()
	return s.finishMove()
}

// recoverMove resumes the interrupted move that oldID -> newID repeats. A
// different move is refused while its reference rewrites are pending.
func (s *Storage) recoverMove(oldID, newID string) (*MoveResult, bool, error) {
	journal, err := s.readMoveJournal()
	if journal == nil || err != nil {
		return nil, err != nil, err
	}
	if journal.OldID != oldID || journal.NewID != newID || journal.Destination != "" {
		return nil, true, (&PendingMove{journal.OldID, journal.NewID, journal.DestinationStore}).refusal()
	}
	result, err := s.resumeMove(journal)
	return result, true, err
}

// resumeMove takes a journaled move from wherever it stopped to its end. Each
// step is a no-op once done.
func (s *Storage) resumeMove(journal *moveJournal) (*MoveResult, error) {
	oldID, newID := journal.OldID, journal.NewID
	dest := s
	if journal.Destination != "" {
		dest = &Storage{root: journal.Destination}
	}
	oldRoot := filepath.Join(s.root, filepath.FromSlash(oldID))
	newRoot := filepath.Join(dest.root, filepath.FromSlash(newID))
	if _, err := os.Lstat(oldRoot); err == nil {
		if _, dstErr := os.Lstat(newRoot); dstErr == nil {
			// A cross-device move can finish renaming into newRoot and be
			// interrupted before removing oldRoot.
			if err := os.RemoveAll(oldRoot); err != nil {
				return nil, err
			}
		} else if os.IsNotExist(dstErr) {
			if err := movePath(oldRoot, newRoot); err != nil {
				return nil, err
			}
		} else {
			return nil, dstErr
		}
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	for _, sl := range journal.Symlinks {
		linkPath := newRoot
		if sl.Rel != "" {
			linkPath = filepath.Join(newRoot, filepath.FromSlash(sl.Rel))
		}
		if err := replaceSymlink(linkPath, sl.Target); err != nil {
			return nil, fmt.Errorf("updating symlink %s: %w", linkPath, err)
		}
	}
	// A leaf change also changes the fiber document's basename. Keep this
	// step replayable independently of the directory rename.
	if path.Base(oldID) != path.Base(newID) {
		oldDocument := filepath.Join(newRoot, path.Base(oldID)+".md")
		if _, err := os.Stat(oldDocument); err == nil {
			if err := os.Rename(oldDocument, dest.Path(newID)); err != nil {
				return nil, err
			}
		} else if !os.IsNotExist(err) {
			return nil, err
		}
	}
	if err := restoreGitTrackedIgnored(journal.GitTracked); err != nil {
		return nil, err
	}
	s.forgetWalk()
	result := &MoveResult{}
	for _, group := range []struct {
		rewrites *moveRewriteGroup
		ids      *[]string
	}{{&journal.Inside, &result.Rewritten}, {&journal.Outside, &result.Outside}, {&journal.Stores, &result.Stores}} {
		for i := range group.rewrites.Writes {
			w := &group.rewrites.Writes[i]
			if !w.Done {
				if err := (pendingWrite{w.ID, w.Path, w.SourceOld, w.SourceDir, w.Stationary, group.rewrites.Context, w.Targets}).writeJournaled(s, w, journal); err != nil {
					return result, fmt.Errorf("%w: %w", (&PendingMove{oldID, newID, journal.DestinationStore}).refusal(), err)
				}
				w.Done = true
				if err := s.writeMoveJournal(journal); err != nil {
					return result, err
				}
			}
			*group.ids = append(*group.ids, w.ID)
		}
		sort.Strings(*group.ids)
	}
	if err := s.finishMove(); err != nil {
		return result, err
	}
	return result, s.pruneEmptyDirs(filepath.Dir(oldRoot))
}

// planMovedSymlinks finds every relative symlink at or inside oldRoot whose
// target lies outside oldRoot and whose relative path changes at newRoot.
func planMovedSymlinks(oldRoot, newRoot string) ([]moveSymlink, error) {
	absOld, err := filepath.Abs(oldRoot)
	if err != nil {
		return nil, err
	}
	absNew, err := filepath.Abs(newRoot)
	if err != nil {
		return nil, err
	}
	info, err := os.Lstat(absOld)
	if err != nil {
		return nil, err
	}
	var rewrites []moveSymlink
	checkLink := func(oldLink, newLink, rel string) error {
		target, err := os.Readlink(oldLink)
		if err != nil {
			return err
		}
		if filepath.IsAbs(target) || filepath.Dir(oldLink) == filepath.Dir(newLink) {
			return nil
		}
		absTarget := filepath.Clean(filepath.Join(filepath.Dir(oldLink), target))
		if rel != "" && (absTarget == absOld || strings.HasPrefix(absTarget, absOld+string(filepath.Separator))) {
			return nil
		}
		newTarget, err := filepath.Rel(filepath.Dir(newLink), absTarget)
		if err != nil {
			return err
		}
		if newTarget != target {
			rewrites = append(rewrites, moveSymlink{Rel: filepath.ToSlash(rel), Target: newTarget})
		}
		return nil
	}
	if info.Mode()&os.ModeSymlink != 0 {
		if err := checkLink(absOld, absNew, ""); err != nil {
			return nil, err
		}
		return rewrites, nil
	}
	err = filepath.WalkDir(absOld, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.Type()&fs.ModeSymlink == 0 {
			return nil
		}
		rel, err := filepath.Rel(absOld, p)
		if err != nil {
			return err
		}
		return checkLink(p, filepath.Join(absNew, rel), rel)
	})
	return rewrites, err
}

func replaceSymlink(linkPath, target string) error {
	if existing, err := os.Readlink(linkPath); err == nil && existing == target {
		return nil
	}
	tmp, err := os.CreateTemp(filepath.Dir(linkPath), ".felt-symlink-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	_ = tmp.Close()
	if err := os.Remove(tmpPath); err != nil {
		return err
	}
	if err := os.Symlink(target, tmpPath); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, linkPath); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

// planTrackedIgnoredMove finds files under oldRoot that are tracked in git and
// match .gitignore at their moved path under newRoot, in the repository there.
// sameRepo reports that it is the one they leave. A store outside git returns
// nil.
func planTrackedIgnoredMove(oldRoot, newRoot, oldID, newID string) (ignoredThere *moveGitTracked, sameRepo bool) {
	realOldParent, err := filepath.EvalSymlinks(filepath.Dir(oldRoot))
	if err != nil {
		return nil, false
	}
	realNewParent, err := filepath.EvalSymlinks(filepath.Dir(newRoot))
	if err != nil {
		return nil, false
	}
	repoTop, ok := gitRepoTop(realOldParent)
	if !ok {
		return nil, false
	}
	newRepoTop, ok := gitRepoTop(realNewParent)
	if !ok {
		return nil, false
	}
	oldAbs := filepath.Join(realOldParent, filepath.Base(oldRoot))
	newAbs := filepath.Join(realNewParent, filepath.Base(newRoot))
	oldRel, err := filepath.Rel(repoTop, oldAbs)
	if err != nil || strings.HasPrefix(oldRel, "..") {
		return nil, false
	}
	newRel, err := filepath.Rel(newRepoTop, newAbs)
	if err != nil || strings.HasPrefix(newRel, "..") {
		return nil, false
	}
	oldSlash := filepath.ToSlash(oldRel)
	newSlash := filepath.ToSlash(newRel)

	lsCmd := exec.Command("git", "-C", repoTop, "-c", "core.quotePath=false", "ls-files", "-z", "--", oldSlash)
	trackedOut, err := lsCmd.Output()
	if err != nil || len(trackedOut) == 0 {
		return nil, false
	}

	oldBase := path.Base(oldID)
	newBase := path.Base(newID)
	var destPaths []string
	for _, raw := range bytes.Split(trackedOut, []byte{0}) {
		if len(raw) == 0 {
			continue
		}
		p := string(raw)
		var dst string
		switch {
		case p == oldSlash:
			dst = newSlash
		case strings.HasPrefix(p, oldSlash+"/"):
			suffix := p[len(oldSlash)+1:]
			if oldBase != newBase && suffix == oldBase+FileExt {
				suffix = newBase + FileExt
			}
			dst = newSlash + "/" + suffix
		default:
			continue
		}
		destPaths = append(destPaths, dst)
	}
	if len(destPaths) == 0 {
		return nil, false
	}

	var stdin bytes.Buffer
	for _, dst := range destPaths {
		stdin.WriteString(dst)
		stdin.WriteByte(0)
	}
	checkCmd := exec.Command("git", "-C", newRepoTop, "check-ignore", "--no-index", "-z", "--stdin")
	checkCmd.Stdin = &stdin
	ignoredOut, err := checkCmd.Output()
	if err != nil || len(ignoredOut) == 0 {
		return nil, false
	}
	var ignored []string
	for _, raw := range bytes.Split(ignoredOut, []byte{0}) {
		if len(raw) > 0 {
			ignored = append(ignored, string(raw))
		}
	}
	if len(ignored) == 0 {
		return nil, false
	}
	sort.Strings(ignored)
	return &moveGitTracked{Repo: newRepoTop, Paths: ignored}, newRepoTop == repoTop
}

func gitRepoTop(dir string) (string, bool) {
	out, err := exec.Command("git", "-C", dir, "rev-parse", "--show-toplevel").Output()
	if err != nil {
		return "", false
	}
	top, err := filepath.EvalSymlinks(strings.TrimSuffix(string(out), "\n"))
	if err != nil {
		return "", false
	}
	return top, true
}

func restoreGitTrackedIgnored(tracked *moveGitTracked) error {
	if tracked == nil || len(tracked.Paths) == 0 {
		return nil
	}
	var present []string
	for _, rel := range tracked.Paths {
		if _, err := os.Lstat(filepath.Join(tracked.Repo, filepath.FromSlash(rel))); err == nil {
			present = append(present, rel)
		}
	}
	const batchSize = 200
	for start := 0; start < len(present); start += batchSize {
		end := min(start+batchSize, len(present))
		args := append([]string{"-C", tracked.Repo, "add", "-N", "-f", "--"}, present[start:end]...)
		if out, err := exec.Command("git", args...).CombinedOutput(); err != nil {
			return fmt.Errorf("preserving tracked gitignored files: %w (%s)", err, strings.TrimSpace(string(out)))
		}
	}
	return nil
}
