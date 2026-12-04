package feltcli

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
)

func TestEditWaitsForLifecycleLockAndReloads(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	seedFiber(t, storage, "worker", "", felt.StatusActive, map[string]any{"runtime": map[string]any{"dispatched_at": "2026-01-01T00:00:00Z"}}, nil)
	unlock, err := storage.LockFiber("worker")
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	done := make(chan error, 1)
	go func() { _, err := runCommand(t, dir, "edit", "worker", "--outcome", "New digest"); done <- err }()
	select {
	case err := <-done:
		t.Fatalf("edit bypassed held lifecycle lock: %v", err)
	case <-time.After(200 * time.Millisecond):
	}
	current := mustRead(t, storage, "worker")
	if err := current.SetStatus(felt.StatusClosed, time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := current.SetExtraField("shuttle", map[string]any{"runtime": map[string]any{"handed_off_at": "2026-01-02T00:00:00Z"}}); err != nil {
		t.Fatal(err)
	}
	current.Body = "Worker result"
	if err := storage.Write(current); err != nil {
		t.Fatal(err)
	}
	if err := unlock(); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	got := mustRead(t, storage, "worker")
	if got.Status != felt.StatusClosed || got.ClosedAt == nil || got.Body != "Worker result" || got.Outcome != "New digest" || !strings.Contains(got.ExtraFields["shuttle"].Content[1].Content[0].Value, "handed_off_at") {
		t.Fatalf("edit lost current lifecycle/content: %+v", got)
	}
}

func TestEditMetadataFlags(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	if err := storage.Write(&felt.Felt{
		ID:        "fiber-a",
		Name:      "Fiber A",
		CreatedAt: mustParseTime(t, "2026-04-10T09:00:00Z"),
	}); err != nil {
		t.Fatalf("Write: %v", err)
	}

	out, err := runCommand(t, dir, "edit", "fiber-a",
		"--name", "Renamed",
		"--status", "active",
		"--tag", "alpha,beta",
		"--outcome", "Landed.",
	)
	if err != nil {
		t.Fatalf("edit metadata: %v\n%s", err, out)
	}

	f, err := storage.Read("fiber-a")
	if err != nil {
		t.Fatalf("Read: %v", err)
	}
	if f.Name != "Renamed" {
		t.Fatalf("Name = %q, want %q", f.Name, "Renamed")
	}
	if f.Status != felt.StatusActive {
		t.Fatalf("Status = %q, want %q", f.Status, felt.StatusActive)
	}
	if !f.HasTag("alpha") || !f.HasTag("beta") {
		t.Fatalf("Tags = %v, want alpha+beta", f.Tags)
	}
	if f.Outcome != "Landed." {
		t.Fatalf("Outcome = %q, want %q", f.Outcome, "Landed.")
	}
}

func TestEditStampsUpdatedAt(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	created := mustParseTime(t, "2026-04-10T09:00:00Z")
	if err := storage.Write(&felt.Felt{
		ID:        "fiber-a",
		Name:      "Fiber A",
		CreatedAt: created,
	}); err != nil {
		t.Fatalf("Write: %v", err)
	}

	out, err := runCommand(t, dir, "edit", "fiber-a", "--outcome", "Landed.")
	if err != nil {
		t.Fatalf("edit: %v\n%s", err, out)
	}

	f, err := storage.Read("fiber-a")
	if err != nil {
		t.Fatalf("Read: %v", err)
	}
	// A felt edit is a content write felt records, so it advances the durable
	// recency anchor past creation — that's what a fresh clone reads to know
	// the fiber was worked recently.
	if f.UpdatedAt == nil {
		t.Fatalf("edit did not stamp updated-at")
	}
	if !f.UpdatedAt.After(created) {
		t.Fatalf("updated-at = %v, want strictly after created-at %v", f.UpdatedAt, created)
	}
}

func TestEditBodyOverwriteDetection(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	if err := storage.Write(&felt.Felt{
		ID:        "fiber-a",
		Name:      "Fiber A",
		CreatedAt: mustParseTime(t, "2026-04-10T09:00:00Z"),
		Body:      "original body",
	}); err != nil {
		t.Fatalf("Write: %v", err)
	}

	out, err := runCommand(t, dir, "edit", "fiber-a", "--body", "replacement body")
	if err != nil {
		t.Fatalf("edit body: %v\n%s", err, out)
	}
	if out != "Updated fiber-a (body overwritten)\n" {
		t.Fatalf("unexpected output: %q", out)
	}
}

// TestEditSetUnsetExtraScalars covers the generic opaque-scalar writer that the
// cross-host kanban horizon path shells: --set is YAML-typed (so cold=true is a
// real boolean in the JSON the board UI reads), --unset removes, and a full
// horizon round-trip set→unset leaves the frontmatter clean.
func TestEditSetUnsetExtraScalars(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	if err := storage.Write(&felt.Felt{
		ID:        "fiber-a",
		Name:      "Fiber A",
		CreatedAt: mustParseTime(t, "2026-04-10T09:00:00Z"),
	}); err != nil {
		t.Fatalf("Write: %v", err)
	}

	if out, err := runCommand(t, dir, "edit", "fiber-a",
		"--set", "horizon=stashed",
		"--set", "cold=true",
	); err != nil {
		t.Fatalf("edit --set: %v\n%s", err, out)
	}

	f, err := storage.Read("fiber-a")
	if err != nil {
		t.Fatalf("Read: %v", err)
	}
	// Type fidelity is the contract: the board UI reads `typeof cold === 'boolean'`.
	encoded, err := json.Marshal(f)
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}
	if !strings.Contains(string(encoded), `"cold":true`) {
		t.Fatalf("cold did not round-trip as a JSON boolean: %s", encoded)
	}
	if !strings.Contains(string(encoded), `"horizon":"stashed"`) {
		t.Fatalf("horizon did not round-trip as a JSON string: %s", encoded)
	}
	if node := f.ExtraFields["cold"]; node == nil || node.Tag != "!!bool" {
		t.Fatalf("cold node tag = %v, want !!bool", node)
	}

	// Unsetting both keys returns the frontmatter to clean.
	if out, err := runCommand(t, dir, "edit", "fiber-a",
		"--unset", "horizon",
		"--unset", "cold",
	); err != nil {
		t.Fatalf("edit --unset: %v\n%s", err, out)
	}
	f, err = storage.Read("fiber-a")
	if err != nil {
		t.Fatalf("Read after unset: %v", err)
	}
	if _, ok := f.ExtraFields["horizon"]; ok {
		t.Fatalf("horizon survived --unset: %v", f.ExtraFields)
	}
	if _, ok := f.ExtraFields["cold"]; ok {
		t.Fatalf("cold survived --unset: %v", f.ExtraFields)
	}
}

