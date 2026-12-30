package feltcli

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/cailmdaley/felt/internal/felt"
)

func TestCheckNeighborDeclarationShapes(t *testing.T) {
	t.Parallel()
	for _, declaration := range []string{"commons", "{name: commons}"} {
		t.Run(declaration, func(t *testing.T) {
			dir, storage := newStore(t)
			body := ""
			if declaration == "commons" {
				body = "[[commons/one]]"
			}
			if err := os.WriteFile(filepath.Join(storage.Root(), "shared.md"), []byte("---\nname: Shared\nneighbors: "+declaration+"\n---\n"+body), 0644); err != nil {
				t.Fatal(err)
			}
			out, runErr := runCommand(t, dir, "check", "--json")
			var issues []felt.CheckIssue
			if err := json.Unmarshal([]byte(out), &issues); err != nil {
				t.Fatalf("invalid JSON: %v: %s", err, out)
			}
			if len(issues) != 1 || issues[0].FiberID != "shared" {
				t.Fatalf("unexpected issues: %s", out)
			}
			if declaration == "commons" {
				if runErr != nil || issues[0].Level != felt.CheckLevelInfo || issues[0].Message != "commons: not mounted, 1 link" {
					t.Fatalf("%v: %s", runErr, out)
				}
			} else if runErr == nil || issues[0].Level != felt.CheckLevelError || issues[0].Path != "frontmatter.neighbors" {
				t.Fatalf("invalid declaration must be an issue: %v: %s", runErr, out)
			}
		})
	}
}

func TestCheckAbsentNeighbors(t *testing.T) {
	t.Parallel()
	for _, mounted := range []bool{false, true} {
		t.Run(map[bool]string{false: "standalone", true: "mounted"}[mounted], func(t *testing.T) {
			dir, storage := newStore(t)
			if err := os.WriteFile(filepath.Join(storage.Root(), "shared.md"), []byte("---\nname: Shared\nneighbors: [commons]\nopaque: {anything: true}\n---\n[[commons/missing]] [[commons/other]] [[typo]]\n"), 0644); err != nil {
				t.Fatal(err)
			}
			if mounted {
				outer := t.TempDir()
				if err := os.MkdirAll(filepath.Join(outer, ".felt", "commons"), 0755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(outer, ".felt", "outer.md"), []byte("---\nname: Outer\n---\n"), 0644); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(storage.Root(), filepath.Join(outer, ".felt", "shared")); err != nil {
					t.Fatal(err)
				}
				view := t.TempDir()
				if err := os.Symlink(filepath.Join(outer, ".felt", "shared"), filepath.Join(view, ".felt")); err != nil {
					t.Fatal(err)
				}
				dir = view
			}
			output, err := runCommand(t, dir, "check", "--json")
			if err == nil {
				t.Fatal("typo must fail check")
			}
			var issues []felt.CheckIssue
			if err := json.Unmarshal([]byte(output), &issues); err != nil {
				t.Fatalf("%v: %s", err, output)
			}
			if mounted {
				if len(issues) != 3 {
					t.Fatalf("mounted links must be checked: %s", output)
				}
				for _, issue := range issues {
					if issue.Level != felt.CheckLevelError {
						t.Fatalf("unexpected issue: %+v", issue)
					}
				}
			} else {
				if len(issues) != 2 || issues[0].Level != felt.CheckLevelInfo || issues[0].Message != "commons: not mounted, 2 links" || issues[0].FiberID != "shared" || !strings.Contains(issues[1].Message, "typo") {
					t.Fatalf("unexpected issues: %s", output)
				}
				text, _ := runCommand(t, dir, "check")
				if !strings.Contains(text, "commons: not mounted, 2 links") {
					t.Fatal(text)
				}
			}
		})
	}
}

func TestCheckMountedStoreRejectsUndeclaredEnclosingLinks(t *testing.T) {
	t.Parallel()
	_, shared := newStore(t)
	if err := os.WriteFile(filepath.Join(shared.Root(), "shared.md"), []byte("---\nname: Shared\nneighbors: [commons, split]\n---\n"), 0644); err != nil {
		t.Fatal(err)
	}
	for _, f := range []*felt.Felt{
		{ID: "split/local", Name: "Local split fiber"},
		{
			ID:      "note",
			Name:    "Note",
			Outcome: "From [[private/secret]].",
			Body:    "OK: [[commons/item]]. Undeclared: [[private/secret]] and [[secret]]. Split: [[split/only-in-outer]].",
		},
	} {
		if err := shared.Write(f); err != nil {
			t.Fatal(err)
		}
	}

	_, outer := newStore(t)
	for _, f := range []*felt.Felt{
		{ID: "commons/item", Name: "Common item"},
		{ID: "private/secret", Name: "Private secret"},
		{ID: "split/only-in-outer", Name: "Outer split fiber"},
	} {
		if err := outer.Write(f); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(shared.Root(), filepath.Join(outer.Root(), "shared")); err != nil {
		t.Fatal(err)
	}
	view := t.TempDir()
	if err := os.Symlink(filepath.Join(outer.Root(), "shared"), filepath.Join(view, ".felt")); err != nil {
		t.Fatal(err)
	}

	out, runErr := runCommand(t, view, "check", "--json")
	if runErr == nil {
		t.Fatalf("expected check to fail on undeclared and split-namespace enclosing links, got: %s", out)
	}
	var issues []felt.CheckIssue
	if err := json.Unmarshal([]byte(out), &issues); err != nil {
		t.Fatalf("invalid JSON: %v: %s", err, out)
	}

	var errors, warnings []felt.CheckIssue
	for _, issue := range issues {
		switch issue.Level {
		case felt.CheckLevelError:
			errors = append(errors, issue)
		case felt.CheckLevelWarning:
			warnings = append(warnings, issue)
		default:
			t.Errorf("unexpected issue level: %+v", issue)
		}
	}
	if len(errors) != 3 {
		t.Fatalf("errors = %+v, want 3 (private/secret, secret, split/only-in-outer)", errors)
	}
	if len(warnings) != 1 || warnings[0].Path != "frontmatter.outcome" || !strings.Contains(warnings[0].Message, "outside shared's declared neighbors") {
		t.Fatalf("warnings = %+v, want 1 outcome warning for undeclared enclosing link", warnings)
	}
	var messages []string
	for _, issue := range errors {
		messages = append(messages, issue.Message)
	}
	joined := strings.Join(messages, "\n")
	for _, want := range []string{
		`reference "private/secret" resolves to private/secret in the enclosing store, outside shared's declared neighbors`,
		`reference "secret" resolves to private/secret in the enclosing store, outside shared's declared neighbors`,
		`reference "split/only-in-outer" resolves to split/only-in-outer in the enclosing store, but "split" also exists in this store`,
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("errors missing %q:\n%s", want, joined)
		}
	}
	if strings.Contains(out, "commons/item") {
		t.Errorf("declared neighbor link commons/item should not be reported:\n%s", out)
	}
}
