package shuttlecli

import (
	"iter"
	"path"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/shuttle"
)

// orchestratorActedKey is the shuttle.runtime field naming the one lifecycle
// publication (its close, ask or rest stamp) that the thread's orchestrator
// made itself. The daemon does not deliver that publication back to the
// orchestrator: its own session already knows what it did.
const orchestratorActedKey = "orchestrator_acted_at"

// actorFlagUsage is the help for the --actor flag of the verbs a thread's
// orchestrator can act with.
const actorFlagUsage = "Session the verb acts for (default: this harness session); the daemon passes its caller's"

// actorSession is the session a lifecycle verb acts for: --actor when the
// daemon writes on a caller's behalf, else this harness session.
func (a *app) actorSession(flag string) string {
	if flag != "" {
		return flag
	}
	_, id := a.currentSession()
	return id
}

// orchestratorsOf yields the constitutions above f that can orchestrate it,
// nearest first: each strict ancestor path's document in f's store, when it
// carries a shuttle: block and is not archived (a tempered or discarded
// verdict). Where the store holds no constitution at the path f's creation
// reference (shuttle.thread_parent) names, the document with that reference's
// uid in any store on this host stands there, held to the same rule; with
// none, a stub carries the uid, slug and name of the parent, whose document
// lives on its owner's host. The daemon reads containment the same way
// (Shuttle.Threads.orchestrator/2).
func (a *app) orchestratorsOf(st *felt.Storage, f *felt.Felt) iter.Seq[*felt.Felt] {
	return func(yield func(*felt.Felt) bool) {
		var pinned *shuttle.ThreadParent
		if block, ok, err := shuttle.BlockOf(f); err == nil && ok {
			pinned = block.ThreadParent
		}
		for dir := path.Dir(f.ID); dir != "." && dir != "/"; dir = path.Dir(dir) {
			parent, err := st.Read(dir)
			if err != nil || !shuttle.HasFacet(parent) {
				if pinned == nil || pinned.Slug != dir {
					continue
				}
				if parent, err = a.workerFiberByUID(pinned.UID); err != nil || !shuttle.HasFacet(parent) {
					parent = &felt.Felt{ID: dir, UID: pinned.UID, Name: pinned.Name}
				}
			}
			if shuttle.Verdict(parent) == "" && !yield(parent) {
				return
			}
		}
	}
}

// containmentParentOf is a thread's nearest orchestrator above it, whatever
// its status, or nil for a constitution with none.
func (a *app) containmentParentOf(st *felt.Storage, f *felt.Felt) *felt.Felt {
	for parent := range a.orchestratorsOf(st, f) {
		return parent
	}
	return nil
}

// orchestratorOf is the constitution responsible for reviewing f's results:
// the nearest active orchestrator above it, falling back to the nearest
// (dormant review owner) when none is active. Matches
// Shuttle.Threads.review_orchestrator/2.
func (a *app) orchestratorOf(st *felt.Storage, f *felt.Felt) *felt.Felt {
	var nearest *felt.Felt
	for parent := range a.orchestratorsOf(st, f) {
		if parent.Status == felt.StatusActive {
			return parent
		}
		if nearest == nil {
			nearest = parent
		}
	}
	return nearest
}

// markOrchestratorAct stamps orchestratorActedKey = stamp when actor is the
// live worker of f's orchestrator, so the publication at that stamp is not
// delivered back to the session that made it. Any other actor leaves the
// field alone: it names one stamp, so it never silences a later one.
func (a *app) markOrchestratorAct(st *felt.Storage, f *felt.Felt, stamp, actor string) error {
	if actor == "" || stamp == "" {
		return nil
	}
	parent := a.orchestratorOf(st, f)
	if parent == nil || shuttleRuntimeSessionID(parent) != actor {
		return nil
	}
	return shuttle.SetRuntimeField(f, orchestratorActedKey, stamp)
}
