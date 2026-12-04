package shuttlecli

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/shuttle"
)

// threadBlock is a oneshot created as a thread of the constitution at slug.
func threadBlock(slug string) map[string]any {
	block := oneshot()
	block["thread_parent"] = map[string]any{"uid": "01PARENT0000000000000000000", "host": "elsewhere", "slug": slug, "name": slug}
	return block
}

func reviewMark(t *testing.T, st *felt.Storage, id string) *shuttle.Review {
	t.Helper()
	block, ok, err := shuttle.BlockOf(mustRead(t, st, id))
	if err != nil || !ok {
		t.Fatalf("%s: block %v %v", id, ok, err)
	}
	return block.Review
}

// The mark closes a thread, records why, and sends it to the human's column;
// reopening clears it.
func TestCloseReviewMarksAThreadForTheHuman(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	dir, st := newStore(t)
	seedShuttleRole(t, st, "hub", felt.StatusActive, oneshot(), nil)
	seedShuttleRole(t, st, "hub/fit", felt.StatusActive, threadBlock("hub"), nil)

	out, err := runIn(t, env, dir, "close", "hub/fit", "--review", "  the fit moved by 2 sigma  ", "--local")
	if err != nil {
		t.Fatalf("close --review: %v\n%s", err, out)
	}
	if !strings.Contains(out, "marked for the human's review: the fit moved by 2 sigma") {
		t.Errorf("output does not name the mark:\n%s", out)
	}
	f := mustRead(t, st, "hub/fit")
	mark := reviewMark(t, st, "hub/fit")
	if f.Status != felt.StatusClosed || shuttle.Tempered(f) != nil || mark == nil || mark.Note != "the fit moved by 2 sigma" {
		t.Fatalf("status %s tempered %v mark %+v", f.Status, shuttle.Tempered(f), mark)
	}
	if _, err := time.Parse(time.RFC3339Nano, mark.At); err != nil {
		t.Errorf("mark at %q: %v", mark.At, err)
	}
	block, _, _ := shuttle.BlockOf(f)
	if column := shuttle.Column(f, block, false, time.Now()); column != "awaiting_review" {
		t.Errorf("column %s, want awaiting_review", column)
	}

	if out, err := runIn(t, env, dir, "reopen", "hub/fit", "--as-draft", "--local"); err != nil {
		t.Fatalf("reopen: %v\n%s", err, out)
	}
	if mark := reviewMark(t, st, "hub/fit"); mark != nil {
		t.Fatalf("reopen kept the mark %+v", mark)
	}
}

func TestCloseReviewRefusals(t *testing.T) {
	t.Parallel()
	for name, c := range map[string]struct {
		args []string
		want string
	}{
		"empty note":      {[]string{"close", "hub/fit", "--review", "  "}, "needs a note"},
		"with a verdict":  {[]string{"close", "hub/fit", "--review", "why", "--tempered=true"}, "mutually exclusive"},
		"on its own work": {[]string{"close", "hub/fit", "--review", "look"}, "its orchestrator's decision"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			env := testEnv(t)
			dir, st := newStore(t)
			seedShuttleRole(t, st, "hub", felt.StatusActive, oneshot(), nil)
			seedShuttleRole(t, st, "hub/fit", felt.StatusActive, threadBlock("hub"), nil)
			if name == "on its own work" {
				f := mustRead(t, st, "hub/fit")
				env.Set("SHUTTLE_FIBER_PATH", f.Path)
				stubWorkerExitTmux(t, env, shuttleTmuxSessionName(f.ID, f.UID), f.Path)
			}
			out, err := runIn(t, env, dir, append(c.args, "--local")...)
			if err == nil || !strings.Contains(out+err.Error(), c.want) {
				t.Fatalf("want refusal naming %q, got %v\n%s", c.want, err, out)
			}
			if got := mustRead(t, st, "hub/fit"); got.Status != felt.StatusActive {
				t.Fatalf("refusal still closed it: %s", got.Status)
			}
		})
	}
}

