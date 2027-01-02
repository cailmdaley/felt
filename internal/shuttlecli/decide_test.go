package shuttlecli

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/cailmdaley/felt/internal/felt"
)

func TestDecideLocalAndBatch(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	env.Set("SHUTTLE_HOST", "host")
	env.Set("SHUTTLE_HUMAN", "Alex")
	env.Set("SHUTTLE_EVENTS", "")
	eventsPath := filepath.Join(t.TempDir(), "events.jsonl")
	env.Set("SHUTTLE_EVENTS_FILE", eventsPath)
	dir, st := newStore(t)
	seedShuttleRole(t, st, "work/model", felt.StatusActive, map[string]any{
		"kind": "oneshot", "host": "host", "project_dir": t.TempDir(),
	}, nil)
	uid := mustRead(t, st, "work/model").UID

	// Single local decision.
	out, stderr, err := executeIn(t, env, dir,
		"decide", "work/model", "cut", "strict",
		"--label", "Keep strict cut",
		"--kind", "choice",
		"--mode", "default-go",
		"--note", "check residuals next",
		"--local",
	)
	if err != nil {
		t.Fatalf("decide local: %v %s", err, stderr)
	}
	if !strings.Contains(out, "cut = Keep strict cut") {
		t.Fatalf("unexpected stdout: %q", out)
	}

	// Clear an earlier decision.
	if _, stderr, err := executeIn(t, env, dir, "decide", "work/model", "cut", "--clear", "--local"); err != nil {
		t.Fatalf("decide clear: %v %s", err, stderr)
	}

	// Batch write via --batch (used by DecideController).
	batch := `{"fiber":"` + uid + `","decisions":[{"id":"tone","choice":"darker","label":"Darker wood","value":"0.35","kind":"taste","delivered":true},{"id":"premise","choice":"challenge","label":"Weak null test","note":"check split halves","kind":"challenge","delivered":true},{"id":"mask","choice":"comment","note":"either shape works","kind":"comment"}]}`
	out, stderr, err = executeIn(t, env, dir, "decide", "--local", "--batch", batch, "--json")
	if err != nil {
		t.Fatalf("decide batch: %v %s", err, stderr)
	}
	var batchResp map[string]any
	if err := json.Unmarshal([]byte(out), &batchResp); err != nil {
		t.Fatalf("invalid batch JSON %q: %v", out, err)
	}
	if batchResp["recorded"] != float64(3) {
		t.Fatalf("recorded = %v, want 3", batchResp["recorded"])
	}

	records := readBoardRecords(t, eventsPath)
	if len(records) != 5 {
		t.Fatalf("got %d records, want 5: %+v", len(records), records)
	}
	if records[0].Kind != "decision" || records[0].Fiber != uid || records[0].Decision == nil ||
		records[0].Decision.ID != "cut" || records[0].Decision.Choice != "strict" || records[0].Decision.Mode != "default-go" {
		t.Fatalf("record 0 = %+v", records[0])
	}
	if records[1].Decision == nil || records[1].Decision.Choice != "" {
		t.Fatalf("clear record = %+v", records[1])
	}
	if records[2].Decision == nil || records[2].Decision.Kind != "taste" || records[2].Decision.Value != "0.35" || !records[2].Decision.Delivered {
		t.Fatalf("taste record = %+v", records[2])
	}
	if records[3].Decision == nil || records[3].Decision.Kind != "challenge" || records[3].Decision.Note != "check split halves" {
		t.Fatalf("challenge record = %+v", records[3])
	}
	if records[4].Text != "comment on mask — either shape works" {
		t.Fatalf("comment record = %+v", records[4])
	}
}

