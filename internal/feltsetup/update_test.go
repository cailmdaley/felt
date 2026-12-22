package feltsetup

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestExtractBinariesRequiresBothCLIExecutables(t *testing.T) {
	t.Parallel()
	archive := updateArchive(t, map[string][]byte{
		"felt":    []byte("new felt"),
		"shuttle": []byte("new shuttle"),
	})
	got, err := extractBinaries(bytes.NewReader(archive))
	if err != nil {
		t.Fatal(err)
	}
	if string(got["felt"]) != "new felt" || string(got["shuttle"]) != "new shuttle" {
		t.Fatalf("extracted binaries = %q / %q", got["felt"], got["shuttle"])
	}

	missing := updateArchive(t, map[string][]byte{"felt": []byte("new felt")})
	if _, err := extractBinaries(bytes.NewReader(missing)); err == nil {
		t.Fatal("archive without shuttle was accepted")
	}
	empty := updateArchive(t, map[string][]byte{"felt": nil, "shuttle": []byte("new shuttle")})
	if _, err := extractBinaries(bytes.NewReader(empty)); err == nil {
		t.Fatal("archive with an empty Felt executable was accepted")
	}
}

func TestUpdatePairIsCurrentRequiresMatchingSiblingShuttle(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	feltPath := filepath.Join(dir, "felt")
	if err := os.WriteFile(feltPath, []byte("felt"), 0o755); err != nil {
		t.Fatal(err)
	}
	a := probingApp(t)
	if a.updatePairIsCurrent(feltPath, "1.2.3", "v1.2.3", "build-a") {
		t.Fatal("felt without a sibling shuttle was considered up to date")
	}
	shuttlePath := filepath.Join(dir, "shuttle")
	shuttle := `#!/bin/sh
[ "$1" = "--version" ] || exit 2
printf 'shuttle version build-b\n'
`
	linkScript(t, shuttlePath, shuttle)
	if a.updatePairIsCurrent(feltPath, "1.2.3", "v1.2.3", "build-a") {
		t.Fatal("felt with a mismatched shuttle build was considered up to date")
	}
	linkScript(t, shuttlePath, strings.ReplaceAll(shuttle, "build-b", "build-a"))
	if !a.updatePairIsCurrent(feltPath, "1.2.3", "v1.2.3", "build-a") {
		t.Fatal("matching felt/shuttle pair was not considered up to date")
	}
	if a.updatePairIsCurrent(feltPath, "1.2.2", "v1.2.3", "build-a") {
		t.Fatal("an older felt version was considered up to date")
	}
}

