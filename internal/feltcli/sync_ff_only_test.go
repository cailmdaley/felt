package feltcli

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/sysenv"
)

func runFFOnlyJSON(t *testing.T, storeDir string) syncFFReport {
	t.Helper()
	env, streams := testEnv(t)
	a := testApp(t, env)
	a.dir = storeDir
	a.json = true
	cmd := a.syncCmd()
	cmd.SetArgs([]string{"--ff-only"})
	if err := cmd.Execute(); err != nil {
		t.Fatalf("felt sync --ff-only --json failed: %v\nstdout: %s", err, streams.Stdout.String())
	}
	var report syncFFReport
	if err := json.Unmarshal([]byte(streams.Stdout.String()), &report); err != nil {
		t.Fatalf("unmarshal syncFFReport: %v\nraw: %s", err, streams.Stdout.String())
	}
	return report
}

func initFeltDir(t *testing.T, f syncFixture) {
	t.Helper()
	writeSyncFile(t, f.peer, felt.DirName+"/note.md", "# initial\n")
	syncTestGit(t, f.peer, "add", felt.DirName+"/note.md")
	syncTestGit(t, f.peer, "commit", "-m", "init felt")
	syncTestGit(t, f.peer, "push")
	syncTestGit(t, f.clone, "pull", "--ff-only")
}

func TestSyncFFOnlyCleanAndUpToDate(t *testing.T) {
	t.Parallel()
	f := newSyncFixture(t)
	initFeltDir(t, f)

	prevShort := syncTestGit(t, f.clone, "rev-parse", "--short", "HEAD")
	writeSyncFile(t, f.peer, felt.DirName+"/note.md", "# updated\n")
	syncTestGit(t, f.peer, "add", felt.DirName+"/note.md")
	syncTestGit(t, f.peer, "commit", "-m", "upstream update")
	syncTestGit(t, f.peer, "push")
	upstreamHead := syncTestGit(t, f.peer, "rev-parse", "HEAD")

	report := runFFOnlyJSON(t, f.clone)
	if len(report.Repos) != 1 {
		t.Fatalf("repos = %+v, want 1", report.Repos)
	}
	r := report.Repos[0]
	if r.Status != "fast_forwarded" || r.PreviousSHA != prevShort || r.Commits != 1 || r.SyncedAt == "" {
		t.Fatalf("unexpected repo result: %+v", r)
	}
	if got := syncTestGit(t, f.clone, "rev-parse", "HEAD"); got != upstreamHead {
		t.Fatalf("HEAD = %s, want %s", got, upstreamHead)
	}

	report2 := runFFOnlyJSON(t, f.clone)
	if len(report2.Repos) != 1 || report2.Repos[0].Status != "up_to_date" {
		t.Fatalf("second pass = %+v, want up_to_date", report2.Repos)
	}
}

