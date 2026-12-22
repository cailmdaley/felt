package shuttlecli

import (
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/shuttle"
)

// arm reaches status: active from every state a fiber can be in, and --draft
// stops at open; it picks the writer, so the caller never has to.
func TestArmArmsFromEveryState(t *testing.T) {
	t.Parallel()
	pdir := t.TempDir()
	yes := true
	for _, tc := range []struct {
		name   string
		seed   func(*felt.Storage)
		args   []string
		status string
		kind   string
	}{
		{"note", func(s *felt.Storage) { seedPlainFiber(t, s, "f", "") }, []string{"--project-dir", pdir}, felt.StatusActive, "oneshot"},
		{"note as draft", func(s *felt.Storage) { seedPlainFiber(t, s, "f", "") }, []string{"--draft"}, felt.StatusOpen, "oneshot"},
		{"closed note", func(s *felt.Storage) { seedPlainFiber(t, s, "f", felt.StatusClosed) }, []string{"--project-dir", pdir}, felt.StatusActive, "oneshot"},
		{"note on a schedule", func(s *felt.Storage) { seedPlainFiber(t, s, "f", "") }, []string{"--project-dir", pdir, "--schedule", "0 9 * * 1-5", "--tz", "Europe/Paris"}, felt.StatusActive, "standing"},
		{"draft", func(s *felt.Storage) { seedShuttleRole(t, s, "f", felt.StatusOpen, oneshot(), nil) }, nil, felt.StatusActive, "oneshot"},
		{"armed", func(s *felt.Storage) { seedShuttleRole(t, s, "f", felt.StatusActive, oneshot(), nil) }, nil, felt.StatusActive, "oneshot"},
		{"closed", func(s *felt.Storage) { seedShuttleRole(t, s, "f", felt.StatusClosed, oneshot(), &yes) }, []string{"--local"}, felt.StatusActive, "oneshot"},
		{"closed to drafts", func(s *felt.Storage) { seedShuttleRole(t, s, "f", felt.StatusClosed, oneshot(), &yes) }, []string{"--draft", "--local"}, felt.StatusOpen, "oneshot"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			env := testEnv(t)
			ownHost(t, env, "testhost")
			dir, storage := newStore(t)
			tc.seed(storage)
			out, err := runIn(t, env, dir, append([]string{"arm", "f"}, tc.args...)...)
			if err != nil {
				t.Fatalf("arm: %v\n%s", err, out)
			}
			f := mustRead(t, storage, "f")
			block, ok, err := shuttle.BlockOf(f)
			if err != nil || !ok {
				t.Fatalf("no block after arm: %v", err)
			}
			if f.Status != tc.status || block.Kind != tc.kind {
				t.Fatalf("status=%q kind=%q, want %q %q\n%s", f.Status, block.Kind, tc.status, tc.kind, out)
			}
			if f.Status == felt.StatusActive && (readTempered(f) != nil || f.ClosedAt != nil) {
				t.Fatal("arm left a verdict on an armed fiber")
			}
		})
	}
}

func TestArmWritesFieldsBeforeArming(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	dir, storage := newStore(t)
	seedShuttleRole(t, storage, "f", felt.StatusOpen, oneshot(), nil)
	if out, err := runIn(t, env, dir, "arm", "f", "--agent", "claude-sonnet"); err != nil {
		t.Fatalf("arm --agent: %v\n%s", err, out)
	}
	f := mustRead(t, storage, "f")
	if block := officeOf(t, storage, "f"); block.Agent != "claude-sonnet" || f.Status != felt.StatusActive {
		t.Fatalf("agent=%q status=%q", block.Agent, f.Status)
	}
}

func TestArmDraftRefusesAnArmedFiber(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	dir, storage := newStore(t)
	seedShuttleRole(t, storage, "f", felt.StatusActive, oneshot(), nil)
	_, err := runIn(t, env, dir, "arm", "f", "--draft")
	if err == nil || !strings.Contains(err.Error(), "shuttle pause f") {
		t.Fatalf("arm --draft on an armed fiber: %v", err)
	}
	if mustRead(t, storage, "f").Status != felt.StatusActive {
		t.Fatal("refusal changed the status")
	}
}

