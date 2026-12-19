package shuttlecli

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/messaging"
)

// The old source still exists: identity must follow assignment, not a rename
// of the source document or a missing-path recovery heuristic.
func TestWorkerExitInfersMigratedPane(t *testing.T) {
	t.Parallel()
	for _, verb := range []string{"handoff", "close", "rest"} {
		for _, explicitSource := range []bool{false, true} {
			name := verb + "/implicit"
			if explicitSource {
				name = verb + "/explicit-source"
			}
			t.Run(name, func(t *testing.T) {
				t.Parallel()
				env := testEnv(t)
				dir, st := newStore(t)
				seedShuttleRole(t, st, "source", felt.StatusActive, oneshot(), nil)
				seedShuttleRole(t, st, "destination", felt.StatusActive, oneshot(), nil)
				dest := mustRead(t, st, "destination")
				env.Set("SHUTTLE_FIBER_PATH", st.Path("source"))
				kills, _ := stubWorkerExitTmux(t, env, shuttleTmuxSessionName(dest.ID, dest.UID), dest.Path)
				args := []string{verb}
				if explicitSource {
					args = append(args, "source")
				}
				if verb == "rest" {
					args = append(args, "--local")
				}
				if out, err := runIn(t, env, dir, args...); err != nil {
					t.Fatalf("%v: %v\n%s", args, err, out)
				}
				target, untouched := "destination", "source"
				if explicitSource {
					target, untouched = untouched, target
				}
				f := mustRead(t, st, target)
				wantExit := map[string]string{"handoff": "handed off", "close": "closed", "rest": "rested"}[verb]
				if got := shuttleRuntimeMap(t, f)["thread_exit_verb"]; got != wantExit {
					t.Fatalf("thread_exit_verb = %v, want %q", got, wantExit)
				}
				switch verb {
				case "close":
					if f.Status != felt.StatusClosed {
						t.Fatalf("target not closed: %s", f.Status)
					}
				case "rest":
					if f.Status != felt.StatusOpen || !horizonStashed(f) {
						t.Fatal("target not resting")
					}
				case "handoff":
					if !workerHasHandoff(f) {
						t.Fatal("target not handed off")
					}
				}
				if f := mustRead(t, st, untouched); f.Status != felt.StatusActive || workerHasHandoff(f) {
					t.Fatal("wrong fiber mutated")
				}
				if explicitSource {
					if _, err := os.Stat(kills); !os.IsNotExist(err) {
						t.Fatal("explicit other fiber killed caller")
					}
				} else if verb != "rest" {
					if _, err := os.Stat(kills); err != nil {
						t.Fatalf("self exit did not kill renamed session: %v", err)
					}
				}
			})
		}
	}
}

func TestNativeWorkerIdentityFollowsLedgerAcrossStores(t *testing.T) {
	t.Parallel()
	for _, verb := range []string{"handoff", "close", "rest"} {
		t.Run(verb, func(t *testing.T) {
			t.Parallel()
			env := testEnv(t)
			sourceDir, source := newStore(t)
			_, destStore := newStore(t)
			seedShuttleRole(t, source, "source", felt.StatusActive, oneshot(), nil)
			seedShuttleRole(t, destStore, "nested/destination", felt.StatusActive, oneshot(), nil)
			src, dst := mustRead(t, source, "source"), mustRead(t, destStore, "nested/destination")
			env.Set("CODEX_THREAD_ID", "native-thread")
			env.Set("SHUTTLE_FIBER_PATH", src.Path)
			env.Set("SHUTTLE_HOST", "test-host")
			// The terminal session belongs to the dispatched worker, not to the
			// source fiber's previous assignment. Never terminate it here.
			kills, _ := stubWorkerExitTmux(t, env, shuttleTmuxSessionName(src.ID, src.UID), src.Path)
			records := []SessionProvenance{
				{Kind: "dispatch", Host: "test-host", Harness: "codex", Session: "native-thread", Fiber: src.ID, UID: src.UID, At: 1},
				{Kind: "migrate", Host: "test-host", Harness: "codex", Session: "native-thread", Fiber: dst.ID, UID: dst.UID, FiberPath: dst.Path, At: 2},
			}
			writeMessageIdentityLedger(t, env, records)
			env.Chdir(sourceDir)
			a := newApp(env)
			f, err := a.currentWorkerFiber()
			if err != nil || f == nil || f.UID != dst.UID || !a.samePath(f.Path, dst.Path) {
				t.Fatalf("inference = %+v (%v)", f, err)
			}
			if got := a.messageReplyTarget("shuttle://test-host/codex/native-thread"); got != dst.ID {
				t.Fatalf("reply_to = %q", got)
			}
			if worker, err := newestFiberWorkerRecord(src, records); err != nil || worker != nil {
				t.Fatalf("source retained moved worker: %+v (%v)", worker, err)
			}
			if worker, err := newestFiberWorkerRecord(dst, records); err != nil || worker == nil || worker.Kind != "migrate" {
				t.Fatalf("destination worker = %+v (%v)", worker, err)
			}
			args := []string{verb}
			if verb == "rest" {
				args = append(args, "--local")
			}
			// An app conversation lives on after its handoff; that is no failure.
			a.outlivesHandoff = func() bool { return true }
			if out, _, err := executeApp(t, a, sourceDir, args...); err != nil {
				t.Fatalf("%s: %v\n%s", verb, err, out)
			}
			if _, err := os.Stat(kills); !os.IsNotExist(err) {
				t.Fatal("native app exit killed inherited source terminal")
			}
			if f := mustRead(t, source, "source"); f.Status != felt.StatusActive || workerHasHandoff(f) {
				t.Fatal("source mutated")
			}
			dest := mustRead(t, destStore, dst.ID)
			if verb == "close" && dest.Status != felt.StatusClosed || verb == "rest" && !horizonStashed(dest) || verb == "handoff" && !workerHasHandoff(dest) {
				t.Fatal("destination not updated")
			}
		})
	}
}

