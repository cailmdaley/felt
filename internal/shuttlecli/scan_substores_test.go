package shuttlecli

import (
	"bytes"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func runScanSubstores(t *testing.T, args ...string) (string, string, error) {
	t.Helper()
	env := testEnv(t)
	var out, errout bytes.Buffer
	env.Stdout, env.Stderr = &out, &errout
	root := newApp(env).rootCmd()
	root.SetArgs(append([]string{"scan-substores"}, args...))
	err := root.Execute()
	return out.String(), errout.String(), err
}

func TestScanSubstoresPrintsNulDelimitedLinks(t *testing.T) {
	root := t.TempDir()
	nested := filepath.Join(root, "science", "group")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	pando := filepath.Join(root, "pando")
	odd := filepath.Join(nested, "odd\nname")
	for _, link := range []string{pando, odd} {
		if err := os.Symlink(t.TempDir(), link); err != nil {
			t.Fatal(err)
		}
	}

	out, stderr, err := runScanSubstores(t, "--root", root)
	if err != nil {
		t.Fatalf("scan-substores: %v (%s)", err, stderr)
	}
	if want := pando + "\x00" + odd + "\x00"; out != want {
		t.Fatalf("stdout = %q, want %q", out, want)
	}

	// --max-depth 1 lists only root's own entries.
	out, _, err = runScanSubstores(t, "--root", root, "--max-depth", "1")
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Split(strings.TrimSuffix(out, "\x00"), "\x00"); !reflect.DeepEqual(got, []string{pando}) {
		t.Fatalf("depth-1 links = %q", got)
	}
}

func TestScanSubstoresFailsOnMissingRoot(t *testing.T) {
	if _, _, err := runScanSubstores(t, "--root", filepath.Join(t.TempDir(), "absent")); err == nil {
		t.Fatal("missing root exited zero")
	}
}

func TestScanSubstoresWarnsAboutUnreadableDirectory(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root reads every directory")
	}
	root := t.TempDir()
	locked := filepath.Join(root, "locked")
	if err := os.Mkdir(locked, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.Chmod(locked, 0o755) })
	pando := filepath.Join(root, "pando")
	if err := os.Symlink(t.TempDir(), pando); err != nil {
		t.Fatal(err)
	}

	out, stderr, err := runScanSubstores(t, "--root", root)
	if err != nil {
		t.Fatal(err)
	}
	if out != pando+"\x00" {
		t.Fatalf("stdout = %q", out)
	}
	if !strings.Contains(stderr, "skipped unreadable directory "+locked) {
		t.Fatalf("stderr = %q", stderr)
	}
}

func TestScanSubstoresRejectsMaxDepthBelowOne(t *testing.T) {
	if _, _, err := runScanSubstores(t, "--root", t.TempDir(), "--max-depth", "0"); err == nil {
		t.Fatal("--max-depth 0 exited zero")
	}
}