// TestEditSetUnsetGuards covers the fail-loud rails: native keys are refused on
// both verbs, malformed --set is rejected, and --set will not scalar-clobber a
// structured value (the shuttle: block).
func TestEditSetUnsetGuards(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	f := &felt.Felt{
		ID:        "fiber-a",
		Name:      "Fiber A",
		CreatedAt: mustParseTime(t, "2026-04-10T09:00:00Z"),
	}
	// Seed a structured extra field (a mapping) to exercise the clobber guard.
	if err := f.SetExtraField("shuttle", map[string]any{"kind": "oneshot", "agent": "claude-opus"}); err != nil {
		t.Fatalf("SetExtraField shuttle: %v", err)
	}
	if err := storage.Write(f); err != nil {
		t.Fatalf("Write: %v", err)
	}

	cases := []struct {
		name string
		args []string
		want string
	}{
		{"set native key", []string{"--set", "status=active"}, "native field"},
		{"unset native key", []string{"--unset", "outcome"}, "native field"},
		{"set without equals", []string{"--set", "horizon"}, "expected key=value"},
		{"set empty value", []string{"--set", "horizon="}, "empty value"},
		{"set clobbers structured", []string{"--set", "shuttle=oops"}, "structured value"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			out, err := runCommand(t, dir, append([]string{"edit", "fiber-a"}, tc.args...)...)
			if err == nil {
				t.Fatalf("expected error, got success: %s", out)
			}
			if !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("error %q does not mention %q", err.Error(), tc.want)
			}
		})
	}
}