func TestNativeWorkerDoesNotInheritUnboundIdentity(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	dir, st := newStore(t)
	seedShuttleRole(t, st, "parent", felt.StatusActive, oneshot(), nil)
	parent := mustRead(t, st, "parent")
	env.Chdir(dir)
	env.Set("SHUTTLE_FIBER_PATH", parent.Path)
	env.Set("AI_AGENT", "pi")
	env.Set("PI_SESSION_ID", "unbound-child")
	env.Set("CODEX_THREAD_ID", "inherited-codex")
	env.Set("SHUTTLE_HOST", "test-host")
	kills, _ := stubWorkerExitTmux(t, env, shuttleTmuxSessionName(parent.ID, parent.UID), parent.Path)
	a := newApp(env)
	if _, err := a.currentWorkerFiber(); err == nil {
		t.Fatal("unbound nested harness inherited worker assignment")
	}
	if a.isOwnFiber(parent) {
		t.Fatal("parent falsely recognized as own fiber")
	}
	a.endOwnTerminal()
	if _, err := os.Stat(kills); !os.IsNotExist(err) {
		t.Fatal("unbound child killed parent's terminal")
	}
}

func TestSessionBindingNewestAndConflicting(t *testing.T) {
	t.Parallel()
	address := messaging.Address{Host: "test-host", Harness: "codex", ID: "thread"}
	old := SessionProvenance{Host: address.Host, Harness: address.Harness, Session: address.ID, Fiber: "old", UID: "old-uid", Kind: "claim", At: 10}
	moved := old
	moved.Fiber, moved.UID, moved.Kind, moved.At = "new", "new-uid", "migrate", 20
	f := messageSessionFiber(address, []SessionProvenance{moved, old})
	if f == nil || f.ID != "new" {
		t.Fatalf("newest binding = %+v", f)
	}
	old.At = moved.At
	if f := messageSessionFiber(address, []SessionProvenance{moved, old}); f != nil {
		t.Fatalf("conflicting tie accepted: %+v", f)
	}
}

func workerHasHandoff(f *felt.Felt) bool {
	runtime := felt.MappingValueNode(f.ExtraFields["shuttle"], "runtime")
	return felt.MappingValueNode(runtime, "handed_off_at") != nil
}