func TestSyncFFOnlyDirtyTrackedAndUntracked(t *testing.T) {
	t.Parallel()
	t.Run("modified tracked file", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		initFeltDir(t, f)
		localHead := syncTestGit(t, f.clone, "rev-parse", "HEAD")

		writeSyncFile(t, f.peer, felt.DirName+"/other.md", "# other\n")
		syncTestGit(t, f.peer, "add", felt.DirName+"/other.md")
		syncTestGit(t, f.peer, "commit", "-m", "upstream other")
		syncTestGit(t, f.peer, "push")

		localBytes := "# local uncommitted edit\n"
		writeSyncFile(t, f.clone, felt.DirName+"/note.md", localBytes)

		report := runFFOnlyJSON(t, f.clone)
		if len(report.Repos) != 1 {
			t.Fatalf("repos = %+v", report.Repos)
		}
		r := report.Repos[0]
		if r.Status != "stale_dirty" || r.Behind == nil || *r.Behind != 1 || !strings.Contains(r.Reason, "uncommitted") {
			t.Fatalf("dirty tracked result = %+v", r)
		}
		if got := syncTestGit(t, f.clone, "rev-parse", "HEAD"); got != localHead {
			t.Fatalf("HEAD moved: %s != %s", got, localHead)
		}
		data, err := os.ReadFile(filepath.Join(f.clone, felt.DirName, "note.md"))
		if err != nil || string(data) != localBytes {
			t.Fatalf("local bytes altered: %q (%v)", data, err)
		}
	})

	t.Run("untracked file", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		initFeltDir(t, f)
		localHead := syncTestGit(t, f.clone, "rev-parse", "HEAD")

		writeSyncFile(t, f.peer, felt.DirName+"/other.md", "# other\n")
		syncTestGit(t, f.peer, "add", felt.DirName+"/other.md")
		syncTestGit(t, f.peer, "commit", "-m", "upstream other")
		syncTestGit(t, f.peer, "push")

		untrackedBytes := "# untracked draft\n"
		writeSyncFile(t, f.clone, felt.DirName+"/draft.md", untrackedBytes)

		report := runFFOnlyJSON(t, f.clone)
		if len(report.Repos) != 1 {
			t.Fatalf("repos = %+v", report.Repos)
		}
		r := report.Repos[0]
		if r.Status != "stale_dirty" || r.Behind == nil || *r.Behind != 1 {
			t.Fatalf("dirty untracked result = %+v", r)
		}
		if got := syncTestGit(t, f.clone, "rev-parse", "HEAD"); got != localHead {
			t.Fatalf("HEAD moved: %s != %s", got, localHead)
		}
		data, err := os.ReadFile(filepath.Join(f.clone, felt.DirName, "draft.md"))
		if err != nil || string(data) != untrackedBytes {
			t.Fatalf("untracked bytes altered: %q (%v)", data, err)
		}
	})
}

func TestSyncFFOnlyDivergedAndAhead(t *testing.T) {
	t.Parallel()
	t.Run("diverged", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		initFeltDir(t, f)

		writeSyncFile(t, f.peer, felt.DirName+"/remote.md", "# remote\n")
		syncTestGit(t, f.peer, "add", felt.DirName+"/remote.md")
		syncTestGit(t, f.peer, "commit", "-m", "remote")
		syncTestGit(t, f.peer, "push")

		writeSyncFile(t, f.clone, felt.DirName+"/local.md", "# local\n")
		syncTestGit(t, f.clone, "add", felt.DirName+"/local.md")
		syncTestGit(t, f.clone, "commit", "-m", "local")
		localHead := syncTestGit(t, f.clone, "rev-parse", "HEAD")

		report := runFFOnlyJSON(t, f.clone)
		if len(report.Repos) != 1 {
			t.Fatalf("repos = %+v", report.Repos)
		}
		r := report.Repos[0]
		if r.Status != "stale_diverged" || r.Ahead == nil || *r.Ahead != 1 || r.Behind == nil || *r.Behind != 1 {
			t.Fatalf("diverged result = %+v", r)
		}
		if got := syncTestGit(t, f.clone, "rev-parse", "HEAD"); got != localHead {
			t.Fatalf("HEAD moved: %s != %s", got, localHead)
		}
	})

	t.Run("ahead only", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		initFeltDir(t, f)

		writeSyncFile(t, f.clone, felt.DirName+"/local.md", "# local\n")
		syncTestGit(t, f.clone, "add", felt.DirName+"/local.md")
		syncTestGit(t, f.clone, "commit", "-m", "local")
		localHead := syncTestGit(t, f.clone, "rev-parse", "HEAD")

		report := runFFOnlyJSON(t, f.clone)
		if len(report.Repos) != 1 {
			t.Fatalf("repos = %+v", report.Repos)
		}
		r := report.Repos[0]
		if r.Status != "ahead" || r.Ahead == nil || *r.Ahead != 1 || r.Behind == nil || *r.Behind != 0 {
			t.Fatalf("ahead result = %+v", r)
		}
		if got := syncTestGit(t, f.clone, "rev-parse", "HEAD"); got != localHead {
			t.Fatalf("HEAD moved: %s != %s", got, localHead)
		}
	})
}

