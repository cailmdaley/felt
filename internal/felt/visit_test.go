package felt_test

import (
	"path/filepath"
	"testing"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/felt/felttest"
)

func TestFiberOfPath(t *testing.T) {
	t.Parallel()
	dir, storage := felttest.NewStore(t)
	if err := storage.Write(&felt.Felt{ID: "root-fiber", Name: "Root"}); err != nil {
		t.Fatalf("Write root: %v", err)
	}
	if err := storage.Write(&felt.Felt{ID: "a/b/nested", Name: "Nested"}); err != nil {
		t.Fatalf("Write nested: %v", err)
	}

	cases := []struct {
		name   string
		path   string
		wantID string
		wantOK bool
	}{
		{"nested fiber md", storage.Path("a/b/nested"), "a/b/nested", true},
		{"companion in nested dir", filepath.Join(filepath.Dir(storage.Path("a/b/nested")), "plot.png"), "a/b/nested", true},
		{"companion in a subfolder", filepath.Join(filepath.Dir(storage.Path("a/b/nested")), "figures", "raw", "plot.png"), "a/b/nested", true},
		{"fiber directory", filepath.Dir(storage.Path("a/b/nested")), "a/b/nested", true},
		{"the store itself", filepath.Join(dir, ".felt") + "/", "", false},
		{"non-fiber dir under .felt", filepath.Join(dir, ".felt", "a", "b", "loose.md"), "", false},
		{"outside any store", filepath.Join(dir, "src", "main.go"), "", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			gotRoot, gotID, ok := felt.FiberOfPath(tc.path)
			if ok != tc.wantOK {
				t.Fatalf("ok = %v, want %v (id=%q)", ok, tc.wantOK, gotID)
			}
			if !ok {
				return
			}
			if gotID != tc.wantID {
				t.Fatalf("id = %q, want %q", gotID, tc.wantID)
			}
			if gotRoot != dir {
				t.Fatalf("root = %q, want %q", gotRoot, dir)
			}
		})
	}
}
