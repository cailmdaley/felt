package feltcli

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/sysenv"
)

// TestHookSessionEnvelope verifies the SessionStart envelope shape and that
// the additionalContext text matches the format the bash hook emitted: the
// directive line, then either Active / Open + entries (or the empty marker),
// then Recently Touched with truncated outcomes.
func TestUnknownHookVerbDrainsStdinWithoutOutput(t *testing.T) {
	t.Parallel()
	dir, _ := newStore(t)
	env, _ := testEnv(t)
	stdin := strings.NewReader(`{"hook":"event","message":"payload"}`)
	env.Stdin = stdin
	stdout, stderr, err := executeIn(t, env, dir, "hook", "event")
	if err != nil || stdout != "" || stderr != "" {
		t.Fatalf("unknown hook result stdout=%q stderr=%q err=%v", stdout, stderr, err)
	}
	if stdin.Len() != 0 {
		t.Fatalf("unknown hook left %d bytes of stdin unread", stdin.Len())
	}
}

func TestOldEventHookPipesPayloadToSilentUnknownVerb(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	hookDir := t.TempDir()
	oldEvent, err := os.ReadFile("testdata/old-event.sh")
	if err != nil {
		t.Fatal(err)
	}
	feltResolver, err := os.ReadFile("../../claude-plugin/hooks/felt-bin.sh")
	if err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string][]byte{"event.sh": oldEvent, "felt-bin.sh": feltResolver} {
		if err := os.WriteFile(filepath.Join(hookDir, name), content, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	testBinary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	wrapper := filepath.Join(t.TempDir(), "felt")
	wrapperScript := `#!/bin/sh
if [ "$1 $2" = "hook --help" ]; then exit 0; fi
FELT_TEST_HOOK_ARGS="$*" exec "$FELT_TEST_BINARY" -test.run=^TestUnknownHookVerbSubprocessHelper$
`
	if err := os.WriteFile(wrapper, []byte(wrapperScript), 0o755); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("/bin/bash", filepath.Join(hookDir, "event.sh"))
	cmd.Stdin = strings.NewReader(`{"hook":"event","payload":"keep this out of agent context"}`)
	cmd.Env = append(os.Environ(), "HOME="+home, "FELT_BIN="+wrapper, "FELT_TEST_BINARY="+testBinary)
	out, err := cmd.CombinedOutput()
	if err != nil || len(out) != 0 {
		t.Fatalf("old event hook result err=%v output=%q", err, out)
	}
}

func TestUnknownHookVerbSubprocessHelper(t *testing.T) {
	t.Parallel()
	args := os.Getenv("FELT_TEST_HOOK_ARGS")
	if args == "" {
		return
	}
	// This is the felt binary's main, run in a child process.
	os.Exit(Run(sysenv.OS(), strings.Fields(args)))
}

func TestHookSessionEnvelope(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)

	active := &felt.Felt{
		ID:        "alpha",
		Name:      "Alpha task",
		Status:    "active",
		Tags:      []string{"work"},
		CreatedAt: mustParseTime(t, "2026-04-10T09:00:00Z"),
	}
	closedRecent := &felt.Felt{
		ID:        "beta",
		Name:      "Beta finding",
		Status:    "closed",
		Tags:      []string{"finding"},
		CreatedAt: mustParseTime(t, "2026-04-11T09:00:00Z"),
		Outcome:   strings.Repeat("x", 150),
	}
	for _, f := range []*felt.Felt{active, closedRecent} {
		if err := storage.Write(f); err != nil {
			t.Fatalf("Write(%s): %v", f.ID, err)
		}
	}

	out := runHookCommand(t, dir, "hook", "session")

	var env sessionEnvelope
	if err := json.Unmarshal([]byte(out), &env); err != nil {
		t.Fatalf("envelope unmarshal: %v\n%s", err, out)
	}
	if env.HookSpecificOutput.HookEventName != "SessionStart" {
		t.Fatalf("hookEventName = %q, want SessionStart", env.HookSpecificOutput.HookEventName)
	}

	ctx := env.HookSpecificOutput.AdditionalContext
	// Head line carries the recency timestamp (no events here, so recency falls
	// back to created-at), rendered with the same local format as the hook.
	alphaHead := active.CreatedAt.Local().Format("2006-01-02 15:04") + " — alpha"
	betaHead := closedRecent.CreatedAt.Local().Format("2006-01-02 15:04") + " — beta"
	for _, want := range []string{
		"# Felt Workflow Context",
		"Activate the `felt` skill",
		"## Active / Open",
		"◐ " + alphaHead + "\n    Alpha task (work)",
		"## Recently Touched",
		"● " + betaHead + "\n    Beta finding (finding)",
		// Outcome truncated to 100 chars + ellipsis.
		"    → " + strings.Repeat("x", 100) + "...",
	} {
		if !strings.Contains(ctx, want) {
			t.Fatalf("context missing %q:\n%s", want, ctx)
		}
	}
}