func TestOutcomeAtStampedOnOutcomeWriteAndPreservedAcrossOtherEdits(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)

	// add with -o stamps outcome-at at creation time.
	if out, err := runCommand(t, dir, "add", "with-outcome", "With outcome", "-o", "First result."); err != nil {
		t.Fatalf("add -o: %v\n%s", err, out)
	}
	f, err := storage.Read("with-outcome")
	if err != nil {
		t.Fatal(err)
	}
	if f.OutcomeAt == nil || !f.OutcomeAt.Equal(f.CreatedAt) {
		t.Fatalf("add -o outcome-at = %v, want CreatedAt %v", f.OutcomeAt, f.CreatedAt)
	}

	// Pin outcome-at to a past instant so we can verify later writes preserve or advance it.
	past := mustParseTime(t, "2026-11-10T09:00:00Z")
	f.OutcomeAt = &past
	if err := storage.Write(f); err != nil {
		t.Fatal(err)
	}

	// Non-outcome edits and re-setting identical outcome text leave outcome-at untouched.
	if out, err := runCommand(t, dir, "edit", "with-outcome", "-t", "tag1", "-s", "active"); err != nil {
		t.Fatalf("edit non-outcome: %v\n%s", err, out)
	}
	if out, err := runCommand(t, dir, "edit", "with-outcome", "-o", "First result."); err != nil {
		t.Fatalf("edit same outcome: %v\n%s", err, out)
	}
	f, err = storage.Read("with-outcome")
	if err != nil {
		t.Fatal(err)
	}
	if f.OutcomeAt == nil || !f.OutcomeAt.Equal(past) {
		t.Fatalf("outcome-at moved on non-outcome/identical edit: got %v, want %v", f.OutcomeAt, past)
	}

	// Changing the outcome advances outcome-at, and show --field / --json expose it.
	if out, err := runCommand(t, dir, "edit", "with-outcome", "-o", "Revised result."); err != nil {
		t.Fatalf("edit new outcome: %v\n%s", err, out)
	}
	f, err = storage.Read("with-outcome")
	if err != nil {
		t.Fatal(err)
	}
	if f.OutcomeAt == nil || !f.OutcomeAt.After(past) {
		t.Fatalf("outcome-at did not advance on new outcome: got %v, past %v", f.OutcomeAt, past)
	}
	fieldOut, err := runCommand(t, dir, "show", "with-outcome", "--field", "outcome-at")
	if err != nil || strings.TrimSpace(fieldOut) == "" {
		t.Fatalf("show --field outcome-at = %q (%v)", fieldOut, err)
	}
	jsonOut, err := runCommand(t, dir, "show", "with-outcome", "--json")
	if err != nil || !strings.Contains(jsonOut, `"outcome_at"`) {
		t.Fatalf("show --json missing outcome_at: %s (%v)", jsonOut, err)
	}

	// Clearing the outcome clears outcome-at.
	if out, err := runCommand(t, dir, "edit", "with-outcome", "-o", ""); err != nil {
		t.Fatalf("clear outcome: %v\n%s", err, out)
	}
	f, err = storage.Read("with-outcome")
	if err != nil {
		t.Fatal(err)
	}
	if f.Outcome != "" || f.OutcomeAt != nil {
		t.Fatalf("after clearing outcome: outcome=%q outcome-at=%v", f.Outcome, f.OutcomeAt)
	}
}
