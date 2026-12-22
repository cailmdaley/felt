package shuttlecli

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/cailmdaley/felt/internal/sysenv/sysenvtest"
)

func TestCheckoutDaemonPIDPatternRecognizesReleaseGenerations(t *testing.T) {
	t.Parallel()
	makefile, err := os.ReadFile("../../Makefile")
	if err != nil {
		t.Fatal(err)
	}
	declaration := regexp.MustCompile(`(?m)^PIDPATTERN := (.+)$`).FindSubmatch(makefile)
	if len(declaration) != 2 {
		t.Fatal("Makefile must declare PIDPATTERN")
	}
	pattern, err := regexp.Compile(string(declaration[1]))
	if err != nil {
		t.Fatal(err)
	}
	for _, release := range []string{"bin/rel", "bin/rel.generation-ABC123"} {
		for _, prefix := range []string{"", "/checkout with spaces/"} {
			command := "beam.smp -boot " + prefix + release + "/releases/0.1.0/start -mode embedded"
			if !pattern.MatchString(command) {
				t.Errorf("PIDPATTERN %q misses booting daemon %q", pattern, command)
			}
		}
	}
	for _, command := range []string{"shuttle daemon start", "pgrep -f " + string(declaration[1]), "beam.smp -boot /other/releases/0.1.0/start"} {
		if pattern.MatchString(command) {
			t.Errorf("PIDPATTERN %q matches non-daemon %q", pattern, command)
		}
	}
}

func TestSelectedCheckoutRootIsRefusedByBothReaders(t *testing.T) {
	env := testEnv(t)
	home, _ := env.UserHomeDir()
	root := t.TempDir()
	writeTestDaemonRelease(t, filepath.Join(root, "bin", "rel"))
	if err := os.MkdirAll(filepath.Join(home, ".shuttle"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".shuttle", "repo"), []byte(root+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := newApp(env).findDaemonReleaseAt("", "/missing/shuttle", home); err == nil {
		t.Error("Go reader accepted a moving checkout pointer")
	}
	source, err := os.ReadFile("../../bin/shuttle-launch")
	if err != nil {
		t.Fatal(err)
	}
	functions := strings.Split(strings.Split(string(source), "release_dir() {")[1], "\nif [ \"${1:-}\" = \"--loop\"")[0]
	command := env.Command("sh", "-c", "release_dir() {"+functions+"\nresolve_repo")
	if out, err := command.CombinedOutput(); err == nil {
		t.Errorf("shell reader accepted a moving checkout pointer: %s", out)
	}
}

func TestPruneCheckoutGenerationsRetainsReferencesAndAssembly(t *testing.T) {
	env := testEnv(t)
	root := t.TempDir()
	for _, name := range []string{"selected", "running", "built", "obsolete", "assembling"} {
		writeTestDaemonRelease(t, filepath.Join(root, "bin", "rel.generation-"+name))
	}
	pending := filepath.Join(root, "bin", "rel.generation-assembling", ".assembling")
	if err := os.WriteFile(pending, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("rel.generation-built", filepath.Join(root, "bin", "rel-built")); err != nil {
		t.Fatal(err)
	}
	a := newApp(env)
	if err := a.selectDaemonRelease(daemonRelease{Dir: filepath.Join(root, "bin", "rel.generation-selected")}); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, `{"release_path":%q}`, filepath.Join(root, "bin", "rel.generation-running"))
	}))
	defer server.Close()
	env.Set("SHUTTLE_LISTEN", "tcp://"+strings.TrimPrefix(server.URL, "http://"))
	deployRoot := t.TempDir()
	sysenvtest.FakeCommand(t, env, "git", "#!/bin/sh\nexit 0\n")
	sysenvtest.FakeCommand(t, env, "pi", "#!/bin/sh\nexit 0\n")
	command := a.daemonPruneReleasesCmd()
	command.SetArgs([]string{root, deployRoot})
	if err := command.Execute(); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"selected", "running", "built", "assembling"} {
		if _, err := os.Stat(filepath.Join(root, "bin", "rel.generation-"+name)); err != nil {
			t.Errorf("lost %s: %v", name, err)
		}
	}
	if _, err := os.Stat(filepath.Join(root, "bin", "rel.generation-obsolete")); !os.IsNotExist(err) {
		t.Errorf("obsolete generation retained: %v", err)
	}
}

func TestDaemonAssemblyOutputsAreIgnored(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	root := t.TempDir()
	ignore, err := os.ReadFile("../../.gitignore")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".gitignore"), ignore, 0600); err != nil {
		t.Fatal(err)
	}
	if out, err := env.Command("git", "init", "--quiet", root).CombinedOutput(); err != nil {
		t.Fatalf("initialize ignore fixture: %v %s", err, out)
	}
	for _, path := range []string{"bin/rel-built", "bin/rel.generation-fixture/bin/shuttled"} {
		if out, err := env.Command("git", "-C", root, "check-ignore", path).CombinedOutput(); err != nil {
			t.Errorf("assembly output %s is not ignored: %v %s", path, err, out)
		}
	}
}

