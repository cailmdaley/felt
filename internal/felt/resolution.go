package felt

import (
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"

	"github.com/cailmdaley/felt/internal/sysenv"
)

// ProjectRoot resolves a project root from an explicit directory. An empty
// directory searches upward from env's working directory; a non-empty
// directory (relative to that working directory) must contain .felt directly.
func ProjectRoot(env *sysenv.Env, dir string) (string, error) {
	if dir == "" {
		return FindProjectRoot(env)
	}

	abs, err := env.Abs(dir)
	if err != nil {
		return "", fmt.Errorf("resolving -C path: %w", err)
	}
	feltDir := filepath.Join(abs, DirName)
	if info, err := os.Stat(feltDir); err != nil || !info.IsDir() {
		return "", fmt.Errorf("no .felt directory in %s", abs)
	}
	return abs, nil
}

// RequireStore opens the store rooted at dir, or at the project containing
// env's working directory when dir is empty.
func RequireStore(env *sysenv.Env, dir string) (*Storage, string, error) {
	root, err := ProjectRoot(env, dir)
	if err != nil {
		return nil, "", fmt.Errorf("not in a felt repository")
	}
	return NewStorageWithEnv(env, root), root, nil
}

// CommandScope returns the nearest fiber containing startDir, relative to
// root's .felt directory. An empty startDir uses env's working directory.
func CommandScope(env *sysenv.Env, root, startDir string) string {
	cwd := startDir
	if cwd == "" {
		var err error
		cwd, err = env.Getwd()
		if err != nil {
			return ""
		}
	} else if abs, err := env.Abs(startDir); err == nil {
		cwd = abs
	}

	// A directory reached through a symlinked subtree of the store (a mounted
	// repository) is named by where it sits in the store, as the walk names
	// its fibers; a directory outside the store lexically is compared by its
	// resolved path.
	feltRoot := filepath.Join(root, DirName)
	rel, inside := relativeInside(feltRoot, cwd)
	if !inside {
		resolvedRoot, err := filepath.EvalSymlinks(feltRoot)
		if err != nil {
			resolvedRoot = feltRoot
		}
		resolvedCwd, err := filepath.EvalSymlinks(cwd)
		if err != nil {
			resolvedCwd = cwd
		}
		if rel, inside = relativeInside(resolvedRoot, resolvedCwd); !inside {
			return ""
		}
	}

	parts := strings.Split(rel, "/")
	for i := len(parts); i > 0; i-- {
		candidate := path.Join(parts[:i]...)
		fiberPath := filepath.Join(feltRoot, filepath.FromSlash(candidate), path.Base(candidate)+FileExt)
		if info, err := os.Stat(fiberPath); err == nil && !info.IsDir() {
			return candidate
		}
	}
	return ""
}

// relativeInside is dir's slash-separated path below root, and whether dir is
// strictly below it.
func relativeInside(root, dir string) (string, bool) {
	rel, err := filepath.Rel(root, dir)
	if err != nil {
		return "", false
	}
	rel = filepath.ToSlash(rel)
	return rel, rel != "." && rel != ".." && !strings.HasPrefix(rel, "../")
}

// Ref identifies a fiber and the store that contains it. Elsewhere is set, with
// that store's root, when it is another than the one asked.
type Ref struct {
	Storage       *Storage
	ID            string
	Elsewhere     bool
	EnclosingRoot string
	// Store is the name the query gave the store, when it was a store:path.
	Store string
	// UID is the intrinsic UID the query resolved through, if it did.
	UID string
}

// Location formats the parenthetical that identifies the enclosing store for
// a fiber resolved outside the current view.
func (r Ref) Location() string {
	if !r.Elsewhere {
		return ""
	}
	return fmt.Sprintf(" (in %s)", r.EnclosingRoot)
}

var errNoFiberUID = errors.New("no fiber matches intrinsic UID")

// ResolveRef resolves a fiber query, reaching into the enclosing store when a
// project view cannot see the target. It prefers a matching intrinsic UID and
// returns the store that actually contains the fiber.
func ResolveRef(storage *Storage, scopeID, query string) (Ref, error) {
	return resolveRefWith(storage, scopeID, query, (*Storage).FindMetadataInScope)
}

// ResolveExactRef resolves a fiber query for an operation that must not act on
// an inferred guess.
func ResolveExactRef(storage *Storage, scopeID, query string) (Ref, error) {
	return resolveRefWith(storage, scopeID, query, (*Storage).FindMetadataWithoutGuessing)
}