// A worker closing its own constitution for review settles its threads first:
// a closed, unmarked thread without a verdict holds it; a verdict, a mark, an
// open thread or a non-thread does not.
func TestCloseForReviewHoldsAnOrchestratorWithThreadsToReview(t *testing.T) {
	t.Parallel()
	dispatched := time.Now().Add(-time.Hour)
	yes := true
	setup := func(t *testing.T) (string, *felt.Storage, *felt.Felt) {
		t.Helper()
		dir, st := newStore(t)
		seedShuttleRole(t, st, "hub", felt.StatusActive, oneshot(), nil)
		seedShuttleRole(t, st, "hub/open", felt.StatusActive, threadBlock("hub"), nil)
		seedShuttleRole(t, st, "hub/kept", felt.StatusClosed, threadBlock("hub"), &yes)
		seedShuttleRole(t, st, "hub/note", felt.StatusClosed, oneshot(), nil)
		seedShuttleRole(t, st, "hub/fit", felt.StatusClosed, threadBlock("hub"), nil)
		seedShuttleRole(t, st, "hub/fit/deep", felt.StatusClosed, threadBlock("hub/fit"), nil)
		seedShuttleRole(t, st, "hub/marked", felt.StatusActive, threadBlock("hub"), nil)
		seedShuttleRole(t, st, "other", felt.StatusClosed, threadBlock("hub"), nil)
		f := dispatchWorker(t, st, "hub", dispatched)
		writePage(t, f, dispatched.Add(time.Minute))
		return dir, st, f
	}

	t.Run("held", func(t *testing.T) {
		t.Parallel()
		env := testEnv(t)
		dir, st, f := setup(t)
		if out, err := runIn(t, env, dir, "close", "hub/marked", "--review", "worth a look", "--local"); err != nil {
			t.Fatalf("mark: %v\n%s", err, out)
		}
		env.Set("SHUTTLE_FIBER_PATH", f.Path)
		stubWorkerExitTmux(t, env, shuttleTmuxSessionName(f.ID, f.UID), f.Path)
		out, err := runIn(t, env, dir, "close")
		if err == nil {
			t.Fatalf("closed with threads to review:\n%s", out)
		}
		msg := err.Error()
		for _, want := range []string{"hub/fit\n", "hub/fit/deep", "--tempered=true", "--tempered=false", `--review "<why>"`} {
			if !strings.Contains(msg, want) {
				t.Errorf("refusal lacks %q:\n%s", want, msg)
			}
		}
		for _, settled := range []string{"hub/open", "hub/kept", "hub/note", "hub/marked", "other"} {
			if strings.Contains(msg, settled+"\n") || strings.HasSuffix(msg, settled) {
				t.Errorf("refusal names settled %s:\n%s", settled, msg)
			}
		}
		if got := mustRead(t, st, "hub"); got.Status != felt.StatusActive {
			t.Fatalf("refusal still closed it: %s", got.Status)
		}
	})

	for name, args := range map[string][]string{
		"a verdict":          {"close", "--tempered=true"},
		"someone else's act": {"close", "hub", "--local"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			env := testEnv(t)
			dir, _, f := setup(t)
			if name != "someone else's act" {
				env.Set("SHUTTLE_FIBER_PATH", f.Path)
				stubWorkerExitTmux(t, env, shuttleTmuxSessionName(f.ID, f.UID), f.Path)
			}
			if out, err := runIn(t, env, dir, args...); err != nil {
				t.Fatalf("%v: %v\n%s", args, err, out)
			}
		})
	}
}

