package shuttlecli

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/shuttle"
)

// Store resolution for the shuttle aggregate-read verbs (status, ps) and the
// single-fiber address verbs (attach). felt's note verbs always
// operate on one store resolved from -C/cwd; the shuttle read surface needs more:
// it must see every fiber the daemon would dispatch, from anywhere (e.g. `make
// status` runs from the felt checkout, not a felt repo). So it mirrors
// Shuttle.FeltStores' precedence — SHUTTLE_STORES env → ~/.config/shuttle/stores.json
// registry — ported here as the same surface the Elixir poller reads. This is
// operational config (which stores exist on this machine), not the felt data
// model; it stays isolated in the shuttle cmd layer.
//
// The registry is the source of truth: when SHUTTLE_STORES is unset, configuredFeltStores
// resolves to whatever the registry lists (empty when none registered). A registered
// aggregate store whose .felt/ symlinks fan out into project substores is covered by
// one in-process walk.

// shuttleStores returns the felt stores the aggregate read verbs walk. With -C /
// --store set (changeDir, mapped by the group's PersistentPreRun), it is that
// single store — the explicit scope wins, exactly as the daemon's
// `-C <store>` invocations expect. Otherwise it is the configured store
// surface (configuredFeltStores).
func (a *app) shuttleStores() ([]string, error) {
	if a.dir != "" {
		root, err := felt.ProjectRoot(a.env, a.dir)
		if err != nil {
			return nil, err
		}
		return []string{root}, nil
	}
	return a.configuredFeltStores()
}

// configuredFeltStores returns every felt store the dispatcher considers, mirroring
// Shuttle.FeltStores in the Elixir daemon so the shuttle CLI sees the same surface the
// poller does:
//
//  1. SHUTTLE_STORES env var (comma-separated; non-empty wins)
//  2. the persisted registry ~/.config/shuttle/stores.json (or $SHUTTLE_STORES_FILE)
//
// The registry is the source of truth; an empty env and an empty/absent registry
// resolve to no stores (callers handle the empty case).
func (a *app) configuredFeltStores() ([]string, error) {
	if envStores := a.feltStoresEnv(); len(envStores) > 0 {
		return envStores, nil
	}
	return a.registeredFeltStores()
}

// feltStoresEnv parses SHUTTLE_STORES into a normalized store list, matching the
// Elixir reader's split-and-trim.
func (a *app) feltStoresEnv() []string {
	raw := a.env.Getenv("SHUTTLE_STORES")
	if raw == "" {
		return nil
	}
	return a.normalizeFeltStores(strings.Split(raw, ","))
}

// registeredFeltStores reads the persisted registry (~/.config/shuttle/stores.json,
// or $SHUTTLE_STORES_FILE) and returns every store it lists, those whose notes may
// start work first and then the notes-only ones, which are read and addressed the
// same; only the daemon decides what starts. A missing file or empty list returns an
// empty slice with no error.
func (a *app) registeredFeltStores() ([]string, error) {
	path, err := a.feltStoresRegistryPath()
	if err != nil {
		return nil, err
	}
	content, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("reading %s: %w", path, err)
	}

	stores, ok := storesListed(content)
	if !ok {
		return nil, fmt.Errorf("parsing %s: unexpected shape", path)
	}
	return a.normalizeFeltStores(stores), nil
}

// storesListed reads the two shapes Shuttle.PathListConfig reads,
// {"version": 1, "felt_stores": [...], "notes_only": [...]} and a bare list, and
// answers false for what it calls malformed. Keys match exactly, an absent or null
// list is empty, and an entry that is not a string is skipped.
// daemon/test/fixtures/stores/cases.json holds both readers to it.
func storesListed(content []byte) ([]string, bool) {
	var document any
	if json.Unmarshal(content, &document) != nil {
		return nil, false
	}
	lists := []any{document}
	if object, ok := document.(map[string]any); ok {
		lists = nil
		for _, key := range []string{"felt_stores", "notes_only"} {
			if list := object[key]; list != nil {
				lists = append(lists, list)
			}
		}
	}
	var stores []string
	for _, list := range lists {
		entries, ok := list.([]any)
		if !ok {
			return nil, false
		}
		for _, entry := range entries {
			if path, ok := entry.(string); ok {
				stores = append(stores, path)
			}
		}
	}
	return stores, true
}

