package feltcli

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/spf13/cobra"
)

const syncGitTimeout = 2 * time.Minute

type syncFFReport struct {
	Repos []syncFFRepoResult `json:"repos"`
}

type syncFFRepoResult struct {
	Path        string `json:"path"`
	Status      string `json:"status"`
	Upstream    string `json:"upstream,omitempty"`
	Ahead       *int   `json:"ahead,omitempty"`
	Behind      *int   `json:"behind,omitempty"`
	PreviousSHA string `json:"previous_sha,omitempty"`
	SHA         string `json:"sha,omitempty"`
	Commits     int    `json:"commits,omitempty"`
	SyncedAt    string `json:"synced_at,omitempty"`
	Reason      string `json:"reason,omitempty"`
}

func (a *app) syncCmd() *cobra.Command {
	var syncPush bool
	var ffOnly bool
	var syncPeers bool
	var fetchTimeout time.Duration
	command := &cobra.Command{
		Use:   "sync",
		Short: "Merge the store's Git upstream; --push publishes committed work",
		Long: `Fetches the tracking branch of the repository that holds the store and merges
it into the checked-out branch. A project .felt that is a symlink syncs the
repository it points into.

A directory inside the store that is a symlink into another Git repository's
.felt mounts that repository's fibers in the store. After its own repository, sync
runs the same sync in each mounted repository, once per repository and at any
depth, naming each one. A symlink to a directory outside Git mounts nothing.
A mounted repository whose branch tracks no remote branch is skipped with a
note; one that fails is reported by its path after the others have run, and
sync exits non-zero. Sync commits nothing in a mounted repository either: it
says when one holds uncommitted fiber changes, which are committed there.

--peers runs the same sync in the repository of every other named store (felt
stores), after this one's.

sync never stages, stashes, or force-pushes, and commits nothing of yours; a
diverged upstream makes a merge commit. It refuses to start with
staged changes, unresolved conflicts, or a merge, rebase, cherry-pick, revert,
or bisect in progress. Unstaged and untracked files stay put unless the merge
would overwrite them, in which case Git stops it. A merge that conflicts is
left for you to resolve and commit. --push then pushes the branch to its
tracking branch. --fetch-timeout bounds the network fetch only; the local merge
runs to completion without a hard deadline, so a slow filesystem cannot leave a
killed merge holding the Git index lock.

--ff-only runs a strict fast-forward pass: it fetches the tracking branch and
runs git merge --ff-only FETCH_HEAD only when the working tree is completely
clean (no staged, unstaged, untracked, or dirty submodule files), no Git
operation is in progress, and the branch has zero local commits ahead of
upstream. Any other state is left untouched and reported per repository (use
--json for structured output, exiting 0 once the report is emitted; it skips
the unreadable-fiber walk).

In ordinary sync (without --ff-only), sync ends by naming every fiber in the
store whose frontmatter no longer parses, and then exits non-zero although the
merge and push completed: such a fiber is invisible to every listing, board and
daemon until it is fixed.`,
		Example: `  felt sync                   before substantive work
  felt sync --push            after committing
  felt sync --push --peers    every named store too
  felt sync --ff-only --json  fast-forward clean store repos only`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if fetchTimeout <= 0 {
				return fmt.Errorf("--fetch-timeout must be positive")
			}
			if ffOnly && syncPush {
				return fmt.Errorf("--ff-only cannot be combined with --push")
			}
			if ffOnly && syncPeers {
				return fmt.Errorf("--ff-only cannot be combined with --peers")
			}
			storage, _, err := felt.RequireStore(a.env, a.dir)
			if err != nil {
				return err
			}
			storeRoot, err := filepath.EvalSymlinks(storage.Root())
			if err != nil {
				return fmt.Errorf("resolving felt store path %s: %w", storage.Root(), err)
			}
			if ffOnly {
				report := a.syncStoreAndMountsFFOnly(cmd.Context(), storeRoot, fetchTimeout)
				if a.json {
					return a.outputJSON(report)
				}
				for _, r := range report.Repos {
					if r.Reason != "" {
						fmt.Fprintf(a.env.Stdout, "%s: %s (%s)\n", r.Path, r.Status, r.Reason)
					} else {
						fmt.Fprintf(a.env.Stdout, "%s: %s\n", r.Path, r.Status)
					}
				}
				return nil
			}
			var peers []felt.Peer
			if syncPeers {
				peers = storage.Peers()
			}
			failures := []error{a.syncStoreAndMounts(cmd.Context(), storeRoot, peers, syncPush, fetchTimeout, a.env.Stdout)}
			failures = append(failures, reportUnreadable(storage, a.env.Stdout))
			for _, peer := range peers {
				failures = append(failures, reportUnreadable(peer.Storage, a.env.Stdout))
			}
			return errors.Join(failures...)
		},
	}
	command.GroupID = groupStore
	command.Flags().BoolVar(&syncPush, "push", false, "Push the branch to its tracking branch after a successful merge")
	command.Flags().BoolVar(&syncPeers, "peers", false, "Also sync the repository of every other named store")
	command.Flags().BoolVar(&ffOnly, "ff-only", false, "Fast-forward clean store repositories with zero local commits ahead; leave all others untouched")
	command.Flags().DurationVar(&fetchTimeout, "fetch-timeout", syncGitTimeout, "Deadline for the network fetch only; local merge has no hard deadline")
	return command
}

