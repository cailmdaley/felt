package felt

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"

	"github.com/cailmdaley/felt/internal/atomicfile"
)

// A move journal retains reference-resolution context rather than document
// images. Replaying it patches current documents and cannot restore an old body.
type moveJournal struct {
	OldID    string
	NewID    string
	Symlinks []moveSymlink `json:",omitempty"`
	Inside   moveRewriteGroup
	Outside  moveRewriteGroup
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
	ID           string
	Path         string
	SourceOld    string
	SourceDir    string
	Stationary   bool `json:",omitempty"`
	BeforeSHA256 string
	AfterSHA256  string
	Done         bool
}

func moveDigest(data []byte) string {
	digest := sha256.Sum256(data)
	return hex.EncodeToString(digest[:])
}

func (s *Storage) moveJournalPath() string { return filepath.Join(s.root, ".move-pending.json") }
func (s *Storage) saveMove(oldID, newID string, symlinks []moveSymlink, inside, outside []pendingWrite) error {
	convert := func(writes []pendingWrite) moveRewriteGroup {
		result := moveRewriteGroup{}
		for _, w := range writes {
			result.Context = w.context
			result.Writes = append(result.Writes, moveRewrite{ID: w.id, Path: w.path, SourceOld: w.sourceOld, SourceDir: w.sourceDir, Stationary: w.stationary})
		}
		return result
	}
	journal := &moveJournal{OldID: oldID, NewID: newID, Symlinks: symlinks, Inside: convert(inside), Outside: convert(outside)}
	return s.writeMoveJournal(journal)
}

func (s *Storage) writeMoveJournal(journal *moveJournal) error {
	data, err := json.Marshal(journal)
	if err != nil {
		return err
	}
	return atomicfile.Write(s.moveJournalPath(), data, 0644)
}
func (s *Storage) finishMove() error { return os.Remove(s.moveJournalPath()) }

// PendingMove returns the canonical endpoints of an unfinished move, or empty
// endpoints when no journal exists.
func (s *Storage) PendingMove() (string, string, error) {
	data, err := os.ReadFile(s.moveJournalPath())
	if os.IsNotExist(err) {
		return "", "", nil
	}
	if err != nil {
		return "", "", err
	}
	var journal moveJournal
	if err := json.Unmarshal(data, &journal); err != nil {
		return "", "", err
	}
	return journal.OldID, journal.NewID, nil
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

// An interrupted move is resumed by repeating the same move command. A different
// move is refused while its reference rewrites are pending.
func (s *Storage) recoverMove(oldID, newID string) (*MoveResult, bool, error) {
	data, err := os.ReadFile(s.moveJournalPath())
	if os.IsNotExist(err) {
		return nil, false, nil
	}
	if err != nil {
		return nil, true, err
	}
	var journal moveJournal
	if err := json.Unmarshal(data, &journal); err != nil {
		return nil, true, err
	}
	if journal.OldID != oldID || journal.NewID != newID {
		return nil, true, fmt.Errorf("unfinished move %s -> %s; repeat that move to finish its rewrites", journal.OldID, journal.NewID)
	}
	oldRoot := filepath.Join(s.root, filepath.FromSlash(oldID))
	newRoot := filepath.Join(s.root, filepath.FromSlash(newID))
	if _, err := os.Lstat(oldRoot); err == nil {
		if err := os.Rename(oldRoot, newRoot); err != nil {
			return nil, true, err
		}
	} else if !os.IsNotExist(err) {
		return nil, true, err
	}
	for _, sl := range journal.Symlinks {
		linkPath := newRoot
		if sl.Rel != "" {
			linkPath = filepath.Join(newRoot, filepath.FromSlash(sl.Rel))
		}
		if err := replaceSymlink(linkPath, sl.Target); err != nil {
			return nil, true, fmt.Errorf("updating symlink %s: %w", linkPath, err)
		}
	}
	// A leaf change also changes the fiber document's basename. Keep this
	// step replayable independently of the directory rename.
	if path.Base(oldID) != path.Base(newID) {
		oldDocument := filepath.Join(newRoot, path.Base(oldID)+".md")
		if _, err := os.Stat(oldDocument); err == nil {
			if err := os.Rename(oldDocument, s.Path(newID)); err != nil {
				return nil, true, err
			}
		} else if !os.IsNotExist(err) {
			return nil, true, err
		}
	}
	s.forgetWalk()
	result := &MoveResult{}
	for _, group := range []struct {
		rewrites *moveRewriteGroup
		ids      *[]string
	}{{&journal.Inside, &result.Rewritten}, {&journal.Outside, &result.Outside}} {
		for i := range group.rewrites.Writes {
			w := &group.rewrites.Writes[i]
			if !w.Done {
				if err := (pendingWrite{w.ID, w.Path, w.SourceOld, w.SourceDir, w.Stationary, group.rewrites.Context}).writeJournaled(s, w, &journal); err != nil {
					return result, true, fmt.Errorf("unfinished move; repeat %s -> %s: %w", oldID, newID, err)
				}
				w.Done = true
				if err := s.writeMoveJournal(&journal); err != nil {
					return result, true, err
				}
			}
			*group.ids = append(*group.ids, w.ID)
		}
		sort.Strings(*group.ids)
	}
	if err := s.finishMove(); err != nil {
		return result, true, err
	}
	return result, true, s.pruneEmptyDirs(filepath.Dir(oldRoot))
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
