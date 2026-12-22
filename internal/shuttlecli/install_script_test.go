package shuttlecli

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/cailmdaley/felt/internal/sysenv/sysenvtest"
)

// Regression: the installer named the missing PATH entry above the daemon's
// next commands and the plugin output, and only for the current shell, so a
// newcomer whose ~/.local/bin is not on PATH met "shuttle: command not found".
func TestInstallScriptEndsWithTheMissingPathEntry(t *testing.T) {
	t.Parallel()
	const version = "9.9.9"
	assets, fakes := t.TempDir(), t.TempDir()
	var archive bytes.Buffer
	gz := gzip.NewWriter(&archive)
	tw := tar.NewWriter(gz)
	for _, cli := range []string{"felt", "shuttle"} {
		body := "#!/bin/sh\necho " + cli + " version " + version + "\n"
		if err := tw.WriteHeader(&tar.Header{Name: cli, Mode: 0o755, Size: int64(len(body))}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	for name, data := range map[string][]byte{"felt": archive.Bytes(), "shuttled": releaseArchive(t, version)} {
		if err := os.WriteFile(filepath.Join(assets, name), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	sysenvtest.LinkScript(t, filepath.Join(fakes, "curl"), `[ "$1 $3" = "-fsSL -o" ] || exit 9
name=${2##*/}
cp "$ASSETS/${name%%_*}" "$4"
`)
	install := func(onPath bool) string {
		home := t.TempDir()
		bin := filepath.Join(home, ".local", "bin")
		path := fakes + ":/usr/bin:/bin"
		if onPath {
			path = bin + ":" + path
		}
		cmd := exec.Command("sh", "../../install.sh")
		// FELT_INSTALL_DIR keeps a run as root out of /usr/local/bin.
		cmd.Env = []string{"HOME=" + home, "PATH=" + path, "ASSETS=" + assets, "FELT_VERSION=" + version, "FELT_INSTALL_DIR=" + bin, "SHUTTLE_DAEMON=1"}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("install.sh: %v\n%s", err, out)
		}
		return string(out)
	}

	out := install(false)
	lines := strings.Split(strings.TrimSpace(out), "\n")
	last := strings.TrimSpace(lines[len(lines)-1])
	shell := exec.Command("sh", "-c", last+"\nshuttle --version")
	shell.Env = []string{"PATH=/usr/bin:/bin"}
	if got, err := shell.CombinedOutput(); err != nil || string(got) != "shuttle version "+version+"\n" {
		t.Fatalf("the last line does not put the CLIs on PATH: %v %s\n%s", err, got, out)
	}
	if !strings.Contains(out, "startup file") {
		t.Fatalf("nothing says how to keep the PATH entry:\n%s", out)
	}
	if out := install(true); strings.Contains(out, "export PATH") {
		t.Fatalf("asked for a PATH entry that is there:\n%s", out)
	}
}