func resolveRefWith(storage *Storage, scopeID, query string, find func(st *Storage, scopeID, query string) (*Felt, error)) (Ref, error) {
	if store, id, ok := SplitStoreRef(query); ok && !storage.holdsFiber(query) {
		return resolveStoreRef(storage, store, id, func(st *Storage) (Ref, error) {
			f, err := find(st, "", id)
			if err != nil {
				return Ref{}, err
			}
			return Ref{Storage: st, ID: f.ID}, nil
		})
	}
	if LooksLikeUID(query) {
		ref, err := resolveUIDRef(storage, query)
		if err == nil || !errors.Is(err, errNoFiberUID) {
			return ref, err
		}
	}
	f, err := find(storage, scopeID, query)
	if err == nil {
		return Ref{Storage: storage, ID: f.ID}, nil
	}
	external, ok := AsExternalReference(err)
	if !ok {
		return Ref{}, hintElsewhere(storage, query, err)
	}
	outer := storage.openProject(external.ProjectDir)
	outerFelt, outerErr := outer.FindMetadataInScope("", external.ID)
	if outerErr != nil {
		return Ref{}, err
	}
	return Ref{Storage: outer, ID: outerFelt.ID, Elsewhere: true, EnclosingRoot: external.Root}, nil
}

// resolveStoreRef answers a store:path query in the store it names, where
// resolve has the freedom it would have asked there directly.
func resolveStoreRef(storage *Storage, store, id string, resolve func(*Storage) (Ref, error)) (Ref, error) {
	st, err := storage.NamedStore(store)
	if err != nil {
		err.(*UnmountedStoreError).Query = StoreRef(store, id)
		return Ref{}, err
	}
	ref, err := resolve(st)
	if err != nil {
		return Ref{}, err
	}
	ref.Store = store
	if !ref.Elsewhere && st != storage && st.root != storage.root {
		ref.Elsewhere, ref.EnclosingRoot = true, st.root
	}
	return ref, nil
}

// NamespaceStorage is the enclosing store when storage is a project view.
// Paths exchanged outside a view are relative to this namespace.
func NamespaceStorage(storage *Storage) *Storage {
	if root, _, ok := storage.EnclosingStore(); ok {
		return storage.openProject(filepath.Dir(root))
	}
	return storage
}

// ResolveAddressRef resolves an intrinsic UID or an exact namespace-relative
// path. It never completes a prefix, suffix, or basename.
func ResolveAddressRef(storage *Storage, query string) (Ref, error) {
	if store, id, ok := SplitStoreRef(query); ok && !storage.holdsFiber(query) {
		return resolveStoreRef(storage, store, id, func(st *Storage) (Ref, error) {
			return ResolveAddressRef(st, id)
		})
	}
	storage = NamespaceStorage(storage)
	if LooksLikeUID(query) {
		ref, err := resolveUIDRef(storage, query)
		if err == nil {
			return ref, nil
		}
		if !errors.Is(err, errNoFiberUID) {
			return Ref{}, err
		}
		return Ref{}, &NoFiberMatchError{Query: query}
	}
	if query == "" || path.Clean(query) != query || !validLookupID(query) {
		return Ref{}, &NoFiberMatchError{Query: query}
	}
	f, found, err := storage.readExistingPathWithMode(query, ParseMetadataOnly)
	if err != nil {
		return Ref{}, err
	}
	if !found {
		return Ref{}, hintElsewhere(storage, query, &NoFiberMatchError{Query: query})
	}
	return Ref{Storage: storage, ID: f.ID, UID: f.UID}, nil
}

// ResolveAddressRefWithHint verifies intrinsic identity at an exact path before
// walking for a UID. A stale or mismatched hint cannot change the identity.
func ResolveAddressRefWithHint(storage *Storage, query, hint string) (Ref, error) {
	if LooksLikeUID(query) && hint != "" {
		ref, err := ResolveAddressRef(storage, hint)
		if err == nil && strings.EqualFold(ref.UID, query) {
			return ref, nil
		}
		var missing *NoFiberMatchError
		if err != nil && !errors.As(err, &missing) {
			return Ref{}, err
		}
	}
	return ResolveAddressRef(storage, query)
}

