package feltcli

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
)

type syncFixture struct {
	root   string
	remote string
	clone  string
	// peer is a second clone of remote, configured to commit and push.
	peer string
}

// syncTemplate is one remote, clone and peer built once per package with
// git and copied into each fixture, so a test pays for the git work it is
// about rather than for a dozen setup subprocesses.
var syncTemplate struct {
	once sync.Once
	root string
	err  error
}

// newSyncFixture is a fresh copy of the sync template: a bare remote with one
// commit (base.md), a clone tracking it, and a peer clone, each repository's
// remote URL pointing at the copy's own remote.
func newSyncFixture(t *testing.T) syncFixture {
	t.Helper()
	syncTemplate.once.Do(func() {
		syncTemplate.root, syncTemplate.err = buildSyncTemplate()
	})
	if syncTemplate.err != nil {
		t.Fatal(syncTemplate.err)
	}
	base := t.TempDir()
	if err := copySyncTree(syncTemplate.root, base); err != nil {
		t.Fatal(err)
	}
	f := syncFixture{root: base, remote: filepath.Join(base, "remote.git"), clone: filepath.Join(base, "clone"), peer: filepath.Join(base, "peer")}
	for _, repo := range []string{f.clone, f.peer} {
		config := filepath.Join(repo, ".git", "config")
		data, err := os.ReadFile(config)
		if err != nil {
			t.Fatal(err)
		}
		// Quoted, because a subtest's directory name can hold '#', which
		// starts a comment in an unquoted git config value.
		url := strconv.Quote(f.remote)
		data = bytes.ReplaceAll(data, []byte("url = "+filepath.Join(syncTemplate.root, "remote.git")), []byte("url = "+url))
		if !bytes.Contains(data, []byte(url)) {
			t.Fatalf("template %s names no remote URL to rewrite:\n%s", config, data)
		}
		if err := os.WriteFile(config, data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return f
}

func buildSyncTemplate() (string, error) {
	base, err := os.MkdirTemp(testScratch, "sync-template-")
	if err != nil {
		return "", err
	}
	// Resolve symlinks (macOS /var → /private/var) so the remote URL git
	// records is the spelling the fixture rewrites.
	if base, err = filepath.EvalSymlinks(base); err != nil {
		return "", err
	}
	remote, clone, peer := filepath.Join(base, "remote.git"), filepath.Join(base, "clone"), filepath.Join(base, "peer")
	steps := [][]string{
		{base, "init", "--bare", remote},
		{base, "clone", remote, clone},
		{clone, "config", "user.name", "Sync Test"},
		{clone, "config", "user.email", "sync-test@example.invalid"},
		{clone, "add", "base.md"},
		{clone, "commit", "-m", "base"},
		{clone, "push", "-u", "origin", "HEAD"},
		{base, "clone", remote, peer},
		{peer, "config", "user.name", "Peer"},
		{peer, "config", "user.email", "peer@example.invalid"},
	}
	for i, step := range steps {
		if i == 4 {
			if err := os.WriteFile(filepath.Join(clone, "base.md"), []byte("base\n"), 0o644); err != nil {
				return "", err
			}
		}
		if out, err := syncGitCommand(step[0], step[1:]...).CombinedOutput(); err != nil {
			return "", fmt.Errorf("git %v in %s: %v\n%s", step[1:], step[0], err, out)
		}
	}
	return base, nil
}

// copySyncTree copies the template's directories, regular files and modes
// from src into dst.
func copySyncTree(src, dst string) error {
	return filepath.WalkDir(src, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		target := filepath.Join(dst, rel)
		info, err := d.Info()
		if err != nil {
			return err
		}
		if d.IsDir() {
			return os.MkdirAll(target, info.Mode().Perm())
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		return os.WriteFile(target, data, info.Mode().Perm())
	})
}

func syncGitCommand(dir string, args ...string) *exec.Cmd {
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_TERMINAL_PROMPT=0")
	return cmd
}

func syncTestGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	out, err := syncGitCommand(dir, args...).CombinedOutput()
	if err != nil {
		t.Fatalf("git %v in %s: %v\n%s", args, dir, err, out)
	}
	return strings.TrimSpace(string(out))
}

func writeSyncFile(t *testing.T, dir, name, body string) {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0644); err != nil {
		t.Fatal(err)
	}
}

func runFixtureSync(t *testing.T, f syncFixture, push bool) (string, error) {
	t.Helper()
	env, _ := testEnv(t)
	var out bytes.Buffer
	err := testApp(t, env).syncStore(context.Background(), f.clone, push, syncGitTimeout, &out)
	return out.String(), err
}

func TestSyncNoopFastForwardAndDivergentMerge(t *testing.T) {
	t.Parallel()
	t.Run("no-op", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		_, err := runFixtureSync(t, f, false)
		if err != nil {
			t.Fatal(err)
		}
	})
	t.Run("fast-forward", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		peer := f.peer
		writeSyncFile(t, peer, "upstream.md", "upstream\n")
		syncTestGit(t, peer, "add", "upstream.md")
		syncTestGit(t, peer, "commit", "-m", "upstream")
		syncTestGit(t, peer, "push")
		_, err := runFixtureSync(t, f, false)
		if err != nil {
			t.Fatal(err)
		}
		if got := syncTestGit(t, f.clone, "show", "HEAD:upstream.md"); got != "upstream" {
			t.Fatalf("fast-forward file = %q", got)
		}
	})
	t.Run("divergent clean merge", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		peer := f.peer
		writeSyncFile(t, f.clone, "local.md", "local\n")
		syncTestGit(t, f.clone, "add", "local.md")
		syncTestGit(t, f.clone, "commit", "-m", "local")
		syncTestGit(t, f.clone, "config", "merge.ff", "only")
		writeSyncFile(t, peer, "upstream.md", "upstream\n")
		syncTestGit(t, peer, "add", "upstream.md")
		syncTestGit(t, peer, "commit", "-m", "upstream")
		syncTestGit(t, peer, "push")
		_, err := runFixtureSync(t, f, false)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(syncTestGit(t, f.clone, "log", "--format=%P", "-1"), " ") {
			t.Fatal("sync did not create a two-parent merge commit")
		}
	})
}