func TestSyncFFOnlyMountedSymlinkRepo(t *testing.T) {
	t.Parallel()
	loom := newSyncFixture(t)
	pando := newSyncFixture(t)
	initFeltDir(t, loom)
	initFeltDir(t, pando)

	if err := os.Symlink(filepath.Join(pando.clone, felt.DirName), filepath.Join(loom.clone, felt.DirName, "pando")); err != nil {
		t.Fatal(err)
	}
	writeSyncFile(t, loom.clone, ".gitignore", ".felt/pando\n")
	syncTestGit(t, loom.clone, "add", ".gitignore")
	syncTestGit(t, loom.clone, "commit", "-m", "ignore mounted pando")
	syncTestGit(t, loom.clone, "push")
	syncTestGit(t, loom.peer, "pull", "--ff-only")

	writeSyncFile(t, loom.peer, felt.DirName+"/loom-new.md", "# loom\n")
	syncTestGit(t, loom.peer, "add", felt.DirName+"/loom-new.md")
	syncTestGit(t, loom.peer, "commit", "-m", "loom update")
	syncTestGit(t, loom.peer, "push")
	loomHead := syncTestGit(t, loom.peer, "rev-parse", "HEAD")

	writeSyncFile(t, pando.peer, felt.DirName+"/pando-new.md", "# pando\n")
	syncTestGit(t, pando.peer, "add", felt.DirName+"/pando-new.md")
	syncTestGit(t, pando.peer, "commit", "-m", "pando update")
	syncTestGit(t, pando.peer, "push")
	pandoHead := syncTestGit(t, pando.peer, "rev-parse", "HEAD")

	report := runFFOnlyJSON(t, loom.clone)
	if len(report.Repos) != 2 {
		t.Fatalf("repos = %+v, want 2", report.Repos)
	}
	for _, r := range report.Repos {
		if r.Status != "fast_forwarded" {
			t.Fatalf("repo %s status = %s, want fast_forwarded", r.Path, r.Status)
		}
	}
	if got := syncTestGit(t, loom.clone, "rev-parse", "HEAD"); got != loomHead {
		t.Fatalf("loom HEAD = %s, want %s", got, loomHead)
	}
	if got := syncTestGit(t, pando.clone, "rev-parse", "HEAD"); got != pandoHead {
		t.Fatalf("pando HEAD = %s, want %s", got, pandoHead)
	}
}

func TestSyncFFOnlyFetchFailureDetachedAndFlags(t *testing.T) {
	t.Parallel()
	t.Run("fetch failure", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		initFeltDir(t, f)
		syncTestGit(t, f.clone, "remote", "set-url", "origin", filepath.Join(t.TempDir(), "missing.git"))

		report := runFFOnlyJSON(t, f.clone)
		if len(report.Repos) != 1 || report.Repos[0].Status != "fetch_failed" || report.Repos[0].Reason == "" {
			t.Fatalf("fetch failure result = %+v", report.Repos)
		}
	})

	t.Run("detached HEAD", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		initFeltDir(t, f)
		head := syncTestGit(t, f.clone, "rev-parse", "HEAD")
		syncTestGit(t, f.clone, "checkout", "--detach", head)

		report := runFFOnlyJSON(t, f.clone)
		if len(report.Repos) != 1 || report.Repos[0].Status != "no_upstream" {
			t.Fatalf("detached result = %+v", report.Repos)
		}
	})

	t.Run("rejects --push with --ff-only", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		initFeltDir(t, f)
		env, _ := testEnv(t)
		a := testApp(t, env)
		a.dir = f.clone
		cmd := a.syncCmd()
		cmd.SetArgs([]string{"--ff-only", "--push"})
		if err := cmd.Execute(); err == nil || !strings.Contains(err.Error(), "cannot be combined") {
			t.Fatalf("err = %v, want mutual exclusion error", err)
		}
	})
}