// ReadRef reads a resolved address without repeating convenient lookup. A lost
// path or replaced UID is an error, never permission to select another document.
func ReadRef(ref Ref, mode ParseMode) (*Felt, error) {
	f, err := ref.Storage.readPathWithMode(ref.Storage.Path(ref.ID), ref.ID, mode)
	if err == nil && ref.UID != "" && !f.MatchesUID(ref.UID) {
		return nil, fmt.Errorf("fiber at %q no longer has UID %q", ref.ID, ref.UID)
	}
	return f, err
}

// ReadResolved resolves query and reads the fiber it names with read. A UID
// resolves to an id first, and the fiber can move before the read: when the
// fiber read there is missing or carries another UID, the UID is resolved and
// read once more.
func ReadResolved(storage *Storage, scopeID, query string, read func(Ref) (*Felt, error)) (Ref, *Felt, error) {
	ref, err := ResolveRef(storage, scopeID, query)
	if err != nil {
		return Ref{}, nil, err
	}
	f, err := read(ref)
	if ref.UID == "" || (err == nil && f.MatchesUID(ref.UID)) {
		return ref, f, err
	}
	if ref, err = ResolveRef(storage, scopeID, query); err != nil {
		return Ref{}, nil, err
	}
	f, err = read(ref)
	return ref, f, err
}

// resolveUIDRef searches the full enclosing namespace, then the other named
// stores: intrinsic identities are global to the machine's stores, including
// fibers outside a project view. It refuses a UID two fibers of the namespace
// share instead of choosing whichever path a walk sees first; asked of a store
// itself, its one own fiber answers over copies in the stores mounted there.
func resolveUIDRef(storage *Storage, uid string) (Ref, error) {
	ref, err := resolveNamespaceUIDRef(storage, uid)
	if !errors.Is(err, errNoFiberUID) {
		return ref, err
	}
	for _, peer := range storage.Peers() {
		ref, peerErr := resolveNamespaceUIDRef(peer.Storage, uid)
		if errors.Is(peerErr, errNoFiberUID) {
			continue
		}
		if peerErr == nil {
			ref.Store, ref.Elsewhere, ref.EnclosingRoot = peer.Name, true, ref.Storage.root
		}
		return ref, peerErr
	}
	return Ref{}, err
}

// FindUID names the fiber that carries uid in any store s reaches, for a
// caller about to give the identity to another. Several carrying it is an
// error, as it is to ResolveRef.
func FindUID(storage *Storage, uid string) (address string, found bool, err error) {
	ref, err := resolveUIDRef(storage, uid)
	if errors.Is(err, errNoFiberUID) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	if ref.Store != "" {
		return StoreRef(ref.Store, ref.ID), true, nil
	}
	return ref.ID, true, nil
}

func resolveNamespaceUIDRef(storage *Storage, uid string) (Ref, error) {
	search := storage
	root, prefix, enclosing := storage.EnclosingStore()
	if enclosing {
		external := storage.ExternalRefs()
		search = storage.openProject(external.ProjectDir())
	}
	matches, err := search.ListMetadataByUID(uid)
	if err != nil {
		return Ref{}, fmt.Errorf("listing fibers for UID %q: %w", uid, err)
	}
	if !enclosing && len(matches) > 1 {
		// A store's own fiber outranks a copy of it in a store mounted there,
		// whose writers could otherwise make its identity unreadable.
		root, err := filepath.EvalSymlinks(search.root)
		if err != nil {
			return Ref{}, fmt.Errorf("resolving .felt path: %w", err)
		}
		own := slices.DeleteFunc(slices.Clone(matches), func(f *Felt) bool { return !holdsPath(root, f.Path) })
		if len(own) == 1 {
			matches = own
		}
	}
	if len(matches) > 1 {
		ids := make([]string, len(matches))
		for i, f := range matches {
			ids[i] = f.ID
		}
		return Ref{}, fmt.Errorf("ambiguous fiber UID %q matches: %s", uid, strings.Join(ids, ", "))
	}
	if len(matches) == 0 {
		return Ref{}, fmt.Errorf("%w %q", errNoFiberUID, uid)
	}
	match := matches[0]
	if !enclosing {
		return Ref{Storage: search, ID: match.ID, UID: uid}, nil
	}
	if strings.HasPrefix(match.ID, prefix+"/") {
		return Ref{Storage: storage, ID: strings.TrimPrefix(match.ID, prefix+"/"), UID: uid}, nil
	}
	return Ref{Storage: search, ID: match.ID, Elsewhere: true, EnclosingRoot: root, UID: uid}, nil
}