func TestSetWritesEachFieldThroughItsWriter(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	dir, storage := newStore(t)
	seedFiber(t, storage, "roles/editor", roleTestUID, "", nil, nil)
	seedShuttleRole(t, storage, "f", felt.StatusOpen, oneshot(), nil)
	out, err := runIn(t, env, dir, "set", "f",
		"agent=claude-sonnet", "effort=high", "role=editor", "seat=true", "channel=The Mill",
		"kind=standing", "schedule=0 7 * * *", "tz=Europe/Paris", "outcome=Halfway there")
	if err != nil {
		t.Fatalf("set: %v\n%s", err, out)
	}
	f := mustRead(t, storage, "f")
	block := officeOf(t, storage, "f")
	if block.Agent != "claude-sonnet" || block.Effort != "high" || shuttle.OfficeOf(block.Role) != "editor" || !block.Seat ||
		block.Channel != "The Mill" || block.Kind != "standing" || block.Schedule == nil ||
		block.Schedule.Expr != "0 7 * * *" || block.Schedule.TZ != "Europe/Paris" || f.Outcome != "Halfway there" {
		t.Fatalf("fields after set: %+v outcome=%q", block, f.Outcome)
	}
	if f.Status != felt.StatusOpen {
		t.Fatalf("set changed the lifecycle: %q", f.Status)
	}

	if out, err := runIn(t, env, dir, "set", "f", "role=", "channel="); err != nil {
		t.Fatalf("clearing: %v\n%s", err, out)
	}
	if block := officeOf(t, storage, "f"); block.Role != "" || block.Seat || block.Channel != "" {
		t.Fatalf("empty values should clear: %+v", block)
	}

	out, err = runIn(t, env, dir, "set", "f")
	if err != nil || !strings.Contains(out, "agent        claude-sonnet") || !strings.Contains(out, "schedule     0 7 * * *") {
		t.Fatalf("set with no pairs should print the fields: %v\n%s", err, out)
	}
}

func TestSetRefusesWhatItCannotWrite(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	dir, storage := newStore(t)
	seedShuttleRole(t, storage, "f", felt.StatusOpen, oneshot(), nil)
	for _, pairs := range [][]string{{"colour=blue"}, {"agent"}, {"agent=claude-opus", "agent=claude-sonnet"}, {"seat=maybe"}} {
		if _, err := runIn(t, env, dir, append([]string{"set", "f"}, pairs...)...); err == nil {
			t.Fatalf("set accepted %v", pairs)
		}
	}
	if block := officeOf(t, storage, "f"); block.Agent != "claude-opus" {
		t.Fatalf("a refused set wrote: %+v", block)
	}
}

func TestCloseTemperAndDiscardRecordTheVerdict(t *testing.T) {
	t.Parallel()
	for flag, want := range map[string]bool{"--temper": true, "--discard": false} {
		t.Run(flag, func(t *testing.T) {
			t.Parallel()
			env := testEnv(t)
			dir, storage := newStore(t)
			seedShuttleRole(t, storage, "f", felt.StatusClosed, oneshot(), nil)
			if out, err := runIn(t, env, dir, "close", "f", flag, "--local"); err != nil {
				t.Fatalf("close %s: %v\n%s", flag, err, out)
			}
			if got := readTempered(mustRead(t, storage, "f")); got == nil || *got != want {
				t.Fatalf("tempered = %v, want %v", got, want)
			}
		})
	}
}

// A renamed verb still works and names its replacement, except to the daemon,
// whose stderr merges into what it reads.
func TestRenamedVerbNamesItsReplacement(t *testing.T) {
	t.Parallel()
	for _, daemon := range []bool{false, true} {
		env := testEnv(t)
		if daemon {
			env.Set("SHUTTLE_DAEMON_CALL", "1")
		}
		dir, storage := newStore(t)
		seedShuttleRole(t, storage, "f", felt.StatusOpen, oneshot(), nil)
		_, stderr, err := executeIn(t, env, dir, "resume", "f")
		if err != nil {
			t.Fatal(err)
		}
		if mustRead(t, storage, "f").Status != felt.StatusActive {
			t.Fatal("renamed verb stopped working")
		}
		if noted := strings.Contains(stderr, "is now `shuttle arm`"); noted == daemon {
			t.Fatalf("daemon=%v stderr=%q", daemon, stderr)
		}
	}
}

// Regression: a first `shuttle arm` said "armed" and nothing else while the
// new daemon's boot quarantine held the launch.
func TestArmSaysTheOwnerHoldsNewLaunches(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name  string
		state string
		args  []string
		note  bool
	}{
		{"held", `{"local":{"boot_quarantine":true}}`, nil, true},
		{"released", `{"local":{"boot_quarantine":false}}`, nil, false},
		{"a draft launches nothing", `{"local":{"boot_quarantine":true}}`, []string{"--draft"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			env := testEnv(t)
			ownHost(t, env, "testhost")
			dir, storage := newStore(t)
			seedPlainFiber(t, storage, "f", "")
			serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/api/v1/state/composite" {
					http.NotFound(w, r)
					return
				}
				fmt.Fprint(w, tc.state)
			}))
			out, err := runIn(t, env, dir, append([]string{"arm", "f", "--project-dir", t.TempDir()}, tc.args...)...)
			if err != nil {
				t.Fatalf("arm: %v\n%s", err, out)
			}
			if got := strings.Contains(out, "testhost holds new launches") && strings.Contains(out, "`shuttle daemon release`"); got != tc.note {
				t.Fatalf("says launches are held: %v, want %v\n%s", got, tc.note, out)
			}
		})
	}
}