// syncStoreAndMounts syncs the repository holding storeRoot, then each
// repository mounted in the store and each peer's. A store-repository failure is returned as
// is; mounted-repository failures carry the repository's path, and every
// mount is attempted before any failure is returned.
func (a *app) syncStoreAndMounts(parent context.Context, storeRoot string, peers []felt.Peer, push bool, fetchTimeout time.Duration, output io.Writer) error {
	var failures []error
	if err := a.syncStore(parent, storeRoot, push, fetchTimeout, output); err != nil {
		failures = append(failures, err)
	}
	for _, mount := range append(a.mountedRepositories(parent, storeRoot), a.peerRepositories(parent, storeRoot, peers)...) {
		if _, err := fmt.Fprintf(output, "Syncing %s, %s…\n", mount.repo, mount.reached()); err != nil {
			return err
		}
		err := a.syncStore(parent, mount.repo, push, fetchTimeout, output)
		var noUpstream *noUpstreamError
		switch {
		case errors.As(err, &noUpstream):
			if _, err := fmt.Fprintf(output, "Skipped %s: %s\n", mount.repo, noUpstream); err != nil {
				return err
			}
		case err != nil:
			failures = append(failures, fmt.Errorf("syncing %s, %s: %w", mount.repo, mount.reached(), err))
		}
		// The store's own `git add .felt` stops at the link, so work in a
		// mounted repository is committed there or not at all.
		if dirty, _ := a.runSyncGit(parent, mount.repo, syncGitTimeout, "status", "--porcelain", "--", felt.DirName); strings.TrimSpace(dirty) != "" {
			n := len(strings.Split(strings.TrimSpace(dirty), "\n"))
			if _, err := fmt.Fprintf(output, "%s has %d uncommitted change(s) under %s: commit them in that repository, then sync again to publish.\n", mount.repo, n, felt.DirName); err != nil {
				return err
			}
		}
	}
	return errors.Join(failures...)
}

// reportUnreadable ends a sync by naming each fiber in the store that no
// listing can read, whoever broke it and however it arrived. Such a fiber
// vanishes from every view and from dispatch on every host that holds it, so
// this is the sync's last word and its exit status, though the merge and push
// themselves completed.
func reportUnreadable(storage *felt.Storage, output io.Writer) error {
	broken, err := storage.FindUnreadable()
	if err != nil || len(broken) == 0 {
		return nil
	}
	lines := make([]string, 0, len(broken))
	for _, u := range broken {
		lines = append(lines, fmt.Sprintf("  %s\n    %s", u.Path, u.Error))
	}
	if _, err := fmt.Fprintf(output, "\n✗ %d fiber(s) in this store cannot be read by any felt or shuttle command: every listing, board and daemon skips them until their frontmatter parses.\n%s\n", len(broken), strings.Join(lines, "\n")); err != nil {
		return err
	}
	return fmt.Errorf("sync completed, but %d fiber(s) cannot be read; fix the frontmatter above, commit, and sync again", len(broken))
}

// syncMount is a Git repository other than the store's own whose files a
// symlinked directory places inside the store.
type syncMount struct {
	repo string // the repository's top-level directory
	at   string // the symlink's slash-separated path inside the store
	name string // the store's name, for a repository reached by it
}

func (m syncMount) reached() string {
	if m.name != "" {
		return "the store named " + m.name
	}
	return "mounted at " + m.at
}

// peerRepositories lists the repositories holding peers that syncing storeRoot
// and its mounts does not already reach, each once.
func (a *app) peerRepositories(parent context.Context, storeRoot string, peers []felt.Peer) []syncMount {
	if len(peers) == 0 {
		return nil
	}
	seen := map[string]bool{"": true}
	toplevel := func(dir string) string {
		out, err := a.runSyncGit(parent, dir, syncGitTimeout, "rev-parse", "--show-toplevel")
		if err != nil {
			return "" // outside Git there is nothing to sync
		}
		return strings.TrimSpace(out)
	}
	seen[toplevel(storeRoot)] = true
	for _, mount := range a.mountedRepositories(parent, storeRoot) {
		seen[mount.repo] = true
	}
	var repos []syncMount
	for _, peer := range peers {
		root, err := filepath.EvalSymlinks(peer.Storage.Root())
		if err != nil {
			continue
		}
		if repo := toplevel(root); !seen[repo] {
			seen[repo] = true
			repos = append(repos, syncMount{repo: repo, name: peer.Name})
		}
	}
	return repos
}

// mountedRepositories finds the repositories mounted in the store at
// storeRoot: a walk that does not descend through symlinks, so each symlinked
// directory is met as an entry, then walks on into its target to find mounts
// nested inside it. Each repository is listed once, at the first place the
// walk meets it, and the store's own repository not at all. A target outside
// Git or inside the store's own repository is not a mount and is not walked.
func (a *app) mountedRepositories(parent context.Context, storeRoot string) []syncMount {
	mounts, _ := a.discoverMountedRepositories(parent, storeRoot)
	return mounts
}

