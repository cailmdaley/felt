package shuttlecli

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
)

func runTestGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_TERMINAL_PROMPT=0")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v in %s: %v\n%s", args, dir, err, out)
	}
	return strings.TrimSpace(string(out))
}

func newTrackedRepo(t *testing.T) (clone, remote string) {
	t.Helper()
	base := t.TempDir()
	remote = filepath.Join(base, "remote.git")
	clone = filepath.Join(base, "clone")
	runTestGit(t, base, "init", "--bare", remote)
	runTestGit(t, base, "clone", remote, clone)
	runTestGit(t, clone, "config", "user.name", "Test")
	runTestGit(t, clone, "config", "user.email", "test@example.invalid")
	if err := os.WriteFile(filepath.Join(clone, "README.md"), []byte("init\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, clone, "add", "README.md")
	runTestGit(t, clone, "commit", "-m", "initial")
	runTestGit(t, clone, "push", "-u", "origin", "HEAD")
	return clone, remote
}

func TestCloseAndHandoffHoldWorkerWithUnpushedStoreCommits(t *testing.T) {
	t.Parallel()
	dispatched := time.Now().Add(-time.Hour)

	for _, verb := range []string{"close", "handoff"} {
		t.Run(verb, func(t *testing.T) {
			t.Parallel()
			env := testEnv(t)
			clone, _ := newTrackedRepo(t)
			st := felt.NewStorage(clone)
			if err := st.Init(); err != nil {
				t.Fatal(err)
			}
			seedShuttleRole(t, st, "work", felt.StatusActive, oneshot(), nil)
			f := dispatchWorker(t, st, "work", dispatched)
			writePage(t, f, dispatched.Add(time.Minute))
			runTestGit(t, clone, "add", ".felt")
			runTestGit(t, clone, "commit", "-m", "unpushed fiber commit")

			env.Set("SHUTTLE_FIBER_PATH", f.Path)
			stubWorkerExitTmux(t, env, shuttleTmuxSessionName(f.ID, f.UID), f.Path)

			// Unpushed commit holds the worker's own exit.
			out, err := runIn(t, env, clone, verb)
			if err == nil || !strings.Contains(out+err.Error(), "unpushed") || !strings.Contains(out+err.Error(), "1 commit ahead") {
				t.Fatalf("%s should hold with unpushed commit, got err=%v out=%s", verb, err, out)
			}
			if verb == "close" && mustRead(t, st, "work").Status != felt.StatusActive {
				t.Fatal("close mutated status despite refusal")
			}

			// --allow-unpushed overrides when explicitly requested.
			if out, err := runIn(t, env, clone, verb, "--allow-unpushed"); err != nil {
				t.Fatalf("%s --allow-unpushed failed: %v\n%s", verb, err, out)
			}
		})
	}
}

func TestCloseAndHandoffHoldWorkerWithUnpushedProjectDirCommits(t *testing.T) {
	t.Parallel()
	dispatched := time.Now().Add(-time.Hour)

	for _, verb := range []string{"close", "handoff"} {
		t.Run(verb, func(t *testing.T) {
			t.Parallel()
			env := testEnv(t)
			storeDir, st := newStore(t)
			projectDir, _ := newTrackedRepo(t)

			block := oneshot()
			block["project_dir"] = projectDir
			seedShuttleRole(t, st, "work", felt.StatusActive, block, nil)
			f := dispatchWorker(t, st, "work", dispatched)
			writePage(t, f, dispatched.Add(time.Minute))

			if err := os.WriteFile(filepath.Join(projectDir, "change.txt"), []byte("work\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			runTestGit(t, projectDir, "add", "change.txt")
			runTestGit(t, projectDir, "commit", "-m", "stranded code commit")

			env.Set("SHUTTLE_FIBER_PATH", f.Path)
			stubWorkerExitTmux(t, env, shuttleTmuxSessionName(f.ID, f.UID), f.Path)

			out, err := runIn(t, env, storeDir, verb)
			if err == nil || !strings.Contains(out+err.Error(), "unpushed") {
				t.Fatalf("%s should hold with unpushed project_dir commit, got err=%v out=%s", verb, err, out)
			}

			// After pushing, the same command succeeds without any flag.
			runTestGit(t, projectDir, "push")
			if out, err := runIn(t, env, storeDir, verb); err != nil {
				t.Fatalf("%s after push failed: %v\n%s", verb, err, out)
			}
		})
	}
}

func TestCloseLeavesNonWorkerAndNoUpstreamCallersAlone(t *testing.T) {
	t.Parallel()
	dispatched := time.Now().Add(-time.Hour)

	t.Run("human/board close without worker identity succeeds even with unpushed commits", func(t *testing.T) {
		t.Parallel()
		env := testEnv(t)
		clone, _ := newTrackedRepo(t)
		st := felt.NewStorage(clone)
		if err := st.Init(); err != nil {
			t.Fatal(err)
		}
		seedShuttleRole(t, st, "work", felt.StatusActive, oneshot(), nil)
		dispatchWorker(t, st, "work", dispatched)
		runTestGit(t, clone, "add", ".felt")
		runTestGit(t, clone, "commit", "-m", "unpushed")

		if out, err := runIn(t, env, clone, "close", "work"); err != nil {
			t.Fatalf("human close should not be held: %v\n%s", err, out)
		}
	})

	t.Run("worker closing another fiber is not held", func(t *testing.T) {
		t.Parallel()
		env := testEnv(t)
		clone, _ := newTrackedRepo(t)
		st := felt.NewStorage(clone)
		if err := st.Init(); err != nil {
			t.Fatal(err)
		}
		seedShuttleRole(t, st, "own", felt.StatusActive, oneshot(), nil)
		seedShuttleRole(t, st, "other", felt.StatusActive, oneshot(), nil)
		own := dispatchWorker(t, st, "own", dispatched)
		runTestGit(t, clone, "add", ".felt")
		runTestGit(t, clone, "commit", "-m", "unpushed")

		env.Set("SHUTTLE_FIBER_PATH", own.Path)
		stubWorkerExitTmux(t, env, shuttleTmuxSessionName(own.ID, own.UID), own.Path)

		if out, err := runIn(t, env, clone, "close", "other"); err != nil {
			t.Fatalf("closing another fiber should not be held: %v\n%s", err, out)
		}
	})

	t.Run("symlinked .felt store catches unpushed commits in the real store repo", func(t *testing.T) {
		t.Parallel()
		env := testEnv(t)
		loomRepo, _ := newTrackedRepo(t)
		subDir := filepath.Join(loomRepo, ".felt", "proj")
		if err := os.MkdirAll(subDir, 0o755); err != nil {
			t.Fatal(err)
		}
		projectDir := t.TempDir()
		if err := os.Symlink(subDir, filepath.Join(projectDir, ".felt")); err != nil {
			t.Fatal(err)
		}
		st := felt.NewStorage(projectDir)
		block := oneshot()
		block["project_dir"] = projectDir
		seedShuttleRole(t, st, "work", felt.StatusActive, block, nil)
		f := dispatchWorker(t, st, "work", dispatched)
		writePage(t, f, dispatched.Add(time.Minute))
		runTestGit(t, loomRepo, "add", ".felt")
		runTestGit(t, loomRepo, "commit", "-m", "unpushed in loom")

		env.Set("SHUTTLE_FIBER_PATH", f.Path)
		stubWorkerExitTmux(t, env, shuttleTmuxSessionName(f.ID, f.UID), f.Path)

		out, err := runIn(t, env, projectDir, "close")
		if err == nil || !strings.Contains(out+err.Error(), "unpushed") {
			t.Fatalf("close through symlinked .felt should catch unpushed loom commit, got err=%v out=%s", err, out)
		}
	})
}
