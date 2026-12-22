package feltcli

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
)

// writeTouched writes the fiber id, created a year ago and last edited daysAgo
// days ago. Its file is new, as every file is after a clone.
func writeTouched(t *testing.T, dir, id string, daysAgo int, frontmatter, body string) {
	t.Helper()
	stamp := func(days int) string { return time.Now().AddDate(0, 0, -days).Format(time.RFC3339) }
	file := filepath.Join(dir, felt.DirName, filepath.FromSlash(id), filepath.Base(id)+felt.FileExt)
	if err := os.MkdirAll(filepath.Dir(file), 0755); err != nil {
		t.Fatal(err)
	}
	text := fmt.Sprintf("---\nname: %s\ncreated-at: %s\nupdated-at: %s\n%s---\n\n%s\n", id, stamp(365), stamp(daysAgo), frontmatter, body)
	if err := os.WriteFile(file, []byte(text), 0644); err != nil {
		t.Fatal(err)
	}
}

// listedIDs is what an ls prints, in order, one id per fiber.
func listedIDs(t *testing.T, dir string, args ...string) []string {
	t.Helper()
	out, err := runCommand(t, dir, append([]string{"ls", "--json", "--json-field", "id"}, args...)...)
	if err != nil {
		t.Fatalf("felt ls %v: %v\n%s", args, err, out)
	}
	var rows []struct{ ID string }
	if err := json.Unmarshal([]byte(out), &rows); err != nil {
		t.Fatal(err)
	}
	ids := []string{}
	for _, row := range rows {
		ids = append(ids, row.ID)
	}
	return ids
}

func TestLsUntended(t *testing.T) {
	t.Parallel()
	dirs := namedStores(t, "loom", "pando")
	loom := dirs["loom"]
	const open = "status: open\n"
	writeTouched(t, loom, "loose", 100, open, "Links to itself: [[loose]]. A dead link: [[nowhere]].")
	writeTouched(t, loom, "finding", 200, "", "Recorded and forgotten.")
	writeTouched(t, loom, "topic/nested", 70, open, "")
	writeTouched(t, loom, "topic", 300, open, "Holds a fiber.")
	writeTouched(t, loom, "recent", 5, open, "")
	writeTouched(t, loom, "done", 300, "status: closed\n", "")
	for _, id := range []string{"in-a-body", "in-an-outcome", "an-input", "from-pando"} {
		writeTouched(t, loom, id, 300, open, "")
	}
	writeTouched(t, loom, "source", 1, "outcome: see [[in-an-outcome]]\ninputs:\n  - from: an-input\n", "See [[in-a-body#Method]].")
	writeTouched(t, dirs["pando"], "elsewhere", 1, "", "See [[loom:from-pando]].")
	writeTouched(t, loom, "roles/analyst", 300, "", "A charter: open work names it as its role.")
	writeTouched(t, loom, "roles/analyst/sam", 300, "", "")
	if err := os.Mkdir(filepath.Join(loom, felt.DirName, "undated"), 0755); err != nil {
		t.Fatal(err)
	}
	for file, text := range map[string]string{
		"undated/undated.md": "---\nname: Undated\n---\n",
		"loom.md":            "---\nname: Entry point\ncreated-at: 2020-01-01T00:00:00Z\n---\n",
	} {
		if err := os.WriteFile(filepath.Join(loom, felt.DirName, filepath.FromSlash(file)), []byte(text), 0644); err != nil {
			t.Fatal(err)
		}
	}

	for _, test := range []struct {
		args []string
		want []string
	}{
		{[]string{"--untended"}, []string{"undated", "finding", "loose", "topic/nested"}},
		{[]string{"--untended", "--before", "90d"}, []string{"undated", "finding", "loose"}},
		{[]string{"--untended", "-s", "open"}, []string{"loose", "topic/nested"}},
		{[]string{"--untended", "forgotten"}, []string{"finding"}},
		{[]string{"--untended", "-n", "2"}, []string{"undated", "finding"}},
	} {
		if got := listedIDs(t, loom, test.args...); !slices.Equal(got, test.want) {
			t.Errorf("ls %v = %v, want %v", test.args, got, test.want)
		}
	}

	out, err := runCommand(t, loom, "ls", "--untended", "-n", "2")
	for _, want := range []string{"finding [touched " + time.Now().AddDate(0, 0, -200).Format(time.DateOnly) + "]", "Undated [undated]", "(2 untended"} {
		if err != nil || !strings.Contains(out, want) {
			t.Errorf("ls --untended lacks %q: %v\n%s", want, err, out)
		}
	}

	// The field answers for every row, whichever rows were asked for.
	out, err = runCommand(t, loom, "ls", "--json", "-s", "all", "--json-field", "id,untended,touched_at")
	var rows []map[string]any
	if err := json.Unmarshal([]byte(out), &rows); err != nil {
		t.Fatal(err)
	}
	untended := []string{}
	for _, row := range rows {
		if row["untended"] == true {
			untended = append(untended, row["id"].(string))
		}
		if _, has := row["touched_at"]; has == (row["id"] == "undated") {
			t.Errorf("touched_at of %v = %v", row["id"], row["touched_at"])
		}
	}
	slices.Sort(untended)
	if want := []string{"finding", "loose", "topic/nested", "undated"}; err != nil || !slices.Equal(untended, want) {
		t.Errorf("untended rows = %v, want %v (%v)", untended, want, err)
	}
}