func TestSyncConflictRetainsStagesAndRetryAfterResolution(t *testing.T) {
	t.Parallel()
	f := newSyncFixture(t)
	peer := f.peer
	writeSyncFile(t, f.clone, "base.md", "local\n")
	syncTestGit(t, f.clone, "add", "base.md")
	syncTestGit(t, f.clone, "commit", "-m", "local edit")
	writeSyncFile(t, peer, "base.md", "remote\n")
	syncTestGit(t, peer, "add", "base.md")
	syncTestGit(t, peer, "commit", "-m", "remote edit")
	syncTestGit(t, peer, "push")
	_, err := runFixtureSync(t, f, false)
	if err == nil || !strings.Contains(err.Error(), "resolve and commit") {
		t.Fatalf("conflict error = %v", err)
	}
	if got := syncTestGit(t, f.clone, "ls-files", "--unmerged"); got == "" {
		t.Fatal("conflict stages were not retained")
	}
	_, err = runFixtureSync(t, f, false)
	if err == nil || !strings.Contains(err.Error(), "Git operation \"MERGE_HEAD\" is in progress") {
		t.Fatalf("retry during unresolved merge = %v", err)
	}
	writeSyncFile(t, f.clone, "base.md", "resolved\n")
	syncTestGit(t, f.clone, "add", "base.md")
	syncTestGit(t, f.clone, "commit", "-m", "resolve")
	if _, err := runFixtureSync(t, f, false); err != nil {
		t.Fatalf("retry after resolution: %v", err)
	}
}

func TestSyncStagedRefusalAndSafeUnstagedUntrackedState(t *testing.T) {
	t.Parallel()
	t.Run("staged refused", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		writeSyncFile(t, f.clone, "staged.md", "keep\n")
		syncTestGit(t, f.clone, "add", "staged.md")
		_, err := runFixtureSync(t, f, false)
		if err == nil || !strings.Contains(err.Error(), "staged changes") {
			t.Fatalf("staged change error = %v", err)
		}
		if got := syncTestGit(t, f.clone, "rev-parse", "HEAD"); got != syncTestGit(t, f.clone, "rev-parse", "@{upstream}") {
			t.Fatal("staged refusal changed the branch")
		}
	})
	t.Run("non-overlapping unstaged and untracked survive fast-forward", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		peer := f.peer
		writeSyncFile(t, peer, "upstream.md", "upstream\n")
		syncTestGit(t, peer, "add", "upstream.md")
		syncTestGit(t, peer, "commit", "-m", "upstream")
		syncTestGit(t, peer, "push")
		writeSyncFile(t, f.clone, "base.md", "unstaged\n")
		writeSyncFile(t, f.clone, "untracked.md", "untracked\n")
		syncTestGit(t, f.clone, "config", "merge.autoStash", "true")
		if _, err := runFixtureSync(t, f, false); err != nil {
			t.Fatal(err)
		}
		if got := syncTestGit(t, f.clone, "stash", "list"); got != "" {
			t.Fatalf("sync created a stash despite preserving dirty work: %s", got)
		}
		for name, want := range map[string]string{"base.md": "unstaged\n", "untracked.md": "untracked\n", "upstream.md": "upstream\n"} {
			got, err := os.ReadFile(filepath.Join(f.clone, name))
			if err != nil || string(got) != want {
				t.Fatalf("%s = %q, %v; want %q", name, got, err, want)
			}
		}
	})
	t.Run("overlap refused and preserved", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		peer := f.peer
		writeSyncFile(t, peer, "base.md", "remote\n")
		syncTestGit(t, peer, "add", "base.md")
		syncTestGit(t, peer, "commit", "-m", "upstream")
		syncTestGit(t, peer, "push")
		writeSyncFile(t, f.clone, "base.md", "local unstaged\n")
		_, err := runFixtureSync(t, f, false)
		if err == nil {
			t.Fatal("overlapping unstaged change should block Git merge")
		}
		got, readErr := os.ReadFile(filepath.Join(f.clone, "base.md"))
		if readErr != nil || string(got) != "local unstaged\n" {
			t.Fatalf("local edit changed: %q, %v", got, readErr)
		}
	})
	t.Run("untracked collision refused and preserved", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		peer := f.peer
		writeSyncFile(t, peer, "untracked-collision.md", "upstream\n")
		syncTestGit(t, peer, "add", "untracked-collision.md")
		syncTestGit(t, peer, "commit", "-m", "upstream")
		syncTestGit(t, peer, "push")
		writeSyncFile(t, f.clone, "untracked-collision.md", "local untracked\n")
		_, err := runFixtureSync(t, f, false)
		if err == nil {
			t.Fatal("untracked file collision should block Git merge")
		}
		got, readErr := os.ReadFile(filepath.Join(f.clone, "untracked-collision.md"))
		if readErr != nil || string(got) != "local untracked\n" {
			t.Fatalf("untracked file changed: %q, %v", got, readErr)
		}
	})
}

func TestSyncIgnoredCollisionPreservesLocalBytes(t *testing.T) {
	t.Parallel()
	f := newSyncFixture(t)
	peer := f.peer
	name := "ignored-collision.md"
	writeSyncFile(t, filepath.Join(f.clone, ".git", "info"), "exclude", name+"\n")
	writeSyncFile(t, f.clone, name, "local ignored bytes\n")
	writeSyncFile(t, peer, name, "upstream tracked bytes\n")
	syncTestGit(t, peer, "add", name)
	syncTestGit(t, peer, "commit", "-m", "track ignored collision")
	syncTestGit(t, peer, "push")

	_, err := runFixtureSync(t, f, false)
	if err == nil {
		t.Fatal("sync should refuse to overwrite an ignored local file")
	}
	got, readErr := os.ReadFile(filepath.Join(f.clone, name))
	if readErr != nil || string(got) != "local ignored bytes\n" {
		t.Fatalf("ignored local file changed: %q, %v", got, readErr)
	}
}

func TestSyncPushTargetsTrackingBranchAndReportsRejection(t *testing.T) {
	t.Parallel()
	f := newSyncFixture(t)
	wrongRemote := filepath.Join(f.root, "wrong.git")
	syncTestGit(t, f.root, "init", "--bare", wrongRemote)
	syncTestGit(t, f.clone, "remote", "add", "wrong", wrongRemote)
	branch := syncTestGit(t, f.clone, "branch", "--show-current")
	syncTestGit(t, f.clone, "config", "push.default", "matching")
	syncTestGit(t, f.clone, "config", "branch."+branch+".pushRemote", "wrong")
	writeSyncFile(t, f.clone, "local.md", "local\n")
	syncTestGit(t, f.clone, "add", "local.md")
	syncTestGit(t, f.clone, "commit", "-m", "local")
	_, err := runFixtureSync(t, f, true)
	if err != nil {
		t.Fatal(err)
	}
	trackingRef := syncTestGit(t, f.clone, "for-each-ref", "--format=%(upstream:remoteref)", "refs/heads/"+branch)
	if got := syncTestGit(t, f.remote, "rev-parse", trackingRef); got != syncTestGit(t, f.clone, "rev-parse", "HEAD") {
		t.Fatalf("tracking branch was not pushed: %s != %s", got, syncTestGit(t, f.clone, "rev-parse", "HEAD"))
	}
	if got := syncTestGit(t, wrongRemote, "for-each-ref", "--format=%(refname)"); got != "" {
		t.Fatalf("sync pushed to configured pushRemote instead of tracking remote: %s", got)
	}

	// A hook gives deterministic rejection after the local fetch/merge succeeds.
	hook := filepath.Join(f.clone, ".git", "hooks", "pre-push")
	if err := os.WriteFile(hook, []byte("#!/bin/sh\necho rejected >&2\nexit 1\n"), 0755); err != nil {
		t.Fatal(err)
	}
	writeSyncFile(t, f.clone, "another.md", "another\n")
	syncTestGit(t, f.clone, "add", "another.md")
	syncTestGit(t, f.clone, "commit", "-m", "another")
	_, err = runFixtureSync(t, f, true)
	if err == nil || !strings.Contains(err.Error(), "push failed after local sync") {
		t.Fatalf("push rejection = %v", err)
	}
	if got := syncTestGit(t, f.clone, "show", "HEAD:another.md"); got != "another" {
		t.Fatalf("local merge disappeared after push rejection: %q", got)
	}
}

