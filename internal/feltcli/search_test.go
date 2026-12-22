package feltcli

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A search parses only the files whose bytes can hold its words. --unreadable
// parses them all, so the two must list the same fibers however a file spells
// its text.
func TestSearchFindsTextHoweverTheFileSpellsIt(t *testing.T) {
	t.Parallel()
	dir, _ := newStore(t)
	files := map[string]string{
		"plain":            "name: Shear Calibration\noutcome: done",
		"escaped-letter":   `name: "\x43alibration of sh\u0065ar"`,
		"escaped-break":    "name: \"calibra\\\n  tion of shear\"",
		"folded":           "outcome: >\n  shear\n  calibration",
		"apostrophe":       "name: 'the beam''s shear'",
		"kelvin":           "name: shear at 4\u212Aelvin",
		"accents":          "name: ÉTALONNAGE shear",
		"extra":            "shuttle:\n  kind: Oneshot\n  review: [shear, {deep: Calibration}]",
		"commented":        "name: beam # shear calibration",
		"shear/child-of-x": "name: Untitled",
		"bodied":           "name: Untitled\n---\nThe **Shear**-calibration run",
		"split":            "name: Shear\n---\ncalibration",
	}
	for id, text := range files {
		if !strings.Contains(text, "\n---\n") {
			text += "\n---\n"
		}
		path := filepath.Join(dir, ".felt", id, filepath.Base(id)+".md")
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("---\n"+text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	for _, query := range []string{
		"shear", "SHEAR calibration", "calibration", "beam's", "4kelvin", "étalonnage", "talonnage",
		"kind: oneshot", "**shear**-cal", "shear/child", "of", "nowhere",
	} {
		for _, mode := range [][]string{nil, {"--no-body"}, {"--exact"}} {
			args := append([]string{"ls", "-s", "all", "--json", query}, mode...)
			got, err := runCommand(t, dir, args...)
			if err != nil {
				t.Fatalf("%v: %v\n%s", args, err, got)
			}
			want, err := runCommand(t, dir, append(args, "--unreadable")...)
			if err != nil {
				t.Fatal(err)
			}
			if got != want {
				t.Errorf("%v: got\n%s\nparsing every file:\n%s", args, got, want)
			}
		}
	}
}

// A fiber the first store reads belongs to it: the enclosing store's longer id
// for the same document is not a second chance to match.
func TestFindDoesNotRepeatALocalFiberUnderItsOuterID(t *testing.T) {
	t.Parallel()
	_, subProj := newCrossStoreFixture(t)
	out, err := runCommand(t, subProj, "find", "ai-futures")
	if err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	if !strings.Contains(out, "ai-futures/portolan/debug") || strings.Contains(out, "ai-futures/felt/debug") {
		t.Errorf("find ai-futures:\n%s", out)
	}
}
