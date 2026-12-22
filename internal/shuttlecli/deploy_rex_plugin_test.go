package shuttlecli

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/cailmdaley/felt/internal/sysenv/sysenvtest"
)

// A deploy brings the plugin `shuttle rex-setup` installed up to the release it
// activates, and touches no plugin that is not a copy from this repository.
func TestDeployRefreshesTheInstalledRexPlugin(t *testing.T) {
	t.Parallel()
	source, err := os.ReadFile("../../bin/shuttle-deploy")
	if err != nil {
		t.Fatal(err)
	}
	snippet := shellFunction(t, string(source), "shell_quote") + "\n" +
		shellFunction(t, string(source), "refresh_rex_plugin_cmd") + `
refresh_rex_plugin_cmd "$CHECKOUT" | /bin/bash
`
	for _, tc := range []struct {
		name      string
		installed string // "" when rex-setup never ran on the host
		linked    bool
		rexFails  bool
		want      string // what the plugin holds afterwards
		reloads   bool
		says      string
	}{
		{name: "never set up"},
		{name: "already current", installed: "-- new\n", want: "-- new\n"},
		{name: "an earlier copy", installed: "-- old\n", want: "-- new\n", reloads: true, says: "Rex has read it"},
		{name: "Rex not running", installed: "-- old\n", rexFails: true, want: "-- new\n", reloads: true, says: "run rex config reload"},
		{name: "edited by hand", installed: "-- mine\n", want: "-- mine\n", says: "left "},
		{name: "a link", installed: "-- old\n", linked: true, want: "-- old\n", says: "left "},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			root := t.TempDir()
			checkout := filepath.Join(root, "check out")
			shipped := filepath.Join(checkout, "daemon/share/rex/shuttle.lua")
			config := filepath.Join(root, "config")
			plugin := filepath.Join(config, "rex/shuttle/init.lua")
			bin := filepath.Join(root, "bin")
			calls := filepath.Join(root, "calls")
			write := func(path, content string) {
				t.Helper()
				if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			env := append(os.Environ(), "PATH="+bin+":"+os.Getenv("PATH"), "XDG_CONFIG_HOME="+config, "SHUTTLE_REX_BIN=",
				"CHECKOUT="+checkout, "CALLS="+calls, "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1",
				"GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@example.com", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@example.com")
			git := func(args ...string) {
				t.Helper()
				cmd := exec.Command("git", append([]string{"-C", checkout}, args...)...)
				cmd.Env = env
				if out, err := cmd.CombinedOutput(); err != nil {
					t.Fatalf("git %v: %v %s", args, err, out)
				}
			}
			write(shipped, "-- old\n")
			git("init", "-q")
			git("add", ".")
			git("commit", "-qm", "old")
			write(shipped, "-- new\n")
			git("commit", "-qam", "new")

			exit := "0"
			if tc.rexFails {
				exit = "1"
			}
			if err := os.MkdirAll(bin, 0o755); err != nil {
				t.Fatal(err)
			}
			sysenvtest.LinkScript(t, filepath.Join(bin, "rex"), "#!/bin/sh\necho \"$*\" >> \"$CALLS\"\nexit "+exit+"\n")
			switch {
			case tc.linked:
				target := filepath.Join(root, "dotfiles.lua")
				write(target, tc.installed)
				if err := os.MkdirAll(filepath.Dir(plugin), 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(target, plugin); err != nil {
					t.Fatal(err)
				}
			case tc.installed != "":
				write(plugin, tc.installed)
			}

			cmd := exec.Command("/bin/bash", "-c", snippet)
			cmd.Env = env
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("%v: %s", err, out)
			}
			if tc.says == "" && len(out) != 0 || !strings.Contains(string(out), tc.says) {
				t.Errorf("said %q, want %q", out, tc.says)
			}
			got, _ := os.ReadFile(plugin)
			if string(got) != tc.want {
				t.Errorf("plugin holds %q, want %q", got, tc.want)
			}
			called, _ := os.ReadFile(calls)
			if want := map[bool]string{true: "config reload\n"}[tc.reloads]; string(called) != want {
				t.Errorf("rex was called with %q, want %q", called, want)
			}
			if left, _ := filepath.Glob(plugin + ".next.*"); len(left) != 0 {
				t.Errorf("left behind %v", left)
			}
		})
	}
}
