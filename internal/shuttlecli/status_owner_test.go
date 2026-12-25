package shuttlecli

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/shuttle"
)

func TestStatusUsesOwnerStateAndLabelsUnavailableLocalCopy(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name  string
		code  int
		want  string
		stale bool
		// source is what an unavailable owner's state is read from.
		source string
		// actedInGit is a change of state the feed has not seen.
		actedInGit bool
	}{
		{name: "closed", code: 200, want: "closed"},
		{name: "unavailable", code: 502, want: "closed", stale: true, source: "owner_cache"},
		{name: "unavailable, later in Git", code: 502, want: "active", stale: true, source: "local_fallback", actedInGit: true},
		{name: "authoritative missing", code: 404},
		{name: "malformed owner", code: 200, want: "malformed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			env := remoteLifecycleEnv(t)
			dir, st := newStore(t)
			seedShuttleRole(t, st, "source", felt.StatusActive, remoteShuttleBlock("/remote/project"), nil)
			local := mustRead(t, st, "source")
			if tc.actedInGit {
				if err := shuttle.SetRuntimeField(local, "dispatched_at", "2026-12-24T15:03:27Z"); err != nil {
					t.Fatal(err)
				}
				if err := st.Write(local); err != nil {
					t.Fatal(err)
				}
			}
			owner := map[string]any{"id": local.UID, "uid": local.UID, "slug": "source", "name": "Source", "status": "closed", "shuttle": map[string]any{"kind": "oneshot", "host": "worker", "project_dir": "/remote/project"}}
			serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/api/v1/fibers/composite" {
					_ = json.NewEncoder(w).Encode(map[string]any{"origins": map[string]any{"worker": map[string]any{"stale": false}}, "fibers": []any{map[string]any{"origin": "worker", "fiber": owner}}})
					return
				}
				if r.URL.Path == "/api/v1/state/composite" {
					http.Error(w, "unavailable", 503)
					return
				}
				if r.URL.Query().Get("origin") != "worker" {
					t.Errorf("read not owner routed: %s", r.URL.String())
				}
				if tc.code != 200 {
					http.Error(w, "owner response", tc.code)
					return
				}
				if tc.want == "malformed" {
					_, _ = w.Write([]byte(`{"fibers":[{"fiber":{"name":"wrong"}}]}`))
					return
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"fibers": []any{map[string]any{"fiber": owner}}})
			}))
			stdout, _, err := executeIn(t, env, dir, "status", "source", "--json")
			if tc.code == 404 || tc.want == "malformed" {
				if err == nil {
					t.Fatalf("owner failure silently fell back: %s", stdout)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			var got map[string]any
			if err := json.Unmarshal([]byte(stdout), &got); err != nil {
				t.Fatal(err)
			}
			if got["status"] != tc.want || got["stale"] != tc.stale {
				t.Fatalf("status result = %#v", got)
			}
			if tc.stale && got["source"] != tc.source {
				t.Fatalf("unlabelled local state: %#v", got)
			}
		})
	}
}

func TestStatusAllIncludesOwnerOnlyClosedAndRestedInventory(t *testing.T) {
	t.Parallel()
	env := remoteLifecycleEnv(t)
	dir, _ := newStore(t)
	serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/state/composite":
			_, _ = w.Write([]byte(`{"local":{"host":"hub","eligible":[],"standing_roles":[]},"remotes":{"worker":{"snapshot":{"host":"worker","eligible":[],"standing_roles":[]},"stale":false}}}`))
		case "/api/v1/fibers/composite":
			_, _ = w.Write([]byte(`{"host":"hub","origins":{"worker":{"stale":false}},"fibers":[{"origin":"worker","fiber":{"id":"01JARZ3NDEKTSV4RRFFQ69G5FA","uid":"01JARZ3NDEKTSV4RRFFQ69G5FA","slug":"owner/closed","name":"Closed","status":"closed","shuttle":{"kind":"oneshot","host":"worker"}}},{"origin":"worker","fiber":{"id":"01JARZ3NDEKTSV4RRFFQ69G5FB","uid":"01JARZ3NDEKTSV4RRFFQ69G5FB","slug":"owner/rested","name":"Rested","status":"open","horizon":"stashed","shuttle":{"kind":"oneshot","host":"worker"}}}]}`))
		default:
			t.Errorf("unexpected request %s", r.URL.String())
			http.NotFound(w, r)
		}
	}))
	stdout, _, err := executeIn(t, env, dir, "status", "--all", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var rows []FiberStatus
	if err := json.Unmarshal([]byte(stdout), &rows); err != nil {
		t.Fatal(err)
	}
	if len(rows) != 2 || rows[0].State != "closed" || rows[1].State != "resting" {
		t.Fatalf("owner inventory omitted or misclassified: %s", stdout)
	}
}