func TestCheckoutBuildsAndLinkedRestartsNeverSelectOrCycleHostDaemon(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	home, _ := env.UserHomeDir()
	base := t.TempDir()
	main, linked := filepath.Join(base, "main checkout"), filepath.Join(base, "linked checkout")
	if err := os.MkdirAll(filepath.Join(main, "scripts"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(main, "daemon"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(main, "daemon", "fixture"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(main, "ui", "dist"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(main, "ui", "dist", "index.html"), []byte("board"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, relative := range []string{"Makefile", "scripts/checkout-daemon.sh", "scripts/build-lock.sh", "scripts/build-daemon-release.sh", "scripts/dir-lock.sh"} {
		data, err := os.ReadFile(filepath.Join("../..", relative))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(main, relative), data, 0755); err != nil {
			t.Fatal(err)
		}
	}
	// The actual daemon assembly recipe runs against a fake Mix. No service
	// command is stubbed out of that recipe, so an accidental selection fails.
	overrides := `
cli:
	@echo local-cli >> "$$EVENTS"
cli-install:
	@echo explicit-cli-install >> "$$EVENTS"
start-selected:
	@echo started-selected >> "$$EVENTS"
`
	makefile, err := os.OpenFile(filepath.Join(main, "Makefile"), os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := makefile.WriteString(overrides); err != nil {
		t.Fatal(err)
	}
	makefile.Close()
	git := func(args ...string) {
		t.Helper()
		command := env.Command("git", append([]string{"-C", main, "-c", "user.name=Test", "-c", "user.email=test@example.invalid"}, args...)...)
		if out, err := command.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	git("init")
	git("add", ".")
	git("commit", "-m", "fixture")
	git("worktree", "add", "-b", "linked", linked)
	events := filepath.Join(base, "events")
	env.Set("EVENTS", events)
	env.Set("SHELL", "/bin/sh")
	env.Set("SKIP_UI", "1")
	fakeMix := sysenvtest.FakeCommand(t, env, "mix", `#!/bin/sh
case "$1" in release)
 [ "${FAIL_RELEASE:-0}" != 1 ] || exit 42
 while [ "$1" != --path ]; do shift; done
 shift; mkdir -p "$1/bin" "$1/lib/shuttle-1.0"
 printf '#!/bin/sh\n# build %s\nexit 0\n' "$BUILD_ID" > "$1/bin/shuttled"
 chmod +x "$1/bin/shuttled"
 ;; esac
exit 0
`)
	// An older installed CLI must never be asked to select or migrate releases.
	sysenvtest.FakeCommand(t, env, "shuttle", "#!/bin/sh\necho BAD-installed-cli >> \"$EVENTS\"\nexit 99\n")
	localCLI := `#!/bin/sh
printf 'checkout-cli:%s\n' "$*" >> "$EVENTS"
case "$1 $2" in
 'daemon activate-release')
  printf '%s\n' "$3" > "$HOME/.shuttle/repo"
  shift 3; [ "$1" = -- ] || exit 8; shift; exec "$@" ;;
 'daemon stop') exit 0 ;;
 'daemon install') [ -x "$SHUTTLE_RELEASE/bin/shuttled" ] ;;
 'daemon select-release') [ -x "$3/bin/shuttled" ] ;;
 *) exit 9 ;;
esac
`
	for _, root := range []string{main, linked} {
		if err := os.WriteFile(filepath.Join(root, "shuttle"), []byte(localCLI), 0755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(filepath.Join(home, ".shuttle"), 0700); err != nil {
		t.Fatal(err)
	}
	pointer := filepath.Join(home, ".shuttle", "repo")
	initial := "/already/selected/release\n"
	if err := os.WriteFile(pointer, []byte(initial), 0600); err != nil {
		t.Fatal(err)
	}
	run := func(root string, args ...string) string {
		t.Helper()
		arguments := append([]string{"-C", root, "INSTALL_DIR=" + filepath.Dir(fakeMix)}, args...)
		command := env.Command("make", arguments...)
		out, err := command.CombinedOutput()
		if err != nil {
			t.Fatalf("make %v: %v\n%s", args, err, out)
		}
		return string(out)
	}
	// A deployed pathname from a directory-based build remains untouched too.
	legacy := writeTestDaemonRelease(t, filepath.Join(main, "bin", "rel"))
	legacyBefore, _ := os.ReadFile(legacy.Launcher)
	for _, root := range []string{main, linked} {
		run(root, "build")
	}
	if page, err := os.ReadFile(filepath.Join(main, "bin", "rel-built", "lib", "shuttle-1.0", "priv", "ui", "dist", "index.html")); err != nil || string(page) != "board" {
		t.Fatalf("release does not hold the board bundle: %q %v", page, err)
	}
	legacyAfter, err := os.ReadFile(legacy.Launcher)
	if err != nil || string(legacyAfter) != string(legacyBefore) {
		t.Fatalf("build replaced an existing directory-based release: %v", err)
	}
	// A selection retains one assembled generation across subsequent builds.
	a := newApp(env)
	release, err := a.validateDaemonRelease(filepath.Join(main, "bin", "rel-built"))
	if err != nil {
		t.Fatal(err)
	}
	if err := a.selectDaemonRelease(release); err != nil {
		t.Fatal(err)
	}
	selected, _ := os.ReadFile(pointer)
	before, _ := os.ReadFile(release.Launcher)
	env.Set("BUILD_ID", "second")
	run(main, "daemon")
	after, err := os.ReadFile(release.Launcher)
	if err != nil || string(after) != string(before) {
		t.Fatalf("ordinary build replaced selected generation %s: %q -> %q (%v)", selected, before, after, err)
	}
	latest, err := a.validateDaemonRelease(filepath.Join(main, "bin", "rel-built"))
	if err != nil || latest.Dir == release.Dir {
		t.Fatalf("build did not publish a distinct generation: %v, %s", err, latest.Dir)
	}
	if err := os.WriteFile(pointer, []byte(initial), 0600); err != nil {
		t.Fatal(err)
	}
	output := run(linked, "restart")
	if !strings.Contains(output, "daemon is selected elsewhere") || !strings.Contains(output, "--hosts local --ref") {
		t.Fatalf("linked restart missing guidance: %s", output)
	}
	data, _ := os.ReadFile(pointer)
	if string(data) != initial {
		t.Fatalf("build or linked restart changed pointer: %q", data)
	}
	calls, _ := os.ReadFile(events)
	if strings.Contains(string(calls), "checkout-cli") || strings.Contains(string(calls), "explicit-cli-install") || strings.Contains(string(calls), "BAD") || strings.Contains(string(calls), "started-selected") {
		t.Fatalf("build or linked restart touched host lifecycle: %s", calls)
	}
	run(linked, "stop")
	calls, _ = os.ReadFile(events)
	canonicalLinked, _ := filepath.EvalSymlinks(linked)
	if !strings.Contains(string(calls), "daemon stop --within "+canonicalLinked) {
		t.Fatalf("linked stop was not scoped: %s", calls)
	}
	// Both installer entry points must consume the generation just assembled,
	// not an old directory-based release left in this checkout.
	if err := os.RemoveAll(legacy.Dir); err != nil {
		t.Fatal(err)
	}
	run(main, "install-agent")
	bootstrap, err := os.ReadFile("../../scripts/bootstrap.sh")
	if err != nil {
		t.Fatal(err)
	}
	function := strings.Split(strings.Split(string(bootstrap), "start_respawn_loop() {")[1], "\n}\n")[0]
	sysenvtest.FakeCommand(t, env, "tmux", "#!/bin/sh\nexit 0\n")
	env.Set("REPO", main)
	env.Set("SHUTTLE_BIN", filepath.Join(main, "shuttle"))
	command := env.Command("bash", "-c", "ok() { :; }; note() { :; }; die() { exit 1; }; "+function)
	if out, err := command.CombinedOutput(); err != nil {
		t.Fatalf("bootstrap release selection: %v\n%s", err, out)
	}
	env.Set("FAIL_RELEASE", "1")
	failed := env.Command("make", "-C", main, "daemon")
	if out, err := failed.CombinedOutput(); err == nil {
		t.Fatalf("failed assembly reported success: %s", out)
	}
	assemblies, _ := filepath.Glob(filepath.Join(main, "bin", "rel.generation-*"))
	for _, assembly := range assemblies {
		if _, err := os.Stat(filepath.Join(assembly, "bin", "shuttled")); err != nil {
			t.Fatalf("failed assembly left %s", assembly)
		}
	}
	env.Set("FAIL_RELEASE", "0")
	run(main, "restart")
	calls, _ = os.ReadFile(events)
	if strings.Contains(string(calls), "BAD") || !strings.Contains(string(calls), "explicit-cli-install") || !strings.Contains(string(calls), "daemon activate-release") || !strings.Contains(string(calls), "started-selected") {
		t.Fatalf("main restart did not use checkout CLI: %s", calls)
	}
	run(main, "clean")
	remaining, _ := filepath.Glob(filepath.Join(main, "bin", "rel*"))
	if len(remaining) != 0 {
		t.Fatalf("clean left assemblies: %v", remaining)
	}
}
