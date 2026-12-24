//go:build !integration

package shuttlecli

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/cailmdaley/felt/internal/felt/felttest"
	"github.com/cailmdaley/felt/internal/feltcli"
	"github.com/cailmdaley/felt/internal/sysenv"
	"github.com/spf13/cobra"
)

const (
	alphaUID = "01KTCA2CG0FB27BDJX3K8G21FA"
	betaUID  = "01KTCA2CG0FB27BDJX3K8G21FB"
)

// visitStore is a store with fibers alpha and work/beta, a project whose .felt
// is a view of work, and an env whose visits go to a fresh file.
func visitStore(t *testing.T) (env *sysenv.Env, store, view, ledger string) {
	t.Helper()
	store, storage := felttest.NewStore(t)
	felttest.Seed(t, storage, "alpha", alphaUID, "", nil, nil)
	felttest.Seed(t, storage, "work", "01KTCA2CG0FB27BDJX3K8G21FC", "", nil, nil)
	felttest.Seed(t, storage, "work/beta", betaUID, "", nil, nil)
	view = t.TempDir()
	if err := os.Symlink(filepath.Join(store, ".felt", "work"), filepath.Join(view, ".felt")); err != nil {
		t.Fatal(err)
	}
	env, _ = envWithHome(t)
	ledger = filepath.Join(t.TempDir(), "visits.jsonl")
	env.Set("SHUTTLE_VISITS_FILE", ledger)
	return env, store, view, ledger
}