// A project's view is a part of a larger store, and a link from the rest of it
// tends a fiber here.
func TestLsUntendedCountsTheEnclosingStore(t *testing.T) {
	t.Parallel()
	loom, sub := newCrossStoreFixture(t)
	writeTouched(t, sub, "wanted", 300, "", "")
	writeTouched(t, sub, "unwanted", 300, "", "")
	writeTouched(t, loom, "outside", 1, "", "See [[ai-futures/felt/wanted]].")
	got := listedIDs(t, sub, "--untended")
	if slices.Contains(got, "wanted") || !slices.Contains(got, "unwanted") {
		t.Errorf("untended in the view = %v", got)
	}
}

func TestLsByDate(t *testing.T) {
	t.Parallel()
	dir, _ := newStore(t)
	writeTouched(t, dir, "today", 0, "status: open\n", "")
	writeTouched(t, dir, "closed-this-week", 3, "status: closed\n", "")
	writeTouched(t, dir, "last-month", 30, "", "")
	writeTouched(t, dir, "long-closed", 200, "status: closed\n", "")

	month := time.Now().AddDate(0, 0, -31).Format(time.DateOnly)
	for _, test := range []struct {
		args []string
		want []string
	}{
		{[]string{"--since", "7d"}, []string{"today", "closed-this-week"}},
		{[]string{"--since", "12h"}, []string{"today"}},
		{[]string{"--since", month}, []string{"today", "closed-this-week", "last-month"}},
		{[]string{"--since", "7d", "-s", "open"}, []string{"today"}},
		{[]string{"--since", month, "--before", "2d"}, []string{"closed-this-week", "last-month"}},
		{[]string{"--before", "7d"}, []string{"long-closed", "last-month"}},
	} {
		if got := listedIDs(t, dir, test.args...); !slices.Equal(got, test.want) {
			t.Errorf("ls %v = %v, want %v", test.args, got, test.want)
		}
	}

	out, err := runCommand(t, dir, "ls", "--since", "7d")
	if err != nil || !strings.Contains(out, "closed-this-week") {
		t.Errorf("--since hides closed work: %v\n%s", err, out)
	}
	for _, bad := range []string{"soon", "0d", "-3d", "7"} {
		if out, err := runCommand(t, dir, "ls", "--since="+bad); err == nil || !strings.Contains(err.Error(), "--since") {
			t.Errorf("--since=%s: %v\n%s", bad, err, out)
		}
	}
}