func (a *app) discoverMountedRepositories(parent context.Context, storeRoot string) ([]syncMount, []syncFFRepoResult) {
	toplevel := func(dir string) (string, error) {
		out, err := a.runSyncGit(parent, dir, syncGitTimeout, "rev-parse", "--show-toplevel")
		if err != nil {
			return "", err
		}
		return strings.TrimSpace(out), nil
	}
	own, _ := toplevel(storeRoot)
	seen := map[string]bool{}
	walked := map[string]bool{}
	var mounts []syncMount
	var errs []syncFFRepoResult
	var walk func(base, prefix string)
	walk = func(base, prefix string) {
		if walked[base] {
			return
		}
		walked[base] = true
		_ = filepath.WalkDir(base, func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				errs = append(errs, syncFFRepoResult{Path: p, Status: "error", Reason: conciseSyncError(err)})
				return nil
			}
			if d.IsDir() && d.Name() == ".git" {
				return filepath.SkipDir
			}
			if d.Type()&fs.ModeSymlink == 0 {
				return nil
			}
			target, err := filepath.EvalSymlinks(p)
			if err != nil {
				if !errors.Is(err, os.ErrNotExist) {
					errs = append(errs, syncFFRepoResult{Path: p, Status: "error", Reason: conciseSyncError(err)})
				}
				return nil
			}
			info, err := os.Stat(target)
			if err != nil {
				if !errors.Is(err, os.ErrNotExist) {
					errs = append(errs, syncFFRepoResult{Path: p, Status: "error", Reason: conciseSyncError(err)})
				}
				return nil
			}
			if !info.IsDir() {
				return nil
			}
			if !slices.Contains(strings.Split(filepath.ToSlash(target), "/"), felt.DirName) {
				return nil
			}
			rel, err := filepath.Rel(base, p)
			if err != nil {
				return nil
			}
			at := path.Join(prefix, filepath.ToSlash(rel))
			repo, err := toplevel(target)
			if err != nil {
				if !strings.Contains(err.Error(), "not a git repository") {
					errs = append(errs, syncFFRepoResult{Path: target, Status: "error", Reason: conciseSyncError(err)})
				}
				return nil
			}
			if repo == "" || repo == own {
				return nil
			}
			if !seen[repo] {
				seen[repo] = true
				mounts = append(mounts, syncMount{repo: repo, at: at})
			}
			walk(target, at)
			return nil
		})
	}
	walk(storeRoot, "")
	return mounts, errs
}

// noUpstreamError is a branch with no remote branch to sync with.
type noUpstreamError struct{ reason string }

func (e *noUpstreamError) Error() string { return e.reason }

