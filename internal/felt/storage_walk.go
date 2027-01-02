package felt

import (
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
)

func (s *Storage) pathInStore(filePath string) bool {
	root := filepath.Clean(s.root)
	filePath = filepath.Clean(filePath)
	rel, err := filepath.Rel(root, filePath)
	return err == nil && rel != "." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && rel != ".."
}

func (s *Storage) listFiberFiles() ([]fiberFile, error) {
	files, _, err := s.walkStore()
	return files, err
}

// looseFile is a markdown file the walk passed over: it sits below a walk
// tier's root and its stem differs from its directory's name, so it is not
// any fiber's own `<slug>.md`. Companion notes and stray fibers both take this
// shape; strayFibersIn tells them apart by content. A file whose path in the
// store — mount points included — has a hidden segment (an editor's
// `.trash/`, say) is never collected.
type looseFile struct {
	path    string // on-disk path
	rel     string // slash-separated path in the store's logical namespace
	symlink bool   // the file itself is a symlink
}

// hiddenPath reports whether any segment of a slash-separated store path is
// hidden.
func hiddenPath(rel string) bool {
	return strings.HasPrefix(rel, ".") || strings.Contains(rel, "/.")
}

// walkStore walks the store once, returning the fiber files and the loose
// markdown files beside them.
func (s *Storage) walkStore() ([]fiberFile, []looseFile, error) {
	if s.cacheDir != "" {
		snap, err := s.loadStoreSnapshot(false)
		if err != nil {
			return nil, nil, err
		}
		if !s.memoWalk {
			defer snap.close()
		}
		return snap.fiberFiles(), snap.loose, nil
	}
	if !s.memoWalk {
		return s.walkStoreOnce()
	}
	s.walkMu.Lock()
	defer s.walkMu.Unlock()
	if s.walk == nil {
		files, loose, err := s.walkStoreOnce()
		if err != nil {
			return nil, nil, err
		}
		s.walk = &storeWalk{files: files, loose: loose}
	}
	return s.walk.files, s.walk.loose, nil
}

type storeWalk struct {
	files []fiberFile
	loose []looseFile
}

type tierDirectory struct {
	entries []os.DirEntry
	err     error
}

func readTierDirectories(root string) map[string]tierDirectory {
	byDir := make(map[string]tierDirectory)
	level := []string{root}
	for len(level) > 0 {
		results := make([]tierDirectory, len(level))
		parallelFileWork(len(level), func(i int) {
			results[i].entries, results[i].err = os.ReadDir(level[i])
		})
		var next []string
		for i, result := range results {
			byDir[level[i]] = result
			if result.err != nil {
				continue
			}
			for _, entry := range result.entries {
				if entry.IsDir() {
					next = append(next, filepath.Join(level[i], entry.Name()))
				}
			}
		}
		level = next
	}
	return byDir
}

