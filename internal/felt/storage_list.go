package felt

import (
	"errors"
	"fmt"

	"os"
	"path"
	"path/filepath"
	"slices"

	"strings"
	"sync"
	"syscall"
)

// List returns all felts in the storage.
func (s *Storage) List() ([]*Felt, error) {
	return s.listWithModeHavingFrontmatterFields(ParseFull, false, nil)
}

// ListHavingFrontmatterFields returns, with full content, the felts whose raw
// frontmatter contains every requested top-level key (all felts when fields is
// empty), with modification times when includeModTime. Other fibers cost a
// frontmatter read, not a full parse.
func (s *Storage) ListHavingFrontmatterFields(fields []string, includeModTime bool) ([]*Felt, error) {
	return s.listWithModeHavingFrontmatterFields(ParseFull, includeModTime, fields)
}

// ListMetadata returns all felts with frontmatter only.
func (s *Storage) ListMetadata() ([]*Felt, error) {
	return s.listWithModeHavingFrontmatterFields(ParseMetadataOnly, false, nil)
}

// ListMetadataHavingFrontmatterFields returns metadata for fibers whose raw
// frontmatter contains all requested top-level keys. It is a narrow listing
// path for machine consumers that need only one namespace and should not pay a
// full YAML parse for unrelated fibers.
func (s *Storage) ListMetadataHavingFrontmatterFields(fields []string) ([]*Felt, error) {
	return s.listWithModeHavingFrontmatterFields(ParseMetadataOnly, false, fields)
}

// ListMetadataWithModTime returns metadata plus file modification times.
func (s *Storage) ListMetadataWithModTime() ([]*Felt, error) {
	return s.listWithModeHavingFrontmatterFields(ParseMetadataOnly, true, nil)
}

// ListMetadataWithModTimeHavingFrontmatterFields returns metadata plus file
// modification times for fibers whose raw frontmatter contains all requested
// top-level keys.
func (s *Storage) ListMetadataWithModTimeHavingFrontmatterFields(fields []string) ([]*Felt, error) {
	return s.listWithModeHavingFrontmatterFields(ParseMetadataOnly, true, fields)
}

// ListMetadataByIDs reads named fibers directly, without walking the store.
// Results retain first appearance in ids; duplicate ids are read once.
func (s *Storage) ListMetadataByIDs(ids, fields []string, includeModTime bool) ([]*Felt, error) {
	return s.listMetadataByIDs(ids, fields, includeModTime, os.ReadDir)
}

func (s *Storage) listMetadataByIDs(ids, fields []string, includeModTime bool, readDir func(string) ([]os.DirEntry, error)) ([]*Felt, error) {
	unique := make([]string, 0, len(ids))
	seen := make(map[string]struct{}, len(ids))
	for _, rawID := range ids {
		id := strings.TrimSuffix(rawID, "\r")
		if strings.TrimSpace(id) == "" || id == "." || filepath.IsAbs(id) || path.IsAbs(id) || id != path.Clean(id) || !validLookupID(id) {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		unique = append(unique, id)
	}

	cache := &directoryEntriesCache{dirs: make(map[string]*directoryEntriesResult), readDir: readDir}
	filesByID := make([]fiberFile, len(unique))
	found := make([]bool, len(unique))
	parallelFileWork(len(unique), func(i int) {
		file, ok := s.resolveFiberFile(unique[i], cache)
		filesByID[i], found[i] = file, ok
	})
	files := make([]fiberFile, 0, len(unique))
	for i, file := range filesByID {
		if found[i] {
			files = append(files, file)
		}
	}
	return s.listFilesWith(files, includeModTime, func(file fiberFile) (*Felt, error) {
		return s.readFileHavingFields(file, ParseMetadataOnly, fields)
	})
}

type directoryEntriesResult struct {
	ready chan struct{}
	names map[string]struct{}
	err   error
}

type directoryEntriesCache struct {
	mu      sync.Mutex
	dirs    map[string]*directoryEntriesResult
	readDir func(string) ([]os.DirEntry, error)
}

// CompanionNames are a fiber's companion page names; the first present beside
// its markdown file is its page.
var CompanionNames = []string{"tapestry.html", "artifact.html", "report.html"}

// CompanionPath is the companion page in dir, or "" when it holds none.
func CompanionPath(dir string) string {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return ""
	}
	if name := companionName(entries); name != "" {
		return filepath.Join(dir, name)
	}
	return ""
}