func (a *app) syncStore(parent context.Context, storeRoot string, push bool, fetchTimeout time.Duration, output io.Writer) error {
	if parent == nil {
		parent = context.Background()
	}
	git := func(args ...string) (string, error) {
		timeout := syncGitTimeout
		switch args[0] {
		case "fetch":
			timeout = fetchTimeout
		case "merge", "read-tree", "reset", "commit-tree", "update-ref":
			timeout = 0 // Never cancel a local Git mutation while it holds index.lock or refs.
		}
		return a.runSyncGit(parent, storeRoot, timeout, args...)
	}

	toplevel, err := git("rev-parse", "--show-toplevel")
	if err != nil {
		return fmt.Errorf("finding the felt store's Git root: %w", err)
	}
	toplevel = strings.TrimSpace(toplevel)
	commonDir, err := git("rev-parse", "--git-common-dir")
	if err != nil {
		return fmt.Errorf("finding the Git metadata directory: %w", err)
	}
	commonDir = strings.TrimSpace(commonDir)
	if !filepath.IsAbs(commonDir) {
		commonDir = filepath.Join(storeRoot, commonDir)
	}
	gitDir, err := git("rev-parse", "--git-dir")
	if err != nil {
		return fmt.Errorf("finding the Git worktree metadata directory: %w", err)
	}
	gitDir = strings.TrimSpace(gitDir)
	if !filepath.IsAbs(gitDir) {
		gitDir = filepath.Join(storeRoot, gitDir)
	}
	unlock, err := lockSyncRepository(commonDir)
	if err != nil {
		return err
	}
	defer unlock()

	branch, err := git("symbolic-ref", "--quiet", "--short", "HEAD")
	if err != nil {
		return fmt.Errorf("felt sync requires a checked-out branch: %w", err)
	}
	branch = strings.TrimSpace(branch)
	tracking, err := git("for-each-ref", "--format=%(upstream:remotename)\n%(upstream:remoteref)", "refs/heads/"+branch)
	if err != nil {
		return fmt.Errorf("reading branch %q tracking configuration: %w", branch, err)
	}
	trackingParts := strings.Split(strings.TrimSpace(tracking), "\n")
	if len(trackingParts) != 2 {
		return &noUpstreamError{fmt.Sprintf("branch %q has no usable upstream; set one with `git branch --set-upstream-to` and retry", branch)}
	}
	remote := strings.TrimSpace(trackingParts[0])
	mergeRef := strings.TrimSpace(trackingParts[1])
	if remote == "" || !strings.HasPrefix(mergeRef, "refs/heads/") {
		return &noUpstreamError{fmt.Sprintf("branch %q must track a remote branch to sync", branch)}
	}
	if recovered, err := recoverStaleRacedMerge(git, gitDir); err != nil {
		return fmt.Errorf("recovering stale merge state: %w", err)
	} else if recovered {
		if _, err := fmt.Fprintln(output, "Cleared stale conflict-free MERGE_HEAD left by a concurrent commit; continuing sync…"); err != nil {
			return err
		}
	}
	if err := rejectGitOperationInProgress(git, gitDir); err != nil {
		return err
	}
	_, err = git("diff", "--cached", "--quiet", "--")
	if err != nil {
		return fmt.Errorf("felt store has staged changes; commit or unstage them before `felt sync`: %w", err)
	}

	if _, err := fmt.Fprintf(output, "Fetching %s for %s…\n", remote, branch); err != nil {
		return err
	}
	if _, err := git("fetch", "--no-tags", remote, mergeRef); err != nil {
		return fmt.Errorf("fetching felt store upstream failed; sync did not complete: %w", err)
	}
	fetchHeadOut, err := git("rev-parse", "--verify", "FETCH_HEAD")
	if err != nil {
		return fmt.Errorf("resolving FETCH_HEAD after fetch: %w", err)
	}
	fetchHead := strings.TrimSpace(fetchHeadOut)

	var mergeOutput string
	var mergeErr error
	var lastOrigHead string
	const maxHeadRaceRetries = 2
	for attempt := 0; attempt <= maxHeadRaceRetries; attempt++ {
		origHead, headErr := git("rev-parse", "HEAD")
		origHead = strings.TrimSpace(origHead)
		if headErr == nil && origHead != "" {
			lastOrigHead = origHead
		}

		// Clean fast-forward and clean divergent merges run without creating
		// .git/MERGE_HEAD so a concurrent `git add .felt && git commit` on the
		// same checkout can never observe a transient MERGE_HEAD and seal an
		// evil 2-parent merge that reverts upstream changes.
		if headErr == nil && origHead != "" {
			handled, retry, out, err := a.tryMergeWithoutMergeHead(git, toplevel, gitDir, branch, remote, mergeRef, origHead, fetchHead, output)
			if handled {
				mergeOutput, mergeErr = out, err
				if mergeErr == nil {
					break
				}
				if retry && attempt < maxHeadRaceRetries {
					if _, werr := fmt.Fprintln(output, "HEAD moved during merge (concurrent commit); retrying merge…"); werr != nil {
						return werr
					}
					continue
				}
				break
			}
		}

		mergeOutput, mergeErr = git("merge", "--ff", "--no-autostash", "--no-overwrite-ignore", "--no-edit", "FETCH_HEAD")
		if mergeErr != nil && isIndexLockError(mergeOutput, gitDir) {
			if lockPath, removed := removeStaleIndexLock(gitDir, a.hostBootTime); removed {
				if _, err := fmt.Fprintf(output, "Removed stale Git index lock %s (older than last boot); retrying merge…\n", lockPath); err != nil {
					return err
				}
				mergeOutput, mergeErr = git("merge", "--ff", "--no-autostash", "--no-overwrite-ignore", "--no-edit", "FETCH_HEAD")
			}
		}
		if mergeErr == nil {
			break
		}
		if attempt < maxHeadRaceRetries && headErr == nil && origHead != "" && isHeadUpdateRefRace(mergeOutput) && !hasUnmergedIndex(git) {
			if recovered, recErr := recoverHeadRaceMerge(git, gitDir, origHead); recErr == nil && recovered {
				if _, err := fmt.Fprintln(output, "HEAD moved during merge (concurrent commit); retrying merge…"); err != nil {
					return err
				}
				continue
			}
		}
		break
	}
	if mergeErr != nil {
		if isIndexLockError(mergeOutput, gitDir) {
			lockPath := filepath.Join(gitDir, "index.lock")
			return fmt.Errorf("Git index is locked (%s); wait for any running Git process to finish, or remove the lock if none is running, then retry `felt sync`", lockPath)
		}
		if hasUnmergedIndex(git) {
			return fmt.Errorf("upstream merge has conflicts; resolve and commit them, then retry `felt sync`: %s", strings.TrimSpace(mergeOutput))
		}
		// Never leave a stray MERGE_HEAD on disk after a non-conflict merge
		// failure when nothing extra is staged: another worker running
		// `git add .felt && git commit` on the same checkout would silently
		// seal that MERGE_HEAD as an evil merge.
		if _, statErr := os.Stat(filepath.Join(gitDir, "MERGE_HEAD")); statErr == nil {
			cleaned := false
			if lastOrigHead != "" {
				cleaned, _ = recoverHeadRaceMerge(git, gitDir, lastOrigHead)
			}
			if !cleaned {
				if _, cachedErr := git("diff", "--cached", "--quiet", "--"); cachedErr == nil {
					_, _ = git("merge", "--abort")
				}
			}
		}
		return fmt.Errorf("merging felt store upstream failed: %w: %s", mergeErr, strings.TrimSpace(mergeOutput))
	}
	if strings.TrimSpace(mergeOutput) != "" {
		if _, err := fmt.Fprintln(output, strings.TrimSpace(mergeOutput)); err != nil {
			return err
		}
	}
	if push {
		if _, err := fmt.Fprintf(output, "Pushing %s to %s:%s…\n", branch, remote, strings.TrimPrefix(mergeRef, "refs/heads/")); err != nil {
			return err
		}
		if pushOutput, err := git("push", remote, "HEAD:"+mergeRef); err != nil {
			return fmt.Errorf("push failed after local sync; upstream merge remains applied: %w: %s", err, strings.TrimSpace(pushOutput))
		} else if strings.TrimSpace(pushOutput) != "" {
			if _, err := fmt.Fprintln(output, strings.TrimSpace(pushOutput)); err != nil {
				return err
			}
		}
	}
	return nil
}