func TestCloseReviewWarnsWhenTapestryMissing(t *testing.T) {
	t.Parallel()
	localThread := func(slug string) map[string]any {
		block := threadBlock(slug)
		block["host"] = "hub-host"
		return block
	}

	t.Run("warns on stderr without blocking when missing", func(t *testing.T) {
		t.Parallel()
		env := testEnv(t)
		env.Set("SHUTTLE_HOST", "hub-host")
		dir, st := newStore(t)
		seedShuttleRole(t, st, "hub", felt.StatusActive, oneshot(), nil)
		seedShuttleRole(t, st, "hub/fit", felt.StatusActive, localThread("hub"), nil)

		stdout, stderr, err := executeIn(t, env, dir, "close", "hub/fit", "--review", "worth a look", "--local")
		if err != nil {
			t.Fatalf("close --review: %v\nstdout=%s\nstderr=%s", err, stdout, stderr)
		}
		if strings.Contains(stdout, "tapestry.html") {
			t.Errorf("warning leaked to stdout: %q", stdout)
		}
		if !strings.Contains(stderr, "has no tapestry.html") {
			t.Errorf("want missing-tapestry warning on stderr, got %q", stderr)
		}
		if mark := reviewMark(t, st, "hub/fit"); mark == nil || mark.Note != "worth a look" {
			t.Fatalf("mark = %+v, want review mark recorded despite warning", mark)
		}
	})

	for _, companion := range []string{"tapestry.html", "artifact.html"} {
		t.Run("silent when "+companion+" exists", func(t *testing.T) {
			t.Parallel()
			env := testEnv(t)
			env.Set("SHUTTLE_HOST", "hub-host")
			dir, st := newStore(t)
			seedShuttleRole(t, st, "hub", felt.StatusActive, oneshot(), nil)
			seedShuttleRole(t, st, "hub/fit", felt.StatusActive, localThread("hub"), nil)
			f := mustRead(t, st, "hub/fit")
			if err := os.WriteFile(filepath.Join(filepath.Dir(f.Path), companion), []byte("<html></html>"), 0o644); err != nil {
				t.Fatal(err)
			}

			stdout, stderr, err := executeIn(t, env, dir, "close", "hub/fit", "--review", "worth a look", "--local")
			if err != nil {
				t.Fatalf("close --review: %v\nstdout=%s\nstderr=%s", err, stdout, stderr)
			}
			if strings.Contains(stderr, "tapestry.html") {
				t.Errorf("unexpected tapestry warning on stderr: %q", stderr)
			}
		})
	}

	t.Run("silent inside daemon lifecycle call", func(t *testing.T) {
		t.Parallel()
		env := testEnv(t)
		env.Set("SHUTTLE_HOST", "hub-host")
		env.Set("SHUTTLE_DAEMON_CALL", "1")
		dir, st := newStore(t)
		seedShuttleRole(t, st, "hub", felt.StatusActive, oneshot(), nil)
		seedShuttleRole(t, st, "hub/fit", felt.StatusActive, localThread("hub"), nil)

		stdout, stderr, err := executeIn(t, env, dir, "close", "hub/fit", "--review", "worth a look", "--local")
		if err != nil {
			t.Fatalf("close --review: %v\nstdout=%s\nstderr=%s", err, stdout, stderr)
		}
		if strings.Contains(stdout+stderr, "tapestry.html") {
			t.Errorf("unexpected warning in daemon call: stdout=%q stderr=%q", stdout, stderr)
		}
	})

	t.Run("routed local close warns once on stderr and keeps stdout clean", func(t *testing.T) {
		t.Parallel()
		env := testEnv(t)
		env.Set("SHUTTLE_HOST", "hub-host")
		dir, st := newStore(t)
		seedShuttleRole(t, st, "hub", felt.StatusActive, oneshot(), nil)
		seedShuttleRole(t, st, "hub/fit", felt.StatusActive, localThread("hub"), nil)
		serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/api/v1/lifecycle" {
				http.NotFound(w, r)
				return
			}
			_, _ = w.Write([]byte(`{"ok":true,"output":"closed hub/fit\n  marked for the human's review: worth a look\n"}`))
		}))

		stdout, stderr, err := executeIn(t, env, dir, "close", "hub/fit", "--review", "worth a look")
		if err != nil {
			t.Fatalf("routed close --review: %v\nstdout=%s\nstderr=%s", err, stdout, stderr)
		}
		if strings.Contains(stdout, "tapestry.html") {
			t.Errorf("warning leaked to stdout: %q", stdout)
		}
		if count := strings.Count(stderr, "has no tapestry.html"); count != 1 {
			t.Errorf("want 1 warning on stderr, got %d: %q", count, stderr)
		}
	})

	t.Run("silent for remote-owned thread", func(t *testing.T) {
		t.Parallel()
		env := remoteLifecycleEnv(t)
		dir, st := newStore(t)
		block := threadBlock("hub")
		block["host"] = "worker"
		seedShuttleRole(t, st, "hub", felt.StatusActive, oneshot(), nil)
		seedShuttleRole(t, st, "hub/fit", felt.StatusActive, block, nil)
		serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/api/v1/lifecycle" {
				http.NotFound(w, r)
				return
			}
			_, _ = w.Write([]byte(`{"ok":true,"output":"closed hub/fit\n  marked for the human's review: worth a look\n"}`))
		}))

		stdout, stderr, err := executeIn(t, env, dir, "close", "hub/fit", "--review", "worth a look")
		if err != nil {
			t.Fatalf("remote close --review: %v\nstdout=%s\nstderr=%s", err, stdout, stderr)
		}
		if strings.Contains(stdout+stderr, "tapestry.html") {
			t.Errorf("unexpected local warning for remote thread: stdout=%q stderr=%q", stdout, stderr)
		}
	})

	t.Run("silent when host is empty", func(t *testing.T) {
		t.Parallel()
		env := testEnv(t)
		dir, st := newStore(t)
		block := threadBlock("hub")
		block["host"] = ""
		seedShuttleRole(t, st, "hub", felt.StatusActive, oneshot(), nil)
		seedShuttleRole(t, st, "hub/fit", felt.StatusActive, block, nil)

		stdout, stderr, err := executeIn(t, env, dir, "close", "hub/fit", "--review", "worth a look", "--local")
		if err != nil {
			t.Fatalf("close --review: %v\nstdout=%s\nstderr=%s", err, stdout, stderr)
		}
		if strings.Contains(stdout+stderr, "tapestry.html") {
			t.Errorf("unexpected warning for unowned thread: stdout=%q stderr=%q", stdout, stderr)
		}
	})
}