// TestSessionSectionPlacement: active and open fibers land in Active / Open;
// closed and untracked fibers land in Recently Touched. A fiber appears in at
// most one section.
func TestSessionSectionPlacement(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)

	base := mustParseTime(t, "2026-04-10T09:00:00Z")
	fibers := []*felt.Felt{
		{ID: "act", Name: "Active one", Status: felt.StatusActive, CreatedAt: base},
		{ID: "opn", Name: "Open one", Status: felt.StatusOpen, CreatedAt: base.Add(time.Hour)},
		{ID: "cls", Name: "Closed one", Status: felt.StatusClosed, CreatedAt: base.Add(2 * time.Hour)},
		{ID: "unt", Name: "Untracked one", CreatedAt: base.Add(3 * time.Hour)},
	}
	for _, f := range fibers {
		if err := storage.Write(f); err != nil {
			t.Fatalf("Write(%s): %v", f.ID, err)
		}
	}

	ctx := sessionContextFor(t, dir)
	inFlightSec, recentSec := sectionBody(ctx, "## Active / Open"), sectionBody(ctx, "## Recently Touched")

	for _, id := range []string{"act", "opn"} {
		if !strings.Contains(inFlightSec, id) {
			t.Fatalf("%s missing from Active / Open:\n%s", id, inFlightSec)
		}
		if strings.Contains(recentSec, " "+id+"\n") {
			t.Fatalf("in-flight fiber %s leaked into Recently Touched:\n%s", id, recentSec)
		}
	}
	for _, id := range []string{"cls", "unt"} {
		if strings.Contains(inFlightSec, " "+id+"\n") {
			t.Fatalf("remaining fiber %s leaked into Active / Open:\n%s", id, inFlightSec)
		}
		if !strings.Contains(recentSec, id) {
			t.Fatalf("%s missing from Recently Touched:\n%s", id, recentSec)
		}
	}
}

// TestSessionRecencyOrdering: sections sort by the git-durable RecencyAnchor
// (updated-at when present, else created-at) DESC — never file mtime.
// A long outcome is cut between characters: a byte cut left half of one, which
// the envelope's JSON then replaced with U+FFFD.
func TestSessionCutsOutcomeBetweenCharacters(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	closed := &felt.Felt{ID: "done", Name: "Done", Status: felt.StatusClosed, Outcome: "x" + strings.Repeat("é", 150)}
	if err := storage.Write(closed); err != nil {
		t.Fatal(err)
	}
	out, err := runCommand(t, dir, "session")
	if err != nil {
		t.Fatal(err)
	}
	if want := "→ x" + strings.Repeat("é", 99) + "...\n"; !strings.Contains(out, want) {
		t.Fatalf("session outcome line, want %q:\n%s", want, out)
	}
}

func TestSessionRecencyOrdering(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)

	// Three closed fibers, created oldest→newest as old/mid/noev. We give `old`
	// the newest updated-at so the durable anchor overrides created-at ordering;
	// `noev` has no updated-at and must fall back to its created-at. Active/open
	// fibers use the same ordering signal across status boundaries.
	base := mustParseTime(t, "2026-04-01T00:00:00Z")
	stamp := func(f *felt.Felt, at time.Time) *felt.Felt { f.Touch(at); return f }
	fibers := []*felt.Felt{
		stamp(&felt.Felt{ID: "old", Name: "Old", Status: felt.StatusClosed, CreatedAt: base}, mustParseTime(t, "2026-06-01T00:00:00Z")),
		stamp(&felt.Felt{ID: "mid", Name: "Mid", Status: felt.StatusClosed, CreatedAt: base.Add(24 * time.Hour)}, mustParseTime(t, "2026-05-01T00:00:00Z")),
		{ID: "noev", Name: "No update", Status: felt.StatusClosed, CreatedAt: base.Add(48 * time.Hour)},
		stamp(&felt.Felt{ID: "active", Name: "Active", Status: felt.StatusActive, CreatedAt: base}, mustParseTime(t, "2026-05-01T00:00:00Z")),
		stamp(&felt.Felt{ID: "open", Name: "Open", Status: felt.StatusOpen, CreatedAt: base.Add(24 * time.Hour)}, mustParseTime(t, "2026-06-01T00:00:00Z")),
	}
	for _, f := range fibers {
		if err := storage.Write(f); err != nil {
			t.Fatalf("Write(%s): %v", f.ID, err)
		}
	}

	ctx := sessionContextFor(t, dir)
	inFlightSec := mustSection(t, ctx, "## Active / Open")
	recentSec := mustSection(t, ctx, "## Recently Touched")
	assertOrder(t, inFlightSec, "open", "active")
	// Expected order: old (updated 06-01) > mid (updated 05-01) > noev (created 04-03).
	assertOrder(t, recentSec, "old", "mid", "noev")
}