// tryMergeWithoutMergeHead handles up-to-date, fast-forward, and clean
// divergent merges without writing .git/MERGE_HEAD. Returns handled=false when
// a real conflict or an older Git without `merge-tree --write-tree` requires
// falling back to ordinary `git merge`.
func (a *app) tryMergeWithoutMergeHead(
	git func(...string) (string, error),
	toplevel, gitDir, branch, remote, mergeRef, origHead, fetchHead string,
	output io.Writer,
) (handled bool, retry bool, out string, err error) {
	if _, ancErr := git("merge-base", "--is-ancestor", fetchHead, origHead); ancErr == nil {
		return true, false, "Already up to date.", nil
	}
	if _, ancErr := git("merge-base", "--is-ancestor", origHead, fetchHead); ancErr == nil {
		ffOut, ffErr := git("merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", fetchHead)
		if ffErr != nil && isIndexLockError(ffOut, gitDir) {
			if lockPath, removed := removeStaleIndexLock(gitDir, a.hostBootTime); removed {
				if _, werr := fmt.Fprintf(output, "Removed stale Git index lock %s (older than last boot); retrying merge…\n", lockPath); werr != nil {
					return true, false, ffOut, werr
				}
				ffOut, ffErr = git("merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", fetchHead)
			}
		}
		if ffErr != nil {
			curHead, headErr := git("rev-parse", "HEAD")
			if headErr == nil && strings.TrimSpace(curHead) != origHead {
				return true, true, ffOut, ffErr
			}
		}
		return true, false, ffOut, ffErr
	}

	mtOut, mtErr := git("merge-tree", "--write-tree", "--no-messages", origHead, fetchHead)
	if mtErr != nil {
		return false, false, "", nil
	}
	mergedTree := strings.TrimSpace(strings.SplitN(strings.TrimSpace(mtOut), "\n", 2)[0])
	if mergedTree == "" {
		return false, false, "", nil
	}

	// Preserve --no-overwrite-ignore semantics: refuse before read-tree if the
	// merge adds any file whose path already exists on disk (untracked or
	// gitignored).
	if addedOut, diffErr := git("diff", "--name-only", "-z", "--diff-filter=A", origHead, mergedTree); diffErr == nil && addedOut != "" {
		for _, rel := range strings.Split(addedOut, "\x00") {
			if rel == "" {
				continue
			}
			abs := filepath.Join(toplevel, filepath.FromSlash(rel))
			if _, statErr := os.Lstat(abs); statErr == nil {
				msg := fmt.Sprintf("error: The following untracked or ignored working tree file would be overwritten by merge:\n\t%s\nPlease move or remove it before you merge.", rel)
				return true, false, msg, fmt.Errorf("%s", msg)
			}
		}
	}

	rtOut, rtErr := git("read-tree", "-m", "-u", origHead, mergedTree)
	if rtErr != nil && isIndexLockError(rtOut, gitDir) {
		if lockPath, removed := removeStaleIndexLock(gitDir, a.hostBootTime); removed {
			if _, werr := fmt.Fprintf(output, "Removed stale Git index lock %s (older than last boot); retrying merge…\n", lockPath); werr != nil {
				return true, false, rtOut, werr
			}
			rtOut, rtErr = git("read-tree", "-m", "-u", origHead, mergedTree)
		}
	}
	if rtErr != nil {
		return true, false, rtOut, rtErr
	}

	mergeMsg := fmt.Sprintf("Merge branch '%s' of %s", strings.TrimPrefix(mergeRef, "refs/heads/"), remote)
	commitOut, commitErr := git("commit-tree", mergedTree, "-p", origHead, "-p", fetchHead, "-m", mergeMsg)
	if commitErr != nil {
		rollbackMergeTreeIndex(git, origHead, mergedTree)
		return true, false, commitOut, commitErr
	}
	mergeCommit := strings.TrimSpace(commitOut)

	if a.syncBeforeUpdateRef != nil {
		a.syncBeforeUpdateRef()
	}

	refOut, refErr := git("update-ref", "-m", "felt sync: "+mergeMsg, "refs/heads/"+branch, mergeCommit, origHead)
	if refErr == nil {
		_, _ = git("update-ref", "--no-deref", "ORIG_HEAD", origHead)
		runPostMergeHook(git, output)
		return true, false, "Merge made by the 'ort' strategy.", nil
	}

	// Compare-and-swap failed: HEAD moved concurrently. Roll back the read-tree
	// only when the index still holds mergedTree so concurrently staged files
	// are never touched, then let the caller retry against the new HEAD.
	curHead, headErr := git("rev-parse", "HEAD")
	curHead = strings.TrimSpace(curHead)
	if headErr == nil && curHead != "" && curHead != origHead {
		if rollbackMergeTreeIndex(git, origHead, mergedTree) {
			return true, true, refOut, refErr
		}
		return true, false, refOut, refErr
	}
	rollbackMergeTreeIndex(git, origHead, mergedTree)
	return true, false, refOut, refErr
}

// runPostMergeHook invokes Git's post-merge hook (respecting core.hooksPath)
// after a merge-tree commit, matching `git merge`. Skipped on Git older than
// 2.36 where `git hook run` does not exist.
func runPostMergeHook(git func(...string) (string, error), output io.Writer) {
	verOut, err := git("--version")
	if err != nil || !parseGitVersionAtLeast(verOut, 2, 36) {
		return
	}
	hookOut, _ := git("hook", "run", "--ignore-missing", "post-merge", "--", "0")
	if trimmed := strings.TrimSpace(hookOut); trimmed != "" {
		_, _ = fmt.Fprintln(output, trimmed)
	}
}

// parseGitVersionAtLeast reports whether a `git --version` string (e.g.
// "git version 2.39.5 (Apple Git-154)") is at least wantMajor.wantMinor.
func parseGitVersionAtLeast(versionOut string, wantMajor, wantMinor int) bool {
	for _, field := range strings.Fields(versionOut) {
		parts := strings.Split(field, ".")
		if len(parts) < 2 {
			continue
		}
		major, err1 := strconv.Atoi(parts[0])
		minor, err2 := strconv.Atoi(parts[1])
		if err1 != nil || err2 != nil {
			continue
		}
		return major > wantMajor || (major == wantMajor && minor >= wantMinor)
	}
	return false
}