func companionName(entries []os.DirEntry) string {
	for _, name := range CompanionNames {
		for _, entry := range entries {
			if !entry.IsDir() && entry.Name() == name {
				return name
			}
		}
	}
	return ""
}

// hasEntry shares each parent listing across concurrent ID resolutions.
func (c *directoryEntriesCache) hasEntry(dir, name string) bool {
	key := filepath.Clean(dir)
	c.mu.Lock()
	result, ok := c.dirs[key]
	if !ok {
		result = &directoryEntriesResult{ready: make(chan struct{})}
		c.dirs[key] = result
	}
	c.mu.Unlock()
	if !ok {
		entries, err := c.readDir(key)
		result.err = err
		if err == nil {
			result.names = make(map[string]struct{}, len(entries))
			for _, entry := range entries {
				result.names[entry.Name()] = struct{}{}
			}
		}
		close(result.ready)
	} else {
		<-result.ready
	}
	if result.err != nil {
		return false
	}
	_, exists := result.names[name]
	return exists
}

func (s *Storage) resolveFiberFile(id string, cache *directoryEntriesCache) (fiberFile, bool) {
	slug := path.Base(id)
	if !strings.Contains(id, "/") {
		if file, ok := existingExactFile(s.root, slug+FileExt, cache); ok {
			return s.fiberFileWithReport(id, file, true, cache)
		}
	}
	directoryForm := filepath.Join(filepath.FromSlash(id), slug+FileExt)
	if file, ok := existingExactFile(s.root, directoryForm, cache); ok {
		return s.fiberFileWithReport(id, file, false, cache)
	}
	if strings.Contains(id, "/") {
		parent := filepath.FromSlash(path.Dir(id))
		bare := filepath.Join(parent, slug+FileExt)
		if file, ok := existingExactFile(s.root, bare, cache); ok {
			mount := filepath.Join(s.root, parent)
			if info, err := os.Lstat(mount); err == nil && info.Mode()&os.ModeSymlink != 0 && exactPathFrom(s.root, parent, cache) {
				return s.fiberFileWithReport(id, file, false, cache)
			}
		}
	}
	return fiberFile{}, false
}

func (s *Storage) fiberFileWithReport(id, filePath string, entryPoint bool, cache *directoryEntriesCache) (fiberFile, bool) {
	if _, err := filepath.EvalSymlinks(filePath); err != nil {
		return fiberFile{}, false
	}
	reportDir, err := filepath.EvalSymlinks(filepath.Dir(filePath))
	if err != nil {
		return fiberFile{}, false
	}
	reportName := ""
	for _, name := range CompanionNames {
		if _, err := os.Lstat(filepath.Join(reportDir, name)); err == nil && cache.hasEntry(reportDir, name) {
			reportName = name
			break
		}
	}
	reportPath := filepath.Join(reportDir, reportName)
	if reportName == "" {
		reportPath = ""
	}
	return fiberFile{id: id, path: filePath, entryPoint: entryPoint, reportPath: reportPath}, true
}

func existingExactFile(root, rel string, cache *directoryEntriesCache) (string, bool) {
	candidate := filepath.Join(root, rel)
	if info, err := os.Lstat(candidate); err != nil || info.IsDir() {
		return "", false
	}
	if !exactPathFrom(root, rel, cache) {
		return "", false
	}
	info, err := os.Stat(candidate)
	if err != nil || info.IsDir() {
		return "", false
	}
	return candidate, true
}

func exactPathFrom(root, rel string, cache *directoryEntriesCache) bool {
	current := root
	for _, segment := range strings.Split(filepath.Clean(rel), string(filepath.Separator)) {
		if !cache.hasEntry(current, segment) {
			return false
		}
		current = filepath.Join(current, segment)
	}
	return true
}

