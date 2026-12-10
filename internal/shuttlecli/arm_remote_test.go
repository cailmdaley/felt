package shuttlecli

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/cailmdaley/felt/internal/felt"
)

// Named regression: `shuttle arm` from a hub whose synchronized copy predates
// the owner's close. The hub's copy says active, the owner's says closed; arm
// judged by the hub's copy, sent a resume, and the owner refused it with
// "shuttle arm clears the verdict" — the command just run. --carry first
// replaced the owner's closing outcome with the hub's stale one; it now rides
// the reopen's launch, and the owner's adopt keeps its outcome.
func TestArmReopensAThreadClosedOnItsOwner(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name  string
		query func(f *felt.Felt) string
		flags []string
	}{
		{name: "by path", query: func(*felt.Felt) string { return "work/task" }},
		{name: "by ulid", query: func(f *felt.Felt) string { return f.UID }},
		{name: "with --carry", query: func(*felt.Felt) string { return "work/task" }, flags: []string{"--carry"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			env := remoteLifecycleEnv(t)
			dir, storage := newStore(t)
			seedShuttleRole(t, storage, "work/task", felt.StatusActive, remoteShuttleBlock(t.TempDir()), nil)
			mirror := mustRead(t, storage, "work/task")
			before := fileText(t, mirror.Path)

			var dispatch requestBodies
			serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/api/v1/fibers/" + mirror.UID:
					if r.URL.Query().Get("origin") != "worker" {
						t.Errorf("owner read origin = %q, want worker", r.URL.Query().Get("origin"))
					}
					owner := map[string]any{
						"id": mirror.UID, "uid": mirror.UID, "slug": "work/task", "name": "Task",
						"status": "closed", "outcome": "the owner's closing outcome",
						"shuttle": map[string]any{"host": "worker", "kind": "oneshot", "agent": "claude-opus", "project_dir": "/remote/project"},
					}
					_ = json.NewEncoder(w).Encode(map[string]any{"fibers": []map[string]any{{"fiber": owner}}})
				case "/api/v1/dispatch":
					dispatch.record(t, r)
					_, _ = w.Write([]byte(`{"dispatched":true}`))
				default:
					t.Errorf("unexpected request %s", r.URL.Path)
					http.NotFound(w, r)
				}
			}))

			args := append([]string{"arm", tc.query(mirror)}, tc.flags...)
			if out, _, err := executeIn(t, env, dir, args...); err != nil {
				t.Fatalf("arm: %v\n%s", err, out)
			}
			got := dispatch.last()
			if got["fiber_id"] != mirror.UID || got["origin"] != "worker" || got["force"] != true || got["resume_mode"] != "fresh" {
				t.Fatalf("dispatch payload = %#v; want the owner's reopen route", got)
			}
			carry := len(tc.flags) > 0
			if document, sent := got["document"]; sent != carry || (carry && (document != before || got["carry"] != true)) {
				t.Fatalf("document sent = %v, want %v (only --carry sends this host's copy)", sent, carry)
			}
			if fileText(t, mirror.Path) != before {
				t.Fatal("arm wrote the hub's mirror")
			}
		})
	}
}

// The other direction: the hub's copy still says closed after the owner
// reopened it as a draft, and arm resumes it there rather than force-launching.
func TestArmResumesADraftTheHubStillSeesClosed(t *testing.T) {
	t.Parallel()
	env := remoteLifecycleEnv(t)
	dir, storage := newStore(t)
	seedShuttleRole(t, storage, "work/task", felt.StatusClosed, remoteShuttleBlock(t.TempDir()), nil)
	mirror := mustRead(t, storage, "work/task")

	var lifecycle requestBodies
	serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, "/api/v1/fibers/"):
			owner := map[string]any{
				"id": mirror.UID, "uid": mirror.UID, "slug": "work/task", "name": "Task", "status": "open",
				"shuttle": map[string]any{"host": "worker", "kind": "oneshot", "agent": "claude-opus", "project_dir": "/remote/project"},
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"fibers": []map[string]any{{"fiber": owner}}})
		case r.URL.Path == "/api/v1/lifecycle":
			lifecycle.record(t, r)
			_, _ = w.Write([]byte("resumed work/task (status: active)\n"))
		case r.URL.Path == "/api/v1/state/composite":
			_, _ = w.Write([]byte(`{"remotes":{}}`))
		default:
			t.Errorf("unexpected request %s", r.URL.Path)
			http.NotFound(w, r)
		}
	}))

	if out, _, err := executeIn(t, env, dir, "arm", "work/task"); err != nil {
		t.Fatalf("arm: %v\n%s", err, out)
	}
	if got := lifecycle.last(); got["action"] != "resume" || got["fiber"] != mirror.UID {
		t.Fatalf("lifecycle payload = %#v; want a resume on the owner", got)
	}
}