func TestStatusShowsOwnerPulseRuntimeForLocalFiber(t *testing.T) {
	t.Parallel()
	env := remoteLifecycleEnv(t)
	dir, storage := newStore(t)
	block := map[string]any{"kind": "oneshot", "host": "hub", "pulse": map[string]any{"every": "59m", "window": map[string]any{"start": "08:00", "end": "20:00", "tz": "Europe/Paris"}}}
	seedShuttleRole(t, storage, "life/vizier", felt.StatusActive, block, nil)
	fiber := mustRead(t, storage, "life/vizier")
	next := "2026-11-02T08:59:00Z"
	serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/state/composite" {
			_ = json.NewEncoder(w).Encode(map[string]any{"local": map[string]any{"host": "hub", "eligible": []any{}, "pulses": []any{map[string]any{"fiber_id": fiber.UID, "uid": fiber.UID, "every": "59m", "window": map[string]any{"start": "08:00", "end": "20:00", "tz": "Europe/Paris"}, "state": "scheduled", "next_tick": next}}}, "remotes": map[string]any{}})
			return
		}
		if r.URL.Path != "/api/v1/fibers/composite" {
			t.Errorf("unexpected request %s", r.URL.String())
			http.NotFound(w, r)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"host":    "hub",
			"origins": map[string]any{"hub": map[string]any{"stale": false, "cache": map[string]any{"state": "fresh"}}},
			"fibers": []any{map[string]any{
				"origin": "hub",
				"fiber":  map[string]any{"id": fiber.UID, "uid": fiber.UID, "slug": fiber.ID},
				"pulse":  map[string]any{"state": "scheduled", "next_tick": next, "last_tick": nil},
			}},
		})
	}))
	a := withStubbedLiveSessions(t, env, map[string]bool{})
	text, _, err := executeApp(t, a, dir, "status")
	if err != nil || strings.Count(text, "  pulse ") != 1 || !strings.Contains(text, "next "+next) {
		t.Fatalf("pulse must be printed once with its next tick: %v\n%s", err, text)
	}
	for _, args := range [][]string{{"status", "--json"}, {"status", "life/vizier", "--json"}} {
		out, _, err := executeApp(t, a, dir, args...)
		if err != nil {
			t.Fatalf("%v: %v\n%s", args, err, out)
		}
		if args[1] == "--json" {
			var rows []FiberStatus
			if err := json.Unmarshal([]byte(out), &rows); err != nil {
				t.Fatal(err)
			}
			if len(rows) != 1 || rows[0].PulseRuntime == nil || rows[0].PulseRuntime.State != "scheduled" || rows[0].PulseRuntime.NextTick == nil || *rows[0].PulseRuntime.NextTick != next {
				t.Fatalf("table pulse runtime = %#v (%s)", rows, out)
			}
		} else {
			var row map[string]any
			if err := json.Unmarshal([]byte(out), &row); err != nil {
				t.Fatal(err)
			}
			runtime, ok := row["pulse_runtime"].(map[string]any)
			if !ok || runtime["state"] != "scheduled" || runtime["next_tick"] != next {
				t.Fatalf("single-fiber pulse runtime = %#v", row)
			}
		}
	}
}

func TestThreadStaleLabelPreservesEveryState(t *testing.T) {
	for _, state := range []string{"Archived", "Resting", "Working", "To review", "Armed", "Draft"} {
		row := threadRow{State: state, Stale: true, HostUnreachable: true}
		if got := row.stateLabel(); !strings.HasPrefix(got, state+" · last known;") {
			t.Errorf("state %s label = %s", state, got)
		}
	}
}