// TestSessionHeadShowsRecencyTimestamp: the head line carries the recency
// timestamp (updated-at) rendered in local time, so the visible label matches
// the sort key — and shows the update time, not the fiber's created-at.
func TestSessionHeadShowsRecencyTimestamp(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)

	created := mustParseTime(t, "2026-04-01T00:00:00Z")
	gamma := &felt.Felt{ID: "gamma", Name: "Gamma", Status: felt.StatusActive, CreatedAt: created}
	// An update a month after creation: the head must show the update time, not
	// the created-at fallback.
	touched := mustParseTime(t, "2026-05-15T14:30:00Z")
	gamma.Touch(touched)
	if err := storage.Write(gamma); err != nil {
		t.Fatalf("Write(gamma): %v", err)
	}

	ctx := sessionContextFor(t, dir)
	if want := "◐ " + touched.Local().Format("2006-01-02 15:04") + " — gamma"; !strings.Contains(ctx, want) {
		t.Fatalf("head missing recency timestamp %q:\n%s", want, ctx)
	}
	if bad := created.Local().Format("2006-01-02 15:04") + " — gamma"; strings.Contains(ctx, bad) {
		t.Fatalf("head used created-at instead of event recency:\n%s", ctx)
	}
}

// TestSessionSectionCaps: each section renders at most five fibers even when
// more qualify.
func TestSessionSectionCaps(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)

	base := mustParseTime(t, "2026-04-01T00:00:00Z")
	for i := 0; i < 15; i++ {
		at := base.Add(time.Duration(i) * time.Hour)
		if err := storage.Write(&felt.Felt{
			ID:        fmt.Sprintf("tracked-%02d", i),
			Name:      fmt.Sprintf("Tracked %02d", i),
			Status:    []string{felt.StatusActive, felt.StatusOpen}[i%2],
			CreatedAt: at,
		}); err != nil {
			t.Fatalf("Write tracked-%02d: %v", i, err)
		}
		if err := storage.Write(&felt.Felt{
			ID:        fmt.Sprintf("closed-%02d", i),
			Name:      fmt.Sprintf("Closed %02d", i),
			Status:    felt.StatusClosed,
			CreatedAt: at,
		}); err != nil {
			t.Fatalf("Write closed-%02d: %v", i, err)
		}
	}

	ctx := sessionContextFor(t, dir)
	// The slug now follows the recency timestamp + " — " separator on the head
	// line, so count by that separator rather than the bare icon.
	if got := strings.Count(ctx, " — tracked-"); got != sessionSectionLimit {
		t.Fatalf("active/open entries shown = %d, want %d:\n%s", got, sessionSectionLimit, ctx)
	}
	if got := strings.Count(ctx, " — closed-"); got != sessionSectionLimit {
		t.Fatalf("recently-touched entries shown = %d, want %d:\n%s", got, sessionSectionLimit, ctx)
	}
}

func TestSessionCommandPrintsPlainContext(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)

	active := &felt.Felt{
		ID:        "alpha",
		Name:      "Alpha task",
		Status:    "active",
		Tags:      []string{"work"},
		CreatedAt: mustParseTime(t, "2026-04-10T09:00:00Z"),
	}
	if err := storage.Write(active); err != nil {
		t.Fatalf("Write(%s): %v", active.ID, err)
	}

	text := runHookCommand(t, dir, "session")
	if !strings.HasPrefix(text, "# Felt Workflow Context\n") {
		t.Fatalf("session should print plain context text, got:\n%s", text)
	}
	if strings.Contains(text, "hookSpecificOutput") || strings.Contains(text, "additionalContext") {
		t.Fatalf("session should not print hook JSON envelope:\n%s", text)
	}
	wantHead := "◐ " + active.CreatedAt.Local().Format("2006-01-02 15:04") + " — alpha"
	if !strings.Contains(text, wantHead+"\n    Alpha task (work)") {
		t.Fatalf("session context missing active fiber:\n%s", text)
	}
}

func TestSessionWarnsOnLegacyFlatStore(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	for _, name := range []string{"old-thing-1a2b3c4d", "other-9f8e7d6c"} {
		content := "---\nname: " + name + "\n---\n"
		if err := os.WriteFile(filepath.Join(storage.Root(), name+".md"), []byte(content), 0644); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}

	ctx := sessionContextFor(t, dir)
	if !strings.Contains(ctx, "## Attention") {
		t.Fatalf("session context missing Attention section:\n%s", ctx)
	}
	if !strings.Contains(ctx, "run `felt migrate --dry-run`, then `felt migrate`") {
		t.Fatalf("session context missing legacy migration hint:\n%s", ctx)
	}
}

// TestSessionWarnsOnStrayFiberFiles: a stray fiber file inside a fiber's
// folder raises the same Attention note, named for what it is; a blocked one,
// which migrate cannot fold, does not recommend migrate.
func TestSessionWarnsOnStrayFiberFiles(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	parent := &felt.Felt{ID: "parent", Name: "Parent", CreatedAt: mustParseTime(t, "2026-04-10T09:00:00Z")}
	if err := storage.Write(parent); err != nil {
		t.Fatalf("Write: %v", err)
	}
	if err := os.WriteFile(filepath.Join(storage.Root(), "parent", "leaf.md"), []byte("---\nname: leaf\nstatus: open\n---\n"), 0644); err != nil {
		t.Fatalf("write stray: %v", err)
	}

	ctx := sessionContextFor(t, dir)
	for _, want := range []string{
		"## Attention",
		"1 stray fiber file(s) sitting bare inside fiber folders",
		"run `felt migrate --dry-run`, then `felt migrate`",
	} {
		if !strings.Contains(ctx, want) {
			t.Fatalf("session context missing %q:\n%s", want, ctx)
		}
	}
	if strings.Contains(ctx, ".felt/ root") {
		t.Fatalf("session context blames the root for a nested stray:\n%s", ctx)
	}
}

