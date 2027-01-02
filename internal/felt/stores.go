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

	"github.com/cailmdaley/felt/internal/sysenv"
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

// NamedStores lists the named stores as git config reads them in dir (the
// working directory when empty), which need not be inside a store.
func NamedStores(env *sysenv.Env, dir string) ([]RegisteredStore, error) {
	if storage, _, err := RequireStore(env, dir); err == nil {
		return storage.RegisteredStores(), nil
	}
	dir, err := env.Abs(dir)
	if err != nil {
		return nil, err
	}
	return readRegisteredStores(dir), nil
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
	if strings.IndexByte(ref, ':') < 0 {
		return "", "", false
	}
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
		st.cacheDir = s.cacheDir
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

// linkResolver indexes every id in s, once until s is written.
func (s *Storage) linkResolver() (*scopedIDResolver, error) {
	s.linksMu.Lock()
	defer s.linksMu.Unlock()
	if s.links == nil {
		files, err := s.listFiberFiles()
		if err != nil {
			return nil, err
		}
		ids := make([]string, len(files))
		for i, file := range files {
			ids[i] = file.id
		}
		s.links = newScopedIDResolverIn(ids, nil)
	}
	return s.links, nil
}

// storeAddr is where a fiber physically lives: a named store and its id there,
// whatever mount or view reached it.
type storeAddr struct {
	Store string
	ID    string
}

// from spells the address for a fiber in store: bare inside its own.
func (a storeAddr) from(store string) string {
	if a.Store == store {
		return a.ID
	}
	return StoreRef(a.Store, a.ID)
}

// remap carries a across the move of the subtree at from to to.
func (a storeAddr) remap(from, to storeAddr) (storeAddr, bool) {
	if a.Store != from.Store {
		return a, false
	}
	id, ok := remapIDPrefix(a.ID, from.ID, to.ID)
	if !ok {
		return a, false
	}
	return storeAddr{to.Store, id}, true
}

// storeHolding is the named store whose directory holds the resolved path
// real, the innermost when one store's directory lies inside another's, and
// real's slash-separated position in it.
func (s *Storage) storeHolding(real string) (store RegisteredStore, rel string, ok bool) {
	for _, r := range s.RegisteredStores() {
		if !r.Mounted || len(r.root) <= len(store.root) {
			continue
		}
		if inside, under := relativeInside(r.root, real); under {
			store, rel, ok = r, inside, true
		}
	}
	return store, rel, ok
}

// addressOf is the address of the fiber at id in s, or the one a fiber
// created there would have.
func (s *Storage) addressOf(id string) (storeAddr, bool) { return s.addressIn(s.root, id) }

// addressIn is addressOf for an id of the store at root, under s's names.
func (s *Storage) addressIn(root, id string) (storeAddr, bool) {
	dir := filepath.Join(root, filepath.FromSlash(id))
	rest := ""
	for {
		if real, err := filepath.EvalSymlinks(dir); err == nil {
			dir = filepath.Join(real, rest)
			break
		}
		if filepath.Dir(dir) == dir {
			return storeAddr{}, false
		}
		dir, rest = filepath.Dir(dir), filepath.Join(filepath.Base(dir), rest)
	}
	store, rel, ok := s.storeHolding(dir)
	return storeAddr{store.Name, rel}, ok
}

// addressOfFile is the address of the fiber whose document is at the resolved
// path file.
func (s *Storage) addressOfFile(file string) (storeAddr, bool) {
	base := strings.TrimSuffix(filepath.Base(file), FileExt)
	id := filepath.Dir(file)
	if filepath.Base(id) != base {
		id = filepath.Join(id, base)
	}
	store, rel, ok := s.storeHolding(id)
	return storeAddr{store.Name, rel}, ok
}

// addressListed is the address of f as st lists it. A fiber in a repository no
// store names is known by the mount that reaches it: the innermost directory on
// the way to it that a named store holds, and the path from there. ok is false
// when no named store holds even st.
func (s *Storage) addressListed(st *Storage, f *Felt) (storeAddr, bool) {
	if addr, ok := s.addressOfFile(f.Path); ok {
		return addr, true
	}
	for at, rest := path.Dir(f.ID), path.Base(f.ID); ; at, rest = path.Dir(at), path.Join(path.Base(at), rest) {
		if real, err := filepath.EvalSymlinks(filepath.Join(st.root, filepath.FromSlash(at))); err == nil {
			for _, r := range s.RegisteredStores() {
				if r.Mounted && r.root == real {
					return storeAddr{r.Name, rest}, true
				}
			}
			if store, rel, ok := s.storeHolding(real); ok {
				return storeAddr{store.Name, path.Join(rel, rest)}, true
			}
		}
		if at == "." {
			return storeAddr{}, false
		}
	}
}

// Peers opens the named stores this machine holds other than the one s itself
// is, in configuration order.
func (s *Storage) Peers() []Peer {
	own := s.resolvedRoot()
	var peers []Peer
	for _, r := range s.RegisteredStores() {
		if !r.Mounted || r.root == own {
			continue
		}
		if st, err := s.NamedStore(r.Name); err == nil {
			peers = append(peers, Peer{r.Name, st})
		}
	}
	return peers
}

// Peer is an open store and the name this machine gives it.
type Peer struct {
	Name    string
	Storage *Storage
}

// Mentioning lists p's fibers whose documents hold text. One that cannot be
// read is left out: check reports it.
func (p Peer) Mentioning(text string) ([]*Felt, error) {
	files, err := p.Storage.listFiberFiles()
	if err != nil {
		return nil, fmt.Errorf("reading store %s: %w", p.Name, err)
	}
	felts, _ := readContaining(files, text)
	return felts, nil
}

// Address is the store:path other stores know the fiber at id by; ok is false
// when no named store holds it.
func (s *Storage) Address(id string) (address string, ok bool) {
	addr, ok := s.addressOf(id)
	return StoreRef(addr.Store, addr.ID), ok
}

// hintElsewhere completes a miss with the address the query has in a named
// store, when it spells one: pando/cmbx/x for pando:cmbx/x, or an id written
// out from another store's root. It only stats those paths.
func hintElsewhere(s *Storage, query string, err error) error {
	miss, ok := err.(*NoFiberMatchError)
	if !ok || miss.Hint != "" {
		return err
	}
	query = cleanLookupID(query)
	if query == "" || !validLookupID(query) {
		return err
	}
	first, rest, _ := strings.Cut(query, "/")
	for _, peer := range s.Peers() {
		if peer.Name == first && rest != "" && peer.Storage.holdsFiber(rest) {
			miss.Hint = StoreRef(peer.Name, rest)
			return miss
		}
	}
	for _, peer := range s.Peers() {
		if peer.Storage.holdsFiber(query) {
			miss.Hint = StoreRef(peer.Name, query)
			return miss
		}
	}
	return err
}