func (s *Storage) walkStoreOnce() ([]fiberFile, []looseFile, error) {
	if s.cacheDir != "" {
		snap, err := s.loadStoreSnapshotOnce(false)
		if err != nil {
			return nil, nil, err
		}
		defer snap.close()
		return snap.fiberFiles(), snap.loose, nil
	}
	// Resolve symlinks on the root so WalkDir descends into symlinked .felt/ dirs.
	rootResolved, err := filepath.EvalSymlinks(s.root)
	if err != nil {
		return nil, nil, fmt.Errorf("resolving .felt path: %w", err)
	}
	var files []fiberFile
	var loose []looseFile
	visited := map[string]struct{}{}

	// walkFn walks one tier of the felt tree, recursing through any symlinked
	// subdirectory. `walkBase` is the absolute, symlinks-resolved root of this
	// tier; ids are computed relative to it so they stay clean even when the
	// symlink target lives outside `rootResolved` — the case where a
	// subdirectory of this store is a symlink into a foreign `.felt/`
	// elsewhere on disk (a "mounted" sub-store).
	//
	// `idPrefix` carries the symlink's logical position in the outer tree
	// (e.g. `projects/foo/`), and is prepended to inner-relative ids so
	// they surface in the outer namespace as `projects/foo/<inner>` instead
	// of leaking the resolved absolute path through filepath.Rel as
	// `../../<somewhere>/...`. The convention matches how regular
	// directories work: the path you place a symlink at *is* its name in
	// the outer namespace.
	//
	// `within` holds the roots of the tiers the walk is inside. Below the first,
	// a link back into any of them is not followed: a mounted store gives its
	// host's fibers no second address, and cannot chain links between its own
	// directories into a walk that grows with the square of their number.
	var walkFn func(walkBase, idPrefix string, within []string) error
	// walkDirFn flattens one tier's concurrently read directory snapshots in
	// sequential DFS order. Each snapshot keeps sibling entries together, so
	// report.html detection reuses the listing rather than statting each fiber.
	var walkDirFn func(dir, walkBaseResolved, idPrefix string, within []string, entriesByDir map[string]tierDirectory) error
	walkDirFn = func(dir, walkBaseResolved, idPrefix string, within []string, entriesByDir map[string]tierDirectory) error {
		directory, ok := entriesByDir[dir]
		if !ok {
			return fmt.Errorf("directory %s was not read", dir)
		}
		if directory.err != nil {
			// Another account's directory behind a link holds nothing this one
			// can list, and must not fail the store that links it.
			if idPrefix != "" && errors.Is(directory.err, os.ErrPermission) {
				return nil
			}
			return directory.err
		}
		entries := directory.entries
		reportName := companionName(entries)
		for _, d := range entries {
			fullPath := filepath.Join(dir, d.Name())
			// Symlinked subdirectory: capture its logical position relative to
			// walkBaseResolved before resolving, so the recursive walk lifts
			// every inner id back into the outer namespace.
			if d.Type()&os.ModeSymlink != 0 {
				target, err := filepath.EvalSymlinks(fullPath)
				if err != nil {
					continue // skip broken symlinks
				}
				info, err := os.Stat(target)
				if err != nil {
					continue
				}
				if info.IsDir() {
					back := idPrefix != "" && slices.ContainsFunc(within, func(base string) bool { return holdsPath(base, target) })
					if back || !insideFeltDir(target) {
						continue
					}
					inner, err := filepath.Rel(walkBaseResolved, fullPath)
					if err != nil {
						continue
					}
					nextPrefix := path.Join(idPrefix, filepath.ToSlash(inner))
					if err := walkFn(target, nextPrefix, within); err != nil {
						return err
					}
					continue
				}
				if !readableFile(info) {
					continue
				}
				// Symlink to a regular file (e.g. a fiber .md symlinked in from
				// elsewhere): fall through to the normal file handling below.
			}
			if d.IsDir() {
				if err := walkDirFn(fullPath, walkBaseResolved, idPrefix, within, entriesByDir); err != nil {
					return err
				}
				continue
			}
			if !strings.HasSuffix(d.Name(), FileExt) {
				continue
			}
			// A file is named by where it sits in this tier — a symlinked file
			// included, exactly as a symlinked directory is named by where it is
			// placed — then lifted into the outer namespace by the tier's
			// prefix. The walk only descends real directories under the
			// resolved tier root, so the relative path is always clean.
			rel, err := filepath.Rel(walkBaseResolved, fullPath)
			if err != nil {
				return err
			}
			id, entryPoint, ok := fiberIDFromRelativePath(rel)
			if !ok {
				if logical := path.Join(idPrefix, filepath.ToSlash(rel)); !hiddenPath(logical) {
					loose = append(loose, looseFile{path: fullPath, rel: logical, symlink: d.Type()&os.ModeSymlink != 0})
				}
				continue
			}
			if idPrefix != "" {
				id = path.Join(idPrefix, id)
				// Crossing a symlink into a sub-store means this file is never
				// the *outer* entry-point fiber — the entry-point shape only
				// applies at the root the user is asking about.
				entryPoint = false
			}
			var reportPath string
			if reportName != "" {
				reportPath = filepath.Join(dir, reportName)
			}
			files = append(files, fiberFile{id: id, path: fullPath, canonical: d.Type()&os.ModeSymlink == 0, entryPoint: entryPoint, reportPath: reportPath})
		}
		return nil
	}
	walkFn = func(walkBase, idPrefix string, within []string) error {
		walkBaseResolved, err := filepath.EvalSymlinks(walkBase)
		if err != nil {
			return nil // skip unresolvable roots
		}
		if _, seen := visited[walkBaseResolved]; seen {
			return nil
		}
		visited[walkBaseResolved] = struct{}{}
		entriesByDir := readTierDirectories(walkBaseResolved)
		within = append(slices.Clone(within), walkBaseResolved)
		return walkDirFn(walkBaseResolved, walkBaseResolved, idPrefix, within, entriesByDir)
	}
	if err := walkFn(rootResolved, "", nil); err != nil {
		return nil, nil, fmt.Errorf("walking .felt directory: %w", err)
	}
	return files, loose, nil
}

// insideFeltDir reports whether a resolved directory is a `.felt` or inside
// one. The walk follows a directory link only there: a link to anywhere else
// (`/`, a data directory) mounts no fibers, and whoever can write to a shared
// store can commit one.
func insideFeltDir(dir string) bool {
	return slices.Contains(strings.Split(filepath.ToSlash(dir), "/"), DirName)
}

// readableFile reports whether a link's target is a file with an end. The
// kernel's endless and blocking files (`/proc/self/pagemap`) call themselves
// regular and zero bytes long; an empty file is no fiber either.
func readableFile(info os.FileInfo) bool {
	return info.Mode().IsRegular() && info.Size() > 0
}

// holdsPath reports whether path is dir or inside it; both are resolved.
func holdsPath(dir, path string) bool {
	return path == dir || strings.HasPrefix(path, dir+string(filepath.Separator))
}

// fiberIDFromRelativePath returns (id, entryPoint, ok). entryPoint is true
// when the file is a bare `<slug>.md` at the `.felt/` root — the shape the
// project-level root fiber takes.
func fiberIDFromRelativePath(rel string) (string, bool, bool) {
	rel = filepath.Clean(rel)
	dir := filepath.Dir(rel)
	base := strings.TrimSuffix(filepath.Base(rel), FileExt)
	if dir == "." {
		return base, true, true
	}
	if filepath.Base(dir) != base {
		return "", false, false
	}
	return filepath.ToSlash(dir), false, true
}