func TestStatusTableFetchesOwnerInventoryOnce(t *testing.T) {
	t.Parallel()
	env := remoteLifecycleEnv(t)
	dir, st := newStore(t)
	seedShuttleRole(t, st, "one", felt.StatusActive, remoteShuttleBlock("/remote/project"), nil)
	seedShuttleRole(t, st, "two", felt.StatusActive, remoteShuttleBlock("/remote/project"), nil)
	one := mustRead(t, st, "one")
	two := mustRead(t, st, "two")
	var requests atomic.Int32
	serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/fibers/composite" {
			t.Errorf("table made per-document request: %s", r.URL.String())
			http.NotFound(w, r)
			return
		}
		requests.Add(1)
		fibers := []any{}
		for _, f := range []*felt.Felt{one, two} {
			fibers = append(fibers, map[string]any{"origin": "worker", "fiber": map[string]any{"id": f.UID, "uid": f.UID, "slug": f.ID, "status": "closed", "shuttle": map[string]any{"kind": "oneshot", "host": "worker"}}})
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"origins": map[string]any{"worker": map[string]any{"stale": false}}, "fibers": fibers})
	}))
	stdout, _, err := executeIn(t, env, dir, "status", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var rows []FiberStatus
	if err := json.Unmarshal([]byte(stdout), &rows); err != nil {
		t.Fatal(err)
	}
	if requests.Load() != 1 || len(rows) != 2 || rows[0].State != "closed" || rows[1].State != "closed" {
		t.Fatalf("requests %d; rows %s", requests.Load(), stdout)
	}
}

func TestStatusTableDoesNotTreatUnknownOrColdOwnerAsEmpty(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, origins string
		fallback      bool
	}{
		{name: "unknown origin", origins: `{}`, fallback: true},
		{name: "cold cache", origins: `{"worker":{"stale":false,"cache":{"state":"cold"}}}`, fallback: true},
		{name: "fresh owner absent", origins: `{"worker":{"stale":false,"cache":{"state":"fresh"}}}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			env := remoteLifecycleEnv(t)
			dir, st := newStore(t)
			seedShuttleRole(t, st, "source", felt.StatusActive, remoteShuttleBlock("/remote/project"), nil)
			serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/api/v1/fibers/composite" {
					_, _ = fmt.Fprintf(w, `{"origins":%s,"fibers":[]}`, tc.origins)
					return
				}
				if !tc.fallback {
					t.Errorf("fresh authoritative absence caused owner/local retry: %s", r.URL.String())
				}
				http.Error(w, "unavailable", http.StatusBadGateway)
			}))
			stdout, _, err := executeIn(t, env, dir, "status", "--json")
			if err != nil {
				t.Fatal(err)
			}
			var rows []FiberStatus
			if err := json.Unmarshal([]byte(stdout), &rows); err != nil {
				t.Fatal(err)
			}
			if tc.fallback {
				if len(rows) != 1 || !rows[0].Stale || rows[0].Source != "local_fallback" {
					t.Fatalf("unmarked/lost local fallback: %s", stdout)
				}
			} else if len(rows) != 0 {
				t.Fatalf("fresh absence resurrected mirror: %s", stdout)
			}
		})
	}
}

func TestThreadIncompleteOwnerCacheReportsUnknown(t *testing.T) {
	for _, cache := range []string{"cold", "partial"} {
		node := ThreadNode{ID: "task", State: "Unknown", Stale: true, OwnerCacheState: cache}
		rows, _ := threadRows([]ThreadNode{node}, true)
		if len(rows) != 1 || rows[0].HostUnreachable || rows[0].OwnerCacheState != cache || rows[0].stateLabel() != "Unknown · owner cache "+cache {
			t.Fatalf("incomplete owner cache mislabeled: %#v", rows)
		}
	}
	row := threadRow{State: "Unknown", Stale: true}
	if got := row.stateLabel(); strings.Contains(got, "unreachable") || strings.Contains(got, "last known") {
		t.Fatalf("staleness invented an outage: %s", got)
	}
}

func TestStatusUnknownOwnerAndMirrorInventory(t *testing.T) {
	env := remoteLifecycleEnv(t)
	dir, st := newStore(t)
	seedShuttleRole(t, st, "retired", felt.StatusClosed, map[string]any{"kind": "oneshot", "host": "retired"}, nil)
	serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/state/composite":
			fmt.Fprint(w, `{"local":{"host":"hub"},"remotes":{}}`)
		case "/api/v1/fibers/composite":
			fmt.Fprint(w, `{"host":"hub","origins":{"hub":{}},"fibers":[{"origin":"hub","fiber":{"slug":"retired","status":"closed","shuttle":{"kind":"oneshot","host":"retired"}}},{"origin":"hub","fiber":{"slug":"owned","status":"active","shuttle":{"kind":"oneshot"}}},{"origin":"another","fiber":{"slug":"owned","status":"active","shuttle":{"kind":"oneshot"}}}]}`)
		default:
			http.Error(w, `unknown origin "retired": not in this daemon's fleet`, 400)
		}
	}))
	for _, args := range [][]string{{"status", "--json"}, {"status", "--all", "--json"}} {
		out, _, err := executeIn(t, env, dir, args...)
		if err != nil {
			t.Fatalf("%v: %v", args, err)
		}
		var rows []FiberStatus
		if err := json.Unmarshal([]byte(out), &rows); err != nil {
			t.Fatal(err)
		}
		count := 0
		ownedCount := 0
		for _, row := range rows {
			if row.FiberID == "owned" {
				ownedCount++
			}
			if row.FiberID == "owned" && row.State == "ownership disagreement" {
				t.Fatalf("hostless local document misclassified: %s", out)
			}
			if row.FiberID == "retired" {
				count++
				if row.Origin != "retired" || !strings.Contains(row.State, "unresolvable") {
					t.Fatalf("row: %+v", row)
				}
			}
		}
		if count != 1 || (len(args) == 3 && ownedCount != 1) {
			t.Fatalf("rows: %s", out)
		}
	}
}

