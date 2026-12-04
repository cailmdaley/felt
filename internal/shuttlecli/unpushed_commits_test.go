package shuttlecli

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/sysenv"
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

func enableTestEvents(t *testing.T, env *sysenv.Env) string {
	t.Helper()
	env.Set("SHUTTLE_HOST", "testhost")
	env.Set("SHUTTLE_EVENTS", "")
	eventsPath := filepath.Join(t.TempDir(), "events.jsonl")
	env.Set("SHUTTLE_EVENTS_FILE", eventsPath)
	return eventsPath
}

func TestCloseAndHandoffAutoPushPlainFastForwardStoreRepo(t *testing.T) {
	t.Parallel()
	dispatched := time.Now().Add(-time.Hour)

	for _, verb := range []string{"close", "handoff"} {
		t.Run(verb, func(t *testing.T) {
			t.Parallel()
			env := testEnv(t)
			eventsPath := enableTestEvents(t, env)
			clone, remote := newTrackedRepo(t)
			st := felt.NewStorage(clone)
			if err := st.Init(); err != nil {
				t.Fatal(err)
			}
			seedShuttleRole(t, st, "work", felt.StatusActive, oneshot(), nil)
			f := dispatchWorker(t, st, "work", dispatched)
			writePage(t, f, dispatched.Add(time.Minute))
			runTestGit(t, clone, "add", ".felt")
			runTestGit(t, clone, "commit", "-m", "store commit")
			localHead := runTestGit(t, clone, "rev-parse", "HEAD")

			env.Set("SHUTTLE_FIBER_PATH", f.Path)
			stubWorkerExitTmux(t, env, shuttleTmuxSessionName(f.ID, f.UID), f.Path)

			stdout, stderr, err := executeIn(t, env, clone, verb)
			if err != nil {
				t.Fatalf("%s failed: %v\nstdout: %s\nstderr: %s", verb, err, stdout, stderr)
			}
			if strings.Contains(stderr, "Unpushed commits remain") || strings.Contains(stdout, "Unpushed commits remain") {
				t.Fatalf("unexpected unpushed warning after successful store push:\nstdout: %s\nstderr: %s", stdout, stderr)
			}
			if remoteHead := runTestGit(t, remote, "rev-parse", "HEAD"); remoteHead != localHead {
				t.Fatalf("remote HEAD = %s, want %s (store repo should have been pushed)", remoteHead, localHead)
			}
			records := readBoardRecords(t, eventsPath)
			if len(records) != 1 || records[0].Text != "" {
				t.Fatalf("board records = %+v, want 1 with empty Text", records)
			}
		})
	}
}

func TestCloseAndHandoffProceedAndWarnWhenStorePushFails(t *testing.T) {
	t.Parallel()
	dispatched := time.Now().Add(-time.Hour)

	for _, tc := range []struct {
		name           string
		args           []string
		initialOutcome string
		wantKind       string
	}{
		{"close without post", []string{"close"}, "Existing outcome.", "closed"},
		{"close with post", []string{"close", "--post", "Closing summary."}, "", "closed"},
		{"handoff", []string{"handoff"}, "", "handed_off"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			env := testEnv(t)
			eventsPath := enableTestEvents(t, env)
			clone, remote := newTrackedRepo(t)
			st := felt.NewStorage(clone)
			if err := st.Init(); err != nil {
				t.Fatal(err)
			}
			seedShuttleRole(t, st, "work", felt.StatusActive, oneshot(), nil)
			f := dispatchWorker(t, st, "work", dispatched)
			if tc.initialOutcome != "" {
				f.Outcome = tc.initialOutcome
				if err := st.Write(f); err != nil {
					t.Fatal(err)
				}
			}
			writePage(t, f, dispatched.Add(time.Minute))
			runTestGit(t, clone, "add", ".felt")
			runTestGit(t, clone, "commit", "-m", "stranded store commit")
			// Break the remote so the store push attempt fails (simulating dead network).
			if err := os.RemoveAll(remote); err != nil {
				t.Fatal(err)
			}

			env.Set("SHUTTLE_FIBER_PATH", f.Path)
			stubWorkerExitTmux(t, env, shuttleTmuxSessionName(f.ID, f.UID), f.Path)

			stdout, stderr, err := executeIn(t, env, clone, tc.args...)
			if err != nil {
				t.Fatalf("%v must succeed even when push fails, got %v\nstdout: %s\nstderr: %s", tc.args, err, stdout, stderr)
			}
			if !strings.Contains(stderr, "Unpushed commits remain:") || !strings.Contains(stderr, "1 commit ahead") {
				t.Fatalf("stderr missing unpushed warning: %q", stderr)
			}
			if !strings.Contains(stdout, "Unpushed commits remain:") {
				t.Fatalf("stdout receipt missing unpushed notice: %q", stdout)
			}
			records := readBoardRecords(t, eventsPath)
			if len(records) != 1 || records[0].Kind != tc.wantKind || !strings.Contains(records[0].Text, "Unpushed commits remain:") {
				t.Fatalf("board receipt = %+v, want kind=%s with unpushed notice", records, tc.wantKind)
			}
			got := mustRead(t, st, "work")
			if tc.wantKind == "closed" {
				if got.Status != felt.StatusClosed {
					t.Fatalf("status = %s, want closed", got.Status)
				}
				if !strings.Contains(got.Outcome, "Unpushed commits remain:") {
					t.Fatalf("closed fiber outcome missing unpushed notice: %q", got.Outcome)
				}
				if tc.initialOutcome != "" && !strings.Contains(got.Outcome, tc.initialOutcome) {
					t.Fatalf("closed fiber outcome dropped prior outcome %q: %q", tc.initialOutcome, got.Outcome)
				}
				if tc.name == "close with post" && !strings.Contains(got.Outcome, "Closing summary.") {
					t.Fatalf("closed fiber outcome dropped --post text: %q", got.Outcome)
				}
			}
		})
	}
}