func TestSessionLayoutNoteNamesBothShapes(t *testing.T) {
	t.Parallel()
	hint := "; " + felt.LegacyFlatMigrationHint
	note := sessionLayoutNote([]felt.CheckIssue{
		{Level: felt.CheckLevelError, FiberID: ".", Message: "multiple bare fiber files at .felt/ root: a, b" + hint},
		{Level: felt.CheckLevelError, FiberID: "p/leaf", Message: "bare fiber file .felt/p/leaf.md … — " + felt.LegacyFlatMigrationHint},
		{Level: felt.CheckLevelError, FiberID: "p/twig", Message: "bare fiber file .felt/p/twig.md … cannot be folded"},
	})
	want := "Fibers outside the directory layout, invisible to felt: legacy flat fibers at .felt/ root and 1 stray fiber file(s) sitting bare inside fiber folders (`felt check` lists them); " + felt.LegacyFlatMigrationHint + "."
	if note != want {
		t.Fatalf("note = %q\nwant %q", note, want)
	}
	if got := sessionLayoutNote(nil); got != "" {
		t.Fatalf("clean store note = %q, want empty", got)
	}
}

// A crowded queue, a sprawling root and an open container are the librarian's
// to tend; session context stays an orientation and raises no Attention.
func TestSessionLeavesTendingToTheLibrarian(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	created := mustParseTime(t, "2025-01-01T09:00:00Z")
	for i := 0; i < 25; i++ {
		f := &felt.Felt{ID: fmt.Sprintf("item-%02d", i), Name: "Item", Status: felt.StatusOpen, CreatedAt: created}
		if err := storage.Write(f); err != nil {
			t.Fatalf("Write: %v", err)
		}
	}
	if err := storage.Write(&felt.Felt{ID: "item-00/child", Name: "Child", Status: felt.StatusActive, CreatedAt: created}); err != nil {
		t.Fatalf("Write: %v", err)
	}
	if ctx := sessionContextFor(t, dir); strings.Contains(ctx, "Attention") {
		t.Fatalf("session context raised tending notes:\n%s", ctx)
	}
}

// TestHookSessionNoRepoEnvelope: outside a felt repo, we still emit the
// directive plus a hint to felt init. No "Active / Open" header.
func TestHookSessionNoRepoEnvelope(t *testing.T) {
	t.Parallel()
	dir := t.TempDir() // no .felt inside

	out := runHookCommand(t, dir, "hook", "session")

	var env sessionEnvelope
	if err := json.Unmarshal([]byte(out), &env); err != nil {
		t.Fatalf("envelope unmarshal: %v\n%s", err, out)
	}
	ctx := env.HookSpecificOutput.AdditionalContext
	if !strings.Contains(ctx, "No felt repository") {
		t.Fatalf("expected no-repo hint:\n%s", ctx)
	}
	if strings.Contains(ctx, "## Active / Open") {
		t.Fatalf("did not expect Active / Open section:\n%s", ctx)
	}
}

// TestHookSessionEmptyEnvelope: felt repo exists but no active or open fibers
// — we emit the empty marker, not the Active / Open header.
func TestHookSessionEmptyEnvelope(t *testing.T) {
	t.Parallel()
	dir, _ := newStore(t)

	out := runHookCommand(t, dir, "hook", "session")

	var env sessionEnvelope
	if err := json.Unmarshal([]byte(out), &env); err != nil {
		t.Fatalf("envelope unmarshal: %v\n%s", err, out)
	}
	ctx := env.HookSpecificOutput.AdditionalContext
	if !strings.Contains(ctx, "No active or open fibers") {
		t.Fatalf("expected no-active-or-open marker:\n%s", ctx)
	}
}