func TestRefuseHomebrewUpdateUsesResolvedCellarPath(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	cellarBinary := filepath.Join(root, "Cellar", "felt", "1.2.3", "bin", "felt")
	if err := os.MkdirAll(filepath.Dir(cellarBinary), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cellarBinary, []byte("felt"), 0o755); err != nil {
		t.Fatal(err)
	}
	launcher := filepath.Join(root, "bin", "felt")
	if err := os.MkdirAll(filepath.Dir(launcher), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(cellarBinary, launcher); err != nil {
		t.Fatal(err)
	}
	env, _ := testEnv(t)
	err := testApp(t, env).refuseHomebrewUpdate(launcher)
	if err == nil || !strings.Contains(err.Error(), "brew upgrade felt") || !strings.Contains(err.Error(), "/Cellar/") {
		t.Fatalf("Cellar-managed felt update error = %v", err)
	}
}

func TestRefuseHomebrewUpdateUsesBrewPrefix(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	prefix := filepath.Join(root, "homebrew")
	binary := filepath.Join(prefix, "opt", "felt", "bin", "felt")
	if err := os.MkdirAll(filepath.Dir(binary), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(binary, []byte("felt"), 0o755); err != nil {
		t.Fatal(err)
	}
	a := probingApp(t)
	fakeCommand(t, a.env, "brew", "printf '%s\\n' \"$BREW_PREFIX\"\n")
	a.env.Set("BREW_PREFIX", prefix)
	if err := a.refuseHomebrewUpdate(binary); err == nil || !strings.Contains(err.Error(), "brew upgrade felt") {
		t.Fatalf("Homebrew-prefix felt update error = %v", err)
	}
	outside := filepath.Join(root, "outside", "felt")
	if err := os.MkdirAll(filepath.Dir(outside), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(outside, []byte("felt"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := a.refuseHomebrewUpdate(outside); err != nil {
		t.Fatalf("non-Homebrew felt path was refused: %v", err)
	}
}

func TestReplaceBinaryPairStagesBothBinariesAndCreatesMissingShuttle(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	feltPath := filepath.Join(dir, "felt")
	if err := os.WriteFile(feltPath, []byte("old felt"), 0o755); err != nil {
		t.Fatal(err)
	}
	binaries := map[string][]byte{"felt": []byte("new felt"), "shuttle": []byte("new shuttle")}
	if err := replaceBinaryPair(feltPath, binaries); err != nil {
		t.Fatal(err)
	}
	for name, want := range binaries {
		path := filepath.Join(dir, name)
		got, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(got, want) {
			t.Fatalf("%s = %q, %v; want %q", name, got, err, want)
		}
		info, err := os.Stat(path)
		if err != nil {
			t.Fatalf("stat %s: %v", name, err)
		}
		if info.Mode().Perm() != 0o755 {
			t.Fatalf("%s mode = %v; want 0755", name, info.Mode())
		}
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 {
		t.Fatalf("update left staging or backup files: %v", entries)
	}
}

func TestReplaceBinaryPairReplacesBothExistingBinaries(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	feltPath := filepath.Join(dir, "felt")
	for name, old := range map[string]string{"felt": "old felt", "shuttle": "old shuttle"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(old), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	binaries := map[string][]byte{"felt": []byte("new felt"), "shuttle": []byte("new shuttle")}
	if err := replaceBinaryPair(feltPath, binaries); err != nil {
		t.Fatal(err)
	}
	for name, want := range binaries {
		got, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil || !bytes.Equal(got, want) {
			t.Fatalf("%s = %q, %v; want %q", name, got, err, want)
		}
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 2 {
		t.Fatalf("update left staging or backup files: %v, %v", entries, err)
	}
}

func TestReplaceBinaryPairRejectsIncompletePairWithoutChangingEitherFile(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	feltPath := filepath.Join(dir, "felt")
	shuttlePath := filepath.Join(dir, "shuttle")
	for path, value := range map[string]string{feltPath: "old felt", shuttlePath: "old shuttle"} {
		if err := os.WriteFile(path, []byte(value), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := replaceBinaryPair(feltPath, map[string][]byte{"felt": []byte("new felt")}); err == nil {
		t.Fatal("incomplete binary pair was accepted")
	}
	for path, want := range map[string]string{feltPath: "old felt", shuttlePath: "old shuttle"} {
		got, err := os.ReadFile(path)
		if err != nil || string(got) != want {
			t.Fatalf("%s = %q, %v; want %q", path, got, err, want)
		}
	}
}

func TestReplaceBinaryPairRejectsNonFileDestinationBeforeChangingPair(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	feltPath := filepath.Join(dir, "felt")
	if err := os.WriteFile(feltPath, []byte("old felt"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, "shuttle"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := replaceBinaryPair(feltPath, map[string][]byte{"felt": []byte("new felt"), "shuttle": []byte("new shuttle")}); err == nil {
		t.Fatal("directory destination was accepted")
	}
	if got, err := os.ReadFile(feltPath); err != nil || string(got) != "old felt" {
		t.Fatalf("felt after rejected update = %q, %v", got, err)
	}
}

// probingApp is an app whose fake shuttle and brew have a minute to answer:
// a loaded machine running the suite in parallel can take longer than the
// production timeout to start a shell script.
func probingApp(t *testing.T) *app {
	t.Helper()
	env, _ := testEnv(t)
	a := testApp(t, env)
	a.probeTimeout = time.Minute
	return a
}

func updateArchive(t *testing.T, binaries map[string][]byte) []byte {
	t.Helper()
	var output bytes.Buffer
	gz := gzip.NewWriter(&output)
	writer := tar.NewWriter(gz)
	for name, data := range binaries {
		if err := writer.WriteHeader(&tar.Header{Name: "release/" + name, Mode: 0o755, Size: int64(len(data)), Typeflag: tar.TypeReg}); err != nil {
			t.Fatal(err)
		}
		if _, err := writer.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return output.Bytes()
}

func TestReplaceBinaryPairKeepsCommandsPresentAtEveryRename(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	for _, name := range []string{"felt", "shuttle"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("old "+name), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	err := replaceBinaryPairWithRename(filepath.Join(dir, "felt"), map[string][]byte{"felt": []byte("new felt"), "shuttle": []byte("new shuttle")}, func(from, to string) error {
		if err := os.Rename(from, to); err != nil {
			return err
		}
		for _, name := range []string{"felt", "shuttle"} {
			if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
				t.Fatalf("command %s missing after rename %s -> %s: %v", name, from, to, err)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestReplaceBinaryPairRollbackKeepsCommandsAndRemovesUnusedBackups(t *testing.T) {
	t.Parallel()
	for _, failAt := range []string{"felt", "shuttle"} {
		t.Run(failAt, func(t *testing.T) {
			dir := t.TempDir()
			for _, name := range []string{"felt", "shuttle"} {
				if err := os.WriteFile(filepath.Join(dir, name), []byte("old "+name), 0o755); err != nil {
					t.Fatal(err)
				}
			}
			failed := false
			err := replaceBinaryPairWithRename(filepath.Join(dir, "felt"), map[string][]byte{"felt": []byte("new felt"), "shuttle": []byte("new shuttle")}, func(from, to string) error {
				if !failed && filepath.Base(to) == failAt {
					failed = true
					return os.ErrPermission
				}
				if err := os.Rename(from, to); err != nil {
					return err
				}
				for _, name := range []string{"felt", "shuttle"} {
					if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
						t.Fatalf("rollback lost command %s: %v", name, err)
					}
				}
				return nil
			})
			if err == nil {
				t.Fatal("failed install succeeded")
			}
			for _, name := range []string{"felt", "shuttle"} {
				got, err := os.ReadFile(filepath.Join(dir, name))
				if err != nil || string(got) != "old "+name {
					t.Fatalf("rollback %s = %q, %v", name, got, err)
				}
			}
			entries, err := os.ReadDir(dir)
			if err != nil || len(entries) != 2 {
				t.Fatalf("rollback left staging or backup files: %v, %v", entries, err)
			}
		})
	}
}

func TestUpdateRefreshRunsInstalledExecutableAtDownloadedTag(t *testing.T) {
	t.Parallel()
	env, _ := testEnv(t)
	calls := fakeCallLog(t, env, "felt", "")
	executable, err := env.LookPath("felt")
	if err != nil {
		t.Fatal(err)
	}
	a := testApp(t, env)
	a.version = "1.0.0"
	a.finishUpdate(executable, "v2.0.0")
	if got := string(calls()); got != "setup refresh --source cailmdaley/felt#v2.0.0\n" {
		t.Fatalf("installed executable refresh = %q; want new process using downloaded tag", got)
	}
}

func TestUpdateRefreshRealExecutableSealsItsOwnBuild(t *testing.T) {
	t.Parallel()
	f := newRemoteSetupFixture(t, "claude")
	executable := asFeltExecutable(t, f.env, "2.0.0")
	f.env.Set("FELT_BIN", executable)
	f.a.version = "1.0.0"
	f.a.finishUpdate(executable, "v2.0.0")
	current := filepath.Join(f.home, ".felt", pluginRuntimeDirName, pluginCurrentName)
	identity, err := validatePluginGeneration(filepath.Join(current, "claude-plugin"))
	if err != nil {
		t.Fatal(err)
	}
	if identity.RequestedRef != "v2.0.0" || !strings.HasPrefix(identity.FeltBuild, "2.0.0") {
		t.Fatalf("refreshed identity = %#v", identity)
	}
	if err := f.a.verifyClaudeLoadedGeneration(current); err != nil {
		t.Fatal(err)
	}
}

// After an update the new felt asks the shuttle beside it about the host's
// daemon and prints its answer, which is empty when the daemon matches.
func TestUpdateRefreshReportsWhatShuttleSaysOfTheDaemon(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ name, answer, want string }{
		{"stale daemon", "The Shuttle daemon running on this host is 2.0.0; these CLIs are 2.1.0.\nBring it level: shuttle daemon upgrade\n",
			"\nThe Shuttle daemon running on this host is 2.0.0; these CLIs are 2.1.0.\nBring it level: shuttle daemon upgrade\n"},
		{"matching or absent daemon", "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			env, streams := testEnv(t)
			dir := t.TempDir()
			feltPath := filepath.Join(dir, "felt")
			if err := os.WriteFile(feltPath, []byte("felt"), 0o755); err != nil {
				t.Fatal(err)
			}
			env.Set("FELT_BIN", feltPath)
			linkScript(t, filepath.Join(dir, "shuttle"), "#!/bin/sh\n[ \"$*\" = \"daemon check\" ] || exit 2\nprintf '%s' '"+tc.answer+"'\n")
			testApp(t, env).reportDaemonLevel()
			if got := streams.Stdout.String(); got != tc.want {
				t.Fatalf("daemon report = %q, want %q", got, tc.want)
			}
		})
	}
}