func TestNativeWorkerRecoversRenamedLedgerPathByUID(t *testing.T) {
	t.Parallel()
	for _, reused := range []bool{false, true} {
		name := "missing-path"
		if reused {
			name = "reused-path"
		}
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			env := testEnv(t)
			sourceDir, source := newStore(t)
			_, destination := newStore(t)
			seedShuttleRole(t, source, "source", felt.StatusActive, oneshot(), nil)
			seedShuttleRole(t, destination, "destination", felt.StatusActive, oneshot(), nil)
			original := mustRead(t, destination, "destination")
			oldPath := original.Path
			newPath := destination.Path("renamed")
			if err := os.MkdirAll(filepath.Dir(newPath), 0755); err != nil {
				t.Fatal(err)
			}
			if err := os.Rename(oldPath, newPath); err != nil {
				t.Fatal(err)
			}
			if reused {
				seedShuttleRole(t, destination, "destination", felt.StatusActive, oneshot(), nil)
			}
			env.Chdir(sourceDir)
			env.Set("SHUTTLE_HOST", "test-host")
			env.Set("CODEX_THREAD_ID", "thread")
			env.Set("SHUTTLE_FIBER_PATH", source.Path("source"))
			// The ledger's canonical store hint must suffice even without registry
			// membership: the worker's project cwd is in another store.
			writeMessageIdentityLedger(t, env, []SessionProvenance{{Kind: "migrate", Host: "test-host", Harness: "codex", Session: "thread", Fiber: original.ID, UID: original.UID, FiberPath: oldPath, At: 1}})
			a := newApp(env)
			f, err := a.currentWorkerFiber()
			if err != nil || f == nil || f.ID != "renamed" || f.UID != original.UID || !a.samePath(f.Path, newPath) {
				t.Fatalf("renamed identity = %+v (%v)", f, err)
			}
			if out, err := runIn(t, env, sourceDir, "handoff"); err != nil {
				t.Fatalf("renamed native exit: %v\n%s", err, out)
			}
			if !workerHasHandoff(mustRead(t, destination, "renamed")) {
				t.Fatal("renamed destination not handed off")
			}
			if reused && workerHasHandoff(mustRead(t, destination, "destination")) {
				t.Fatal("replacement at old path mutated")
			}
		})
	}
}

func TestWorkerLedgerPathRequiresMatchingUID(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	_, st := newStore(t)
	seedShuttleRole(t, st, "f", felt.StatusActive, oneshot(), nil)
	a := newApp(env)
	if _, err := a.workerBindingFiber(SessionProvenance{FiberPath: st.Path("f"), UID: "wrong"}); err == nil {
		t.Fatal("mismatched ledger path accepted")
	}
	if _, err := a.workerBindingFiber(SessionProvenance{FiberPath: filepath.Join("relative", "f.md")}); err == nil {
		t.Fatal("relative ledger path accepted")
	}
}

// Plain exit verbs act on the worker's assigned fiber and leave its terminal
// session available for the next command.
func TestCodexWorkerExitsPlainlyUnderInheritedTerminal(t *testing.T) {
	t.Parallel()
	for _, verb := range []string{"handoff", "close", "rest"} {
		for _, explicit := range []bool{false, true} {
			name := verb + "/implicit"
			if explicit {
				name = verb + "/explicit"
			}
			t.Run(name, func(t *testing.T) {
				t.Parallel()
				env := testEnv(t)
				storeDir, st := newStore(t)
				seedShuttleRole(t, st, "other", felt.StatusActive, oneshot(), nil)
				seedShuttleRole(t, st, "mine", felt.StatusActive, oneshot(), nil)
				other, mine := mustRead(t, st, "other"), mustRead(t, st, "mine")
				env.Set("CODEX_THREAD_ID", "app-thread")
				env.Set("SHUTTLE_HOST", "test-host")
				env.Set("SHUTTLE_FIBER_PATH", other.Path)
				kills, _ := stubWorkerExitTmux(t, env, shuttleTmuxSessionName(other.ID, other.UID), other.Path)
				writeMessageIdentityLedger(t, env, []SessionProvenance{
					{Kind: "dispatch", Host: "test-host", Harness: "codex", Session: "app-thread", Fiber: mine.ID, UID: mine.UID, FiberPath: mine.Path, At: 1},
				})
				project := t.TempDir()
				args := []string{verb}
				if explicit {
					args = []string{"-C", storeDir, verb, "mine"}
				}
				if verb == "rest" {
					args = append(args, "--local")
				}
				if out, err := runIn(t, env, project, args...); err != nil {
					t.Fatalf("%v: %v\n%s", args, err, out)
				}
				if _, err := os.Stat(kills); !os.IsNotExist(err) {
					t.Fatal("codex exit killed the inherited terminal")
				}
				if f := mustRead(t, st, "other"); f.Status != felt.StatusActive || workerHasHandoff(f) {
					t.Fatal("inherited fiber mutated")
				}
				f := mustRead(t, st, "mine")
				if verb == "close" && f.Status != felt.StatusClosed || verb == "rest" && !horizonStashed(f) || verb == "handoff" && !workerHasHandoff(f) {
					t.Fatal("own fiber not updated")
				}
			})
		}
	}
}

