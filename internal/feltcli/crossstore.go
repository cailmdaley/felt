package feltcli

import (
	"path"
	"path/filepath"
	"strings"

	"github.com/cailmdaley/felt/internal/felt"
)

// lift addresses ref from the top of the namespace that holds it: a fiber
// seen through a project view becomes its full id in the enclosing store.
func lift(ref felt.Ref) felt.Ref {
	if external := ref.Storage.ExternalRefs(); external != nil {
		ref.ID = path.Join(external.Prefix(), ref.ID)
		ref.Storage = felt.NamespaceStorage(ref.Storage)
		ref.Elsewhere, ref.EnclosingRoot = true, external.Root()
	}
	return ref
}

// liftPair puts two refs in one namespace so an operation can run over both.
//
// Nesting a fiber under a parent in another project's subtree is a legitimate
// move — one loom, one git repo, one namespace — so when either side is
// outside this view both are addressed from the enclosing store. When both
// sides are local nothing moves. same is false when the two are in different
// stores, each then addressed in its own.
func liftPair(a, b felt.Ref) (felt.Ref, felt.Ref, bool) {
	if !a.Elsewhere && !b.Elsewhere {
		return a, b, true
	}
	a, b = lift(a), lift(b)
	return a, b, sameStore(a.Storage, b.Storage)
}

func sameStore(a, b *felt.Storage) bool {
	if a.Root() == b.Root() {
		return true
	}
	realA, errA := filepath.EvalSymlinks(a.Root())
	realB, errB := filepath.EvalSymlinks(b.Root())
	return errA == nil && errB == nil && realA == realB
}

// storeArg opens the store a name: or name:path argument names, returning the
// path, "" for the store itself. ok is false for an argument in this store.
func storeArg(storage *felt.Storage, arg string) (ref felt.Ref, ok bool, err error) {
	name, id, ok := felt.SplitStoreRef(arg)
	if !ok {
		// The store itself: a name and a colon with nothing after.
		if name, ok = strings.CutSuffix(strings.TrimSpace(arg), ":"); !ok {
			return felt.Ref{}, false, nil
		}
	}
	st, err := storage.NamedStore(name)
	if err != nil {
		return felt.Ref{}, true, err
	}
	ref = felt.Ref{Storage: st, ID: id, Store: name}
	if !sameStore(st, storage) {
		ref.Elsewhere, ref.EnclosingRoot = true, st.Root()
	}
	return ref, true, nil
}
