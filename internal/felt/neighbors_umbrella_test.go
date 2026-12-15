package felt

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// An umbrella repository tracks one root fiber linking into every domain, and
// each reader holds the domains they may read. What they hold is checked as
// usual; what they don't is one line. The links are spelled either way a store
// reaches its domains: through a mount, with neighbors declared, or by name.
func TestUmbrellaReadersHoldDifferentDomains(t *testing.T) {
	t.Parallel()
	for _, arrangement := range []string{"mounted", "named"} {
		t.Run(arrangement, func(t *testing.T) {
			stores := siblingStores(t, "umb", "held")
			umb, held := stores["umb"], stores["held"]
			putFiber(t, held, "topic", "")

			sep, frontmatter := ":", "name: Umbrella"
			if arrangement == "mounted" {
				sep, frontmatter = "/", "name: Umbrella\nneighbors: [held, withheld]"
				if err := os.Symlink(held.Root(), filepath.Join(umb.Root(), "held")); err != nil {
					t.Fatal(err)
				}
			}
			links := "[[held" + sep + "topic]] [[held" + sep + "gone/x]] [[withheld" + sep + "topic]] [[withheld" + sep + "other]]"
			root := filepath.Join(umb.Root(), "umb.md")
			if err := os.WriteFile(root, []byte("---\n"+frontmatter+"\n---\n"+links+"\n"), 0o644); err != nil {
				t.Fatal(err)
			}

			got := checkMessages(t, umb)
			for _, want := range []string{"held" + sep + "gone/x", "withheld: not mounted, 2 links"} {
				if !strings.Contains(got, want) {
					t.Errorf("check does not say %q:\n%s", want, got)
				}
			}
			if strings.Contains(got, "held"+sep+"topic") {
				t.Errorf("check reports a sound link:\n%s", got)
			}
			if ref, err := ResolveRef(NewStorage(filepath.Dir(umb.Root())), "", "held"+sep+"topic"); err != nil || ref.ID == "" {
				t.Errorf("held fiber does not resolve: %+v, %v", ref, err)
			}
		})
	}
}
