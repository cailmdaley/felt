package shuttlecli

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/shuttle"
)

// landedNotice says which repositories received, on a remote main or master
// branch, commits the worker's own session made during this run, so a close
// can remind its reader that work landing before anyone else read it was owed
// one fresh-context review. The commit ledger says which session made a
// commit; git says whether it landed, by its sha or, after a rebase, by its
// subject among the branch's commits since dispatch. The fiber's own store is
// not counted: syncing fibers is not landing work. "" when nothing landed.
func (a *app) landedNotice(f *felt.Felt) string {
	if a.env.Getenv("SHUTTLE_DAEMON_CALL") != "" || (!a.isOwnFiber(f) && !a.dispatchedHere(f)) {
		return ""
	}
	// The daemon's record of the worker's session, and the session this
	// process runs in, which differ only before the record lands.
	sessions := map[string]bool{}
	if id := shuttleRuntimeSessionID(f); id != "" {
		sessions[id] = true
	}
	if _, id := a.currentSession(); id != "" {
		sessions[id] = true
	}
	ledger, _ := shuttle.CommitsFile(a.env)
	if len(sessions) == 0 || ledger == "" {
		return ""
	}
	since := shuttle.DispatchedAt(f)
	byRepo := map[string][]commitLine{}
	file, err := os.Open(ledger)
	if err != nil {
		return ""
	}
	defer file.Close()
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 64<<10), 1<<20)
	for scanner.Scan() {
		var line commitLine
		if json.Unmarshal(scanner.Bytes(), &line) != nil || line.SHA == "" || line.Repo == "" {
			continue
		}
		if line.Session == nil || !sessions[*line.Session] || (!since.IsZero() && line.At < since.UnixMilli()) {
			continue
		}
		byRepo[line.Repo] = append(byRepo[line.Repo], line)
	}
	store := ""
	if f.Path != "" {
		store, _ = a.gitOutput(filepath.Dir(f.Path), "rev-parse", "--path-format=absolute", "--git-common-dir")
	}
	// A worktree is often gone by close; its commits live on in the repository
	// it belonged to, which is the project directory's when the worktree's own
	// path no longer answers.
	projectDir := ""
	if block, ok, err := shuttle.BlockOf(f); err == nil && ok && strings.TrimSpace(block.ProjectDir) != "" {
		projectDir, _ = a.resolveProjectDirFlag(block.ProjectDir)
	}
	type repoCommits struct {
		dir     string
		commits []commitLine
	}
	repos := map[string]*repoCommits{}
	for repo, commits := range byRepo {
		dir := repo
		common, ok := a.gitOutput(dir, "rev-parse", "--path-format=absolute", "--git-common-dir")
		if !ok && projectDir != "" {
			dir = projectDir
			common, ok = a.gitOutput(dir, "rev-parse", "--path-format=absolute", "--git-common-dir")
		}
		if !ok || common == store {
			continue
		}
		if repos[common] == nil {
			repos[common] = &repoCommits{dir: dir}
		}
		repos[common].commits = append(repos[common].commits, commits...)
	}

	var parts []string
	for _, common := range slices.Sorted(maps.Keys(repos)) {
		repo := repos[common]
		refs, ok := a.gitOutput(repo.dir, "for-each-ref", "--format=%(refname:short)", "refs/remotes/*/main", "refs/remotes/*/master")
		if !ok || refs == "" {
			continue
		}
		subjects := map[string]bool{}
		for _, ref := range strings.Fields(refs) {
			args := []string{"log", "--format=%s", ref}
			if !since.IsZero() {
				args = append(args, "--since="+since.Format(time.RFC3339))
			}
			if out, ok := a.gitOutput(repo.dir, args...); ok {
				for _, s := range strings.Split(out, "\n") {
					subjects[s] = true
				}
			}
		}
		landed := 0
		for _, c := range repo.commits {
			if (c.Subject != "" && subjects[c.Subject]) || a.reachableFromAny(repo.dir, c.SHA, strings.Fields(refs)) {
				landed++
			}
		}
		if landed > 0 {
			word := "commits"
			if landed == 1 {
				word = "commit"
			}
			name := filepath.Base(strings.TrimSuffix(common, string(filepath.Separator)+".git"))
			parts = append(parts, fmt.Sprintf("%s (%d %s)", name, landed, word))
		}
	}
	if len(parts) == 0 {
		return ""
	}
	return "Landed on main from this session: " + strings.Join(parts, ", ") +
		". Unless someone else read it before it landed, it was owed one fresh-context review."
}

func (a *app) reachableFromAny(repo, sha string, refs []string) bool {
	for _, ref := range refs {
		if err := a.env.Command("git", "-C", repo, "merge-base", "--is-ancestor", sha, ref).Run(); err == nil {
			return true
		}
	}
	return false
}

// printIndented writes each line of a close's notes indented under its receipt.
func printIndented(w io.Writer, text string) {
	for _, line := range strings.Split(text, "\n") {
		fmt.Fprintf(w, "  %s\n", line)
	}
}