// rollbackMergeTreeIndex reverses `read-tree -m -u origHead mergedTree` only
// when the index still matches mergedTree (meaning no concurrent process
// staged extra files on top), then resets the index to current HEAD without
// touching working-tree edits.
func rollbackMergeTreeIndex(git func(...string) (string, error), origHead, mergedTree string) bool {
	treeOut, err := git("write-tree")
	if err != nil || strings.TrimSpace(treeOut) != mergedTree {
		return false
	}
	if _, err := git("read-tree", "-m", "-u", mergedTree, origHead); err != nil {
		return false
	}
	if _, err := git("reset", "--mixed", "HEAD"); err != nil {
		return false
	}
	return true
}

func rejectGitOperationInProgress(git func(...string) (string, error), gitDir string) error {
	for _, marker := range []string{"MERGE_HEAD", "REBASE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-apply", "rebase-merge"} {
		if _, err := os.Stat(filepath.Join(gitDir, marker)); err == nil {
			return fmt.Errorf("Git operation %q is in progress; finish or abort it, then retry `felt sync`", marker)
		} else if !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("checking Git operation state %q: %w", marker, err)
		}
	}
	if hasUnmergedIndex(git) {
		return fmt.Errorf("Git index has unresolved conflicts; resolve and commit them, then retry `felt sync`")
	}
	return nil
}

func (a *app) syncStoreAndMountsFFOnly(parent context.Context, storeRoot string, fetchTimeout time.Duration) syncFFReport {
	if parent == nil {
		parent = context.Background()
	}
	seen := map[string]bool{}
	var repos []string
	var discoveryErrors []syncFFRepoResult
	addRepo := func(dir string) {
		reportPath := dir
		if filepath.Base(dir) == felt.DirName {
			reportPath = filepath.Dir(dir)
		}
		out, err := a.runSyncGit(parent, dir, syncGitTimeout, "rev-parse", "--show-toplevel")
		if err != nil {
			discoveryErrors = append(discoveryErrors, syncFFRepoResult{
				Path:   reportPath,
				Status: "error",
				Reason: conciseSyncError(err),
			})
			return
		}
		root := strings.TrimSpace(out)
		if root == "" {
			discoveryErrors = append(discoveryErrors, syncFFRepoResult{
				Path:   reportPath,
				Status: "error",
				Reason: "git rev-parse --show-toplevel returned empty path",
			})
			return
		}
		if resolved, err := filepath.EvalSymlinks(root); err == nil {
			root = resolved
		}
		if !seen[root] {
			seen[root] = true
			repos = append(repos, root)
		}
	}
	addRepo(storeRoot)
	mounts, mountErrs := a.discoverMountedRepositories(parent, storeRoot)
	discoveryErrors = append(discoveryErrors, mountErrs...)
	for _, mount := range mounts {
		addRepo(mount.repo)
	}
	results := make([]syncFFRepoResult, 0, len(repos)+len(discoveryErrors))
	for _, repo := range repos {
		results = append(results, a.syncStoreFFOnly(parent, repo, fetchTimeout))
	}
	results = append(results, discoveryErrors...)
	return syncFFReport{Repos: results}
}

