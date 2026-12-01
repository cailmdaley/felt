package felt

import (
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"testing"
)

func TestScanSubstoreLinksMatchesFindSemantics(t *testing.T) {
	root := t.TempDir()
	target := t.TempDir()
	mkdir := func(parts ...string) string {
		dir := filepath.Join(append([]string{root}, parts...)...)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		return dir
	}
	link := func(path string) string {
		if err := os.Symlink(target, path); err != nil {
			t.Fatal(err)
		}
		return path
	}

	nested := mkdir("science", "group")
	if err := os.WriteFile(filepath.Join(nested, "fiber.md"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	top := link(filepath.Join(root, "pando"))
	deep := link(filepath.Join(nested, "project"))
	newline := link(filepath.Join(nested, "odd\nname"))
	// A linked directory is listed, never descended.
	if err := os.Symlink(nested, filepath.Join(root, "gateway")); err != nil {
		t.Fatal(err)
	}
	gateway := filepath.Join(root, "gateway")
	link(filepath.Join(mkdir(".git", "objects"), "hidden"))

	// Link depth counts from root at 0: depth 17 is listed, depth 18 is not.
	depth16 := slices.Repeat([]string{"d"}, 16)
	atLimit := link(filepath.Join(mkdir(depth16...), "included"))
	link(filepath.Join(mkdir(append(depth16, "deeper")...), "excluded"))

	links, unreadable, err := ScanSubstoreLinks(root, 17)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{top, deep, newline, gateway, atLimit}
	slices.Sort(want)
	if !reflect.DeepEqual(links, want) {
		t.Fatalf("links = %q, want %q", links, want)
	}
	if len(unreadable) != 0 {
		t.Fatalf("unreadable = %q", unreadable)
	}
}

func TestScanSubstoreLinksSkipsUnreadableSubdirectory(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root reads every directory")
	}
	root := t.TempDir()
	locked := filepath.Join(root, "locked")
	if err := os.MkdirAll(filepath.Join(locked, "inner"), 0o755); err != nil {
		t.Fatal(err)
	}
	pando := filepath.Join(root, "pando")
	if err := os.Symlink(t.TempDir(), pando); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(locked, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.Chmod(locked, 0o755) })

	links, unreadable, err := ScanSubstoreLinks(root, 17)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(links, []string{pando}) || !reflect.DeepEqual(unreadable, []string{locked}) {
		t.Fatalf("links = %q, unreadable = %q", links, unreadable)
	}
}

func TestScanSubstoreLinksFailsOnMissingRoot(t *testing.T) {
	if _, _, err := ScanSubstoreLinks(filepath.Join(t.TempDir(), "absent"), 17); err == nil {
		t.Fatal("missing root scanned without error")
	}
}