func TestSyncFFOnlyHonorsFeltSyncLock(t *testing.T) {
	t.Parallel()
	f := newSyncFixture(t)
	initFeltDir(t, f)

	lockPath := filepath.Join(f.clone, ".git", "felt-sync.lock")
	lockFile, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer lockFile.Close()
	if err := syscall.Flock(int(lockFile.Fd()), syscall.LOCK_EX); err != nil {
		t.Fatal(err)
	}

	done := make(chan syncFFReport, 1)
	go func() {
		env, _ := testEnv(t)
		var out bytes.Buffer
		env.Stdout = &out
		done <- testApp(t, env).syncStoreAndMountsFFOnly(t.Context(), filepath.Join(f.clone, felt.DirName), syncGitTimeout)
	}()

	select {
	case r := <-done:
		t.Fatalf("syncStoreAndMountsFFOnly finished while felt-sync.lock was held: %+v", r)
	case <-time.After(150 * time.Millisecond):
	}

	if err := syscall.Flock(int(lockFile.Fd()), syscall.LOCK_UN); err != nil {
		t.Fatal(err)
	}
	select {
	case r := <-done:
		if len(r.Repos) != 1 || r.Repos[0].Status != "up_to_date" {
			t.Fatalf("after unlock result = %+v", r)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("syncStoreAndMountsFFOnly did not complete after lock release")
	}
}

func TestSyncRunGitPreservesInheritedEnvWhenOSEnvIsNil(t *testing.T) {
	t.Setenv("FELT_SYNC_ENV_PROBE", "preserved-value")
	t.Setenv("GIT_TERMINAL_PROMPT", "")
	f := newSyncFixture(t)
	a := &app{env: sysenv.OS()}
	out, err := a.runSyncGit(t.Context(), f.clone, syncGitTimeout, "-c", `alias.envprobe=!printf "%s:%s" "$FELT_SYNC_ENV_PROBE" "$GIT_TERMINAL_PROMPT"`, "envprobe")
	if err != nil {
		t.Fatalf("runSyncGit failed under sysenv.OS(): %v (out=%q)", err, out)
	}
	if strings.TrimSpace(out) != "preserved-value:0" {
		t.Fatalf("envprobe output = %q, want %q", out, "preserved-value:0")
	}
}

func TestSyncFFOnlyRefusesHiddenUntrackedAndDirtySubmodule(t *testing.T) {
	t.Parallel()
	t.Run("status.showUntrackedFiles=no still blocks fast-forward", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		initFeltDir(t, f)
		syncTestGit(t, f.clone, "config", "status.showUntrackedFiles", "no")
		beforeHead := syncTestGit(t, f.clone, "rev-parse", "HEAD")

		writeSyncFile(t, f.peer, felt.DirName+"/remote.md", "# remote\n")
		syncTestGit(t, f.peer, "add", felt.DirName+"/remote.md")
		syncTestGit(t, f.peer, "commit", "-m", "remote update")
		syncTestGit(t, f.peer, "push")

		draft := filepath.Join(f.clone, felt.DirName, "draft.md")
		writeSyncFile(t, f.clone, felt.DirName+"/draft.md", "# local draft\n")

		report := runFFOnlyJSON(t, f.clone)
		if len(report.Repos) != 1 || report.Repos[0].Status != "stale_dirty" {
			t.Fatalf("result = %+v, want stale_dirty", report.Repos)
		}
		if got := syncTestGit(t, f.clone, "rev-parse", "HEAD"); got != beforeHead {
			t.Fatalf("HEAD moved to %s, want %s", got, beforeHead)
		}
		data, err := os.ReadFile(draft)
		if err != nil || string(data) != "# local draft\n" {
			t.Fatalf("draft content = %q (%v), want preserved", string(data), err)
		}
	})

	t.Run("dirty submodule with ignore=all still blocks fast-forward", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		initFeltDir(t, f)
		sub := newSyncFixture(t)
		syncTestGit(t, f.clone, "-c", "protocol.file.allow=always", "submodule", "add", sub.remote, "sub")
		syncTestGit(t, f.clone, "config", "-f", ".gitmodules", "submodule.sub.ignore", "all")
		syncTestGit(t, f.clone, "add", ".gitmodules", "sub")
		syncTestGit(t, f.clone, "commit", "-m", "add ignored submodule")
		syncTestGit(t, f.clone, "push")
		syncTestGit(t, f.peer, "pull", "--ff-only")
		beforeHead := syncTestGit(t, f.clone, "rev-parse", "HEAD")

		writeSyncFile(t, f.peer, felt.DirName+"/remote.md", "# remote\n")
		syncTestGit(t, f.peer, "add", felt.DirName+"/remote.md")
		syncTestGit(t, f.peer, "commit", "-m", "remote update")
		syncTestGit(t, f.peer, "push")

		writeSyncFile(t, f.clone, "sub/dirty.txt", "dirty\n")

		report := runFFOnlyJSON(t, f.clone)
		if len(report.Repos) != 1 || report.Repos[0].Status != "stale_dirty" {
			t.Fatalf("result = %+v, want stale_dirty", report.Repos)
		}
		if got := syncTestGit(t, f.clone, "rev-parse", "HEAD"); got != beforeHead {
			t.Fatalf("HEAD moved to %s, want %s", got, beforeHead)
		}
	})

	t.Run("non-git store reports an error instead of empty repos", func(t *testing.T) {
		t.Parallel()
		nonGit := t.TempDir()
		if err := os.MkdirAll(filepath.Join(nonGit, felt.DirName), 0o755); err != nil {
			t.Fatal(err)
		}
		report := runFFOnlyJSON(t, nonGit)
		if len(report.Repos) != 1 || report.Repos[0].Status != "error" || report.Repos[0].Reason == "" {
			t.Fatalf("non-git result = %+v, want single error entry", report.Repos)
		}
	})

	t.Run("inaccessible symlink mount target reports an error", func(t *testing.T) {
		t.Parallel()
		if os.Geteuid() == 0 {
			t.Skip("root ignores directory permission bits")
		}
		f := newSyncFixture(t)
		initFeltDir(t, f)
		locked := filepath.Join(t.TempDir(), "locked")
		target := filepath.Join(locked, "mounted", felt.DirName)
		if err := os.MkdirAll(target, 0o755); err != nil {
			t.Fatal(err)
		}
		link := filepath.Join(f.clone, felt.DirName, "mounted")
		if err := os.Symlink(target, link); err != nil {
			t.Fatal(err)
		}
		writeSyncFile(t, f.clone, ".gitignore", ".felt/mounted\n")
		syncTestGit(t, f.clone, "add", ".gitignore")
		syncTestGit(t, f.clone, "commit", "-m", "ignore mounted")
		syncTestGit(t, f.clone, "push")

		if err := os.Chmod(locked, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(locked, 0o755) })

		report := runFFOnlyJSON(t, f.clone)
		var sawMountErr bool
		for _, r := range report.Repos {
			if r.Status == "error" && strings.HasSuffix(r.Path, filepath.Join(felt.DirName, "mounted")) {
				sawMountErr = true
			}
		}
		if !sawMountErr {
			t.Fatalf("expected inaccessible mount error in report, got %+v", report.Repos)
		}
	})
}