// TestHookPreToolGate covers the gate's deny/pass matrix: deny on first non-Skill tool in a felt project, pass on Skill:felt
// (and mark the flag), pass on subsequent tools, pass for Codex sessions, pass
// outside felt repos. Sibling-skill activations (shuttle, etc) must not satisfy
// the gate.
func TestHookPreToolGate(t *testing.T) {
	t.Parallel()
	feltDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(feltDir, ".felt"), 0755); err != nil {
		t.Fatalf("mkdir .felt: %v", err)
	}
	plainDir := t.TempDir()

	env, _ := testEnv(t)
	tmp := t.TempDir()
	env.Set("TMPDIR", tmp)
	a := testApp(t, env)
	home := homeOf(t, env)
	claudeTranscript := filepath.Join(home, ".claude", "projects", "x", "log.jsonl")
	codexTranscript := filepath.Join(t.TempDir(), "codex.jsonl")
	piTranscript := filepath.Join(home, ".pi", "agent", "sessions", "-Users-x", "log.jsonl")

	cases := []struct {
		name      string
		input     preToolInput
		expectOut bool   // expect a deny envelope on stdout
		flagFor   string // session id whose flag must exist after; "" = don't check
		noFlagFor string // session id whose flag must NOT exist after
	}{
		{
			name: "first Bash in felt repo denies",
			input: preToolInput{
				SessionID:      "s1",
				ToolName:       "Bash",
				CWD:            feltDir,
				TranscriptPath: claudeTranscript,
			},
			expectOut: true,
			noFlagFor: "s1",
		},
		{
			name: "Skill:felt marks and passes",
			input: preToolInput{
				SessionID:      "s2",
				ToolName:       "Skill",
				CWD:            feltDir,
				TranscriptPath: claudeTranscript,
				ToolInput: struct {
					Skill string `json:"skill"`
				}{Skill: "felt"},
			},
			expectOut: false,
			flagFor:   "s2",
		},
		{
			name: "Skill:felt:felt (namespaced) marks and passes",
			input: preToolInput{
				SessionID:      "s2ns",
				ToolName:       "Skill",
				CWD:            feltDir,
				TranscriptPath: claudeTranscript,
				ToolInput: struct {
					Skill string `json:"skill"`
				}{Skill: "felt:felt"},
			},
			expectOut: false,
			flagFor:   "s2ns",
		},
		{
			name: "Skill:shuttle passes WITHOUT marking",
			input: preToolInput{
				SessionID:      "s3",
				ToolName:       "Skill",
				CWD:            feltDir,
				TranscriptPath: claudeTranscript,
				ToolInput: struct {
					Skill string `json:"skill"`
				}{Skill: "shuttle"},
			},
			expectOut: false,
			noFlagFor: "s3",
		},
		{
			name: "codex transcript path marks and passes",
			input: preToolInput{
				SessionID:      "s4",
				ToolName:       "Bash",
				CWD:            feltDir,
				TranscriptPath: codexTranscript,
			},
			expectOut: false,
			flagFor:   "s4",
		},
		{
			name: "pi transcript path marks and passes (gate lives in the pi extension)",
			input: preToolInput{
				SessionID:      "s6",
				ToolName:       "Bash",
				CWD:            feltDir,
				TranscriptPath: piTranscript,
			},
			expectOut: false,
			flagFor:   "s6",
		},
		{
			name: "no .felt at cwd: pass silently",
			input: preToolInput{
				SessionID:      "s5",
				ToolName:       "Bash",
				CWD:            plainDir,
				TranscriptPath: claudeTranscript,
			},
			expectOut: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			// Each case has its own session id, so its flag file is its own.
			t.Parallel()
			out := runPreToolWithInput(t, a, tc.input)

			if tc.expectOut {
				if !strings.Contains(out, "\"permissionDecision\": \"deny\"") {
					t.Fatalf("expected deny envelope, got:\n%s", out)
				}
			} else {
				if strings.TrimSpace(out) != "" {
					t.Fatalf("expected silent pass, got:\n%s", out)
				}
			}

			if tc.flagFor != "" {
				if _, err := os.Stat(filepath.Join(tmp, "felt-reminded-"+tc.flagFor)); err != nil {
					t.Fatalf("expected flag file for %s: %v", tc.flagFor, err)
				}
			}
			if tc.noFlagFor != "" {
				if _, err := os.Stat(filepath.Join(tmp, "felt-reminded-"+tc.noFlagFor)); err == nil {
					t.Fatalf("did not expect flag file for %s", tc.noFlagFor)
				}
			}
		})
	}
}

// TestHookPreToolFlagPersists: once the flag is set, a subsequent non-Skill
// tool call passes silently.
func TestHookPreToolFlagPersists(t *testing.T) {
	t.Parallel()
	feltDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(feltDir, ".felt"), 0755); err != nil {
		t.Fatalf("mkdir .felt: %v", err)
	}
	env, _ := testEnv(t)
	env.Set("TMPDIR", t.TempDir())
	a := testApp(t, env)
	claudeTranscript := filepath.Join(homeOf(t, env), ".claude", "projects", "x", "log.jsonl")

	sid := "persist-test"

	// Activate felt skill: marks flag, no output.
	out := runPreToolWithInput(t, a, preToolInput{
		SessionID:      sid,
		ToolName:       "Skill",
		CWD:            feltDir,
		TranscriptPath: claudeTranscript,
		ToolInput: struct {
			Skill string `json:"skill"`
		}{Skill: "felt"},
	})
	if strings.TrimSpace(out) != "" {
		t.Fatalf("Skill:felt should pass silently, got: %s", out)
	}

	// Subsequent Bash: silent pass.
	out = runPreToolWithInput(t, a, preToolInput{
		SessionID:      sid,
		ToolName:       "Bash",
		CWD:            feltDir,
		TranscriptPath: claudeTranscript,
	})
	if strings.TrimSpace(out) != "" {
		t.Fatalf("post-activation Bash should pass silently, got: %s", out)
	}
}

