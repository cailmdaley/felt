package shuttlecli

import (
	"context"
	"fmt"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/shuttle"
)

const (
	unpushedGitTimeout  = 5 * time.Second
	unpushedPushTimeout = 15 * time.Second
)

type unpushedRepo struct {
	Root     string
	Branch   string
	Upstream string
	Ahead    int
	Behind   int
}

// settleUnpushedCommits checks the fiber's store repository and the
// constitution's project_dir when a worker exits its own fiber (close or
// handoff). It never refuses the exit:
//  1. If the store repo is strictly ahead of its tracked branch (plain
//     fast-forward: ahead > 0, behind == 0, on a checked-out branch), it tries
//     `git push` once. It never pushes project_dir.
//  2. For every repo that remains ahead of its upstream, it prints a loud
//     warning to stderr naming the repo and its ahead count, and returns that
//     same sentence so callers can attach it to the close/handoff receipt and
//     (for close) the fiber outcome.
func (a *app) settleUnpushedCommits(f *felt.Felt) string {
	if a.env.Getenv("SHUTTLE_DAEMON_CALL") != "" {
		return ""
	}
	if !a.isOwnFiber(f) && !a.dispatchedHere(f) {
		return ""
	}
	if resolved, err := a.workerFiberAtPath(f.Path, f.UID); err == nil {
		f = resolved
	}

	seen := map[string]bool{}
	var unpushed []unpushedRepo

	if f.Path != "" {
		if repo, ok := a.repoUnpushedCommits(filepath.Dir(f.Path)); ok {
			seen[repo.Root] = true
			if repo.Ahead > 0 && repo.Behind == 0 && repo.Branch != "" && repo.Upstream != "" {
				if err := a.tryFastForwardPush(repo.Root); err == nil {
					if after, ok := a.repoUnpushedCommits(repo.Root); ok {
						repo = after
					}
				}
			}
			if repo.Ahead > 0 {
				unpushed = append(unpushed, repo)
			}
		}
	}

	if block, ok, err := shuttle.BlockOf(f); err == nil && ok && strings.TrimSpace(block.ProjectDir) != "" {
		if projectDir, err := a.resolveProjectDirFlag(block.ProjectDir); err == nil {
			if repo, ok := a.repoUnpushedCommits(projectDir); ok && !seen[repo.Root] {
				seen[repo.Root] = true
				if repo.Ahead > 0 {
					unpushed = append(unpushed, repo)
				}
			}
		}
	}

	if len(unpushed) == 0 {
		return ""
	}

	parts := make([]string, 0, len(unpushed))
	for _, r := range unpushed {
		word := "commits"
		if r.Ahead == 1 {
			word = "commit"
		}
		branch := r.Branch
		if branch == "" {
			branch = "HEAD"
		}
		parts = append(parts, fmt.Sprintf("%s (%s is %d %s ahead of %s)", r.Root, branch, r.Ahead, word, r.Upstream))
	}
	notice := "Unpushed commits remain: " + strings.Join(parts, "; ") + "."
	fmt.Fprintf(a.env.Stderr, "⚠ %s\n", notice)
	return notice
}

func appendOutcomeNote(existing, note string) string {
	existing = strings.TrimSpace(existing)
	note = strings.TrimSpace(note)
	if existing == "" {
		return note
	}
	if note == "" || strings.Contains(existing, note) {
		return existing
	}
	return existing + "\n" + note
}

func (a *app) repoUnpushedCommits(dir string) (unpushedRepo, bool) {
	if dir == "" {
		return unpushedRepo{}, false
	}
	if resolved, err := filepath.EvalSymlinks(dir); err == nil {
		dir = resolved
	}
	topOut, err := a.runLocalGit(dir, unpushedGitTimeout, "rev-parse", "--show-toplevel")
	if err != nil {
		return unpushedRepo{}, false
	}
	root := strings.TrimSpace(topOut)
	if root == "" {
		return unpushedRepo{}, false
	}
	if resolved, err := filepath.EvalSymlinks(root); err == nil {
		root = resolved
	}
	upstreamOut, err := a.runLocalGit(root, unpushedGitTimeout, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}")
	if err != nil {
		// Detached HEAD or branch with no tracking upstream.
		return unpushedRepo{Root: root}, true
	}
	upstream := strings.TrimSpace(upstreamOut)
	countsOut, err := a.runLocalGit(root, unpushedGitTimeout, "rev-list", "--left-right", "--count", "HEAD...@{u}")
	if err != nil {
		return unpushedRepo{Root: root}, true
	}
	fields := strings.Fields(countsOut)
	if len(fields) != 2 {
		return unpushedRepo{Root: root}, true
	}
	ahead, err1 := strconv.Atoi(fields[0])
	behind, err2 := strconv.Atoi(fields[1])
	if err1 != nil || err2 != nil || ahead <= 0 {
		return unpushedRepo{Root: root, Upstream: upstream}, true
	}
	branchOut, err := a.runLocalGit(root, unpushedGitTimeout, "symbolic-ref", "--quiet", "--short", "HEAD")
	branch := ""
	if err == nil {
		branch = strings.TrimSpace(branchOut)
	}
	return unpushedRepo{
		Root:     root,
		Branch:   branch,
		Upstream: upstream,
		Ahead:    ahead,
		Behind:   behind,
	}, true
}

func (a *app) tryFastForwardPush(root string) error {
	_, err := a.runLocalGit(root, unpushedPushTimeout, "push")
	return err
}

func (a *app) runLocalGit(dir string, timeout time.Duration, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	fullArgs := append([]string{"--no-optional-locks", "-C", dir}, args...)
	cmd := a.env.CommandContext(ctx, "git", fullArgs...)
	var extraEnv []string
	if a.env.Getenv("GIT_TERMINAL_PROMPT") == "" {
		extraEnv = append(extraEnv, "GIT_TERMINAL_PROMPT=0")
	}
	if len(args) > 0 && args[0] == "push" && a.env.Getenv("GIT_SSH_COMMAND") == "" {
		extraEnv = append(extraEnv, "GIT_SSH_COMMAND=ssh -o BatchMode=yes -o ConnectTimeout=15")
	}
	if len(extraEnv) > 0 {
		cmd.Env = append(cmd.Environ(), extraEnv...)
	}
	out, err := cmd.Output()
	return string(out), err
}