// feltStoresRegistryPath is the canonical registry location for WRITES:
// $SHUTTLE_STORES_FILE, else ~/.config/shuttle/stores.json.
func (a *app) feltStoresRegistryPath() (string, error) {
	return shuttle.ConfigPath(a.env, "SHUTTLE_STORES_FILE", "stores.json")
}

// normalizeFeltStores trims, drops empty, expands `~`, and deduplicates while
// preserving first-seen order — matching Shuttle.PathListConfig.normalize.
func (a *app) normalizeFeltStores(stores []string) []string {
	seen := make(map[string]bool, len(stores))
	out := make([]string, 0, len(stores))
	for _, s := range stores {
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		expanded, err := shuttle.ExpandUserPath(a.env, s)
		if err != nil {
			continue
		}
		if seen[expanded] {
			continue
		}
		seen[expanded] = true
		out = append(out, expanded)
	}
	return out
}

// canonicalFiberID re-derives a fiber's dispatch-canonical id from its on-disk
// markdown path: the id relative to the NEAREST enclosing .felt store, not the
// outer aggregate-store namespace. This matters for fibers in symlinked
// substores (e.g. an aggregate's .felt/<x>/lightcone -> a project's own .felt):
// felt's aggregate walk names such a fiber by its full outer path (…/lightcone/foo),
// but the daemon polls the project store DIRECTLY (it expands the aggregate's
// symlinks into the real store roots) and so identifies — and dispatches, and routes
// write verbs by — the SUBSTORE id (lightcone/foo). status/ps must too, or a
// status fiber_id won't round-trip into a daemon-routed verb.
//
// Returns "" with an error when the path is not under a .felt store (caller falls
// back to felt's native id). felt already carries f.Path symlink-resolved, but
// EvalSymlinks again here is idempotent and keeps the function correct for any
// caller.
func (a *app) canonicalFiberID(mdPath string) (string, error) {
	ref, err := a.canonicalFiberRef(mdPath)
	return ref.ID, err
}

func (a *app) canonicalFiberRef(mdPath string) (felt.Ref, error) {
	if mdPath == "" {
		return felt.Ref{}, fmt.Errorf("empty fiber path")
	}
	abs, err := a.env.Abs(mdPath)
	if err != nil {
		return felt.Ref{}, err
	}
	if real, err := filepath.EvalSymlinks(abs); err == nil {
		abs = real
	}
	rel, err := feltStoreRelativePath(abs)
	if err != nil {
		return felt.Ref{}, err
	}
	id, err := fiberIDFromStorePath(rel)
	if err != nil {
		return felt.Ref{}, err
	}
	feltDir := strings.TrimSuffix(abs, filepath.FromSlash(rel))
	return felt.Ref{ID: id, Storage: felt.NewStorage(filepath.Dir(filepath.Clean(feltDir)))}, nil
}

// feltStoreRelativePath walks up from a markdown path to the nearest enclosing
// .felt directory and returns the path relative to it (slash-separated).
func feltStoreRelativePath(path string) (string, error) {
	current := filepath.Dir(path)
	for {
		if filepath.Base(current) == ".felt" {
			rel, err := filepath.Rel(current, path)
			if err != nil {
				return "", fmt.Errorf("computing store-relative path: %w", err)
			}
			return filepath.ToSlash(rel), nil
		}
		next := filepath.Dir(current)
		if next == current {
			break
		}
		current = next
	}
	return "", fmt.Errorf("path %q is not under a .felt store", path)
}

// fiberIDFromStorePath derives the fiber id from a store-relative markdown path,
// honoring felt's directory-per-fiber layout (<id>/<leaf>.md) and the flat
// single-file form (<leaf>.md at the store root).
func fiberIDFromStorePath(rel string) (string, error) {
	rel = strings.TrimPrefix(filepath.ToSlash(rel), "./")
	parts := strings.Split(rel, "/")
	if len(parts) == 0 {
		return "", fmt.Errorf("empty store-relative path")
	}
	file := parts[len(parts)-1]
	if !strings.HasSuffix(file, ".md") {
		return "", fmt.Errorf("path %q does not point at a markdown fiber", rel)
	}
	basename := strings.TrimSuffix(file, ".md")
	if len(parts) == 1 {
		return basename, nil
	}
	parent := parts[len(parts)-2]
	if parent != basename {
		return "", fmt.Errorf("unexpected fiber layout under .felt: %q", rel)
	}
	return strings.Join(parts[:len(parts)-1], "/"), nil
}