func TestStatusAllReportsUnmatchedInventoryDisagreement(t *testing.T) {
	env := remoteLifecycleEnv(t)
	dir, _ := newStore(t)
	serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/state/composite":
			fmt.Fprint(w, `{"local":{"host":"hub"},"remotes":{}}`)
		case "/api/v1/fibers/composite":
			fmt.Fprint(w, `{"host":"hub","origins":{"hub":{}},"fibers":[{"origin":"hub","fiber":{"slug":"only-in-feed","status":"active","shuttle":{"kind":"oneshot","host":"other"}}}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	out, _, err := executeIn(t, env, dir, "status", "--all", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var rows []FiberStatus
	if err := json.Unmarshal([]byte(out), &rows); err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 || rows[0].State != "ownership disagreement" || rows[0].Origin != "other" || !strings.Contains(rows[0].ReadError, "hub") {
		t.Fatalf("rows: %s", out)
	}
}

// A listing asks an owner that cannot answer at most once, and not at all when
// the daemon's own polling already fails to reach it.
func TestStatusTableAsksAnUnreachableOwnerAtMostOnce(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, origins string
		requests      int32
	}{
		{"polling already fails", `{"worker":{"stale":true,"last_error":"timeout"}}`, 0},
		{"not answering", `{}`, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			env := remoteLifecycleEnv(t)
			dir, st := newStore(t)
			for _, id := range []string{"one", "two", "three"} {
				seedShuttleRole(t, st, id, felt.StatusActive, remoteShuttleBlock("/remote/project"), nil)
			}
			var requests atomic.Int32
			serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/api/v1/fibers/composite" {
					_, _ = fmt.Fprintf(w, `{"origins":%s,"fibers":[]}`, tc.origins)
					return
				}
				requests.Add(1)
				http.Error(w, "unavailable", http.StatusBadGateway)
			}))
			stdout, _, err := executeIn(t, env, dir, "status", "--json")
			if err != nil {
				t.Fatal(err)
			}
			var rows []FiberStatus
			if err := json.Unmarshal([]byte(stdout), &rows); err != nil {
				t.Fatal(err)
			}
			if requests.Load() != tc.requests || len(rows) != 3 {
				t.Fatalf("requests %d, want %d; rows %s", requests.Load(), tc.requests, stdout)
			}
			for _, row := range rows {
				if !row.Stale || row.Source != "local_fallback" || row.ReadError == "" {
					t.Fatalf("unmarked local copy: %+v", row)
				}
			}
		})
	}
}