func (s *Storage) listWithModeHavingFrontmatterFields(mode ParseMode, includeModTime bool, fields []string) ([]*Felt, error) {
	files, err := s.listFiberFiles()
	if err != nil {
		return nil, err
	}
	return s.listFilesWith(files, includeModTime, func(file fiberFile) (*Felt, error) {
		return s.readFileHavingFields(file, mode, fields)
	})
}

// listFilesWith reads files concurrently, keeping their order and leaving out
// those read returns nil for or cannot read.
func (s *Storage) listFilesWith(files []fiberFile, includeModTime bool, read func(fiberFile) (*Felt, error)) ([]*Felt, error) {
	results := make([]*Felt, len(files))
	issues := make([]error, len(files))
	process := func(i int) {
		file := files[i]
		f, err := read(file)
		if err != nil || f == nil {
			issues[i] = err
			return
		}
		if includeModTime {
			if info, err := os.Stat(file.path); err == nil {
				f.ModifiedAt = info.ModTime()
			}
		}
		f.EntryPoint = file.entryPoint
		f.ReportPath = file.reportPath
		results[i] = f
	}
	parallelFileWork(len(files), process)

	var felts []*Felt
	var skipped []Unreadable
	evicted := 0 // iCloud-dataless files that couldn't be materialized during the walk
	for i, file := range files {
		if issues[i] != nil {
			if isEvictedFileError(issues[i]) {
				evicted++
			} else {
				skipped = append(skipped, Unreadable{ID: file.id, Path: canonicalPath(file), Error: parseFailureDetail(file.path, issues[i])})
				s.warnUnparsed(file.path, issues[i])
			}
		}
		if results[i] != nil {
			felts = append(felts, results[i])
		}
	}

	s.skippedMu.Lock()
	s.skipped = skipped
	s.skippedMu.Unlock()

	if evicted > 0 && !s.quietWalk {
		fmt.Fprintf(os.Stderr, "warning: %d file(s) not materialized (iCloud) under %s; run `brctl download` or open them in Files to hydrate\n", evicted, s.root)
	}

	return felts, nil
}

// warnUnparsed says on stderr that a listing left out the fiber at path.
func (s *Storage) warnUnparsed(path string, err error) {
	if !s.quietWalk {
		fmt.Fprintf(os.Stderr, "warning: failed to parse %s: %v\n", path, err)
	}
}

// isEvictedFileError reports whether err is the failure signature of an
// iCloud-dataless file — one whose metadata is present but whose contents
// haven't been downloaded locally. Reading such a file returns EDEADLK
// ("resource deadlock avoided") on macOS as the CloudDocs daemon declines to
// fault it in synchronously. We match the errno directly (portable via
// syscall) and fall back to a conservative string match so the same eviction
// signature is recognized even when wrapped without an errno.
func isEvictedFileError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, syscall.EDEADLK) {
		return true
	}
	return strings.Contains(err.Error(), "resource deadlock avoided")
}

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

// ParentPath returns the parent fiber ID of id, or "" when id names a
// top-level fiber. Fiber IDs are clean, slash-separated and relative, so a
// rooted or empty input has no parent to speak of and degrades to "" rather
// than to "/" — the one answer no fiber ID can be.
func ParentPath(id string) string {
	clean := path.Clean(filepath.ToSlash(id))
	parent := path.Dir(clean)
	if parent == "." || parent == "/" {
		return ""
	}
	return parent
}

// RolesNamespace names a reserved top-level namespace for fiber paths.
const RolesNamespace = "roles"

// NamespaceExists reports whether dir names an existing fiber or a directory
// that holds one — the places a new or moved fiber can land exactly as spelled.
func NamespaceExists(dir string, ids []string) bool {
	if dir == "" {
		return false
	}
	return slices.ContainsFunc(ids, func(id string) bool {
		return id == dir || strings.HasPrefix(id, dir+"/")
	})
}
