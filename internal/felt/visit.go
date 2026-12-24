package felt

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"

	"gopkg.in/yaml.v3"
)

// What a watcher of paths needs, without a store walk: which fiber a file
// belongs to, which fiber an id names on disk, and that fiber's own uid.

// FiberOfPath maps an absolute path under a `.felt` to the store's project
// root and the fiber that owns it, or ok=false when it is not inside a fiber.
// It accepts the fiber's own `<slug>.md`, its directory, and any companion
// file at any depth below it (tapestry.html, figures/plot.png). The store
// boundary is the nearest enclosing `.felt/`; the owner is the nearest
// directory above the file that carries its `<slug>.md`.
func FiberOfPath(absPath string) (root, id string, ok bool) {
	sep := string(filepath.Separator)
	idx := strings.LastIndex(absPath, sep+DirName+sep)
	if idx < 0 {
		return "", "", false
	}
	root = absPath[:idx]
	rel := filepath.Clean(absPath[idx+len(sep+DirName+sep):])
	if rel == "." {
		return "", "", false
	}
	dir := rel
	if info, err := os.Stat(absPath); err != nil || !info.IsDir() {
		dir = filepath.Dir(rel)
		if dir == "." {
			// A bare `.felt/<slug>.md` — the project's entry-point fiber.
			slug, isMarkdown := strings.CutSuffix(filepath.Base(rel), FileExt)
			return root, slug, isMarkdown
		}
	}
	for ; dir != "."; dir = filepath.Dir(dir) {
		if _, err := os.Stat(filepath.Join(root, DirName, dir, filepath.Base(dir)+FileExt)); err == nil {
			return root, filepath.ToSlash(dir), true
		}
	}
	return "", "", false
}

// UIDAtPath returns the uid of the fiber id names by its exact path in the
// store at projectRoot, or in a store that one is a view of or is mounted in
// through the links on its own path. It reads one frontmatter and walks
// nothing, so a slug, a named store's address, and an enclosing store known
// only from git config come back "": those need a listing.
func UIDAtPath(projectRoot, id string) string {
	id = cleanLookupID(id)
	if id == "" || !validLookupID(id) {
		return ""
	}
	for _, root := range storesOnPath(filepath.Join(projectRoot, DirName)) {
		if uid := fiberFileUID((&Storage{root: root}).Path(id)); uid != "" {
			return uid
		}
	}
	return ""
}

// storesOnPath lists storeRoot and every other `.felt` directory met on its
// path while its symlinks are followed one at a time, nearest first.
func storesOnPath(storeRoot string) []string {
	roots := []string{storeRoot}
	current := filepath.Clean(storeRoot)
	for range maxSymlinkHops {
		for dir := filepath.Dir(current); dir != filepath.Dir(dir); dir = filepath.Dir(dir) {
			if filepath.Base(dir) == DirName {
				roots = append(roots, dir)
			}
		}
		next, followed := followFirstSymlink(current)
		if !followed {
			break
		}
		current = next
	}
	return roots
}

// fiberFileUID reads the uid from a fiber file's frontmatter, "" when there is
// none to read.
func fiberFileUID(path string) string {
	frontmatter, err := readFrontmatterFile(path)
	if err != nil {
		return ""
	}
	// One line is decoded, not the whole mapping: a fiber another part of whose
	// frontmatter is broken still has its name.
	for _, line := range bytes.Split(frontmatter, []byte("\n")) {
		if bytes.HasPrefix(line, []byte("id:")) {
			var row struct {
				ID string `yaml:"id"`
			}
			if yaml.Unmarshal(line, &row) == nil && LooksLikeUID(row.ID) {
				return strings.ToUpper(row.ID)
			}
		}
	}
	return ""
}