func TestHookPreToolOpensAfterTwoRefusals(t *testing.T) {
	t.Parallel()
	dir, _ := newStore(t)
	env, _ := testEnv(t)
	env.Set("TMPDIR", t.TempDir())
	a := testApp(t, env)
	input := preToolInput{SessionID: "limited", ToolName: "Bash", CWD: dir}
	for _, generation := range []string{"first.jsonl", "second.jsonl"} {
		input.TranscriptPath = filepath.Join(homeOf(t, env), ".claude", "projects", "x", generation)
		for call := 1; call <= 5; call++ {
			out := runPreToolWithInput(t, a, input)
			switch {
			case call <= 2:
				if !strings.Contains(out, `"permissionDecision": "deny"`) || !strings.Contains(out, "after a second refusal") {
					t.Fatalf("call %d: expected actionable denial: %s", call, out)
				}
			case call == 3:
				var envelope sessionEnvelope
				if err := json.Unmarshal([]byte(out), &envelope); err != nil {
					t.Fatal(err)
				}
				if envelope.HookSpecificOutput.HookEventName != "PreToolUse" || !strings.Contains(envelope.HookSpecificOutput.AdditionalContext, "gate has opened") || strings.Contains(out, "permissionDecision") {
					t.Fatalf("expected pass-through context without permission override: %s", out)
				}
			default:
				if out != "" {
					t.Fatalf("call %d must be silent: %s", call, out)
				}
			}
		}
	}
}

func TestHookPreToolMarkerRequiresTranscriptGeneration(t *testing.T) {
	t.Parallel()
	feltDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(feltDir, ".felt"), 0755); err != nil {
		t.Fatal(err)
	}
	env, _ := testEnv(t)
	tmp := t.TempDir()
	env.Set("TMPDIR", tmp)
	a := testApp(t, env)
	input := preToolInput{SessionID: "reused", ToolName: "Skill", CWD: feltDir, TranscriptPath: filepath.Join(homeOf(t, env), ".claude", "projects", "x", "old.jsonl")}
	input.ToolInput.Skill = "felt"
	if out := runPreToolWithInput(t, a, input); out != "" {
		t.Fatal(out)
	}
	input.ToolName = "Read"
	if out := runPreToolWithInput(t, a, input); out != "" {
		t.Fatalf("same generation denied: %s", out)
	}
	input.TranscriptPath = filepath.Join(homeOf(t, env), ".claude", "projects", "x", "fresh.jsonl")
	if out := runPreToolWithInput(t, a, input); !strings.Contains(out, `"permissionDecision": "deny"`) {
		t.Fatalf("stale generation bypassed gate: %s", out)
	}
	// Legacy zero-byte flags must not bypass either decoder.
	if err := os.WriteFile(filepath.Join(tmp, "felt-reminded-reused"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if out := runPreToolWithInput(t, a, input); !strings.Contains(out, `"permissionDecision": "deny"`) {
		t.Fatalf("legacy marker bypassed gate: %s", out)
	}
	input.ToolName = "Skill"
	if out := runPreToolWithInput(t, a, input); out != "" {
		t.Fatal(out)
	}
	input.ToolName = "Read"
	if out := runPreToolWithInput(t, a, input); out != "" {
		t.Fatalf("reactivated generation denied: %s", out)
	}
}

// --- helpers ---

// sessionContextFor runs `felt session` and returns the plain context text.
func sessionContextFor(t *testing.T, dir string) string {
	t.Helper()
	return runHookCommand(t, dir, "session")
}

func mustSection(t *testing.T, ctx, header string) string {
	t.Helper()
	body := sectionBody(ctx, header)
	if body == "" {
		t.Fatalf("section %q missing:\n%s", header, ctx)
	}
	return body
}

func sectionBody(ctx, header string) string {
	start := strings.Index(ctx, header)
	if start < 0 {
		return ""
	}
	rest := ctx[start+len(header):]
	if next := strings.Index(rest, "\n## "); next >= 0 {
		return rest[:next]
	}
	return rest
}

// assertOrder checks that the given ids appear in the section in the listed
// order (by first occurrence).
func assertOrder(t *testing.T, section string, ids ...string) {
	t.Helper()
	prev := -1
	for _, id := range ids {
		at := strings.Index(section, id)
		if at < 0 {
			t.Fatalf("id %q absent from section:\n%s", id, section)
		}
		if at < prev {
			t.Fatalf("id %q out of order (want order %v):\n%s", id, ids, section)
		}
		prev = at
	}
}

func runHookCommand(t *testing.T, dir string, args ...string) string {
	t.Helper()
	out, err := runCommand(t, dir, args...)
	if err != nil {
		t.Fatalf("%v: %v\n%s", args, err, out)
	}
	return out
}

// stdinPipe marshals input into a reader the hook can read as its stdin.
func stdinPipe(t *testing.T, input any) io.Reader {
	t.Helper()
	payload, err := json.Marshal(input)
	if err != nil {
		t.Fatalf("marshal input: %v", err)
	}
	return bytes.NewReader(payload)
}

// runPreToolWithInput invokes runPreToolHook directly with a constructed
// payload — easier than wiring stdin through the cobra layer in tests.
func runPreToolWithInput(t *testing.T, a *app, input preToolInput) string {
	t.Helper()
	var out bytes.Buffer
	if err := a.runPreToolHook(stdinPipe(t, input), &out); err != nil {
		t.Fatalf("runPreToolHook: %v", err)
	}
	return out.String()
}

// runPostToolWithInput invokes runPostToolHook directly with a constructed
// PostToolUse payload.
func runPostToolWithInput(t *testing.T, input postToolInput) {
	t.Helper()
	stdinR := stdinPipe(t, input)
	if err := runPostToolHook(stdinR, io.Discard); err != nil {
		t.Fatalf("runPostToolHook: %v", err)
	}
}

func postEditInput(tool, filePath string) postToolInput {
	in := postToolInput{ToolName: tool}
	in.ToolInput.FilePath = filePath
	return in
}

func TestPostToolHookWaitsForLifecycleLock(t *testing.T) {
	t.Parallel()
	_, storage := newStore(t)
	if err := storage.Write(&felt.Felt{ID: "alpha", Name: "Alpha", Status: felt.StatusActive, CreatedAt: time.Now().Add(-24 * time.Hour)}); err != nil {
		t.Fatal(err)
	}
	unlock, err := storage.LockFiber("alpha")
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	data, _ := json.Marshal(postEditInput("Edit", storage.Path("alpha")))
	done := make(chan error, 1)
	go func() { done <- runPostToolHook(strings.NewReader(string(data)), io.Discard) }()
	select {
	case err := <-done:
		t.Fatalf("hook bypassed lifecycle lock: %v", err)
	case <-time.After(200 * time.Millisecond):
	}
	f := mustRead(t, storage, "alpha")
	if err := f.SetStatus(felt.StatusClosed, time.Now()); err != nil {
		t.Fatal(err)
	}
	f.Body = "Worker result"
	if err := storage.Write(f); err != nil {
		t.Fatal(err)
	}
	if err := unlock(); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	got := mustRead(t, storage, "alpha")
	if got.Status != felt.StatusClosed || got.Body != "Worker result" {
		t.Fatalf("hook lost lifecycle: %+v", got)
	}
}

func TestPostToolHookStampsEdit(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name string
		tool string
		path func(*felt.Storage) string
	}{
		// An agent edits the fiber's markdown directly (not via `felt edit`).
		{"direct fiber edit", "Edit", func(s *felt.Storage) string { return s.Path("alpha") }},
		// Editing a companion file (report.html) inside the fiber dir is work
		// on the fiber, so it advances recency too.
		{"companion edit", "Write", func(s *felt.Storage) string {
			return filepath.Join(filepath.Dir(s.Path("alpha")), "report.html")
		}},
		// pi names its tools lowercase ("edit", "write"); the stamp must
		// survive the casing difference rather than silently no-op for a whole
		// harness.
		{"lowercase tool name", "edit", func(s *felt.Storage) string { return s.Path("alpha") }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			_, storage := newStore(t)
			created := mustParseTime(t, "2026-04-10T09:00:00Z")
			if err := storage.Write(&felt.Felt{ID: "alpha", Name: "Alpha", CreatedAt: created}); err != nil {
				t.Fatalf("Write: %v", err)
			}

			runPostToolWithInput(t, postEditInput(tc.tool, tc.path(storage)))

			f, err := storage.Read("alpha")
			if err != nil {
				t.Fatalf("Read: %v", err)
			}
			if f.UpdatedAt == nil || !f.UpdatedAt.After(created) {
				t.Fatalf("%s did not stamp updated-at: %v", tc.name, f.UpdatedAt)
			}
		})
	}
}