func TestSyncFFOnlyIndexLockClassificationAndBootStaleRecovery(t *testing.T) {
	t.Parallel()
	boot := time.Date(2026, 11, 30, 11, 57, 47, 0, time.UTC)

	runWithBoot := func(t *testing.T, storeDir string) syncFFReport {
		t.Helper()
		env, streams := testEnv(t)
		a := testApp(t, env)
		a.dir = storeDir
		a.json = true
		a.bootTime = func() (time.Time, bool) { return boot, true }
		cmd := a.syncCmd()
		cmd.SetArgs([]string{"--ff-only"})
		if err := cmd.Execute(); err != nil {
			t.Fatalf("felt sync --ff-only --json failed: %v\nstdout: %s", err, streams.Stdout.String())
		}
		var report syncFFReport
		if err := json.Unmarshal([]byte(streams.Stdout.String()), &report); err != nil {
			t.Fatalf("unmarshal syncFFReport: %v\nraw: %s", err, streams.Stdout.String())
		}
		return report
	}

	t.Run("stale pre-boot index.lock is removed and repo fast-forwards", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		initFeltDir(t, f)
		writeSyncFile(t, f.peer, felt.DirName+"/note.md", "# updated\n")
		syncTestGit(t, f.peer, "add", felt.DirName+"/note.md")
		syncTestGit(t, f.peer, "commit", "-m", "upstream update")
		syncTestGit(t, f.peer, "push")

		lockPath := filepath.Join(f.clone, ".git", "index.lock")
		if err := os.WriteFile(lockPath, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		staleTime := boot.Add(-47 * time.Second)
		if err := os.Chtimes(lockPath, staleTime, staleTime); err != nil {
			t.Fatal(err)
		}

		report := runWithBoot(t, f.clone)
		if len(report.Repos) != 1 || report.Repos[0].Status != "fast_forwarded" {
			t.Fatalf("report = %+v, want fast_forwarded", report.Repos)
		}
	})

	t.Run("fresh index.lock is kept and reported as error naming index.lock", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		initFeltDir(t, f)
		writeSyncFile(t, f.peer, felt.DirName+"/note.md", "# updated\n")
		syncTestGit(t, f.peer, "add", felt.DirName+"/note.md")
		syncTestGit(t, f.peer, "commit", "-m", "upstream update")
		syncTestGit(t, f.peer, "push")

		lockPath := filepath.Join(f.clone, ".git", "index.lock")
		if err := os.WriteFile(lockPath, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		freshTime := boot.Add(5 * time.Minute)
		if err := os.Chtimes(lockPath, freshTime, freshTime); err != nil {
			t.Fatal(err)
		}

		report := runWithBoot(t, f.clone)
		if len(report.Repos) != 1 {
			t.Fatalf("report = %+v, want 1 repo", report.Repos)
		}
		r := report.Repos[0]
		if r.Status != "error" || !strings.Contains(r.Reason, "Git index is locked") || !strings.Contains(r.Reason, "index.lock") {
			t.Fatalf("result = %+v, want error naming index.lock", r)
		}
		if _, err := os.Stat(lockPath); err != nil {
			t.Fatalf("fresh index.lock should stay intact: %v", err)
		}
	})

	t.Run("ff-only leaves raced MERGE_HEAD untouched and reports stale_dirty", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		initFeltDir(t, f)
		writeSyncFile(t, f.peer, felt.DirName+"/peer.md", "# peer\n")
		syncTestGit(t, f.peer, "add", felt.DirName+"/peer.md")
		syncTestGit(t, f.peer, "commit", "-m", "peer")
		syncTestGit(t, f.peer, "push")

		writeSyncFile(t, f.clone, felt.DirName+"/local.md", "# local\n")
		syncTestGit(t, f.clone, "add", felt.DirName+"/local.md")
		syncTestGit(t, f.clone, "commit", "-m", "local")

		branch := syncTestGit(t, f.clone, "symbolic-ref", "--short", "HEAD")
		syncTestGit(t, f.clone, "fetch", "origin", branch)
		hookPath := filepath.Join(f.clone, ".git", "hooks", "prepare-commit-msg")
		if err := os.MkdirAll(filepath.Dir(hookPath), 0o755); err != nil {
			t.Fatal(err)
		}
		script := `#!/bin/sh
if [ "$2" = "merge" ]; then
  PARENT=$(git rev-parse HEAD)
  NEW=$(printf 'concurrent\n' | git commit-tree "$PARENT^{tree}" -p "$PARENT")
  git update-ref HEAD "$NEW"
fi
`
		if err := os.WriteFile(hookPath, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
		if _, err := syncGitCommand(f.clone, "merge", "--no-edit", "FETCH_HEAD").CombinedOutput(); err == nil {
			t.Fatal("expected raced merge to fail")
		}

		report := runFFOnlyJSON(t, f.clone)
		if len(report.Repos) != 1 || report.Repos[0].Status != "stale_dirty" || !strings.Contains(report.Repos[0].Reason, "git operation in progress") {
			t.Fatalf("ff-only report = %+v, want stale_dirty (git operation in progress)", report.Repos)
		}
		if _, err := os.Stat(filepath.Join(f.clone, ".git", "MERGE_HEAD")); err != nil {
			t.Fatalf("ff-only must not remove MERGE_HEAD: %v", err)
		}
	})
}