func TestSyncReportsMissingUpstreamAndFetchFailure(t *testing.T) {
	t.Parallel()
	t.Run("missing upstream", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		syncTestGit(t, f.clone, "branch", "--unset-upstream")
		_, err := runFixtureSync(t, f, false)
		if err == nil || !strings.Contains(err.Error(), "has no usable upstream") {
			t.Fatalf("missing upstream error = %v", err)
		}
	})
	t.Run("fetch failure", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		syncTestGit(t, f.clone, "remote", "set-url", "origin", filepath.Join(f.root, "missing.git"))
		_, err := runFixtureSync(t, f, false)
		if err == nil || !strings.Contains(err.Error(), "fetching felt store upstream failed") {
			t.Fatalf("fetch failure = %v", err)
		}
	})
	t.Run("deleted tracking branch", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		peer := f.peer
		writeSyncFile(t, peer, "upstream.md", "upstream\n")
		syncTestGit(t, peer, "add", "upstream.md")
		syncTestGit(t, peer, "commit", "-m", "upstream")
		syncTestGit(t, peer, "push")
		syncTestGit(t, f.clone, "fetch", "origin")
		upstream := syncTestGit(t, f.clone, "rev-parse", "@{upstream}")
		branch := syncTestGit(t, f.clone, "symbolic-ref", "--short", "HEAD")
		headBefore := syncTestGit(t, f.clone, "rev-parse", "HEAD")
		syncTestGit(t, f.remote, "update-ref", "-d", "refs/heads/"+branch)

		_, err := runFixtureSync(t, f, false)
		if err == nil || !strings.Contains(err.Error(), "fetching felt store upstream failed") {
			t.Fatalf("deleted tracking branch error = %v", err)
		}
		if got := syncTestGit(t, f.clone, "rev-parse", "HEAD"); got != headBefore {
			t.Fatalf("failed fetch changed HEAD: %s", got)
		}
		if got := syncTestGit(t, f.clone, "rev-parse", "@{upstream}"); got != upstream {
			t.Fatalf("stale upstream ref changed unexpectedly: %s != %s", got, upstream)
		}
	})
}