// Restamping rewrites the file behind the agent's back — the harness reports it
// on every edit, and a chained edit composed against the pre-stamp bytes can go
// stale. An anchor that is already fresh buys nothing, so the hook leaves the
// file alone — whether the freshness comes from a recent stamp or from a fiber
// that was only just created.
func TestPostToolHookSkipsFreshAnchor(t *testing.T) {
	t.Parallel()
	_, storage := newStore(t)
	old := mustParseTime(t, "2026-04-10T09:00:00Z")
	stamped := time.Now().Add(-5 * time.Minute)
	if err := storage.Write(&felt.Felt{ID: "alpha", Name: "Alpha", CreatedAt: old, UpdatedAt: &stamped}); err != nil {
		t.Fatalf("Write: %v", err)
	}
	if err := storage.Write(&felt.Felt{ID: "beta", Name: "Beta", CreatedAt: time.Now().Add(-time.Minute)}); err != nil {
		t.Fatalf("Write: %v", err)
	}
	before, err := storage.Read("alpha")
	if err != nil {
		t.Fatalf("Read: %v", err)
	}

	runPostToolWithInput(t, postEditInput("Edit", storage.Path("alpha")))
	runPostToolWithInput(t, postEditInput("Edit", storage.Path("beta")))

	after, err := storage.Read("alpha")
	if err != nil {
		t.Fatalf("Read: %v", err)
	}
	if after.UpdatedAt == nil || !after.UpdatedAt.Equal(*before.UpdatedAt) {
		t.Fatalf("fresh stamp was rewritten: got %v, want %v", after.UpdatedAt, before.UpdatedAt)
	}

	fresh, err := storage.Read("beta")
	if err != nil {
		t.Fatalf("Read: %v", err)
	}
	if fresh.UpdatedAt != nil {
		t.Fatalf("just-created fiber was stamped: %v", fresh.UpdatedAt)
	}
}