func TestCloseAndHandoffNeverPushProjectDirAndWarnWithExitZero(t *testing.T) {
	t.Parallel()
	dispatched := time.Now().Add(-time.Hour)

	for _, verb := range []string{"close", "handoff"} {
		t.Run(verb, func(t *testing.T) {
			t.Parallel()
			env := testEnv(t)
			eventsPath := enableTestEvents(t, env)
			storeDir, st := newStore(t)
			projectDir, projectRemote := newTrackedRepo(t)
			remoteBefore := runTestGit(t, projectRemote, "rev-parse", "HEAD")

			block := oneshot()
			block["project_dir"] = projectDir
			seedShuttleRole(t, st, "work", felt.StatusActive, block, nil)
			f := dispatchWorker(t, st, "work", dispatched)
			writePage(t, f, dispatched.Add(time.Minute))

			if err := os.WriteFile(filepath.Join(projectDir, "change.txt"), []byte("work\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			runTestGit(t, projectDir, "add", "change.txt")
			runTestGit(t, projectDir, "commit", "-m", "project commit")

			env.Set("SHUTTLE_FIBER_PATH", f.Path)
			stubWorkerExitTmux(t, env, shuttleTmuxSessionName(f.ID, f.UID), f.Path)

			stdout, stderr, err := executeIn(t, env, storeDir, verb)
			if err != nil {
				t.Fatalf("%s must succeed with unpushed project_dir commit, got %v\nstdout: %s\nstderr: %s", verb, err, stdout, stderr)
			}
			if remoteAfter := runTestGit(t, projectRemote, "rev-parse", "HEAD"); remoteAfter != remoteBefore {
				t.Fatalf("project_dir remote HEAD moved from %s to %s; project_dir must never be pushed", remoteBefore, remoteAfter)
			}
			if !strings.Contains(stderr, "Unpushed commits remain:") || !strings.Contains(stderr, "1 commit ahead") {
				t.Fatalf("stderr missing project_dir unpushed warning: %q", stderr)
			}
			if !strings.Contains(stdout, "Unpushed commits remain:") {
				t.Fatalf("stdout receipt missing project_dir unpushed notice: %q", stdout)
			}
			records := readBoardRecords(t, eventsPath)
			if len(records) != 1 || !strings.Contains(records[0].Text, "Unpushed commits remain:") {
				t.Fatalf("board receipt = %+v, want unpushed notice", records)
			}
			if verb == "close" {
				got := mustRead(t, st, "work")
				if !strings.Contains(got.Outcome, "Unpushed commits remain:") {
					t.Fatalf("closed fiber outcome missing project_dir notice: %q", got.Outcome)
				}
			}
		})
	}
}

func TestCloseAndHandoffDoNotPushDivergedStoreRepo(t *testing.T) {
	t.Parallel()
	dispatched := time.Now().Add(-time.Hour)

	env := testEnv(t)
	enableTestEvents(t, env)
	clone, remote := newTrackedRepo(t)
	peer := filepath.Join(t.TempDir(), "peer")
	runTestGit(t, filepath.Dir(peer), "clone", remote, peer)
	runTestGit(t, peer, "config", "user.name", "Peer")
	runTestGit(t, peer, "config", "user.email", "peer@example.invalid")
	if err := os.WriteFile(filepath.Join(peer, "peer.txt"), []byte("peer\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, peer, "add", "peer.txt")
	runTestGit(t, peer, "commit", "-m", "peer ahead")
	runTestGit(t, peer, "push")
	// Fetch so local tracking ref knows the branch has diverged (ahead=1, behind=1).
	runTestGit(t, clone, "fetch")

	st := felt.NewStorage(clone)
	if err := st.Init(); err != nil {
		t.Fatal(err)
	}
	seedShuttleRole(t, st, "work", felt.StatusActive, oneshot(), nil)
	f := dispatchWorker(t, st, "work", dispatched)
	writePage(t, f, dispatched.Add(time.Minute))
	runTestGit(t, clone, "add", ".felt")
	runTestGit(t, clone, "commit", "-m", "local diverged")

	env.Set("SHUTTLE_FIBER_PATH", f.Path)
	stubWorkerExitTmux(t, env, shuttleTmuxSessionName(f.ID, f.UID), f.Path)

	stdout, stderr, err := executeIn(t, env, clone, "close")
	if err != nil {
		t.Fatalf("close on diverged store must succeed, got %v\n%s\n%s", err, stdout, stderr)
	}
	if !strings.Contains(stderr, "Unpushed commits remain:") {
		t.Fatalf("expected unpushed warning on diverged store, stderr=%q", stderr)
	}
	if got := mustRead(t, st, "work"); got.Status != felt.StatusClosed || !strings.Contains(got.Outcome, "Unpushed commits remain:") {
		t.Fatalf("closed fiber = status:%s outcome:%q", got.Status, got.Outcome)
	}
}

func TestCloseSymlinkedStorePushesStoreAndNeverPushesProjectDir(t *testing.T) {
	t.Parallel()
	dispatched := time.Now().Add(-time.Hour)

	env := testEnv(t)
	enableTestEvents(t, env)
	loomRepo, loomRemote := newTrackedRepo(t)
	subDir := filepath.Join(loomRepo, ".felt", "proj")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatal(err)
	}
	projectDir, projectRemote := newTrackedRepo(t)
	projectRemoteBefore := runTestGit(t, projectRemote, "rev-parse", "HEAD")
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
	runTestGit(t, loomRepo, "commit", "-m", "loom commit")
	loomLocalHead := runTestGit(t, loomRepo, "rev-parse", "HEAD")

	if err := os.WriteFile(filepath.Join(projectDir, "code.txt"), []byte("code\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runTestGit(t, projectDir, "add", "code.txt")
	runTestGit(t, projectDir, "commit", "-m", "project commit")

	env.Set("SHUTTLE_FIBER_PATH", f.Path)
	stubWorkerExitTmux(t, env, shuttleTmuxSessionName(f.ID, f.UID), f.Path)

	stdout, stderr, err := executeIn(t, env, projectDir, "close")
	if err != nil {
		t.Fatalf("close failed: %v\nstdout: %s\nstderr: %s", err, stdout, stderr)
	}
	if got := runTestGit(t, loomRemote, "rev-parse", "HEAD"); got != loomLocalHead {
		t.Fatalf("loom remote HEAD = %s, want %s (store repo should be pushed)", got, loomLocalHead)
	}
	if got := runTestGit(t, projectRemote, "rev-parse", "HEAD"); got != projectRemoteBefore {
		t.Fatalf("project_dir remote HEAD moved to %s; must never be pushed", got)
	}
	if !strings.Contains(stderr, "Unpushed commits remain:") || strings.Contains(stderr, loomRepo) {
		t.Fatalf("stderr should warn only for project_dir, not pushed loom repo: %q", stderr)
	}
}

func TestCloseLeavesNonWorkerCallersAloneAndHasNoAllowUnpushedFlag(t *testing.T) {
	t.Parallel()
	dispatched := time.Now().Add(-time.Hour)

	t.Run("human/board close without worker identity neither pushes nor warns", func(t *testing.T) {
		t.Parallel()
		env := testEnv(t)
		enableTestEvents(t, env)
		clone, remote := newTrackedRepo(t)
		remoteBefore := runTestGit(t, remote, "rev-parse", "HEAD")
		st := felt.NewStorage(clone)
		if err := st.Init(); err != nil {
			t.Fatal(err)
		}
		seedShuttleRole(t, st, "work", felt.StatusActive, oneshot(), nil)
		dispatchWorker(t, st, "work", dispatched)
		runTestGit(t, clone, "add", ".felt")
		runTestGit(t, clone, "commit", "-m", "unpushed")

		stdout, stderr, err := executeIn(t, env, clone, "close", "work")
		if err != nil {
			t.Fatalf("human close failed: %v\n%s\n%s", err, stdout, stderr)
		}
		if stderr != "" || strings.Contains(stdout, "Unpushed commits remain") {
			t.Fatalf("human close should not warn: stdout=%q stderr=%q", stdout, stderr)
		}
		if got := runTestGit(t, remote, "rev-parse", "HEAD"); got != remoteBefore {
			t.Fatalf("human close should not auto-push: remote=%s", got)
		}
	})

	t.Run("allow-unpushed flag is absent from close and handoff", func(t *testing.T) {
		t.Parallel()
		a := newApp(testEnv(t))
		if a.closeCmd().Flags().Lookup("allow-unpushed") != nil {
			t.Fatal("close must not expose --allow-unpushed")
		}
		if a.shuttleHandoffCmd().Flags().Lookup("allow-unpushed") != nil {
			t.Fatal("handoff must not expose --allow-unpushed")
		}
	})
}
