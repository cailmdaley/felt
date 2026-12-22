package shuttlecli

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/shuttle"
)

// seedOrchestrated writes hub, whose live worker is session "chair-session",
// and its thread hub/t.
func seedOrchestrated(t *testing.T, storage *felt.Storage) {
	t.Helper()
	seedShuttleRole(t, storage, "hub", felt.StatusActive, oneshot(), nil)
	hub := mustRead(t, storage, "hub")
	if err := shuttle.SetRuntimeField(hub, "session_uuid", "chair-session"); err != nil {
		t.Fatal(err)
	}
	if err := storage.Write(hub); err != nil {
		t.Fatal(err)
	}
	seedShuttleRole(t, storage, "hub/t", felt.StatusActive, oneshot(), nil)
}

func orchestratorActed(t *testing.T, storage *felt.Storage, id string) string {
	t.Helper()
	runtime := felt.MappingValueNode(mustRead(t, storage, id).ExtraFields["shuttle"], "runtime")
	if node := felt.MappingValueNode(runtime, orchestratorActedKey); node != nil {
		return node.Value
	}
	return ""
}

func runtimeValue(t *testing.T, storage *felt.Storage, id, key string) string {
	t.Helper()
	runtime := felt.MappingValueNode(mustRead(t, storage, id).ExtraFields["shuttle"], "runtime")
	if node := felt.MappingValueNode(runtime, key); node != nil {
		return node.Value
	}
	return ""
}

// The orchestrator's own rest, close and ask on its thread are marked with the
// publication's stamp; the same verbs from any other session are not.
func TestOrchestratorActsOnItsThreadAreMarked(t *testing.T) {
	t.Parallel()
	for _, actor := range []string{"chair-session", "thread-session", ""} {
		for _, verb := range []string{"rest", "close", "ask", "rest-routed"} {
			env := testEnv(t)
			env.Set("CLAUDE_CODE_SESSION_ID", "")
			args := []string{}
			switch verb {
			case "rest":
				env.Set("CLAUDE_CODE_SESSION_ID", actor)
				args = []string{"rest", "hub/t", "--local"}
			case "rest-routed":
				// The daemon writes on the caller's behalf, outside any harness.
				args = []string{"rest", "hub/t", "--local", "--actor", actor}
			case "close":
				env.Set("CLAUDE_CODE_SESSION_ID", actor)
				args = []string{"close", "hub/t"}
			case "ask":
				env.Set("CLAUDE_CODE_SESSION_ID", actor)
				args = []string{"ask", "hub/t", "which one?"}
			}
			dir, storage := newStore(t)
			seedOrchestrated(t, storage)
			if out, err := runIn(t, env, dir, args...); err != nil {
				t.Fatalf("%s by %q: %v\n%s", verb, actor, err, out)
			}
			got := orchestratorActed(t, storage, "hub/t")
			want := ""
			if actor == "chair-session" {
				f := mustRead(t, storage, "hub/t")
				switch verb {
				case "close":
					want = f.ClosedAt.Format(time.RFC3339Nano)
				case "ask":
					block, _, _ := shuttle.BlockOf(f)
					want = block.Ask.At
				default:
					want = runtimeValue(t, storage, "hub/t", "handed_off_at")
				}
				if want == "" {
					t.Fatalf("%s: no publication stamp", verb)
				}
			}
			if got != want {
				t.Errorf("%s by %q: %s = %q, want %q", verb, actor, orchestratorActedKey, got, want)
			}
		}
	}
}

// A rest routed to the daemon carries the caller's session, which the daemon's
// own write (outside any harness) cannot read from its environment.
func TestRoutedRestCarriesTheCallersSession(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	env.Set("SHUTTLE_HOST", "test-host")
	env.Set("CLAUDE_CODE_SESSION_ID", "chair-session")
	dir, storage := newStore(t)
	seedShuttleRole(t, storage, "hub/t", felt.StatusActive, map[string]any{"kind": "oneshot", "host": "test-host", "project_dir": dir}, nil)
	var body map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/lifecycle" {
			_ = json.NewDecoder(r.Body).Decode(&body)
		}
		w.Write([]byte("rested hub/t\n"))
	}))
	t.Cleanup(server.Close)
	env.Set("SHUTTLE_DAEMON_URL", server.URL)
	if out, err := runIn(t, env, dir, "rest", "hub/t"); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	if body["action"] != "rest" || body["actor"] != "chair-session" {
		t.Fatalf("routed body %v", body)
	}
}