func TestPostToolHookIgnoresNonEditAndNonFelt(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	created := mustParseTime(t, "2026-04-10T09:00:00Z")
	if err := storage.Write(&felt.Felt{ID: "gamma", Name: "Gamma", CreatedAt: created}); err != nil {
		t.Fatalf("Write: %v", err)
	}

	// A non-edit tool on the fiber file: no stamp.
	runPostToolWithInput(t, postEditInput("Read", storage.Path("gamma")))
	// An edit on a file outside any felt store: no stamp, no error.
	runPostToolWithInput(t, postEditInput("Edit", filepath.Join(dir, "code.go")))

	f, err := storage.Read("gamma")
	if err != nil {
		t.Fatalf("Read: %v", err)
	}
	if f.UpdatedAt != nil {
		t.Fatalf("expected no stamp from non-edit/non-felt tool calls, got %v", f.UpdatedAt)
	}
}

func TestFiberFromEditedPath(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	if err := storage.Write(&felt.Felt{ID: "root-fiber", Name: "Root"}); err != nil {
		t.Fatalf("Write root: %v", err)
	}
	if err := storage.Write(&felt.Felt{ID: "a/b/nested", Name: "Nested"}); err != nil {
		t.Fatalf("Write nested: %v", err)
	}

	cases := []struct {
		name   string
		path   string
		wantID string
		wantOK bool
	}{
		{"nested fiber md", storage.Path("a/b/nested"), "a/b/nested", true},
		{"companion in nested dir", filepath.Join(filepath.Dir(storage.Path("a/b/nested")), "plot.png"), "a/b/nested", true},
		{"companion in a subfolder", filepath.Join(filepath.Dir(storage.Path("a/b/nested")), "figures", "raw", "plot.png"), "a/b/nested", true},
		{"non-fiber dir under .felt", filepath.Join(dir, ".felt", "a", "b", "loose.md"), "", false},
		{"outside any store", filepath.Join(dir, "src", "main.go"), "", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			gotRoot, gotID, ok := fiberFromEditedPath(tc.path)
			if ok != tc.wantOK {
				t.Fatalf("ok = %v, want %v (id=%q)", ok, tc.wantOK, gotID)
			}
			if !ok {
				return
			}
			if gotID != tc.wantID {
				t.Fatalf("id = %q, want %q", gotID, tc.wantID)
			}
			if gotRoot != dir {
				t.Fatalf("root = %q, want %q", gotRoot, dir)
			}
		})
	}
}

func TestPostToolHookSkipsDuringGitOperation(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	old := mustParseTime(t, "2026-04-10T09:00:00Z")
	if err := storage.Write(&felt.Felt{ID: "alpha", Name: "Alpha", CreatedAt: old}); err != nil {
		t.Fatalf("Write: %v", err)
	}

	// A repository mid-merge: the edit is conflict resolution, not authorship.
	gitDir := filepath.Join(dir, ".git")
	if err := os.MkdirAll(gitDir, 0o755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	mergeHead := filepath.Join(gitDir, "MERGE_HEAD")
	if err := os.WriteFile(mergeHead, []byte("deadbeef\n"), 0o644); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	runPostToolWithInput(t, postEditInput("Edit", storage.Path("alpha")))

	during, err := storage.Read("alpha")
	if err != nil {
		t.Fatalf("Read: %v", err)
	}
	if during.UpdatedAt != nil {
		t.Fatalf("stamped mid-merge: %v", during.UpdatedAt)
	}

	// Merge concluded — stamping resumes.
	if err := os.Remove(mergeHead); err != nil {
		t.Fatalf("Remove: %v", err)
	}
	runPostToolWithInput(t, postEditInput("Edit", storage.Path("alpha")))

	after, err := storage.Read("alpha")
	if err != nil {
		t.Fatalf("Read: %v", err)
	}
	if after.UpdatedAt == nil {
		t.Fatal("not stamped after the merge concluded")
	}
}

// A hand edit that breaks the frontmatter is answered with a block naming the
// file and the parse error, which the harness shows the agent at once; a
// companion file in the same directory is never mistaken for the fiber.
func TestPostToolHookBlocksAnEditThatLeavesTheFiberUnreadable(t *testing.T) {
	t.Parallel()
	_, storage := newStore(t)
	if err := storage.Write(&felt.Felt{ID: "hub", Name: "Hub", CreatedAt: time.Now()}); err != nil {
		t.Fatal(err)
	}
	path := storage.Path("hub")
	if err := os.WriteFile(path, []byte("---\nname: Hub\noutcome: 'the chair's notes'\n---\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	run := func(file string) string {
		var out bytes.Buffer
		if err := runPostToolHook(stdinPipe(t, postEditInput("Edit", file)), &out); err != nil {
			t.Fatal(err)
		}
		return out.String()
	}
	var reply struct{ Decision, Reason string }
	if err := json.Unmarshal([]byte(run(path)), &reply); err != nil {
		t.Fatal(err)
	}
	if reply.Decision != "block" || !strings.Contains(reply.Reason, path) || !strings.Contains(reply.Reason, "yaml") {
		t.Fatalf("reply = %+v", reply)
	}
	if out := run(filepath.Join(filepath.Dir(path), "notes.md")); out != "" {
		t.Fatalf("a companion edit answered %q", out)
	}
}
