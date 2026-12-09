package shuttlecli

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/shuttle"
)

func gitHead(t *testing.T, repo string) string {
	t.Helper()
	out, err := exec.Command("git", "-C", repo, "rev-parse", "HEAD").Output()
	if err != nil {
		t.Fatal(err)
	}
	return strings.TrimSpace(string(out))
}

func TestCloseSaysWhenThisSessionsCommitsLandedOnMain(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name string
		// land puts the session's commit on the repository's remote main.
		land func(t *testing.T, repo, sha string)
		want bool
	}{
		{"pushed as is", func(t *testing.T, repo, sha string) {
			if err := runGit(repo, "update-ref", "refs/remotes/origin/main", sha); err != nil {
				t.Fatal(err)
			}
		}, true},
		{"rebased before the push", func(t *testing.T, repo, sha string) {
			for _, args := range [][]string{
				{"checkout", "-q", "-b", "upstream", sha + "~1"},
				{"commit", "-q", "--allow-empty", "-m", "another lane's work"},
				{"cherry-pick", sha},
				{"update-ref", "refs/remotes/origin/main", "HEAD"},
			} {
				if err := runGit(repo, args...); err != nil {
					t.Fatal(err)
				}
			}
		}, true},
		{"still only on a branch", func(t *testing.T, repo, sha string) {
			if err := runGit(repo, "update-ref", "refs/remotes/origin/main", sha+"~1"); err != nil {
				t.Fatal(err)
			}
		}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			env := testEnv(t)
			ledger := filepath.Join(t.TempDir(), "commits.jsonl")
			env.Set("SHUTTLE_COMMITS_FILE", ledger)
			dir, st := newStore(t)
			seedShuttleRole(t, st, "work", felt.StatusActive, oneshot(), nil)
			f := dispatchWorker(t, st, "work", time.Now().Add(-time.Hour))
			if err := shuttle.SetRuntimeField(f, "session_uuid", "sess-worker"); err != nil {
				t.Fatal(err)
			}
			if err := st.Write(f); err != nil {
				t.Fatal(err)
			}
			writePage(t, f, time.Now())
			env.Set("SHUTTLE_FIBER_PATH", f.Path)
			stubWorkerExitTmux(t, env, shuttleTmuxSessionName(f.ID, f.UID), f.Path)

			repo := gitRepo(t, "base")
			if err := os.WriteFile(filepath.Join(repo, "b.txt"), []byte("change\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := runGit(repo, "add", "b.txt"); err != nil {
				t.Fatal(err)
			}
			if err := runGit(repo, "commit", "-q", "-m", "the lane's change"); err != nil {
				t.Fatal(err)
			}
			sha := gitHead(t, repo)
			session := "sess-worker"
			line, _ := json.Marshal(commitLine{At: time.Now().UnixMilli(), Kind: "commit", SHA: sha, Subject: "the lane's change", Repo: repo, Session: &session})
			other := "sess-other"
			otherLine, _ := json.Marshal(commitLine{At: time.Now().UnixMilli(), Kind: "commit", SHA: sha, Subject: "the lane's change", Repo: repo, Session: &other})
			if err := os.WriteFile(ledger, append(append(otherLine, '\n'), append(line, '\n')...), 0o644); err != nil {
				t.Fatal(err)
			}
			tc.land(t, repo, sha)

			out, err := runIn(t, env, dir, "close")
			if err != nil {
				t.Fatalf("close: %v\n%s", err, out)
			}
			want := "Landed on main from this session: " + filepath.Base(repo) + " (1 commit)"
			if got := strings.Contains(out, want); got != tc.want {
				t.Fatalf("notice present = %v, want %v:\n%s", got, tc.want, out)
			}
			if got := strings.Contains(mustRead(t, st, "work").Outcome, "Landed on main"); got != tc.want {
				t.Fatalf("outcome carries the notice = %v, want %v", got, tc.want)
			}
		})
	}
}