// An archived constitution orchestrates nothing: containment skips archived
// ancestors, while orchestratorOf resolves to the nearest active, non-archived
// ancestor and falls back to the nearest non-archived ancestor when none is
// active (e.g. a wholly resting family).
func TestOrchestratorSkipsArchivedAndDormantAncestors(t *testing.T) {
	t.Parallel()
	_, storage := newStore(t)
	yes := true
	seedShuttleRole(t, storage, "hub", felt.StatusActive, oneshot(), nil)
	seedShuttleRole(t, storage, "hub/landing", felt.StatusClosed, oneshot(), &yes)
	seedShuttleRole(t, storage, "hub/landing/seed", felt.StatusActive, oneshot(), nil)
	seedShuttleRole(t, storage, "hub/review", felt.StatusClosed, oneshot(), nil)
	seedShuttleRole(t, storage, "hub/review/t", felt.StatusActive, oneshot(), nil)
	seedShuttleRole(t, storage, "hub/blinding", felt.StatusOpen, oneshot(), nil)
	seedShuttleRole(t, storage, "hub/blinding/annulus", felt.StatusClosed, oneshot(), nil)
	seedShuttleRole(t, storage, "hub/standing", felt.StatusActive, map[string]any{"kind": "standing", "schedule": map[string]any{"expr": "0 * * * *"}, "agent": "claude-opus", "host": "test-host", "project_dir": "/tmp"}, nil)
	seedShuttleRole(t, storage, "hub/standing/run", felt.StatusActive, oneshot(), nil)

	// Wholly resting family: no active ancestor, so dormant parent keeps review.
	seedShuttleRole(t, storage, "paused", felt.StatusOpen, oneshot(), nil)
	seedShuttleRole(t, storage, "paused/sub", felt.StatusOpen, oneshot(), nil)
	seedShuttleRole(t, storage, "paused/sub/task", felt.StatusClosed, oneshot(), nil)

	for thread, want := range map[string]string{
		"hub/landing/seed":     "hub",
		"hub/review/t":         "hub",
		"hub/blinding/annulus": "hub",
		"hub/standing/run":     "hub/standing",
		"paused/sub/task":      "paused/sub",
	} {
		got := testApp(t).orchestratorOf(storage, mustRead(t, storage, thread))
		if got == nil || got.ID != want {
			t.Errorf("%s: orchestrator %v, want %s", thread, got, want)
		}
	}

	for thread, want := range map[string]string{
		"hub/landing/seed":     "hub",
		"hub/review/t":         "hub/review",
		"hub/blinding/annulus": "hub/blinding",
		"paused/sub/task":      "paused/sub",
	} {
		got := testApp(t).containmentParentOf(storage, mustRead(t, storage, thread))
		if got == nil || got.ID != want {
			t.Errorf("%s: containmentParentOf %v, want %s", thread, got, want)
		}
	}
}

// A thread whose parent's document lives on another host answers to the
// parent its creation reference pins, as the daemon's containment does.
func TestOrchestratorFollowsThePinnedParent(t *testing.T) {
	t.Parallel()
	_, storage := newStore(t)
	parent := map[string]any{"uid": "01PARENT0000000000000000000", "host": "elsewhere", "slug": "hub", "name": "Hub"}
	block := oneshot()
	block["thread_parent"] = parent
	seedShuttleRole(t, storage, "hub/t", felt.StatusActive, block, nil)
	got := testApp(t).orchestratorOf(storage, mustRead(t, storage, "hub/t"))
	if got == nil || got.ID != "hub" || got.UID != parent["uid"] || got.Name != "Hub" {
		t.Fatalf("orchestrator %+v, want the pinned hub", got)
	}

	stray := oneshot()
	stray["thread_parent"] = map[string]any{"uid": "01OTHER00000000000000000000", "host": "elsewhere", "slug": "other", "name": "Other"}
	seedShuttleRole(t, storage, "lone/t", felt.StatusActive, stray, nil)
	if got := testApp(t).orchestratorOf(storage, mustRead(t, storage, "lone/t")); got != nil {
		t.Fatalf("orchestrator %+v for a reference naming another path", got)
	}
}

// A thread whose parent's document is in another store of this host answers to
// that document, as the daemon's containment does: a parent at work outranks
// the active constitutions above it, its own acts are marked, and one with a
// verdict is passed over.
func TestOrchestratorInAnotherStore(t *testing.T) {
	t.Parallel()
	yes := true
	for _, tc := range []struct {
		name, status string
		tempered     *bool
		want, acted  string
	}{
		{"at work", felt.StatusActive, nil, "hub", "chair-session"},
		{"put down under an active grandparent", felt.StatusOpen, nil, "top", "top-session"},
		{"archived", felt.StatusClosed, &yes, "top", "top-session"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			hubDir, hubs := newStore(t)
			dir, storage := newStore(t)
			worked := func(st *felt.Storage, id, status, session string, tempered *bool) *felt.Felt {
				block := oneshot()
				block["runtime"] = map[string]any{"session_uuid": session}
				seedShuttleRole(t, st, id, status, block, tempered)
				return mustRead(t, st, id)
			}
			parents := map[string]*felt.Felt{
				"hub": worked(hubs, "hub", tc.status, "chair-session", tc.tempered),
				"top": worked(storage, "top", felt.StatusActive, "top-session", nil),
			}
			block := oneshot()
			block["thread_parent"] = map[string]any{"uid": parents["hub"].UID, "host": "test-host", "slug": "top/hub", "name": "Hub"}
			seedShuttleRole(t, storage, "top/hub/t", felt.StatusActive, block, nil)

			env := testEnv(t)
			env.Set("SHUTTLE_STORES", hubDir+","+dir)
			env.Set("SHUTTLE_EVENTS", "")
			sink := filepath.Join(t.TempDir(), "events.jsonl")
			env.Set("SHUTTLE_EVENTS_FILE", sink)
			if out, err := runIn(t, env, dir, "post", "found it", "--fiber", "top/hub/t"); err != nil {
				t.Fatalf("post: %v\n%s", err, out)
			}
			var posted boardRecord
			if err := json.Unmarshal([]byte(fileText(t, sink)), &posted); err != nil {
				t.Fatal(err)
			}
			if posted.To == nil || posted.To.Fiber != parents[tc.want].UID {
				t.Errorf("post addressed to %+v, want %s", posted.To, tc.want)
			}
			for _, actor := range []string{"chair-session", "top-session"} {
				if out, err := runIn(t, env, dir, "rest", "top/hub/t", "--local", "--actor", actor); err != nil {
					t.Fatalf("rest: %v\n%s", err, out)
				}
				marked := orchestratorActed(t, storage, "top/hub/t") == runtimeValue(t, storage, "top/hub/t", "handed_off_at")
				if marked != (actor == tc.acted) {
					t.Errorf("rest by %s marked as its orchestrator's own: %v", actor, marked)
				}
			}
		})
	}
}
