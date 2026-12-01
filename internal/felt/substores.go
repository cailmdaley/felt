package felt

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"syscall"
)

// ScanSubstoreLinks lists every symlink under root, the way
// `find -P root -maxdepth maxDepth -type l` does: root is depth 0, links at
// depths 1..maxDepth are returned, and no symlink is ever descended. root is
// an already-resolved directory; the caller resolves any symlink leading to
// it. `.git` directories are skipped. Directories are read concurrently with
// os.ReadDir, whose directory-entry types classify entries without a stat per
// file; where the filesystem reports no type, os.ReadDir lstats the entry
// itself.
//
// A subdirectory that vanishes mid-walk is skipped; one denied by permissions
// is skipped and returned in unreadable. Any other read failure, of root or of
// a subdirectory, is an error, so a transient filesystem fault is retried
// rather than mistaken for an empty tree. Both lists are sorted.
func ScanSubstoreLinks(root string, maxDepth int) (links, unreadable []string, err error) {
	if maxDepth < 1 {
		return nil, nil, fmt.Errorf("max depth %d: must be at least 1", maxDepth)
	}
	type result struct {
		entries []os.DirEntry
		err     error
	}
	level := []string{root}
	for depth := 0; depth < maxDepth && len(level) > 0; depth++ {
		results := make([]result, len(level))
		var wg sync.WaitGroup
		jobs := make(chan int)
		for range min(8, storageReadWorkers(), len(level)) {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for i := range jobs {
					results[i].entries, results[i].err = os.ReadDir(level[i])
				}
			}()
		}
		for i := range level {
			jobs <- i
		}
		close(jobs)
		wg.Wait()

		var next []string
		for i, dir := range level {
			switch err := results[i].err; {
			case err == nil:
			case depth == 0:
				return nil, nil, err
			case errors.Is(err, os.ErrNotExist), errors.Is(err, syscall.ENOTDIR):
				continue
			case errors.Is(err, os.ErrPermission):
				unreadable = append(unreadable, dir)
				continue
			default:
				return nil, nil, err
			}
			for _, entry := range results[i].entries {
				path := filepath.Join(dir, entry.Name())
				switch {
				case entry.Type()&os.ModeSymlink != 0:
					links = append(links, path)
				case entry.IsDir() && entry.Name() != ".git" && depth+1 < maxDepth:
					next = append(next, path)
				}
			}
		}
		level = next
	}
	sort.Strings(links)
	sort.Strings(unreadable)
	return links, unreadable, nil
}
