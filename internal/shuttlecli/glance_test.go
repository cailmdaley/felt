package shuttlecli

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/sysenv"
	"github.com/cailmdaley/felt/internal/sysenv/sysenvtest"
)

// fakeGlance turns the glance on with claude-haiku and puts a fake Chrome and
// a fake claude on PATH. The model answers with answer, or fails when answer
// is empty; it appends one line per call to the returned file, with the
// worker variables it could see, so a test can count calls and check that the
// model runs as nobody's worker.
func fakeGlance(t *testing.T, env *sysenv.Env, answer string) string {
	t.Helper()
	if err := os.WriteFile(env.Getenv("SHUTTLE_HOST_CONFIG_FILE"), []byte(`{"glance": "claude-haiku"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	calls := filepath.Join(t.TempDir(), "calls")
	env.Set("GLANCE_TEST_CALLS", calls)
	env.Set("GLANCE_TEST_ANSWER", answer)
	sysenvtest.FakeCommand(t, env, "google-chrome", `#!/bin/sh
for arg in "$@"; do
  case "$arg" in --screenshot=*) printf 'PNG' > "${arg#--screenshot=}" ;; esac
done
`)
	sysenvtest.FakeCommand(t, env, "claude", `#!/bin/sh
grep -q '"type":"image"' || { echo "no image on stdin" >&2; exit 1; }
printf 'call fiber=%s\n' "$SHUTTLE_FIBER_PATH" >> "$GLANCE_TEST_CALLS"
[ -n "$GLANCE_TEST_ANSWER" ] || { echo "model unavailable" >&2; exit 1; }
printf '{"type":"system"}\n{"type":"result","is_error":false,"result":"%s"}\n' "$GLANCE_TEST_ANSWER"
`)
	return calls
}

func glanceCalls(t *testing.T, calls string) []string {
	t.Helper()
	data, err := os.ReadFile(calls)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	return strings.Split(strings.TrimSpace(string(data)), "\n")
}

// glanceWorker is a dispatched top-level oneshot whose worker is this process,
// with a page written since dispatch.
func glanceWorker(t *testing.T, env *sysenv.Env) (string, *felt.Storage, *felt.Felt) {
	t.Helper()
	dir, st := newStore(t)
	seedShuttleRole(t, st, "work", felt.StatusActive, oneshot(), nil)
	f := dispatchWorker(t, st, "work", time.Now().Add(-time.Hour))
	writePage(t, f, time.Now())
	env.Set("SHUTTLE_FIBER_PATH", f.Path)
	stubWorkerExitTmux(t, env, shuttleTmuxSessionName(f.ID, f.UID), f.Path)
	return dir, st, f
}

const glanceAnswer = `What it is: a covariance check.\nWhere it stands: done.\nWhat the reader must do: nothing`

func TestCloseShowsTheGlanceOncePerPage(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	calls := fakeGlance(t, env, glanceAnswer)
	dir, st, f := glanceWorker(t, env)

	out, err := runIn(t, env, dir, "close")
	if err == nil || !strings.Contains(err.Error(), "not closed yet") {
		t.Fatalf("first close should hold for the glance: %v\n%s", err, out)
	}
	for _, want := range []string{"glance: claude-haiku read the first screen of tapestry.html", "What it is: a covariance check.", "fix its first screen"} {
		if !strings.Contains(out, want) {
			t.Fatalf("output lacks %q:\n%s", want, out)
		}
	}
	if got := mustRead(t, st, "work"); got.Status != felt.StatusActive {
		t.Fatalf("status = %s after the glance", got.Status)
	}
	if got := glanceCalls(t, calls); len(got) != 1 || got[0] != "call fiber=" {
		t.Fatalf("model calls = %q; want one, outside the worker's identity", got)
	}

	// The page changed, so it gets a fresh glance.
	if err := os.WriteFile(filepath.Join(filepath.Dir(f.Path), "tapestry.html"), []byte("<h1>rewritten</h1>"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := runIn(t, env, dir, "close"); err == nil {
		t.Fatal("a rewritten page should get its own glance before the close")
	}
	if got := glanceCalls(t, calls); len(got) != 2 {
		t.Fatalf("model calls = %d, want 2", len(got))
	}

	// The page it leaves has had its glance: the close goes through.
	if out, err := runIn(t, env, dir, "close"); err != nil {
		t.Fatalf("second close: %v\n%s", err, out)
	}
	if got := mustRead(t, st, "work"); got.Status != felt.StatusClosed {
		t.Fatalf("status = %s, want closed", got.Status)
	}
	if got := glanceCalls(t, calls); len(got) != 2 {
		t.Fatalf("model calls = %d, want no third", len(got))
	}
}

func TestCloseProceedsWhenTheGlanceCannotRun(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	fakeGlance(t, env, "")
	dir, st, _ := glanceWorker(t, env)

	out, err := runIn(t, env, dir, "close")
	if err != nil {
		t.Fatalf("close: %v\n%s", err, out)
	}
	if !strings.Contains(out, "glance skipped: claude-haiku failed: model unavailable") {
		t.Fatalf("output should say why the glance was skipped:\n%s", out)
	}
	if got := mustRead(t, st, "work"); got.Status != felt.StatusClosed {
		t.Fatalf("status = %s, want closed", got.Status)
	}
}

func TestCloseWithTheGlanceOffIsUnchanged(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	calls := fakeGlance(t, env, glanceAnswer)
	if err := os.Remove(env.Getenv("SHUTTLE_HOST_CONFIG_FILE")); err != nil {
		t.Fatal(err)
	}
	dir, st, _ := glanceWorker(t, env)

	out, err := runIn(t, env, dir, "close")
	if err != nil {
		t.Fatalf("close: %v\n%s", err, out)
	}
	if strings.Contains(out, "glance") || len(glanceCalls(t, calls)) != 0 {
		t.Fatalf("the glance ran while off:\n%s", out)
	}
	if got := mustRead(t, st, "work"); got.Status != felt.StatusClosed {
		t.Fatalf("status = %s, want closed", got.Status)
	}
}

func TestAskPrintsTheGlanceAndKeepsGoing(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	calls := fakeGlance(t, env, glanceAnswer)
	dir, st, _ := glanceWorker(t, env)

	out, err := runIn(t, env, dir, "ask", "work", "which mask?")
	if err != nil {
		t.Fatalf("ask: %v\n%s", err, out)
	}
	if !strings.Contains(out, "updated question") || !strings.Contains(out, "Where it stands: done.") {
		t.Fatalf("ask should post the question and print the glance:\n%s", out)
	}
	if got := mustRead(t, st, "work"); got.Status != felt.StatusActive {
		t.Fatalf("status = %s", got.Status)
	}
	// The page it would leave has had its glance, so closing goes straight through.
	if out, err := runIn(t, env, dir, "close"); err != nil {
		t.Fatalf("close after ask: %v\n%s", err, out)
	}
	if got := glanceCalls(t, calls); len(got) != 1 {
		t.Fatalf("model calls = %d, want 1", len(got))
	}
}

func TestTapestryGlanceRunsOnDemand(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	fakeGlance(t, env, glanceAnswer)
	dir, _, _ := glanceWorker(t, env)

	out, err := runIn(t, env, dir, "tapestry", "work", "--glance")
	if err != nil || !strings.Contains(out, "What the reader must do: nothing") {
		t.Fatalf("tapestry --glance: %v\n%s", err, out)
	}
	if out, err := runIn(t, env, dir, "host", "glance", "off"); err != nil {
		t.Fatalf("host glance off: %v\n%s", err, out)
	}
	if _, err := runIn(t, env, dir, "tapestry", "work", "--glance"); err == nil || !strings.Contains(err.Error(), "shuttle host glance") {
		t.Fatalf("with the glance off, --glance should say how to set it: %v", err)
	}
}

// A host whose only browser is Playwright's still gets its glance.
func TestTapestryGlanceUsesPlaywrightsNewestBrowser(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	fakeGlance(t, env, glanceAnswer)
	dir, _, _ := glanceWorker(t, env)
	chrome, err := env.LookPath("google-chrome")
	if err != nil {
		t.Fatal(err)
	}
	cache := t.TempDir()
	env.Set("PLAYWRIGHT_BROWSERS_PATH", cache)
	install := func(path, script string) {
		path = filepath.Join(cache, path)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	works, err := os.ReadFile(chrome)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(chrome); err != nil {
		t.Fatal(err)
	}
	install("chromium-999/chrome-linux/chrome", "#!/bin/sh\nexit 1\n")
	install("chromium_headless_shell-1260/chrome-headless-shell-linux64/chrome-headless-shell", string(works))

	out, err := runIn(t, env, dir, "tapestry", "work", "--glance")
	if err != nil || !strings.Contains(out, "What the reader must do: nothing") {
		t.Fatalf("tapestry --glance with only Playwright's browser: %v\n%s", err, out)
	}
}

func TestHostGlanceSetsAnAgentTheGlanceCanDrive(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	dir := t.TempDir()
	path := env.Getenv("SHUTTLE_HOST_CONFIG_FILE")
	if err := os.WriteFile(path, []byte(`{"ambient": true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if out, _ := runIn(t, env, dir, "host", "glance"); strings.TrimSpace(out) != "glance off" {
		t.Fatalf("unset glance = %q", out)
	}
	if _, err := runIn(t, env, dir, "host", "glance", "claude-haiku"); err != nil {
		t.Fatal(err)
	}
	if data, _ := os.ReadFile(path); !strings.Contains(string(data), `"glance": "claude-haiku"`) || !strings.Contains(string(data), `"ambient": true`) {
		t.Fatalf("host file = %s", data)
	}
	if _, err := runIn(t, env, dir, "host", "glance", "no-such-agent"); err == nil {
		t.Fatal("an unknown agent should be refused")
	}
	if _, err := runIn(t, env, dir, "host", "glance", "off"); err != nil {
		t.Fatal(err)
	}
	if data, _ := os.ReadFile(path); strings.Contains(string(data), "glance") {
		t.Fatalf("off should remove the key: %s", data)
	}
}
