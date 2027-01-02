package shuttlecli

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/quota"
	"github.com/cailmdaley/felt/internal/shuttle"
	"github.com/cailmdaley/felt/internal/sysenv"
	"github.com/cailmdaley/felt/internal/sysenv/sysenvtest"
)

func seedSkepticFiber(t *testing.T, st *felt.Storage, id, agent, outcome, body, pageHTML string) *felt.Felt {
	t.Helper()
	b := oneshot()
	b["agent"] = agent
	b["runtime"] = map[string]any{"agent": agent}
	seedShuttleRole(t, st, id, felt.StatusActive, b, nil)
	f := mustRead(t, st, id)
	f.Outcome = outcome
	f.Body = body
	_, _ = f.Try(felt.Attempt{
		Question: "Does the estimator recover input amplitude?",
		What:     "Tested on 20 joint-probe skies.",
		Answered: felt.AnsweredPartly,
		How:      "Within 0.1 sigma on 5x2pt.",
		At:       "2027-01-01",
	})
	_, _ = f.Ask("Does the three-probe subset also recover unbiased amplitude?")
	if err := st.Write(f); err != nil {
		t.Fatal(err)
	}
	if pageHTML != "" {
		if err := os.WriteFile(filepath.Join(filepath.Dir(f.Path), "tapestry.html"), []byte(pageHTML), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return f
}

func fakeAgySkeptic(t *testing.T, env *sysenv.Env, verdictJSON string) string {
	t.Helper()
	calls := filepath.Join(t.TempDir(), "agy-calls")
	env.Set("SKEPTIC_TEST_CALLS", calls)
	env.Set("SKEPTIC_TEST_RESPONSE", verdictJSON)
	sysenvtest.FakeCommand(t, env, "agy", `#!/bin/sh
if [ "$1" = "usage" ]; then
  cat <<'EOF'
{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-weekly","name":"Weekly","window":"weekly","remaining_fraction":0.85,"reset_time":"2027-01-05T00:00:00Z"}]}]}}}
EOF
  exit 0
fi
model=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--model" ]; then
    model="$2"
    shift
  fi
  shift
done
printf 'model=%s fiber=%s\n' "$model" "$SHUTTLE_FIBER_PATH" >> "$SKEPTIC_TEST_CALLS"
printf '{"status":"SUCCESS","structured_output":%s}\n' "$SKEPTIC_TEST_RESPONSE"
`)
	// Ensure onboarding file exists so quota probe considers antigravity authenticated.
	cacheDir := filepath.Join(env.Getenv("HOME"), ".gemini", "antigravity-cli", "cache")
	if err := os.MkdirAll(cacheDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cacheDir, "onboarding.json"), []byte(`{"onboardingComplete":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	return calls
}

func TestStripHTMLToTextDropsScriptsStylesAndSVGs(t *testing.T) {
	t.Parallel()
	htmlDoc := `<!doctype html><html><head><style>.a{color:red}</style><script>var x=1;</script></head>
<body><h1>Headline &amp; Results</h1><svg><path d="M0 0"/></svg>
<table><tr><td>Test A</td><td>0.12 sigma</td></tr></table>
<!-- hidden comment --><p>Second line.</p></body></html>`
	got := stripHTMLToText(htmlDoc)
	for _, want := range []string{"Headline & Results", "Test A | 0.12 sigma", "Second line."} {
		if !strings.Contains(got, want) {
			t.Fatalf("stripHTMLToText missing %q in %q", want, got)
		}
	}
	for _, bad := range []string{"color:red", "var x=1", "M0 0", "hidden comment"} {
		if strings.Contains(got, bad) {
			t.Fatalf("stripHTMLToText leaked %q in %q", bad, got)
		}
	}
}

func TestParseSkepticJSONNormalizesVerdictAndCapsHoles(t *testing.T) {
	t.Parallel()
	raw := "```json\n{\"verdict\":\"Re-Check\",\"holes\":[\"h1\",\"\",\"h2\",\"h3\",\"h4\"],\"alternative\":\"  check subset B  \"}\n```"
	p, err := parseSkepticJSON(raw)
	if err != nil {
		t.Fatalf("parseSkepticJSON: %v", err)
	}
	norm, err := normalizeSkepticParsed(p)
	if err != nil {
		t.Fatalf("normalizeSkepticParsed: %v", err)
	}
	if norm.Verdict != "recheck" {
		t.Fatalf("verdict = %q, want recheck", norm.Verdict)
	}
	if len(norm.Holes) != 3 || norm.Holes[2] != "h3" {
		t.Fatalf("holes = %#v, want 3 capped items", norm.Holes)
	}
	if norm.Alternative != "check subset B" {
		t.Fatalf("alternative = %q", norm.Alternative)
	}
}

func TestChooseSkepticAgentPrefersCrossFamilyWithHeadroom(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	// Put fake claude and agy binaries on PATH, write user agents registry with both.
	sysenvtest.FakeCommand(t, env, "claude", "#!/bin/sh\nexit 0\n")
	sysenvtest.FakeCommand(t, env, "agy", "#!/bin/sh\nexit 0\n")
	agentsFile := filepath.Join(t.TempDir(), "agents.json")
	if err := os.WriteFile(agentsFile, []byte(`{
		"builtins": "restrict",
		"agents": [
			{"id":"claude-sonnet","cli":"claude","wrapper":"claude","model":"sonnet","cost_class":"standard"},
			{"id":"agy-neon","cli":"antigravity","wrapper":"agy","model":"gemini-4-neon","effort_levels":["low","medium","high"],"default_effort":"medium","cost_class":"standard"}
		]
	}`), 0o600); err != nil {
		t.Fatal(err)
	}
	env.Set("SHUTTLE_AGENTS_FILE", agentsFile)

	rem80 := 80.0
	rem12 := 12.0
	future := time.Now().Add(48 * time.Hour).UTC().Format(time.RFC3339)

	// Claude-written fiber with both families healthy -> chooses agy-neon (opposite family).
	a := newApp(env)
	a.env.Set("SHUTTLE_SKEPTIC_NO_QUOTA", "1")
	dir, st := newStore(t)
	_ = dir
	claudeFiber := seedSkepticFiber(t, st, "sky-check", "claude-sonnet", "All four pass.", "body", "")
	rec, err := a.chooseSkepticAgent(context.Background(), claudeFiber, "")
	if err != nil {
		t.Fatalf("chooseSkepticAgent: %v", err)
	}
	if rec.ID != "agy-neon" {
		t.Fatalf("got %q for claude fiber, want agy-neon", rec.ID)
	}

	// Gemini-written fiber when Claude is low (12%) and Gemini is high (80%) -> preserves low Claude quota.
	report := &quota.Report{
		Claude: &quota.Claude{
			Status: "low", Authenticated: true,
			Windows: []quota.Window{{Window: "weekly", RemainingPercent: &rem12, ResetsAt: future}},
		},
		Antigravity: &quota.Antigravity{
			Status: "ok", Authenticated: true,
			Groups: []quota.AntigravityGroup{{
				Key: "gemini", Status: "ok",
				Windows: []quota.Window{{Window: "weekly", RemainingPercent: &rem80, ResetsAt: future}},
			}},
		},
	}
	if !skepticProviderAvailable(report, shuttle.AgentRecord{CLI: "claude", Model: "sonnet"}) {
		t.Fatal("low claude should still be available when authenticated")
	}
	gotMin, ok := skepticMinRemaining(report, shuttle.AgentRecord{CLI: "claude", Model: "sonnet"}, time.Now())
	if !ok || gotMin != 12.0 {
		t.Fatalf("claude minRemaining = %v (%v), want 12.0", gotMin, ok)
	}
}

func TestRunSkepticCachesRecordsAndStripsWorkerEnv(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	if err := os.MkdirAll(filepath.Join(env.Getenv("HOME"), ".shuttle"), 0o700); err != nil {
		t.Fatal(err)
	}
	calls := fakeAgySkeptic(t, env, `{"verdict":"recheck","holes":["Recovery only tested on 5x2pt, not 3x2pt."],"alternative":"Run noiseless 3x2pt recovery with the linear alignment model."}`)
	agentsFile := filepath.Join(t.TempDir(), "agents.json")
	if err := os.WriteFile(agentsFile, []byte(`{
		"builtins": "restrict",
		"agents": [
			{"id":"agy-neon","cli":"antigravity","wrapper":"agy","model":"gemini-4-neon","effort_levels":["low","medium","high"],"default_effort":"medium","cost_class":"standard"}
		]
	}`), 0o600); err != nil {
		t.Fatal(err)
	}
	env.Set("SHUTTLE_AGENTS_FILE", agentsFile)

	dir, st := newStore(t)
	f := seedSkepticFiber(t, st, "recovery-check", "claude-opus", "All four tests pass.", "## Status\n5x2pt ok.", "<h1>Recovery</h1><p>All four pass on 5x2pt.</p>")
	env.Set("SHUTTLE_FIBER_PATH", f.Path)

	a := newApp(env)
	a.dir = dir

	// Confirm the dossier loads the fiber body from disk even though resolveOwnedFiber reads metadata only.
	resolved, err := a.resolveOwnedFiber("recovery-check")
	if err != nil {
		t.Fatalf("resolveOwnedFiber: %v", err)
	}
	dossier, _ := a.buildSkepticDossier(resolved)
	if !strings.Contains(dossier, "5x2pt ok.") {
		t.Fatalf("dossier omitted markdown body from metadata-only lookup:\n%s", dossier)
	}

	// First run invokes agy, writes cache and events.jsonl record.
	res1, err := a.runSkeptic(context.Background(), "recovery-check", skepticOptions{Timeout: 30 * time.Second})
	if err != nil {
		t.Fatalf("first runSkeptic: %v", err)
	}
	if res1.Verdict != "recheck" || res1.Challenger != "agy-neon" || res1.Cached {
		t.Fatalf("unexpected res1: %+v", res1)
	}
	if len(res1.Holes) != 1 || !strings.Contains(res1.Holes[0], "3x2pt") {
		t.Fatalf("unexpected holes: %#v", res1.Holes)
	}
	// Verify worker env was stripped from the child process.
	callLines := glanceCalls(t, calls)
	if len(callLines) != 1 || !strings.HasSuffix(callLines[0], "fiber=") {
		t.Fatalf("agy call lines = %#v, want 1 call with empty SHUTTLE_FIBER_PATH", callLines)
	}
	if !strings.Contains(callLines[0], "gemini-4-neon-medium") {
		t.Fatalf("expected gemini-4-neon-medium in args, got %q", callLines[0])
	}

	// Verify events.jsonl got a kind:"skeptic" record with structured Skeptic payload.
	sink, ok := a.eventsSink()
	if !ok {
		t.Fatal("eventsSink disabled in testEnv")
	}
	evBytes, err := os.ReadFile(sink)
	if err != nil {
		t.Fatalf("read events: %v", err)
	}
	var found bool
	for _, line := range strings.Split(strings.TrimSpace(string(evBytes)), "\n") {
		var rec boardRecord
		if json.Unmarshal([]byte(line), &rec) == nil && rec.Kind == "skeptic" {
			found = true
			if rec.Fiber != f.UID || rec.Skeptic == nil || rec.Skeptic.Verdict != "recheck" || rec.Skeptic.Challenger != "agy-neon" {
				t.Fatalf("unexpected skeptic board record: %+v", rec)
			}
		}
	}
	if !found {
		t.Fatalf("no skeptic record written to %s:\n%s", sink, string(evBytes))
	}

	// Second run hits SHA-256 cache without calling agy again.
	res2, err := a.runSkeptic(context.Background(), "recovery-check", skepticOptions{Timeout: 30 * time.Second})
	if err != nil {
		t.Fatalf("second runSkeptic: %v", err)
	}
	if !res2.Cached || res2.ContentHash != res1.ContentHash {
		t.Fatalf("expected cache hit on second run: %+v", res2)
	}
	if got := glanceCalls(t, calls); len(got) != 1 {
		t.Fatalf("expected 1 total agy call after cache hit, got %d", len(got))
	}

	// --force bypasses cache and invokes agy a second time.
	res3, err := a.runSkeptic(context.Background(), "recovery-check", skepticOptions{Force: true, Timeout: 30 * time.Second})
	if err != nil {
		t.Fatalf("forced runSkeptic: %v", err)
	}
	if res3.Cached {
		t.Fatalf("expected Cached=false on --force: %+v", res3)
	}
	if got := glanceCalls(t, calls); len(got) != 2 {
		t.Fatalf("expected 2 total agy calls after --force, got %d", len(got))
	}
}

func TestRunSkepticSupportsClaudeAndNoRecord(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	sysenvtest.FakeCommand(t, env, "claude", `#!/bin/sh
grep -q 'DOSSIER' || { echo "missing dossier on stdin" >&2; exit 1; }
cat <<'EOF'
{"type":"result","is_error":false,"result":"{\"verdict\":\"caveat\",\"holes\":[\"Only 20 skies checked.\"],\"alternative\":\"Check 200 skies.\"}"}
EOF
`)
	agentsFile := filepath.Join(t.TempDir(), "agents.json")
	if err := os.WriteFile(agentsFile, []byte(`{
		"builtins": "restrict",
		"agents": [
			{"id":"claude-sonnet","cli":"claude","wrapper":"claude","model":"sonnet","cost_class":"standard"}
		]
	}`), 0o600); err != nil {
		t.Fatal(err)
	}
	env.Set("SHUTTLE_AGENTS_FILE", agentsFile)
	env.Set("SHUTTLE_SKEPTIC_NO_QUOTA", "1")

	dir, st := newStore(t)
	seedSkepticFiber(t, st, "small-sample", "agy-neon", "Sample looks clean.", "Body text.", "")

	a := newApp(env)
	a.dir = dir
	res, err := a.runSkeptic(context.Background(), "small-sample", skepticOptions{NoRecord: true, Timeout: 30 * time.Second})
	if err != nil {
		t.Fatalf("runSkeptic claude: %v", err)
	}
	if res.Verdict != "caveat" || res.Challenger != "claude-sonnet" || res.Cached {
		t.Fatalf("unexpected claude skeptic result: %+v", res)
	}
	sink, ok := a.eventsSink()
	if ok {
		if data, err := os.ReadFile(sink); err == nil && strings.Contains(string(data), `"kind":"skeptic"`) {
			t.Fatalf("--no-record must not append a skeptic board record:\n%s", string(data))
		}
	}
}

func TestSkepticCLICommandJSONEndToEnd(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	fakeAgySkeptic(t, env, `{"verdict":"solid","holes":["Check edge bins."],"alternative":"Split by latitude."}`)
	agentsFile := filepath.Join(t.TempDir(), "agents.json")
	if err := os.WriteFile(agentsFile, []byte(`{
		"builtins": "restrict",
		"agents": [
			{"id":"agy-neon","cli":"antigravity","wrapper":"agy","model":"gemini-4-neon","effort_levels":["low","medium","high"],"default_effort":"medium","cost_class":"standard"}
		]
	}`), 0o600); err != nil {
		t.Fatal(err)
	}
	env.Set("SHUTTLE_AGENTS_FILE", agentsFile)

	dir, st := newStore(t)
	f := seedSkepticFiber(t, st, "cli-check", "claude-opus", "Checks pass.", "Details.", "")

	out, err := runIn(t, env, dir, "skeptic", "cli-check", "--json")
	if err != nil {
		t.Fatalf("shuttle skeptic --json: %v\n%s", err, out)
	}
	var got skepticResult
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatalf("decode skeptic JSON: %v\n%s", err, out)
	}
	if got.Fiber != "cli-check" || got.UID != f.UID || got.Verdict != "solid" || got.Challenger != "agy-neon" || got.Cached || got.ContentHash == "" || got.At == 0 {
		t.Fatalf("unexpected CLI JSON result: %+v", got)
	}
}

func TestRunSkepticPrefersMeasuredProviderAndFallsBackOnAuthError(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	fakeAgySkeptic(t, env, `{"verdict":"caveat","holes":["Fallback succeeded."],"alternative":"Test on unseen tiles."}`)
	sysenvtest.FakeCommand(t, env, "pi", "#!/bin/sh\necho 'OAuth refresh failed' >&2\nexit 1\n")
	agentsFile := filepath.Join(t.TempDir(), "agents.json")
	if err := os.WriteFile(agentsFile, []byte(`{
		"builtins": "restrict",
		"agents": [
			{"id":"pi-neon","cli":"pi","wrapper":"pi","provider":"google-ai-ultra","model":"gemini-4-neon","cost_class":"standard"},
			{"id":"agy-neon","cli":"antigravity","wrapper":"agy","model":"gemini-4-neon","effort_levels":["low","medium","high"],"default_effort":"medium","cost_class":"standard"}
		]
	}`), 0o600); err != nil {
		t.Fatal(err)
	}
	env.Set("SHUTTLE_AGENTS_FILE", agentsFile)

	dir, st := newStore(t)
	seedSkepticFiber(t, st, "measured-check", "claude-opus", "Passes.", "Details.", "")

	a := newApp(env)
	a.dir = dir
	res, err := a.runSkeptic(context.Background(), "measured-check", skepticOptions{NoRecord: true, Timeout: 30 * time.Second})
	if err != nil {
		t.Fatalf("runSkeptic measured preference: %v", err)
	}
	if res.Challenger != "agy-neon" || res.Verdict != "caveat" {
		t.Fatalf("expected agy-neon ahead of unmeasured pi-neon, got %+v", res)
	}
}

func TestRunSkepticEnforcesSingleSharedDeadlineAcrossCandidates(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	calls := filepath.Join(t.TempDir(), "calls")
	env.Set("SKEPTIC_DEADLINE_CALLS", calls)
	sysenvtest.FakeCommand(t, env, "agy", `#!/bin/sh
echo agy >> "$SKEPTIC_DEADLINE_CALLS"
sleep 5
`)
	sysenvtest.FakeCommand(t, env, "claude", `#!/bin/sh
echo claude >> "$SKEPTIC_DEADLINE_CALLS"
exit 0
`)
	agentsFile := filepath.Join(t.TempDir(), "agents.json")
	if err := os.WriteFile(agentsFile, []byte(`{
		"builtins": "restrict",
		"agents": [
			{"id":"agy-neon","cli":"antigravity","wrapper":"agy","model":"gemini-4-neon","cost_class":"standard"},
			{"id":"claude-sonnet","cli":"claude","wrapper":"claude","model":"sonnet","cost_class":"standard"}
		]
	}`), 0o600); err != nil {
		t.Fatal(err)
	}
	env.Set("SHUTTLE_AGENTS_FILE", agentsFile)
	env.Set("SHUTTLE_SKEPTIC_NO_QUOTA", "1")

	dir, st := newStore(t)
	seedSkepticFiber(t, st, "slow-check", "claude-opus", "Passes.", "Details.", "")

	a := newApp(env)
	a.dir = dir
	start := time.Now()
	_, err := a.runSkeptic(context.Background(), "slow-check", skepticOptions{NoRecord: true, Timeout: 350 * time.Millisecond})
	elapsed := time.Since(start)
	if err == nil {
		t.Fatal("expected timeout error")
	}
	if elapsed > 2*time.Second {
		t.Fatalf("shared deadline exceeded: took %s", elapsed)
	}
	data, _ := os.ReadFile(calls)
	if strings.Contains(string(data), "claude") {
		t.Fatalf("fallback candidate should not launch after shared budget expired: %q", string(data))
	}
}