func (a *app) syncStoreFFOnly(parent context.Context, repo string, fetchTimeout time.Duration) syncFFRepoResult {
	if parent == nil {
		parent = context.Background()
	}
	git := func(args ...string) (string, error) {
		timeout := syncGitTimeout
		switch args[0] {
		case "fetch":
			timeout = fetchTimeout
		case "merge":
			timeout = 0 // Never cancel a local Git mutation while it holds index.lock.
		}
		return a.runSyncGit(parent, repo, timeout, args...)
	}

	commonDir, err := git("rev-parse", "--git-common-dir")
	if err != nil {
		return syncFFRepoResult{Path: repo, Status: "error", Reason: conciseSyncError(err)}
	}
	commonDir = strings.TrimSpace(commonDir)
	if !filepath.IsAbs(commonDir) {
		commonDir = filepath.Join(repo, commonDir)
	}
	gitDir, err := git("rev-parse", "--git-dir")
	if err != nil {
		return syncFFRepoResult{Path: repo, Status: "error", Reason: conciseSyncError(err)}
	}
	gitDir = strings.TrimSpace(gitDir)
	if !filepath.IsAbs(gitDir) {
		gitDir = filepath.Join(repo, gitDir)
	}
	unlock, err := lockSyncRepository(commonDir)
	if err != nil {
		return syncFFRepoResult{Path: repo, Status: "error", Reason: conciseSyncError(err)}
	}
	defer unlock()

	branch, err := git("symbolic-ref", "--quiet", "--short", "HEAD")
	if err != nil {
		return syncFFRepoResult{Path: repo, Status: "no_upstream", Reason: "detached HEAD or no upstream configured"}
	}
	branch = strings.TrimSpace(branch)
	tracking, err := git("for-each-ref", "--format=%(upstream:remotename)\n%(upstream:remoteref)\n%(upstream)\n%(upstream:short)", "refs/heads/"+branch)
	if err != nil {
		return syncFFRepoResult{Path: repo, Status: "error", Reason: conciseSyncError(err)}
	}
	parts := strings.Split(strings.TrimRight(tracking, "\n"), "\n")
	if len(parts) < 4 {
		return syncFFRepoResult{Path: repo, Status: "no_upstream", Reason: "detached HEAD or no upstream configured"}
	}
	remote := strings.TrimSpace(parts[0])
	mergeRef := strings.TrimSpace(parts[1])
	upstreamRef := strings.TrimSpace(parts[2])
	upstreamShort := strings.TrimSpace(parts[3])
	if remote == "" || !strings.HasPrefix(mergeRef, "refs/heads/") {
		return syncFFRepoResult{Path: repo, Status: "no_upstream", Reason: "detached HEAD or no upstream configured"}
	}

	refspec := mergeRef
	if upstreamRef != "" {
		refspec = "+" + mergeRef + ":" + upstreamRef
	}
	if _, err := git("fetch", "--quiet", "--no-tags", remote, refspec); err != nil {
		return syncFFRepoResult{Path: repo, Status: "fetch_failed", Upstream: upstreamShort, Reason: conciseSyncError(err)}
	}

	countsOut, err := git("rev-list", "--left-right", "--count", "HEAD...FETCH_HEAD")
	if err != nil {
		return syncFFRepoResult{Path: repo, Status: "error", Upstream: upstreamShort, Reason: conciseSyncError(err)}
	}
	fields := strings.Fields(countsOut)
	if len(fields) != 2 {
		return syncFFRepoResult{Path: repo, Status: "error", Upstream: upstreamShort, Reason: "unexpected rev-list count: " + strings.TrimSpace(countsOut)}
	}
	ahead, err1 := strconv.Atoi(fields[0])
	behind, err2 := strconv.Atoi(fields[1])
	if err1 != nil || err2 != nil {
		return syncFFRepoResult{Path: repo, Status: "error", Upstream: upstreamShort, Reason: "unexpected rev-list count: " + strings.TrimSpace(countsOut)}
	}

	if err := rejectGitOperationInProgress(git, gitDir); err != nil {
		return syncFFRepoResult{Path: repo, Status: "stale_dirty", Upstream: upstreamShort, Ahead: &ahead, Behind: &behind, Reason: "git operation in progress"}
	}
	statusOut, err := git("status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none")
	if err != nil {
		return syncFFRepoResult{Path: repo, Status: "error", Upstream: upstreamShort, Ahead: &ahead, Behind: &behind, Reason: conciseSyncError(err)}
	}
	if statusOut != "" {
		return syncFFRepoResult{Path: repo, Status: "stale_dirty", Upstream: upstreamShort, Ahead: &ahead, Behind: &behind, Reason: "working tree has uncommitted changes"}
	}

	zero := 0
	switch {
	case ahead == 0 && behind == 0:
		return syncFFRepoResult{Path: repo, Status: "up_to_date", Upstream: upstreamShort, Ahead: &zero, Behind: &zero}

	case ahead == 0 && behind > 0:
		prevOut, _ := git("rev-parse", "--short", "HEAD")
		prevSHA := strings.TrimSpace(prevOut)
		mergeOutput, mergeErr := git("merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", "FETCH_HEAD")
		if mergeErr != nil && isIndexLockError(mergeOutput, gitDir) {
			if _, removed := removeStaleIndexLock(gitDir, a.hostBootTime); removed {
				mergeOutput, mergeErr = git("merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", "FETCH_HEAD")
			}
		}
		if mergeErr != nil {
			if isIndexLockError(mergeOutput, gitDir) {
				lockPath := filepath.Join(gitDir, "index.lock")
				return syncFFRepoResult{
					Path:     repo,
					Status:   "error",
					Upstream: upstreamShort,
					Ahead:    &zero,
					Behind:   &behind,
					Reason:   fmt.Sprintf("Git index is locked (%s); remove it if no Git process is running", lockPath),
				}
			}
			return syncFFRepoResult{Path: repo, Status: "stale_dirty", Upstream: upstreamShort, Ahead: &zero, Behind: &behind, Reason: conciseSyncError(mergeErr)}
		}
		newOut, _ := git("rev-parse", "--short", "HEAD")
		newSHA := strings.TrimSpace(newOut)
		return syncFFRepoResult{
			Path:        repo,
			Status:      "fast_forwarded",
			Upstream:    upstreamShort,
			Ahead:       &zero,
			Behind:      &zero,
			PreviousSHA: prevSHA,
			SHA:         newSHA,
			Commits:     behind,
			SyncedAt:    time.Now().UTC().Format(time.RFC3339),
		}

	case ahead > 0 && behind == 0:
		return syncFFRepoResult{
			Path:     repo,
			Status:   "ahead",
			Upstream: upstreamShort,
			Ahead:    &ahead,
			Behind:   &zero,
			Reason:   fmt.Sprintf("%d local commit(s) ahead of %s", ahead, upstreamShort),
		}

	default:
		return syncFFRepoResult{
			Path:     repo,
			Status:   "stale_diverged",
			Upstream: upstreamShort,
			Ahead:    &ahead,
			Behind:   &behind,
			Reason:   fmt.Sprintf("branch has diverged (%d ahead, %d behind %s)", ahead, behind, upstreamShort),
		}
	}
}

func conciseSyncError(err error) string {
	msg := strings.TrimSpace(err.Error())
	if idx := strings.IndexByte(msg, '\n'); idx >= 0 {
		msg = strings.TrimSpace(msg[:idx])
	}
	if len(msg) > 240 {
		return msg[:240]
	}
	return msg
}

func isHeadUpdateRefRace(output string) bool {
	return strings.Contains(output, "update_ref failed for ref 'HEAD'") ||
		strings.Contains(output, "cannot lock ref 'HEAD'")
}

