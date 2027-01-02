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

// ListMetadataHavingFrontmatterFields is ListHavingFrontmatterFields with
// frontmatter only.
func (s *Storage) ListMetadataHavingFrontmatterFields(fields []string, includeModTime bool) ([]*Felt, error) {
	return s.listWithModeHavingFrontmatterFields(ParseMetadataOnly, includeModTime, fields)
}

// ListMetadataMatching returns frontmatter-only fibers whose frontmatter holds
// every key in fields and whose status is in statuses (all statuses when
// statuses is empty), along with the total count of matching-field fibers
// before status filtering.
func (s *Storage) ListMetadataMatching(fields, statuses []string, includeModTime bool) ([]*Felt, int, error) {
	if s.cacheDir != "" {
		return s.listIndexedMatching(ParseMetadataOnly, includeModTime, fields, statuses)
	}
	felts, err := s.listWithModeHavingFrontmatterFields(ParseMetadataOnly, includeModTime, fields)
	if err != nil {
		return nil, 0, err
	}
	total := len(felts)
	if len(statuses) == 0 {
		return felts, total, nil
	}
	filtered := make([]*Felt, 0, len(felts))
	for _, f := range felts {
		if slices.Contains(statuses, f.Status) {
			filtered = append(filtered, f)
		}
	}
	return filtered, total, nil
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
	return s.listFilesWith(files, includeModTime, func(_ int, file fiberFile) (*Felt, error) {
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
	if s.cacheDir != "" {
		return s.listIndexed(mode, includeModTime, fields)
	}
	files, err := s.listFiberFiles()
	if err != nil {
		return nil, err
	}
	return s.listFilesWith(files, includeModTime, func(_ int, file fiberFile) (*Felt, error) {
		return s.readFileHavingFields(file, mode, fields)
	})
}

// listFilesWith reads files concurrently, keeping their order and leaving out
// those read returns nil for or cannot read.
func (s *Storage) listFilesWith(files []fiberFile, includeModTime bool, read func(int, fiberFile) (*Felt, error)) ([]*Felt, error) {
	results := make([]*Felt, len(files))
	issues := make([]error, len(files))
	parallelChunkWork(len(files), func(start, end int) {
		for i := start; i < end; i++ {
			file := files[i]
			f, err := read(i, file)
			if err != nil || f == nil {
				issues[i] = err
				continue
			}
			if includeModTime && f.ModifiedAt.IsZero() {
				if info, err := os.Stat(file.path); err == nil {
					f.ModifiedAt = info.ModTime()
				}
			}
			f.EntryPoint = file.entryPoint
			f.ReportPath = file.reportPath
			results[i] = f
		}
	})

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