// A Claude session that registered no receiver, started inside a registered
// Claude worker, exports its own CLAUDE_CODE_SESSION_ID. Ancestry finds only
// the parent; a bare close refuses rather than closing the parent's fiber.
func TestUnregisteredChildOfTheSameHarnessIsRefused(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	dir, st := newStore(t)
	seedShuttleRole(t, st, "parent", felt.StatusActive, oneshot(), nil)
	parent := mustRead(t, st, "parent")
	env.Set("SHUTTLE_HOST", "test-host")
	env.Set("CLAUDE_CODE_SESSION_ID", "unbound-child")
	registerSenderProcess(t, env, "claude", "parent-session", "test-host", os.Getppid())
	writeMessageIdentityLedger(t, env, []SessionProvenance{
		{Kind: "dispatch", Host: "test-host", Harness: "claude-code", Session: "parent-session", Fiber: parent.ID, UID: parent.UID, FiberPath: parent.Path, At: 1},
	})
	out, err := runIn(t, env, dir, "close")
	if f := mustRead(t, st, "parent"); f.Status != felt.StatusActive {
		t.Fatalf("unregistered child closed its parent's fiber\n%s", out)
	}
	if err == nil {
		t.Fatalf("unregistered child closed without a binding\n%s", out)
	}
}

// A harness started inside agy inherits ANTIGRAVITY_CONVERSATION_ID, which the
// environment reads first. A bare close from it must act on its own fiber, the
// nearest registered receiver's, and never on the agy parent's. A Pi that
// registered nothing under a registered parent is refused, not given the
// parent's fiber.
func TestNestedHarnessUnderAgyClosesItsOwnFiber(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ name, harness, key, ledger string }{
		{"claude", "claude", "CLAUDE_CODE_SESSION_ID", "claude-code"},
		{"codex", "codex", "CODEX_THREAD_ID", "codex"},
		{"unregistered pi", "pi", "PI_SESSION_ID", "pi"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			env := testEnv(t)
			dir, st := newStore(t)
			seedShuttleRole(t, st, "agy-parent", felt.StatusActive, oneshot(), nil)
			seedShuttleRole(t, st, "nested", felt.StatusActive, oneshot(), nil)
			parent, nested := mustRead(t, st, "agy-parent"), mustRead(t, st, "nested")
			env.Set("SHUTTLE_HOST", "test-host")
			env.Set("ANTIGRAVITY_CONVERSATION_ID", "agy-conversation")
			env.Set(tc.key, "nested-session")
			registerSenderProcess(t, env, "antigravity", "agy-conversation", "test-host", os.Getppid())
			bindings := []SessionProvenance{
				{Kind: "dispatch", Host: "test-host", Harness: "antigravity", Session: "agy-conversation", Fiber: parent.ID, UID: parent.UID, FiberPath: parent.Path, At: 1},
			}
			if tc.harness == "pi" {
				env.Set("AI_AGENT", "pi")
			} else {
				registerSenderProcess(t, env, tc.harness, "nested-session", "test-host", os.Getpid())
				bindings = append(bindings, SessionProvenance{Kind: "dispatch", Host: "test-host", Harness: tc.ledger, Session: "nested-session", Fiber: nested.ID, UID: nested.UID, FiberPath: nested.Path, At: 2})
			}
			writeMessageIdentityLedger(t, env, bindings)
			out, err := runIn(t, env, dir, "close")
			if f := mustRead(t, st, "agy-parent"); f.Status != felt.StatusActive {
				t.Fatalf("bare close from a %s session nested in agy closed the agy parent's fiber\n%s", tc.name, out)
			}
			if tc.harness == "pi" {
				if err == nil {
					t.Fatalf("unregistered pi closed without a binding\n%s", out)
				}
				return
			}
			if err != nil {
				t.Fatalf("close: %v\n%s", err, out)
			}
			if f := mustRead(t, st, "nested"); f.Status != felt.StatusClosed {
				t.Fatalf("nested fiber status = %s", f.Status)
			}
		})
	}
}