func TestDecidePostsToDaemon(t *testing.T) {
	t.Parallel()
	var got map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/decide" || r.Method != http.MethodPost {
			http.NotFound(w, r)
			return
		}
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"recorded":true,"delivered":true}`))
	}))
	defer srv.Close()

	env := testEnv(t)
	env.Set("SHUTTLE_DAEMON_URL", srv.URL)
	out, stderr, err := executeIn(t, env, t.TempDir(),
		"decide", "work/model", "ia", "piecewise",
		"--label", "Switch to piecewise",
		"--deliver",
		"--origin", "worker-a",
		"--json",
	)
	if err != nil {
		t.Fatalf("decide via daemon: %v %s", err, stderr)
	}
	if !strings.Contains(out, `"delivered":true`) {
		t.Fatalf("unexpected output: %q", out)
	}
	if got["fiber_id"] != "work/model" || got["origin"] != "worker-a" || got["deliver"] != true {
		t.Fatalf("unexpected payload: %+v", got)
	}
}

func TestBoardOptionsAndCorrectsOnPostAskClose(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	env.Set("SHUTTLE_HOST", "host")
	env.Set("SHUTTLE_HUMAN", "Alex")
	env.Set("SHUTTLE_EVENTS", "")
	eventsPath := filepath.Join(t.TempDir(), "events.jsonl")
	env.Set("SHUTTLE_EVENTS_FILE", eventsPath)
	dir, st := newStore(t)
	seedShuttleRole(t, st, "hub", felt.StatusActive, map[string]any{
		"kind": "oneshot", "host": "host", "project_dir": t.TempDir(),
	}, nil)

	// Post with structured options and default-go mode.
	if _, stderr, err := executeIn(t, env, dir,
		"post", "--fiber", "hub", "--to", "human",
		"--option", "keep:Keep straight line",
		"--option", "piecewise:Switch to piecewise",
		"--default", "keep",
		"--mode", "default-go",
		"Keeping straight line unless you bend.",
	); err != nil {
		t.Fatalf("post with options: %v %s", err, stderr)
	}

	// Correction post linking the first record.
	first := readBoardRecords(t, eventsPath)
	if len(first) != 1 {
		t.Fatalf("got %d records", len(first))
	}
	if _, stderr, err := executeIn(t, env, dir,
		"post", "--fiber", "hub", "--to", "human",
		"--corrects", first[0].ID,
		"Correction: 3x2pt alone shifts by 1 sigma.",
	); err != nil {
		t.Fatalf("post with corrects: %v %s", err, stderr)
	}

	// Ask with structured options.
	if _, stderr, err := executeIn(t, env, dir,
		"ask", "hub", "Which cut?",
		"--option", "a:Option A",
		"--option", "b:Option B",
		"--mode", "hold",
	); err != nil {
		t.Fatalf("ask with options: %v %s", err, stderr)
	}

	// Close with --post, --option, and --corrects.
	if _, stderr, err := executeIn(t, env, dir,
		"close", "hub", "--local",
		"--post", "Final model settled.",
		"--option", "keep:Keep baseline",
		"--default", "keep",
		"--corrects", first[0].ID,
	); err != nil {
		t.Fatalf("close with options/corrects: %v %s", err, stderr)
	}

	records := readBoardRecords(t, eventsPath)
	if len(records) != 5 {
		t.Fatalf("got %d records, want 5", len(records))
	}
	if len(records[0].Options) != 2 || !records[0].Options[0].Default || records[0].Options[0].Mode != "default-go" {
		t.Fatalf("post options = %+v", records[0].Options)
	}
	if records[1].Corrects != first[0].ID {
		t.Fatalf("post corrects = %q, want %q", records[1].Corrects, first[0].ID)
	}
	if records[2].Kind != "asked" || len(records[2].Options) != 2 || records[2].Options[0].Mode != "hold" {
		t.Fatalf("ask options = %+v", records[2].Options)
	}
	if records[3].Kind != "closed" || records[3].Corrects != first[0].ID || len(records[3].Options) != 1 || !records[3].Options[0].Default {
		t.Fatalf("close record = %+v", records[3])
	}

	// Validation: --default without --option or unknown id is refused.
	if _, _, err := executeIn(t, env, dir, "post", "--fiber", "hub", "--default", "x", "bad"); err == nil {
		t.Fatal("expected refusal for --default without --option")
	}
	if _, _, err := executeIn(t, env, dir, "post", "--fiber", "hub", "--option", "a:A", "--default", "z", "bad"); err == nil {
		t.Fatal("expected refusal for unmatched --default")
	}
}
