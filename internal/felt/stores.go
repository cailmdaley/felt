package felt

import (
	"fmt"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

// StoreConfigPrefix starts the git config keys that name this machine's
// stores: felt.store.<name> holds a store's project directory or its `.felt`.
// Set globally (git config --global felt.store.pando ~/pando), every store on
// the machine sees the same names; git's own precedence lets one repository
// override them.
const StoreConfigPrefix = "felt.store."

// RegisteredStore is one named store: a sibling of every other, whatever
// directory holds it.
type RegisteredStore struct {
	Name string `json:"name"`
	// Dir is the store's project directory, as configured.
	Dir string `json:"dir"`
	// Mounted reports that Dir holds a store on this machine.
	Mounted bool `json:"mounted"`

	root string // resolved `.felt`, "" when not mounted
}

// Storage opens the store.
func (r RegisteredStore) Storage() *Storage { return NewStorage(r.Dir) }

// RegisteredStores lists the named stores in configuration order.
func (s *Storage) RegisteredStores() []RegisteredStore {
	s.storesOnce.Do(func() { s.stores = readRegisteredStores(s.root) })
	return slices.Clone(s.stores)
}

func readRegisteredStores(from string) []RegisteredStore {
	if real, err := filepath.EvalSymlinks(from); err == nil {
		from = real
	}
	out, _ := exec.Command("git", "-C", from, "config", "-z", "--type=path", "--get-regexp", `^felt\.store\.`).Output()
	var stores []RegisteredStore
	for _, entry := range strings.Split(string(out), "\x00") {
		key, dir, ok := strings.Cut(entry, "\n")
		name := strings.TrimPrefix(key, StoreConfigPrefix)
		if !ok || dir == "" {
			continue
		}
		store := RegisteredStore{Name: name, Dir: filepath.Clean(dir)}
		if filepath.Base(store.Dir) == DirName {
			store.Dir = filepath.Dir(store.Dir)
		}
		// A relative path names a different directory from each repository.
		if filepath.IsAbs(store.Dir) {
			if root, err := filepath.EvalSymlinks(filepath.Join(store.Dir, DirName)); err == nil {
				if info, err := os.Stat(root); err == nil && info.IsDir() {
					store.root, store.Mounted = root, true
				}
			}
		}
		// git lists a key once per file that sets it, the winning value last.
		if i := slices.IndexFunc(stores, func(r RegisteredStore) bool { return r.Name == name }); i >= 0 {
			stores[i] = store
		} else {
			stores = append(stores, store)
		}
	}
	return stores
}

// storeRefPattern is a reference qualified by a store's name: store:path.
// A URL's scheme is followed by a slash and never matches.
var storeRefPattern = regexp.MustCompile(`^([a-z][a-z0-9-]*):([^/].*)$`)

// SplitStoreRef splits store:path into the store's name and the fiber's id
// there. ok is false for a reference inside the store that holds it.
func SplitStoreRef(ref string) (store, id string, ok bool) {
	m := storeRefPattern.FindStringSubmatch(strings.TrimSpace(ref))
	if m == nil {
		return "", "", false
	}
	id = cleanLookupID(strings.TrimRight(m[2], "/"))
	return m[1], id, id != "" && validLookupID(id)
}

// StoreRef spells a fiber's address from outside its store.
func StoreRef(store, id string) string { return store + ":" + id }

// UnmountedStoreError reports a reference into a store this machine does not
// hold. The reference may be sound: nothing here can tell.
type UnmountedStoreError struct {
	Store string
	Query string
	// Dir is where the store is registered, "" when its name is not.
	Dir string
}

func (e *UnmountedStoreError) Error() string {
	if e.Dir != "" {
		return fmt.Sprintf("store %q is not mounted: %s holds no %s (%s)", e.Store, e.Dir, DirName, e.Query)
	}
	return fmt.Sprintf("store %q is not mounted: name its directory with `git config --global %s%s <dir>` (%s)", e.Store, StoreConfigPrefix, e.Store, e.Query)
}

func (e *UnmountedStoreError) Unwrap() error { return &NoFiberMatchError{Query: e.Query} }

// NamedStore opens the store registered as name. When that is the store s
// belongs to, it is the one s reads: s itself, or the store enclosing it.
func (s *Storage) NamedStore(name string) (*Storage, error) {
	s.namedMu.Lock()
	defer s.namedMu.Unlock()
	if st := s.named[name]; st != nil {
		return st, nil
	}
	dir := ""
	for _, store := range s.RegisteredStores() {
		if store.Name != name {
			continue
		}
		if !store.Mounted {
			dir = store.Dir
			break
		}
		st := store.Storage()
		if top := NamespaceStorage(s); top.resolvedRoot() == store.root {
			st = top
		}
		if s.named == nil {
			s.named = map[string]*Storage{}
		}
		s.named[name] = st
		return st, nil
	}
	return nil, &UnmountedStoreError{Store: name, Query: name, Dir: dir}
}

func (s *Storage) resolvedRoot() string {
	if real, err := filepath.EvalSymlinks(s.root); err == nil {
		return real
	}
	return s.root
}

// resolveStoreLink resolves a store:path link. The path is written out from
// the named store's root; one that has gone stale is rescued by its final
// segment when a single fiber there has it, as a link inside a store is, and
// reported as such.
func (s *Storage) resolveStoreLink(store, id string) (string, resolution, error) {
	st, err := s.NamedStore(store)
	if err != nil {
		err.(*UnmountedStoreError).Query = StoreRef(store, id)
		return "", resolvedExact, err
	}
	if st.holdsFiber(id) {
		return id, resolvedExact, nil
	}
	resolver, err := st.linkResolver()
	if err != nil {
		return "", resolvedExact, err
	}
	if matches := resolver.suffixMatches(id); len(matches) == 1 {
		return matches[0], resolvedBySlug, nil
	}
	if matches := resolver.byBase[path.Base(id)]; len(matches) == 1 {
		return matches[0], resolvedBySlug, nil
	}
	return "", resolvedExact, &NoFiberMatchError{Query: StoreRef(store, id)}
}

// holdsFiber reports whether id is a fiber's exact path in s.
func (s *Storage) holdsFiber(id string) bool {
	file := s.Path(id)
	info, err := os.Stat(file)
	return err == nil && !info.IsDir() && s.pathInStore(file)
}

// linkResolver indexes every id in s, once.
func (s *Storage) linkResolver() (*scopedIDResolver, error) {
	s.linksOnce.Do(func() {
		files, err := s.listFiberFiles()
		if err != nil {
			s.linksErr = err
			return
		}
		ids := make([]string, len(files))
		for i, file := range files {
			ids[i] = file.id
		}
		s.links = newScopedIDResolverIn(ids, nil)
	})
	return s.links, s.linksErr
}