// recoverHeadRaceMerge undoes a conflict-free merge whose update_ref('HEAD')
// lost a race to a concurrent commit that moved HEAD forward from origHead.
// It requires AUTO_MERGE to exist and equal the current index tree (proving
// nothing else was staged after the merge), restores merge-touched paths back
// to origHead without touching files modified on disk, then resets the index
// to the new HEAD (which also clears MERGE_HEAD and companion merge metadata).
func recoverHeadRaceMerge(git func(...string) (string, error), gitDir, origHead string) (bool, error) {
	autoBytes, err := os.ReadFile(filepath.Join(gitDir, "AUTO_MERGE"))
	if err != nil {
		return false, nil
	}
	autoTree := strings.TrimSpace(string(autoBytes))
	if autoTree == "" {
		return false, nil
	}
	headOut, err := git("rev-parse", "--verify", "--quiet", "HEAD")
	if err != nil {
		return false, nil
	}
	head := strings.TrimSpace(headOut)
	if head == "" || head == origHead {
		return false, nil
	}
	if _, err := git("merge-base", "--is-ancestor", origHead, head); err != nil {
		return false, nil
	}
	treeOut, err := git("write-tree")
	if err != nil {
		return false, err
	}
	mergedTree := strings.TrimSpace(treeOut)
	if mergedTree == "" || mergedTree != autoTree {
		return false, nil
	}
	if _, err := git("read-tree", "-m", "-u", autoTree, origHead); err != nil {
		return false, err
	}
	if _, err := git("reset", "--mixed", "HEAD"); err != nil {
		return false, err
	}
	return true, nil
}

// recoverStaleRacedMerge clears a pre-existing conflict-free MERGE_HEAD when
// HEAD has strictly advanced past ORIG_HEAD and AUTO_MERGE exists and matches
// the current index tree, meaning no other staged work or human conflict
// resolution is at risk. It also clears a MERGE_HEAD whose commit is already
// an ancestor of HEAD when nothing is staged.
func recoverStaleRacedMerge(git func(...string) (string, error), gitDir string) (bool, error) {
	if _, err := os.Stat(filepath.Join(gitDir, "MERGE_HEAD")); err != nil {
		return false, nil
	}
	for _, other := range []string{"REBASE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-apply", "rebase-merge"} {
		if _, err := os.Stat(filepath.Join(gitDir, other)); err == nil {
			return false, nil
		}
	}
	if hasUnmergedIndex(git) {
		return false, nil
	}
	if _, err := git("diff", "--cached", "--quiet", "--"); err == nil {
		if _, ancErr := git("merge-base", "--is-ancestor", "MERGE_HEAD", "HEAD"); ancErr == nil {
			if _, resetErr := git("reset", "--mixed", "HEAD"); resetErr != nil {
				return false, resetErr
			}
			return true, nil
		}
	}
	origOut, err := git("rev-parse", "--verify", "--quiet", "ORIG_HEAD")
	if err != nil {
		return false, nil
	}
	origHead := strings.TrimSpace(origOut)
	if origHead == "" {
		return false, nil
	}
	return recoverHeadRaceMerge(git, gitDir, origHead)
}

func isIndexLockError(output, gitDir string) bool {
	if !strings.Contains(output, "index.lock") {
		return false
	}
	if strings.Contains(output, "File exists") {
		return true
	}
	_, err := os.Stat(filepath.Join(gitDir, "index.lock"))
	return err == nil
}

// removeStaleIndexLock removes <gitDir>/index.lock when it is a regular file
// whose modification time predates the host's last boot, so no live process
// can hold it.
func removeStaleIndexLock(gitDir string, bootTimeFn func() (time.Time, bool)) (string, bool) {
	lockPath := filepath.Join(gitDir, "index.lock")
	info, err := os.Lstat(lockPath)
	if err != nil || !info.Mode().IsRegular() {
		return lockPath, false
	}
	boot, ok := bootTimeFn()
	if !ok || !info.ModTime().Before(boot) {
		return lockPath, false
	}
	if err := os.Remove(lockPath); err != nil {
		return lockPath, false
	}
	return lockPath, true
}

func hasUnmergedIndex(git func(...string) (string, error)) bool {
	files, err := git("ls-files", "--unmerged")
	return err == nil && strings.TrimSpace(files) != ""
}

func (a *app) runSyncGit(parent context.Context, dir string, timeout time.Duration, args ...string) (string, error) {
	ctx := context.WithoutCancel(parent)
	if timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(parent, timeout)
		defer cancel()
	}
	// Keep sync's Git operations single-threaded so low-pid cluster login nodes
	// do not fail mid-merge with EAGAIN on pthread_create.
	fullArgs := append([]string{
		"--no-optional-locks",
		"-c", "index.threads=1",
		"-c", "core.preloadindex=false",
		"-c", "checkout.workers=1",
		"-C", dir,
	}, args...)
	cmd := a.env.CommandContext(ctx, "git", fullArgs...)
	var extraEnv []string
	if a.env.Getenv("GIT_TERMINAL_PROMPT") == "" {
		extraEnv = append(extraEnv, "GIT_TERMINAL_PROMPT=0")
	}
	if args[0] == "fetch" || args[0] == "push" {
		if a.env.Getenv("GIT_SSH_COMMAND") == "" {
			extraEnv = append(extraEnv, "GIT_SSH_COMMAND=ssh -o BatchMode=yes -o ConnectTimeout=15")
		}
		cancelSyncNetworkTree(cmd)
		cmd.WaitDelay = time.Second
	}
	if len(extraEnv) > 0 {
		cmd.Env = append(cmd.Environ(), extraEnv...)
	}
	var output bytes.Buffer
	cmd.Stdout = &output
	cmd.Stderr = &output
	err := cmd.Run()
	if ctx.Err() != nil {
		return output.String(), fmt.Errorf("git %s timed out after %s", strings.Join(args, " "), timeout)
	}
	if err != nil {
		return output.String(), fmt.Errorf("git %s: %w: %s", strings.Join(args, " "), err, strings.TrimSpace(output.String()))
	}
	return output.String(), nil
}