func TestSyncResolvesSymlinkedStoreAndSerializesRepository(t *testing.T) {
	t.Parallel()
	f := newSyncFixture(t)
	project := filepath.Join(f.root, "project")
	view := filepath.Join(project, ".felt")
	storeView := filepath.Join(f.clone, ".felt", "nested")
	if err := os.MkdirAll(storeView, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(project, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(storeView, view); err != nil {
		t.Fatal(err)
	}
	if out, err := runCommand(t, project, "sync"); err != nil {
		t.Fatalf("sync: %v\n%s", err, out)
	}
	common := syncTestGit(t, f.clone, "rev-parse", "--git-common-dir")
	if !filepath.IsAbs(common) {
		common = filepath.Join(f.clone, common)
	}
	unlock, err := lockSyncRepository(common)
	if err != nil {
		t.Fatal(err)
	}
	acquired := make(chan error, 1)
	go func() {
		release, err := lockSyncRepository(common)
		if err == nil {
			release()
		}
		acquired <- err
	}()
	select {
	case err := <-acquired:
		t.Fatalf("second lock acquired before release: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	unlock()
	select {
	case err := <-acquired:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("second lock did not proceed after release")
	}
}

// peerCommit commits name in f's peer and pushes it, advancing f's remote.
func peerCommit(t *testing.T, f syncFixture, name string) {
	t.Helper()
	writeSyncFile(t, f.peer, name, name+"\n")
	syncTestGit(t, f.peer, "add", name)
	syncTestGit(t, f.peer, "commit", "-m", name)
	syncTestGit(t, f.peer, "push")
}

// mountRepo makes dir inside store a symlink to repo's .felt directory, a
// substore whose files live in that second repository.
func mountRepo(t *testing.T, store, dir, repo string) {
	t.Helper()
	target := filepath.Join(repo, ".felt")
	if err := os.MkdirAll(target, 0755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(store, ".felt", filepath.FromSlash(dir))
	if err := os.MkdirAll(filepath.Dir(link), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
}

func realPath(t *testing.T, p string) string {
	t.Helper()
	real, err := filepath.EvalSymlinks(p)
	if err != nil {
		t.Fatal(err)
	}
	return real
}

// TestSyncAlsoSyncsMountedRepositories: a store whose `science` subtree is a
// symlink into a second repository syncs both repositories, the second once
// however many links reach it. A mount with no upstream, or outside Git, has
// nothing to sync and is not a failure.
func TestSyncAlsoSyncsMountedRepositories(t *testing.T) {
	t.Parallel()
	t.Run("fast-forward", func(t *testing.T) {
		t.Parallel()
		store, science, local := newSyncFixture(t), newSyncFixture(t), newSyncFixture(t)
		mountRepo(t, store.clone, "science", science.clone)
		mountRepo(t, store.clone, "deep/again", science.clone)
		mountRepo(t, store.clone, "deep/er/local", local.clone)
		syncTestGit(t, local.clone, "branch", "--unset-upstream")
		if err := os.Symlink(t.TempDir(), filepath.Join(store.clone, ".felt", "plain")); err != nil {
			t.Fatal(err)
		}
		peerCommit(t, store, "store-upstream.md")
		peerCommit(t, science, "science-upstream.md")
		writeSyncFile(t, science.clone, ".felt/draft.md", "---\nname: Draft\n---\n")

		out, err := runCommand(t, store.clone, "sync")
		if err != nil {
			t.Fatalf("sync: %v\n%s", err, out)
		}
		if got := syncTestGit(t, store.clone, "show", "HEAD:store-upstream.md"); got != "store-upstream.md" {
			t.Fatalf("store repository not fast-forwarded: %q", got)
		}
		if got := syncTestGit(t, science.clone, "show", "HEAD:science-upstream.md"); got != "science-upstream.md" {
			t.Fatalf("mounted repository not fast-forwarded: %q", got)
		}
		if n := strings.Count(out, "Syncing "+realPath(t, science.clone)+","); n != 1 {
			t.Fatalf("mounted repository synced %d times, want once:\n%s", n, out)
		}
		if !strings.Contains(out, realPath(t, science.clone)+" has 1 uncommitted change(s) under .felt") {
			t.Fatalf("uncommitted fiber changes in a mounted repository should be named:\n%s", out)
		}
		if !strings.Contains(out, "Skipped "+realPath(t, local.clone)+": ") {
			t.Fatalf("a mount with no upstream should be skipped with a note:\n%s", out)
		}
	})
	t.Run("push", func(t *testing.T) {
		t.Parallel()
		store, science := newSyncFixture(t), newSyncFixture(t)
		mountRepo(t, store.clone, "science", science.clone)
		for _, f := range []syncFixture{store, science} {
			writeSyncFile(t, f.clone, "local.md", "local\n")
			syncTestGit(t, f.clone, "add", "local.md")
			syncTestGit(t, f.clone, "commit", "-m", "local")
		}
		if out, err := runCommand(t, store.clone, "sync", "--push"); err != nil {
			t.Fatalf("sync --push: %v\n%s", err, out)
		}
		for _, f := range []syncFixture{store, science} {
			branch := syncTestGit(t, f.clone, "symbolic-ref", "--short", "HEAD")
			if remote, head := syncTestGit(t, f.remote, "rev-parse", branch), syncTestGit(t, f.clone, "rev-parse", "HEAD"); remote != head {
				t.Fatalf("%s not published: remote %s, clone %s", f.clone, remote, head)
			}
		}
	})
	t.Run("failing mount", func(t *testing.T) {
		t.Parallel()
		store, broken, science := newSyncFixture(t), newSyncFixture(t), newSyncFixture(t)
		mountRepo(t, store.clone, "a-broken", broken.clone)
		mountRepo(t, store.clone, "science", science.clone)
		syncTestGit(t, broken.clone, "remote", "set-url", "origin", filepath.Join(broken.root, "missing.git"))
		peerCommit(t, science, "science-upstream.md")

		out, err := runCommand(t, store.clone, "sync")
		if err == nil || !strings.Contains(err.Error(), realPath(t, broken.clone)+", mounted at a-broken") || !strings.Contains(err.Error(), "fetching felt store upstream failed") {
			t.Fatalf("a failing mount should be reported by its path, got %v\n%s", err, out)
		}
		if got := syncTestGit(t, science.clone, "show", "HEAD:science-upstream.md"); got != "science-upstream.md" {
			t.Fatalf("a mount after the failing one was not synced: %q", got)
		}
	})
}

func FuzzSyncStateSequencePreservesLocalFiles(fz *testing.F) {
	fz.Add([]byte{0})
	fz.Add([]byte{1, 2, 0})
	fz.Add([]byte{2, 1, 2, 0})
	fz.Add([]byte{2})
	fz.Add([]byte{3})
	fz.Add([]byte{4})
	fz.Add([]byte{0, 2})
	fz.Add([]byte{2, 3})
	fz.Add([]byte{4, 2})
	fz.Fuzz(func(t *testing.T, operations []byte) {
		// Each input runs on its own fixture copy and env, so the seed
		// corpus runs side by side under go test.
		t.Parallel()
		if len(operations) > 8 {
			operations = operations[:8]
		}
		f := newSyncFixture(t)
		peer := f.peer
		staged := false
		conflict := false
		ignoredCollision := false
		for i, op := range operations {
			name := fmt.Sprintf("local-%d.md", i)
			switch op % 5 {
			case 0:
				writeSyncFile(t, f.clone, name, "unstaged\n")
			case 1:
				writeSyncFile(t, f.clone, name, "staged\n")
				syncTestGit(t, f.clone, "add", name)
				staged = true
			case 2:
				upstreamName := "upstream-" + name
				writeSyncFile(t, peer, upstreamName, "upstream\n")
				syncTestGit(t, peer, "add", upstreamName)
				syncTestGit(t, peer, "commit", "-m", "upstream "+name)
				syncTestGit(t, peer, "push")
			case 3:
				writeSyncFile(t, f.clone, "base.md", fmt.Sprintf("local conflict %d\n", i))
				writeSyncFile(t, peer, "base.md", fmt.Sprintf("upstream conflict %d\n", i))
				syncTestGit(t, peer, "add", "base.md")
				syncTestGit(t, peer, "commit", "-m", "upstream conflict "+name)
				syncTestGit(t, peer, "push")
				conflict = true
			case 4:
				ignoredName := "ignored-" + name
				writeSyncFile(t, filepath.Join(f.clone, ".git", "info"), "exclude", "ignored-local-*.md\n")
				writeSyncFile(t, f.clone, ignoredName, "ignored local\n")
				writeSyncFile(t, peer, ignoredName, "upstream tracked\n")
				syncTestGit(t, peer, "add", ignoredName)
				syncTestGit(t, peer, "commit", "-m", "upstream ignored collision "+name)
				syncTestGit(t, peer, "push")
				ignoredCollision = true
			}
		}
		_, err := runFixtureSync(t, f, false)
		if staged {
			if err == nil || !strings.Contains(err.Error(), "staged changes") {
				t.Fatalf("staged state should refuse sync, err = %v", err)
			}
		} else if conflict || ignoredCollision {
			if err == nil {
				t.Fatalf("conflict or ignored collision should refuse sync")
			}
		} else if err != nil {
			t.Fatalf("non-overlapping state should sync safely: %v", err)
		}
		for i, op := range operations {
			if op%5 == 0 {
				name := fmt.Sprintf("local-%d.md", i)
				got, err := os.ReadFile(filepath.Join(f.clone, name))
				if err != nil || string(got) != "unstaged\n" {
					t.Fatalf("local state %s lost: %q %v", name, got, err)
				}
			}
			if op%5 == 4 {
				name := fmt.Sprintf("ignored-local-%d.md", i)
				got, err := os.ReadFile(filepath.Join(f.clone, name))
				if err != nil || string(got) != "ignored local\n" {
					t.Fatalf("ignored local state %s lost: %q %v", name, got, err)
				}
			}
		}
		if err == nil {
			for i, op := range operations {
				if op%5 == 2 {
					name := fmt.Sprintf("upstream-local-%d.md", i)
					if got := syncTestGit(t, f.clone, "show", "HEAD:"+name); got != "upstream" {
						t.Fatalf("incoming peer file %s = %q", name, got)
					}
				}
			}
		}
	})
}

// brokenFiber is a fiber whose single-quoted outcome holds a bare apostrophe,
// the hand edit that makes YAML stop reading the whole file.
const brokenFiber = "---\nname: Hub\noutcome: 'the chair's notes'\n---\n"

// syncWithReport runs a sync as the command does: the merge and push, then
// the store's unreadable fibers as its last word.
func syncWithReport(t *testing.T, f syncFixture, push bool) (string, error) {
	t.Helper()
	out, err := runFixtureSync(t, f, push)
	var report bytes.Buffer
	err = errors.Join(err, reportUnreadable(felt.NewStorage(f.clone), &report))
	return out + report.String(), err
}

func TestSyncNamesAnUnreadableFiberItPulls(t *testing.T) {
	t.Parallel()
	f := newSyncFixture(t)
	writeSyncFile(t, f.peer, ".felt/hub/hub.md", brokenFiber)
	writeSyncFile(t, f.peer, ".felt/hub/notes.md", "not a fiber: no frontmatter\n")
	syncTestGit(t, f.peer, "add", ".felt")
	syncTestGit(t, f.peer, "commit", "-m", "break the hub")
	syncTestGit(t, f.peer, "push")
	// A fetch before the sync must not hide what the merge brings in.
	syncTestGit(t, f.clone, "fetch")

	out, err := syncWithReport(t, f, false)
	if err == nil || !strings.Contains(err.Error(), "sync completed, but 1 fiber(s)") {
		t.Fatalf("sync error = %v\n%s", err, out)
	}
	lines := strings.Split(strings.TrimSpace(out), "\n")
	tail := strings.Join(lines[len(lines)-3:], "\n")
	if !strings.Contains(tail, filepath.Join(".felt", "hub", "hub.md")) || !strings.Contains(tail, "yaml") || strings.Contains(tail, "notes.md") {
		t.Fatalf("the report is not the sync's last word:\n%s", out)
	}
	if head := syncTestGit(t, f.clone, "rev-parse", "HEAD"); head != syncTestGit(t, f.peer, "rev-parse", "HEAD") {
		t.Fatal("the merge did not complete")
	}
	// The next sync, with nothing left to carry, still names it.
	if _, err := syncWithReport(t, f, true); err == nil {
		t.Fatal("a second sync forgot the unreadable fiber")
	}
}

func TestSyncWithReadableFibersExitsZero(t *testing.T) {
	t.Parallel()
	f := newSyncFixture(t)
	writeSyncFile(t, f.clone, ".felt/hub.md", "---\nname: Hub\noutcome: 'the chair''s notes'\n---\n")
	syncTestGit(t, f.clone, "add", ".felt")
	syncTestGit(t, f.clone, "commit", "-m", "hub")
	if out, err := syncWithReport(t, f, true); err != nil || strings.Contains(out, "✗") {
		t.Fatalf("sync error = %v\n%s", err, out)
	}
}

func TestSyncIndexLockClassificationAndBootStaleRecovery(t *testing.T) {
	t.Parallel()
	boot := time.Date(2026, 11, 30, 11, 57, 47, 0, time.UTC)

	t.Run("lock older than boot is removed and sync completes", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		writeSyncFile(t, f.peer, ".felt/note/note.md", "---\nname: Note\n---\n")
		syncTestGit(t, f.peer, "add", ".felt")
		syncTestGit(t, f.peer, "commit", "-m", "upstream note")
		syncTestGit(t, f.peer, "push")

		if err := os.MkdirAll(filepath.Join(f.clone, felt.DirName), 0o755); err != nil {
			t.Fatal(err)
		}
		lockPath := filepath.Join(f.clone, ".git", "index.lock")
		if err := os.WriteFile(lockPath, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		staleTime := boot.Add(-47 * time.Second)
		if err := os.Chtimes(lockPath, staleTime, staleTime); err != nil {
			t.Fatal(err)
		}

		env, streams := testEnv(t)
		a := testApp(t, env)
		a.dir = f.clone
		a.bootTime = func() (time.Time, bool) { return boot, true }
		cmd := a.syncCmd()
		if err := cmd.Execute(); err != nil {
			t.Fatalf("felt sync failed with pre-boot index.lock: %v\nstdout: %s", err, streams.Stdout.String())
		}
		if !strings.Contains(streams.Stdout.String(), "Removed stale Git index lock") {
			t.Fatalf("stdout did not report removing stale lock:\n%s", streams.Stdout.String())
		}
		if _, err := os.Stat(lockPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("stale index.lock still present: %v", err)
		}
		if got, want := syncTestGit(t, f.clone, "rev-parse", "HEAD"), syncTestGit(t, f.peer, "rev-parse", "HEAD"); got != want {
			t.Fatalf("HEAD = %s, want %s", got, want)
		}
	})

	t.Run("lock newer than boot is kept and reported as a lock, not a merge failure", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		writeSyncFile(t, f.peer, ".felt/note/note.md", "---\nname: Note\n---\n")
		syncTestGit(t, f.peer, "add", ".felt")
		syncTestGit(t, f.peer, "commit", "-m", "upstream note")
		syncTestGit(t, f.peer, "push")

		if err := os.MkdirAll(filepath.Join(f.clone, felt.DirName), 0o755); err != nil {
			t.Fatal(err)
		}
		lockPath := filepath.Join(f.clone, ".git", "index.lock")
		if err := os.WriteFile(lockPath, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		freshTime := boot.Add(5 * time.Minute)
		if err := os.Chtimes(lockPath, freshTime, freshTime); err != nil {
			t.Fatal(err)
		}

		env, _ := testEnv(t)
		a := testApp(t, env)
		a.dir = f.clone
		a.bootTime = func() (time.Time, bool) { return boot, true }
		err := a.syncCmd().Execute()
		if err == nil {
			t.Fatal("felt sync unexpectedly succeeded with fresh index.lock")
		}
		msg := err.Error()
		if !strings.Contains(msg, "Git index is locked") || !strings.Contains(msg, "index.lock") {
			t.Fatalf("error did not classify index.lock: %v", err)
		}
		if strings.Contains(msg, "merging felt store upstream failed") || strings.Contains(msg, "conflict") {
			t.Fatalf("error misclassified index.lock as merge failure: %v", err)
		}
		if _, statErr := os.Stat(lockPath); statErr != nil {
			t.Fatalf("fresh index.lock should not have been removed: %v", statErr)
		}
	})

	t.Run("hostBootTime returns a past instant on supported platforms", func(t *testing.T) {
		t.Parallel()
		bt, ok := hostBootTime()
		if !ok {
			t.Fatal("hostBootTime() returned ok=false")
		}
		if bt.IsZero() || bt.After(time.Now().Add(time.Minute)) {
			t.Fatalf("hostBootTime() = %v, want plausible past instant", bt)
		}
	})
}

func TestSyncRecoversFromConcurrentHeadMoveMergeRace(t *testing.T) {
	t.Parallel()

	installHeadRaceHook := func(t *testing.T, repoDir string) {
		t.Helper()
		flagFile := filepath.Join(repoDir, ".git", "raced-once")
		hookPath := filepath.Join(repoDir, ".git", "hooks", "prepare-commit-msg")
		if err := os.MkdirAll(filepath.Dir(hookPath), 0o755); err != nil {
			t.Fatal(err)
		}
		script := fmt.Sprintf(`#!/bin/sh
if [ "$2" = "merge" ] && [ ! -f %q ]; then
  touch %q
  printf 'concurrent\n' > concurrent.txt
  BLOB=$(git hash-object -w concurrent.txt)
  PARENT=$(git rev-parse HEAD)
  TREE=$( (git ls-tree "$PARENT"; printf "100644 blob %%s\tconcurrent.txt\n" "$BLOB") | git mktree )
  NEW=$(printf 'concurrent commit\n' | git commit-tree "$TREE" -p "$PARENT")
  git update-ref HEAD "$NEW"
fi
`, flagFile, flagFile)
		if err := os.WriteFile(hookPath, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("live race during felt sync retries and preserves all commits and dirty files", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		writeSyncFile(t, f.peer, ".felt/peer/peer.md", "---\nname: Peer\n---\n")
		syncTestGit(t, f.peer, "add", ".felt")
		syncTestGit(t, f.peer, "commit", "-m", "peer commit")
		syncTestGit(t, f.peer, "push")

		writeSyncFile(t, f.clone, ".felt/local/local.md", "---\nname: Local\n---\n")
		syncTestGit(t, f.clone, "add", ".felt")
		syncTestGit(t, f.clone, "commit", "-m", "local commit")

		// Unstaged edit and untracked file must survive recovery untouched.
		writeSyncFile(t, f.clone, "base.md", "local dirty edit\n")
		writeSyncFile(t, f.clone, "untracked.txt", "keep me\n")

		env, streams := testEnv(t)
		a := testApp(t, env)
		a.dir = f.clone
		raced := false
		a.syncBeforeUpdateRef = func() {
			if raced {
				return
			}
			raced = true
			if _, statErr := os.Stat(filepath.Join(f.clone, ".git", "MERGE_HEAD")); !errors.Is(statErr, os.ErrNotExist) {
				t.Errorf("clean merge wrote MERGE_HEAD before update-ref: %v", statErr)
			}
			writeSyncFile(t, f.clone, "concurrent.txt", "concurrent\n")
			blob := syncTestGit(t, f.clone, "hash-object", "-w", "concurrent.txt")
			parent := syncTestGit(t, f.clone, "rev-parse", "HEAD")
			lsTree := syncTestGit(t, f.clone, "ls-tree", parent)
			mktreeCmd := syncGitCommand(f.clone, "mktree")
			mktreeCmd.Stdin = strings.NewReader(lsTree + "\n100644 blob " + blob + "\tconcurrent.txt\n")
			treeOut, err := mktreeCmd.CombinedOutput()
			if err != nil {
				t.Fatalf("mktree: %v: %s", err, treeOut)
			}
			commitCmd := syncGitCommand(f.clone, "commit-tree", strings.TrimSpace(string(treeOut)), "-p", parent)
			commitCmd.Stdin = strings.NewReader("concurrent commit\n")
			newCommit, err := commitCmd.CombinedOutput()
			if err != nil {
				t.Fatalf("commit-tree: %v: %s", err, newCommit)
			}
			syncTestGit(t, f.clone, "update-ref", "HEAD", strings.TrimSpace(string(newCommit)))
		}
		if err := a.syncCmd().Execute(); err != nil {
			t.Fatalf("felt sync failed on HEAD race: %v\nstdout: %s", err, streams.Stdout.String())
		}
		if !strings.Contains(streams.Stdout.String(), "HEAD moved during merge") {
			t.Fatalf("expected retry note in stdout:\n%s", streams.Stdout.String())
		}
		if _, err := os.Stat(filepath.Join(f.clone, ".git", "MERGE_HEAD")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("MERGE_HEAD left behind: %v", err)
		}
		if got := syncTestGit(t, f.clone, "show", "HEAD:concurrent.txt"); got != "concurrent" {
			t.Fatalf("concurrent commit lost: HEAD:concurrent.txt = %q", got)
		}
		if got := syncTestGit(t, f.clone, "show", "HEAD:.felt/peer/peer.md"); !strings.Contains(got, "name: Peer") {
			t.Fatalf("peer commit lost: %q", got)
		}
		if got, err := os.ReadFile(filepath.Join(f.clone, "base.md")); err != nil || string(got) != "local dirty edit\n" {
			t.Fatalf("dirty base.md altered: %q (%v)", got, err)
		}
		if got, err := os.ReadFile(filepath.Join(f.clone, "untracked.txt")); err != nil || string(got) != "keep me\n" {
			t.Fatalf("untracked.txt altered: %q (%v)", got, err)
		}
	})

	t.Run("pre-existing stale raced MERGE_HEAD is cleared on next felt sync", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		writeSyncFile(t, f.peer, ".felt/peer/peer.md", "---\nname: Peer\n---\n")
		syncTestGit(t, f.peer, "add", ".felt")
		syncTestGit(t, f.peer, "commit", "-m", "peer commit")
		syncTestGit(t, f.peer, "push")

		writeSyncFile(t, f.clone, ".felt/local/local.md", "---\nname: Local\n---\n")
		syncTestGit(t, f.clone, "add", ".felt")
		syncTestGit(t, f.clone, "commit", "-m", "local commit")

		branch := syncTestGit(t, f.clone, "symbolic-ref", "--short", "HEAD")
		syncTestGit(t, f.clone, "fetch", "origin", branch)
		installHeadRaceHook(t, f.clone)
		if out, err := syncGitCommand(f.clone, "merge", "--no-edit", "FETCH_HEAD").CombinedOutput(); err == nil {
			t.Fatalf("expected raw git merge to hit race hook, got success:\n%s", out)
		}
		if _, err := os.Stat(filepath.Join(f.clone, ".git", "MERGE_HEAD")); err != nil {
			t.Fatalf("expected MERGE_HEAD after raced raw merge: %v", err)
		}

		env, streams := testEnv(t)
		a := testApp(t, env)
		a.dir = f.clone
		if err := a.syncCmd().Execute(); err != nil {
			t.Fatalf("felt sync should recover stale raced MERGE_HEAD: %v\nstdout: %s", err, streams.Stdout.String())
		}
		if !strings.Contains(streams.Stdout.String(), "Cleared stale conflict-free MERGE_HEAD") {
			t.Fatalf("expected stale MERGE_HEAD note in stdout:\n%s", streams.Stdout.String())
		}
		if got := syncTestGit(t, f.clone, "show", "HEAD:concurrent.txt"); got != "concurrent" {
			t.Fatalf("concurrent commit lost: %q", got)
		}
	})

	t.Run("human-resolved staged merge (ORIG_HEAD == HEAD) is never cleared", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		writeSyncFile(t, f.peer, "base.md", "peer side\n")
		syncTestGit(t, f.peer, "add", "base.md")
		syncTestGit(t, f.peer, "commit", "-m", "peer conflict")
		syncTestGit(t, f.peer, "push")

		writeSyncFile(t, f.clone, ".felt/local/local.md", "---\nname: Local\n---\n")
		writeSyncFile(t, f.clone, "base.md", "local side\n")
		syncTestGit(t, f.clone, "add", ".felt", "base.md")
		syncTestGit(t, f.clone, "commit", "-m", "local conflict")

		branch := syncTestGit(t, f.clone, "symbolic-ref", "--short", "HEAD")
		syncTestGit(t, f.clone, "fetch", "origin", branch)
		if _, err := syncGitCommand(f.clone, "merge", "--no-edit", "FETCH_HEAD").CombinedOutput(); err == nil {
			t.Fatal("expected merge conflict")
		}
		// Human resolves the conflict and stages it, leaving MERGE_HEAD before commit.
		writeSyncFile(t, f.clone, "base.md", "human resolution\n")
		syncTestGit(t, f.clone, "add", "base.md")

		env, _ := testEnv(t)
		a := testApp(t, env)
		a.dir = f.clone
		err := a.syncCmd().Execute()
		if err == nil || !strings.Contains(err.Error(), "MERGE_HEAD") {
			t.Fatalf("expected refusal for human-resolved MERGE_HEAD, got %v", err)
		}
		if got, err := os.ReadFile(filepath.Join(f.clone, "base.md")); err != nil || string(got) != "human resolution\n" {
			t.Fatalf("human resolution altered: %q (%v)", got, err)
		}
	})

	t.Run("concurrent staging during HEAD race is never deleted by recovery", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		writeSyncFile(t, f.peer, ".felt/peer/peer.md", "---\nname: Peer\n---\n")
		syncTestGit(t, f.peer, "add", ".felt")
		syncTestGit(t, f.peer, "commit", "-m", "peer commit")
		syncTestGit(t, f.peer, "push")

		writeSyncFile(t, f.clone, ".felt/local/local.md", "---\nname: Local\n---\n")
		syncTestGit(t, f.clone, "add", ".felt")
		syncTestGit(t, f.clone, "commit", "-m", "local commit")

		env, _ := testEnv(t)
		a := testApp(t, env)
		a.dir = f.clone
		raced := false
		a.syncBeforeUpdateRef = func() {
			if raced {
				return
			}
			raced = true
			writeSyncFile(t, f.clone, "precious.txt", "precious\n")
			syncTestGit(t, f.clone, "add", "precious.txt")
			parent := syncTestGit(t, f.clone, "rev-parse", "HEAD")
			commitCmd := syncGitCommand(f.clone, "commit-tree", parent+"^{tree}", "-p", parent)
			commitCmd.Stdin = strings.NewReader("concurrent commit\n")
			newCommit, err := commitCmd.CombinedOutput()
			if err != nil {
				t.Fatalf("commit-tree: %v: %s", err, newCommit)
			}
			syncTestGit(t, f.clone, "update-ref", "HEAD", strings.TrimSpace(string(newCommit)))
		}
		if err := a.syncCmd().Execute(); err == nil {
			t.Fatal("expected sync to fail rather than revert concurrently staged precious.txt")
		}
		if got, err := os.ReadFile(filepath.Join(f.clone, "precious.txt")); err != nil || string(got) != "precious\n" {
			t.Fatalf("precious.txt was lost or altered: %q (%v)", got, err)
		}
		if staged := syncTestGit(t, f.clone, "diff", "--cached", "--name-only"); !strings.Contains(staged, "precious.txt") {
			t.Fatalf("precious.txt was unstaged: %q", staged)
		}
	})

	t.Run("pre-existing MERGE_HEAD without AUTO_MERGE is never cleared", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		writeSyncFile(t, f.peer, ".felt/peer/peer.md", "---\nname: Peer\n---\n")
		syncTestGit(t, f.peer, "add", ".felt")
		syncTestGit(t, f.peer, "commit", "-m", "peer commit")
		syncTestGit(t, f.peer, "push")

		writeSyncFile(t, f.clone, ".felt/local/local.md", "---\nname: Local\n---\n")
		syncTestGit(t, f.clone, "add", ".felt")
		syncTestGit(t, f.clone, "commit", "-m", "local commit")

		branch := syncTestGit(t, f.clone, "symbolic-ref", "--short", "HEAD")
		syncTestGit(t, f.clone, "fetch", "origin", branch)
		installHeadRaceHook(t, f.clone)
		if out, err := syncGitCommand(f.clone, "merge", "--no-edit", "FETCH_HEAD").CombinedOutput(); err == nil {
			t.Fatalf("expected raced merge to fail:\n%s", out)
		}
		if err := os.Remove(filepath.Join(f.clone, ".git", "AUTO_MERGE")); err != nil {
			t.Fatal(err)
		}

		env, _ := testEnv(t)
		a := testApp(t, env)
		a.dir = f.clone
		err := a.syncCmd().Execute()
		if err == nil || !strings.Contains(err.Error(), "MERGE_HEAD") {
			t.Fatalf("expected refusal when AUTO_MERGE is absent, got %v", err)
		}
		if _, statErr := os.Stat(filepath.Join(f.clone, ".git", "MERGE_HEAD")); statErr != nil {
			t.Fatalf("MERGE_HEAD should have remained untouched: %v", statErr)
		}
	})

	t.Run("exhausted head-race retries leave no MERGE_HEAD behind", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		writeSyncFile(t, f.peer, ".felt/peer/peer.md", "---\nname: Peer\n---\n")
		syncTestGit(t, f.peer, "add", ".felt")
		syncTestGit(t, f.peer, "commit", "-m", "peer commit")
		syncTestGit(t, f.peer, "push")

		writeSyncFile(t, f.clone, ".felt/local/local.md", "---\nname: Local\n---\n")
		syncTestGit(t, f.clone, "add", ".felt")
		syncTestGit(t, f.clone, "commit", "-m", "local commit")

		env, _ := testEnv(t)
		a := testApp(t, env)
		a.dir = f.clone
		a.syncBeforeUpdateRef = func() {
			parent := syncTestGit(t, f.clone, "rev-parse", "HEAD")
			commitCmd := syncGitCommand(f.clone, "commit-tree", parent+"^{tree}", "-p", parent)
			commitCmd.Stdin = strings.NewReader("concurrent commit\n")
			newCommit, err := commitCmd.CombinedOutput()
			if err != nil {
				t.Fatalf("commit-tree: %v: %s", err, newCommit)
			}
			syncTestGit(t, f.clone, "update-ref", "HEAD", strings.TrimSpace(string(newCommit)))
		}
		if err := a.syncCmd().Execute(); err == nil {
			t.Fatal("expected sync to fail once head-race retries are exhausted")
		}
		if _, statErr := os.Stat(filepath.Join(f.clone, ".git", "MERGE_HEAD")); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("stray MERGE_HEAD left behind after non-conflict merge failure: %v", statErr)
		}
	})

	t.Run("concurrent git add and commit mid-sync cannot seal an evil merge", func(t *testing.T) {
		t.Parallel()
		f := newSyncFixture(t)
		writeSyncFile(t, f.peer, ".felt/peer/peer.md", "---\nname: Peer\n---\nremote content\n")
		syncTestGit(t, f.peer, "add", ".felt")
		syncTestGit(t, f.peer, "commit", "-m", "peer commit")
		syncTestGit(t, f.peer, "push")

		writeSyncFile(t, f.clone, ".felt/local/local.md", "---\nname: Local\n---\n")
		syncTestGit(t, f.clone, "add", ".felt")
		syncTestGit(t, f.clone, "commit", "-m", "local commit")

		env, _ := testEnv(t)
		a := testApp(t, env)
		a.dir = f.clone
		var concurrentSHA string
		a.syncBeforeUpdateRef = func() {
			if concurrentSHA != "" {
				return
			}
			writeSyncFile(t, f.clone, ".felt/worker-b/worker-b.md", "---\nname: Worker B\n---\n")
			syncTestGit(t, f.clone, "add", ".felt")
			syncTestGit(t, f.clone, "commit", "-m", "worker b commit")
			concurrentSHA = syncTestGit(t, f.clone, "rev-parse", "HEAD")
		}
		// Sync may fail on the first attempt (because worker B mutated the index)
		// or retry cleanly; either way worker B's commit must be a 1-parent
		// commit (never an evil 2-parent merge), and a subsequent sync must keep
		// both peer and worker B intact.
		if err := a.syncCmd().Execute(); err != nil {
			a.syncBeforeUpdateRef = nil
			if err2 := a.syncCmd().Execute(); err2 != nil {
				t.Fatalf("follow-up sync failed: %v (after %v)", err2, err)
			}
		}
		parents := strings.Fields(syncTestGit(t, f.clone, "show", "-s", "--format=%P", concurrentSHA))
		if len(parents) != 1 {
			t.Fatalf("worker B commit %s has %d parents (%v), want 1 (never an evil merge)", concurrentSHA, len(parents), parents)
		}
		if got := syncTestGit(t, f.clone, "show", "HEAD:.felt/peer/peer.md"); !strings.Contains(got, "remote content") {
			t.Fatalf("peer content lost: %q", got)
		}
		if got := syncTestGit(t, f.clone, "show", "HEAD:.felt/worker-b/worker-b.md"); !strings.Contains(got, "Worker B") {
			t.Fatalf("worker B content lost: %q", got)
		}
	})
}

func TestSyncMergeTreeRunsPostMergeHookWithOrigHead(t *testing.T) {
	f := newSyncFixture(t)
	if !parseGitVersionAtLeast(syncTestGit(t, f.clone, "--version"), 2, 38) {
		t.Skip("git lacks merge-tree --write-tree")
	}
	// Diverge clone and peer so felt sync takes the merge-tree path.
	writeSyncFile(t, f.clone, ".felt/local/local.md", "---\nname: Local\n---\n")
	syncTestGit(t, f.clone, "add", ".felt")
	syncTestGit(t, f.clone, "commit", "-m", "local commit")
	preMergeHead := syncTestGit(t, f.clone, "rev-parse", "HEAD")

	writeSyncFile(t, f.peer, ".felt/remote/remote.md", "---\nname: Remote\n---\n")
	syncTestGit(t, f.peer, "add", ".felt")
	syncTestGit(t, f.peer, "commit", "-m", "remote commit")
	syncTestGit(t, f.peer, "push")

	hooksDir := filepath.Join(f.clone, ".githooks")
	if err := os.MkdirAll(hooksDir, 0o755); err != nil {
		t.Fatal(err)
	}
	logFile := filepath.Join(t.TempDir(), "post-merge.log")
	hookScript := fmt.Sprintf("#!/bin/sh\nprintf '%%s|%%s|%%s\\n' \"$1\" \"$(git rev-parse ORIG_HEAD)\" \"$(git rev-parse HEAD)\" > %q\n", logFile)
	hookPath := filepath.Join(hooksDir, "post-merge")
	if err := os.WriteFile(hookPath, []byte(hookScript), 0o755); err != nil {
		t.Fatal(err)
	}
	syncTestGit(t, f.clone, "config", "core.hooksPath", hooksDir)

	env, _ := testEnv(t)
	var out bytes.Buffer
	if err := testApp(t, env).syncStore(context.Background(), f.clone, false, syncGitTimeout, &out); err != nil {
		t.Fatalf("sync failed: %v\noutput: %s", err, out.String())
	}
	if !strings.Contains(out.String(), "Merge made by the 'ort' strategy.") {
		t.Fatalf("expected merge-tree merge output, got: %s", out.String())
	}

	postMergeHead := syncTestGit(t, f.clone, "rev-parse", "HEAD")
	origHead := syncTestGit(t, f.clone, "rev-parse", "ORIG_HEAD")
	if origHead != preMergeHead {
		t.Fatalf("ORIG_HEAD = %s, want %s", origHead, preMergeHead)
	}
	got, err := os.ReadFile(logFile)
	if err != nil {
		t.Fatalf("post-merge hook did not run: %v", err)
	}
	want := fmt.Sprintf("0|%s|%s", preMergeHead, postMergeHead)
	if strings.TrimSpace(string(got)) != want {
		t.Fatalf("post-merge hook logged %q, want %q", strings.TrimSpace(string(got)), want)
	}
}

func TestParseGitVersionAtLeast(t *testing.T) {
	cases := []struct {
		in   string
		want bool
	}{
		{"git version 2.35.9", false},
		{"git version 2.36.0", true},
		{"git version 2.39.5 (Apple Git-154)", true},
		{"git version 2.53.0", true},
		{"git version 3.0.0", true},
		{"git version 1.9.5", false},
		{"garbage", false},
	}
	for _, tc := range cases {
		if got := parseGitVersionAtLeast(tc.in, 2, 36); got != tc.want {
			t.Errorf("parseGitVersionAtLeast(%q, 2, 36) = %v, want %v", tc.in, got, tc.want)
		}
	}
}
