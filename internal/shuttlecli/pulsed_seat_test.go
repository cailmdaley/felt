package shuttlecli

import (
	"strings"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/shuttle"
)

func pulsedSeatBlock(dir string) map[string]any {
	return map[string]any{
		"kind": "oneshot", "host": "test-host", "agent": "claude-opus", "project_dir": dir,
		"role": "vizier", "seat": true,
		"pulse": map[string]any{"every": "59m", "window": map[string]any{"start": "08:00", "end": "08:30", "tz": "Europe/Paris"}},
		"ask":   map[string]any{"text": "anything else tonight?", "at": "2026-11-30T23:50:00Z"},
		"runtime": map[string]any{
			"session_uuid":  "evening-session",
			"dispatched_at": "2026-11-30T07:00:00Z",
		},
	}
}

// Temper on an armed pulsed seat ends the day's session and keeps the pulse:
// the seat stays active with its ask cleared and its session concluded, and
// the runtime stamps that date and name the session survive for the pulse.
func TestTemperPulsedSeatEndsTheSessionAndKeepsThePulse(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	ownHost(t, env, "test-host")
	dir, st := newStore(t)
	seedShuttleRole(t, st, "vizier", felt.StatusActive, pulsedSeatBlock(dir), nil)
	before := time.Now().Add(-time.Second)

	out, err := runIn(t, env, dir, "close", "vizier", "--tempered=true", "--local")
	if err != nil {
		t.Fatalf("close: %v\n%s", err, out)
	}
	if !strings.Contains(out, "tempered the current session of vizier") || !strings.Contains(out, "pulse: armed for its next tick") {
		t.Fatalf("output = %q", out)
	}
	f := mustRead(t, st, "vizier")
	if f.Status != felt.StatusActive || readTempered(f) != nil || f.ClosedAt != nil {
		t.Fatalf("status %s tempered %v closed-at %v; want active, no verdict, open", f.Status, readTempered(f), f.ClosedAt)
	}
	if askOpen(t, f) {
		t.Fatal("the ask should be cleared")
	}
	if !handedOffAt(t, f).After(before) {
		t.Fatal("the session should be concluded now")
	}
	runtime := shuttleRuntimeMap(t, f)
	if runtime["thread_exit_verb"] != "tempered" || runtime["session_uuid"] != "evening-session" || runtime["dispatched_at"] == nil {
		t.Fatalf("runtime = %#v", runtime)
	}
	block, _, err := shuttle.BlockOf(f)
	if err != nil {
		t.Fatal(err)
	}
	if column := shuttle.Column(f, block, false, time.Now()); column != "roles" {
		t.Fatalf("column = %s, want roles", column)
	}
}

// Tempering an armed seat's session takes no closing post; Discard still
// retires the seat, and a verdict on a paused seat is the oneshot's verdict.
func TestTemperPulsedSeatRefusalsAndVerdicts(t *testing.T) {
	t.Parallel()
	cases := map[string]struct {
		status string
		args   []string
		want   string
		refuse string
	}{
		"a post":          {felt.StatusActive, []string{"--tempered=true", "--post", "done"}, "", "takes no closing post"},
		"discard":         {felt.StatusActive, []string{"--tempered=false"}, "discarded", ""},
		"a paused seat":   {felt.StatusOpen, []string{"--tempered=true"}, "tempered", ""},
		"a closed review": {felt.StatusClosed, []string{"--tempered=true"}, "tempered", ""},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			env := testEnv(t)
			ownHost(t, env, "test-host")
			dir, st := newStore(t)
			seedShuttleRole(t, st, "vizier", c.status, pulsedSeatBlock(dir), nil)
			out, err := runIn(t, env, dir, append([]string{"close", "vizier", "--local"}, c.args...)...)
			if c.refuse != "" {
				if err == nil || !strings.Contains(err.Error()+out, c.refuse) {
					t.Fatalf("want refusal %q, got %v\n%s", c.refuse, err, out)
				}
				if f := mustRead(t, st, "vizier"); f.Status != c.status || !askOpen(t, f) {
					t.Fatal("a refused temper wrote the fiber")
				}
				return
			}
			if err != nil {
				t.Fatalf("close: %v\n%s", err, out)
			}
			if f := mustRead(t, st, "vizier"); f.Status != felt.StatusClosed || shuttle.Verdict(f) != c.want {
				t.Fatalf("status %s verdict %q, want closed %q", f.Status, shuttle.Verdict(f), c.want)
			}
		})
	}
}