// visitsOf runs one PreToolUse payload through `shuttle hook event` and
// returns what it added to the ledger, each visit as "via note-or-ref".
func visitsOf(t *testing.T, env *sysenv.Env, ledger, cwd, tool string, input any) []string {
	t.Helper()
	_ = os.Remove(ledger)
	payload, err := json.Marshal(map[string]any{
		"hook_event_name": "PreToolUse", "session_id": "s1", "agent_id": "sub", "harness": "claude",
		"cwd": cwd, "tool_name": tool, "tool_input": input,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := newApp(env).runEventAndMessageHook(strings.NewReader(string(payload)), &strings.Builder{}); err != nil {
		t.Fatal(err)
	}
	data, _ := os.ReadFile(ledger)
	var got []string
	for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		if line == "" {
			continue
		}
		var v visitLine
		if err := json.Unmarshal([]byte(line), &v); err != nil {
			t.Fatal(err)
		}
		if v.Session != "s1" || v.Agent != "sub" || v.At == 0 {
			t.Fatalf("provenance missing: %s", line)
		}
		got = append(got, v.Via+" "+v.Note+v.Ref)
	}
	return got
}

func TestVisitsFollowWhatACallOpens(t *testing.T) {
	t.Parallel()
	env, store, view, ledger := visitStore(t)
	command := func(text string) map[string]any { return map[string]any{"command": text} }
	many := make([]string, 0, visitSweep+1)
	for i := range visitSweep + 1 {
		many = append(many, fmt.Sprintf("felt show n%d", i))
	}
	cases := []struct {
		name, cwd, tool string
		input           any
		want            []string
	}{
		{"a verb", store, "Bash", command(`felt show alpha -d summary`), []string{"show " + alphaUID}},
		{"flags before the id", "/", "Bash", command(`felt -C ` + store + ` edit -s closed work/beta -o "saw felt show alpha"`), []string{"edit " + betaUID}},
		{"after cd, piped, and again", "/", "Bash", command("cd " + store + " && felt show 'alpha#Status' | head; felt show work/beta\nfelt show work/beta"), []string{"show " + alphaUID, "show " + betaUID}},
		{"quoted for another shell", store, "Bash", command(`ssh host 'felt show alpha' && echo 'done'`), []string{"show " + alphaUID}},
		{"a view, by its own and its store's id", view, "Bash", command(`felt show beta; felt show alpha`), []string{"show " + betaUID, "show " + alphaUID}},
		{"a slug, for the daemon to place", store, "Bash", command(`felt show beta`), []string{"show beta"}},
		{"a shuttle verb", store, "Bash", command(`shuttle message work/beta "look at .felt"`), []string{"message " + betaUID}},
		{"a uid", "/", "Bash", command(`shuttle ask ` + strings.ToLower(betaUID) + ` "which?"`), []string{"ask " + betaUID}},
		{"paths in a command", store, "Bash", command(`sed -n 1,5p .felt/alpha/alpha.md; ls ` + store + `/.felt/work/beta/`), []string{"shell " + alphaUID, "shell " + betaUID}},
		{"a pattern in a fiber's directory", store, "Bash", command(`cat .felt/work/beta/*.md; cat .felt/*/beta/beta.md`), []string{"shell " + betaUID}},
		{"a redirect is no argument", store, "Bash", command(`felt tree 2>/dev/null; felt show alpha 2>&1`), []string{"show " + alphaUID}},
		{"a file tool on a companion", "/", "Read", map[string]any{"file_path": store + "/.felt/work/beta/tapestry.html"}, []string{"read " + betaUID}},
		{"a file tool through a view", "/", "Edit", map[string]any{"file_path": view + "/.felt/beta/beta.md", "new_string": "see .felt/alpha/alpha.md"}, []string{"edit " + betaUID}},
		{"a note about to be written", store, "Write", map[string]any{"file_path": store + "/.felt/work/gamma/gamma.md"}, []string{"write work/gamma"}},
		{"another harness's names", store, "run_command", map[string]any{"CommandLine": "felt show alpha"}, []string{"show " + alphaUID}},
		{"another harness's file tool", store, "read_file", map[string]any{"Path": ".felt/alpha/alpha.md"}, []string{"read_file " + alphaUID}},
		{"a sweep", store, "Bash", command(strings.Join(many, "\n")), nil},
		{"globs, searches and prose", store, "Bash", command(`grep -r x .felt/*/; felt find alpha; felt ls; echo "I felt fine"; cd ~/code/felt && ls`), nil},
	}
	for _, tc := range cases {
		if got := visitsOf(t, env, ledger, tc.cwd, tc.tool, tc.input); !slices.Equal(got, tc.want) {
			t.Errorf("%s: got %q, want %q", tc.name, got, tc.want)
		}
	}
}

// TestEveryVerbOnAFiberIsAVisit runs both CLIs' commands through the hook. Every
// verb whose usage line opens with a fiber must be followed, and a felt verb
// whose first argument is something else is named here, so that a new or
// reworded one is decided on instead of going quiet on the map.
func TestEveryVerbOnAFiberIsAVisit(t *testing.T) {
	t.Parallel()
	env, store, _, ledger := visitStore(t)
	notAFiber := []string{"felt find", "felt ls", "felt questions"}
	followed := map[string]bool{}
	var walk func(cmd *cobra.Command)
	walk = func(cmd *cobra.Command) {
		for _, child := range cmd.Commands() {
			walk(child)
		}
		verb := cmd.CommandPath()
		strict := cmd.Root().Name() == "felt" && placeholder.FindString(cmd.Use) != "" && !slices.Contains(notAFiber, verb)
		if !cmd.Runnable() || !strict && !takesFiber(cmd) {
			return
		}
		got := visitsOf(t, env, ledger, store, "Bash", map[string]any{"command": verb + " alpha two three"})
		if followed[verb] = slices.Equal(got, []string{cmd.Name() + " " + alphaUID}); !followed[verb] {
			t.Errorf("%q (%s): visits %q", verb, cmd.Use, got)
		}
	}
	walk(feltcli.NewRootCmd(env))
	walk(NewRootCmd(env))
	for _, verb := range []string{"felt show", "felt edit", "felt tried", "felt tree", "shuttle show", "shuttle message", "shuttle thread"} {
		if !followed[verb] {
			t.Errorf("%q is not followed: renamed, or its usage no longer opens with a fiber", verb)
		}
	}
}
