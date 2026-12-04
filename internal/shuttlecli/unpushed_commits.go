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

const unpushedGitTimeout = 5 * time.Second

type unpushedRepo struct {
	Root     string
	Branch   string
	Upstream string
	Ahead    int
}

// requireNoUnpushedCommits refuses a worker's own close or handoff while the
// fiber's store repository or the constitution's project_dir has local commits
// ahead of its configured upstream. Daemon calls, other callers, repositories
// without a configured upstream, and non-git directories are unaffected.
func (a *app) requireNoUnpushedCommits(f *felt.Felt, verb string) error {
	if a.env.Getenv("SHUTTLE_DAEMON_CALL") != "" {
		return nil
	}
	if !a.isOwnFiber(f) && !a.dispatchedHere(f) {
		return nil
	}
	resolved, err := a.workerFiberAtPath(f.Path, f.UID)
	if err == nil {
		f = resolved
	}

	var dirs []string
	if f.Path != "" {
		dirs = append(dirs, filepath.Dir(f.Path))
	}
	if block, ok, err := shuttle.BlockOf(f); err == nil && ok && strings.TrimSpace(block.ProjectDir) != "" {
		if projectDir, err := a.resolveProjectDirFlag(block.ProjectDir); err == nil {
			dirs = append(dirs, projectDir)
		}
	}

	seen := map[string]bool{}
	var unpushed []unpushedRepo
	for _, dir := range dirs {
		repo, ok := a.repoUnpushedCommits(dir)
		if !ok || seen[repo.Root] {
			continue
		}
		seen[repo.Root] = true
		if repo.Ahead > 0 {
			unpushed = append(unpushed, repo)
		}
	}
	if len(unpushed) == 0 {
		return nil
	}

	lines := make([]string, 0, len(unpushed))
	for _, r := range unpushed {
		word := "commits"
		if r.Ahead == 1 {
			word = "commit"
		}
		lines = append(lines, fmt.Sprintf("  %s (%s is %d %s ahead of %s)", r.Root, r.Branch, r.Ahead, word, r.Upstream))
	}
	return fmt.Errorf("cannot %s %s while local commits are unpushed:\n%s\n"+
		"Push your commits (`felt sync --push` or `git push`), or rerun with --allow-unpushed to %s anyway.",
		verb, f.ID, strings.Join(lines, "\n"), verb)
}

func (a *app) repoUnpushedCommits(dir string) (unpushedRepo, bool) {
	if dir == "" {
		return unpushedRepo{}, false
	}
	if resolved, err := filepath.EvalSymlinks(dir); err == nil {
		dir = resolved
	}
	topOut, err := a.runLocalGit(dir, "rev-parse", "--show-toplevel")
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
	upstreamOut, err := a.runLocalGit(root, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}")
	if err != nil {
		// Detached HEAD or branch with no tracking upstream.
		return unpushedRepo{Root: root}, true
	}
	upstream := strings.TrimSpace(upstreamOut)
	countOut, err := a.runLocalGit(root, "rev-list", "--count", "@{u}..HEAD")
	if err != nil {
		return unpushedRepo{Root: root}, true
	}
	ahead, err := strconv.Atoi(strings.TrimSpace(countOut))
	if err != nil || ahead <= 0 {
		return unpushedRepo{Root: root}, true
	}
	branchOut, err := a.runLocalGit(root, "symbolic-ref", "--quiet", "--short", "HEAD")
	branch := strings.TrimSpace(branchOut)
	if err != nil || branch == "" {
		branch = "HEAD"
	}
	return unpushedRepo{
		Root:     root,
		Branch:   branch,
		Upstream: upstream,
		Ahead:    ahead,
	}, true
}

func (a *app) runLocalGit(dir string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), unpushedGitTimeout)
	defer cancel()
	fullArgs := append([]string{"--no-optional-locks", "-C", dir}, args...)
	cmd := a.env.CommandContext(ctx, "git", fullArgs...)
	if a.env.Getenv("GIT_TERMINAL_PROMPT") == "" {
		cmd.Env = append(cmd.Environ(), "GIT_TERMINAL_PROMPT=0")
	}
	out, err := cmd.Output()
	return string(out), err
}
