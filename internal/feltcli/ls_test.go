package feltcli

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/cailmdaley/felt/internal/felt"
	"gopkg.in/yaml.v3"
)

func TestTreeDisplayID(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name string
		id   string
		want string
	}{
		{
			name: "short id unchanged",
			id:   "science/cmbx",
			want: "science/cmbx",
		},
		{
			name: "deep id with short leaf shows leaf",
			id:   "research/applications/review",
			want: ".../review",
		},
		{
			name: "deep id with long leaf keeps full leaf",
			id:   "research/applications/grant-proposal-draft-and-budget-review",
			want: ".../grant-proposal-draft-and-budget-review",
		},
		{
			name: "long top-level id unchanged",
			id:   "top-level-fellowship-proposal",
			want: "top-level-fellowship-proposal",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			if got := treeDisplayID(tt.id); got != tt.want {
				t.Fatalf("treeDisplayID(%q) = %q, want %q", tt.id, got, tt.want)
			}
		})
	}
}

// Listing endpoints must always emit `[]` (not `null`) when no fibers match.
// Consumers like the SessionStart hook pipe the JSON straight into `jq '.[]'`,
// which errors out on null — a single user with no active fibers shouldn't
// have to handle two distinct empty shapes.
func TestLsJSONEmptyEmitsArrayNotNull(t *testing.T) {
	t.Parallel()
	dir, _ := newStore(t)

	for _, args := range [][]string{
		{"ls", "-j"},
		{"ls", "-j", "-s", "active"},
		{"ls", "-j", "-s", "all"},
	} {
		out, err := runCommand(t, dir, args...)
		if err != nil {
			t.Fatalf("%v: %v\n%s", args, err, out)
		}
		got := strings.TrimSpace(out)
		if got != "[]" {
			t.Fatalf("%v: got %q, want %q", args, got, "[]")
		}
	}
}

func TestLsIDsFromMatchesFullRowsAndInputOrder(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	shuttle := map[string]*yaml.Node{"shuttle": {Kind: yaml.ScalarNode, Tag: "!!null", Value: "null"}}
	for _, fiber := range []*felt.Felt{
		{ID: "parent", Name: "Parent", Status: felt.StatusOpen, CreatedAt: mustParseTime(t, "2026-04-10T09:00:00Z"), ExtraFields: shuttle},
		{ID: "parent/aaa", Name: "Child", Status: felt.StatusActive, CreatedAt: mustParseTime(t, "2026-04-10T09:00:00Z"), ExtraFields: shuttle},
		{ID: "closed", Name: "Closed", Status: felt.StatusClosed, CreatedAt: mustParseTime(t, "2026-04-10T09:00:00Z"), ExtraFields: shuttle},
		{ID: "untracked/fiber", Name: "Untracked", CreatedAt: mustParseTime(t, "2026-04-10T09:00:00Z"), ExtraFields: shuttle},
		{ID: "nested-z", Name: "Nested Z", Status: felt.StatusActive, CreatedAt: mustParseTime(t, "2026-04-10T09:00:00Z"), ExtraFields: shuttle},
	} {
		if err := storage.Write(fiber); err != nil {
			t.Fatalf("Write(%s): %v", fiber.ID, err)
		}
	}
	// This bare root file is the store's entry-point fiber.
	if err := os.WriteFile(filepath.Join(storage.Root(), "overview.md"), []byte("---\nname: Overview\nstatus: open\ncreated-at: 2026-04-10T09:00:00Z\nshuttle: null\n---\n"), 0644); err != nil {
		t.Fatal(err)
	}
	parentDir := filepath.Join(storage.Root(), "parent")
	reportTarget := filepath.Join(t.TempDir(), "report.html")
	if err := os.WriteFile(reportTarget, []byte("report"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(reportTarget, filepath.Join(parentDir, "report.html")); err != nil {
		t.Fatal(err)
	}

	innerRoot := filepath.Join(t.TempDir(), ".felt")
	if err := os.MkdirAll(filepath.Join(innerRoot, "guest"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(innerRoot, "guest.md"), []byte("---\nname: Guest entry\nstatus: closed\ncreated-at: 2026-04-10T09:00:00Z\nshuttle: null\n---\n"), 0644); err != nil {
		t.Fatal(err)
	}
	mount := filepath.Join(storage.Root(), "mounts", "guest")
	if err := os.MkdirAll(filepath.Dir(mount), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(innerRoot, mount); err != nil {
		t.Fatal(err)
	}

	// The field filter widens the full baseline to every status, including the
	// statusless fiber; ids-from must do the same without -s all.
	full, err := runCommand(t, dir, "ls", "--json", "--has-field", "shuttle")
	if err != nil {
		t.Fatalf("full listing: %v\n%s", err, full)
	}
	var allRows []json.RawMessage
	if err := json.Unmarshal([]byte(full), &allRows); err != nil {
		t.Fatal(err)
	}
	fullByID := make(map[string]json.RawMessage, len(allRows))
	for _, row := range allRows {
		var fields struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(row, &fields); err != nil {
			t.Fatal(err)
		}
		fullByID[fields.ID] = row
	}
	requested := []string{"nested-z", "mounts/guest/guest", "parent/aaa", "overview", "closed", "untracked/fiber", "parent", "PARENT", "missing", "closed", "active-does-not-exist"}
	for _, id := range []string{"nested-z", "mounts/guest/guest", "parent/aaa", "overview", "closed", "untracked/fiber", "parent"} {
		if _, ok := fullByID[id]; !ok {
			t.Fatalf("fixture id %q absent from full listing:\n%s", id, full)
		}
	}
	idsPath := filepath.Join(t.TempDir(), "ids")
	if err := os.WriteFile(idsPath, []byte(strings.Join(requested, "\n")+"\n\nclosed\n"), 0600); err != nil {
		t.Fatal(err)
	}
	selected, err := runCommand(t, dir, "ls", "--json", "--has-field", "shuttle", "--ids-from", idsPath)
	if err != nil {
		t.Fatalf("ids listing: %v\n%s", err, selected)
	}
	var selectedRows []json.RawMessage
	if err := json.Unmarshal([]byte(selected), &selectedRows); err != nil {
		t.Fatal(err)
	}
	wantOrder := []string{"nested-z", "mounts/guest/guest", "parent/aaa", "overview", "closed", "untracked/fiber", "parent"}
	if len(selectedRows) != len(wantOrder) {
		t.Fatalf("selected %d rows, want %d: %s", len(selectedRows), len(wantOrder), selected)
	}
	for i, row := range selectedRows {
		var fields struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(row, &fields); err != nil {
			t.Fatal(err)
		}
		if fields.ID != wantOrder[i] {
			t.Errorf("row %d id = %q, want %q", i, fields.ID, wantOrder[i])
		}
		if string(row) != string(fullByID[fields.ID]) {
			t.Errorf("row %q differs from full listing\n got: %s\nwant: %s", fields.ID, row, fullByID[fields.ID])
		}
	}
	var parentRow struct {
		ReportPath string `json:"report_path"`
	}
	if err := json.Unmarshal(selectedRows[len(selectedRows)-1], &parentRow); err != nil {
		t.Fatal(err)
	}
	resolvedParentDir, err := filepath.EvalSymlinks(parentDir)
	if err != nil {
		t.Fatal(err)
	}
	wantReport := filepath.Join(resolvedParentDir, "report.html")
	if parentRow.ReportPath != wantReport {
		t.Fatalf("report_path = %q, want unresolved sibling path %q", parentRow.ReportPath, wantReport)
	}

	idsOnly, err := runCommand(t, dir, "ls", "--json", "--ids-from", idsPath)
	if err != nil {
		t.Fatalf("ids-only listing: %v\n%s", err, idsOnly)
	}
	var idsOnlyRows []json.RawMessage
	if err := json.Unmarshal([]byte(idsOnly), &idsOnlyRows); err != nil {
		t.Fatal(err)
	}
	idsOnlySet := make(map[string]bool, len(idsOnlyRows))
	for _, row := range idsOnlyRows {
		var fields struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(row, &fields); err != nil {
			t.Fatal(err)
		}
		idsOnlySet[fields.ID] = true
	}
	for _, id := range []string{"closed", "untracked/fiber"} {
		if !idsOnlySet[id] {
			t.Errorf("ids-only listing omitted %s:\n%s", id, idsOnly)
		}
	}

	if err := os.WriteFile(idsPath, nil, 0600); err != nil {
		t.Fatal(err)
	}
	empty, err := runCommand(t, dir, "ls", "--json", "--ids-from", idsPath)
	if err != nil || strings.TrimSpace(empty) != "[]" {
		t.Fatalf("empty ids: %v, %q", err, empty)
	}
}

func TestLsBodySearchScansMarkdown(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	for _, fiber := range []*felt.Felt{
		{ID: "project/question", Name: "Question", CreatedAt: mustParseTime(t, "2026-04-10T09:00:00Z"), Body: "nothing special"},
		{ID: "project/analysis", Name: "Analysis", CreatedAt: mustParseTime(t, "2026-04-10T09:00:00Z"), Body: "The body-only needle lives here."},
	} {
		if err := storage.Write(fiber); err != nil {
			t.Fatalf("Write(%s) error: %v", fiber.ID, err)
		}
	}

	out, err := runCommand(t, dir, "ls", "body-only needle")
	if err != nil {
		t.Fatalf("ls: %v\n%s", err, out)
	}
	if !strings.Contains(out, "project/analysis") || !strings.Contains(out, "[body]") {
		t.Fatalf("ls missing or unmarked body match:\n%s", out)
	}
	if strings.Contains(out, "project/question") {
		t.Fatalf("ls included non-match:\n%s", out)
	}

	metadataOnly, err := runCommand(t, dir, "ls", "--no-body", "body-only needle")
	if err != nil {
		t.Fatalf("ls --no-body: %v\n%s", err, metadataOnly)
	}
	if strings.Contains(metadataOnly, "project/analysis") {
		t.Fatalf("ls --no-body included body-only match:\n%s", metadataOnly)
	}

	jsonOut, err := runCommand(t, dir, "ls", "--json", "body-only needle")
	if err != nil {
		t.Fatalf("ls --json: %v\n%s", err, jsonOut)
	}
	var rows []map[string]any
	if err := json.Unmarshal([]byte(jsonOut), &rows); err != nil {
		t.Fatalf("ls --json: %v\n%s", err, jsonOut)
	}
	if len(rows) != 1 || rows[0]["body"] != nil && rows[0]["body"] != "" {
		t.Fatalf("default JSON search should omit body content: %#v", rows)
	}

	jsonWithBody, err := runCommand(t, dir, "ls", "--json", "--body", "body-only needle")
	if err != nil {
		t.Fatalf("ls --json --body: %v\n%s", err, jsonWithBody)
	}
	rows = nil
	if err := json.Unmarshal([]byte(jsonWithBody), &rows); err != nil {
		t.Fatalf("ls --json --body: %v\n%s", err, jsonWithBody)
	}
	if len(rows) != 1 || rows[0]["body"] != "The body-only needle lives here." {
		t.Fatalf("--body did not include the matched fiber body: %#v", rows)
	}
}

func TestLsSearchOrdersNameMetadataAndBodyHits(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	for _, fiber := range []*felt.Felt{
		{ID: "a-body-hit", Name: "Body result", Body: "Needle appears here."},
		{ID: "b-outcome-hit", Name: "Outcome result", Outcome: "Needle appears here."},
		{ID: "c-slug-needle", Name: "Slug result"},
		{ID: "d-title-hit", Name: "Needle title"},
	} {
		if err := storage.Write(fiber); err != nil {
			t.Fatalf("Write(%s) error: %v", fiber.ID, err)
		}
	}

	out, err := runCommand(t, dir, "ls", "-v", "needle")
	if err != nil {
		t.Fatalf("ls: %v\n%s", err, out)
	}
	wantOrder := []string{"c-slug-needle", "d-title-hit", "b-outcome-hit", "a-body-hit"}
	previous := -1
	for _, id := range wantOrder {
		index := strings.Index(out, id+"\n")
		if index <= previous {
			t.Fatalf("search tiers are not ordered %v:\n%s", wantOrder, out)
		}
		previous = index
	}
	if !strings.Contains(out, "a-body-hit\n    Body result [body]\n    > Needle appears here.\n") {
		t.Fatalf("body-only hit is not marked:\n%s", out)
	}
	if strings.Contains(out, "b-outcome-hit\n    Outcome result [body]") {
		t.Fatalf("metadata hit is marked as body-only:\n%s", out)
	}
}

// A multi-word query matches a fiber when every word occurs somewhere in it,
// in any order and across fields; -r keeps the whole query as one pattern.
func TestLsQueryMatchesEveryWord(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	for _, fiber := range []*felt.Felt{
		{ID: "email/reply-drafts", Name: "Draft replies", Outcome: "Every EMAIL gets a reply", CreatedAt: mustParseTime(t, "2026-04-10T09:00:00Z")},
		{ID: "email/archive", Name: "Archive rules", CreatedAt: mustParseTime(t, "2026-04-10T09:00:00Z"), Body: "reply drafts never archived"},
		{ID: "notes/draft", Name: "Draft notes", CreatedAt: mustParseTime(t, "2026-04-10T09:00:00Z")},
	} {
		if err := storage.Write(fiber); err != nil {
			t.Fatalf("Write(%s) error: %v", fiber.ID, err)
		}
	}

	for _, tc := range []struct {
		args       []string
		want, deny []string
	}{
		{[]string{"ls", "-v", "email reply draft"}, []string{"email/reply-drafts", "email/archive"}, []string{"notes/draft"}},
		{[]string{"ls", "-v", "--no-body", "email reply draft"}, []string{"email/reply-drafts"}, []string{"email/archive", "notes/draft"}},
		{[]string{"find", "-v", "DRAFT   Email"}, []string{"email/reply-drafts", "email/archive"}, []string{"notes/draft"}},
		{[]string{"find", "-v", "--no-body", "DRAFT   Email"}, []string{"email/reply-drafts"}, []string{"email/archive", "notes/draft"}},
		{[]string{"ls", "-v", "-r", "email reply"}, nil, []string{"email/reply-drafts", "email/archive"}},
	} {
		out, err := runCommand(t, dir, tc.args...)
		if err != nil {
			t.Fatalf("%v: %v\n%s", tc.args, err, out)
		}
		for _, id := range tc.want {
			if !strings.Contains(out, id) {
				t.Errorf("%v missing %s:\n%s", tc.args, id, out)
			}
		}
		for _, id := range tc.deny {
			if strings.Contains(out, id) {
				t.Errorf("%v included %s:\n%s", tc.args, id, out)
			}
		}
	}
}

// A query with no words is no query: ls lists as it would bare, and find asks
// for something to search for, rather than zero terms matching every fiber.
func TestLsWhitespaceQueryIsNoQuery(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	for _, fiber := range []*felt.Felt{
		{ID: "project/open", Name: "Open", Status: felt.StatusOpen, CreatedAt: mustParseTime(t, "2026-04-10T09:00:00Z")},
		{ID: "project/closed", Name: "Closed", Status: felt.StatusClosed, CreatedAt: mustParseTime(t, "2026-04-10T09:00:00Z")},
	} {
		if err := storage.Write(fiber); err != nil {
			t.Fatalf("Write(%s) error: %v", fiber.ID, err)
		}
	}

	bare, err := runCommand(t, dir, "ls", "-j")
	if err != nil {
		t.Fatalf("ls -j: %v\n%s", err, bare)
	}
	blank, err := runCommand(t, dir, "ls", "-j", "   ")
	if err != nil {
		t.Fatalf("ls -j blank: %v\n%s", err, blank)
	}
	if blank != bare {
		t.Fatalf("whitespace query listed\n%s\nwant the bare listing\n%s", blank, bare)
	}
	if strings.Contains(blank, "project/closed") {
		t.Fatalf("whitespace query listed a closed fiber:\n%s", blank)
	}
	if out, err := runCommand(t, dir, "find", "  "); err == nil || !strings.Contains(err.Error()+out, "something to search for") {
		t.Fatalf("find with a whitespace query = %v\n%s, want the needs-a-query error", err, out)
	}
}

// A fiber directory with a report.html sibling surfaces report_path (absolute,
// pointing at that sibling); a fiber without one omits/empties the field. Both
// the plain walk and the --json-field projection must agree.
func TestLsJSONReportPath(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	for _, fiber := range []*felt.Felt{
		{ID: "project/reported", Name: "Reported", Status: felt.StatusOpen, CreatedAt: mustParseTime(t, "2026-04-10T09:00:00Z")},
		{ID: "project/plain", Name: "Plain", Status: felt.StatusOpen, CreatedAt: mustParseTime(t, "2026-04-10T09:00:00Z")},
	} {
		if err := storage.Write(fiber); err != nil {
			t.Fatalf("Write(%s) error: %v", fiber.ID, err)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, ".felt", "project", "reported", "report.html"), []byte("<html>old</html>"), 0644); err != nil {
		t.Fatalf("writing report.html: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".felt", "project", "reported", "artifact.html"), []byte("<html>fallback</html>"), 0644); err != nil {
		t.Fatalf("writing artifact.html: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".felt", "project", "reported", "tapestry.html"), []byte("<html>new</html>"), 0644); err != nil {
		t.Fatalf("writing tapestry.html: %v", err)
	}

	out, err := runCommand(t, dir, "ls", "-j", "--json-field", "id,report_path")
	if err != nil {
		t.Fatalf("ls -j --json-field id,report_path: %v\n%s", err, out)
	}

	var rows []map[string]any
	if err := json.Unmarshal([]byte(out), &rows); err != nil {
		t.Fatalf("unmarshal: %v\n%s", err, out)
	}

	byID := make(map[string]map[string]any, len(rows))
	for _, row := range rows {
		byID[row["id"].(string)] = row
	}

	reported, ok := byID["project/reported"]
	if !ok {
		t.Fatalf("missing project/reported in %v", rows)
	}
	wantSuffix := filepath.Join("project", "reported", "tapestry.html")
	gotPath, _ := reported["report_path"].(string)
	if !strings.HasSuffix(gotPath, wantSuffix) {
		t.Fatalf("report_path = %q, want suffix %q", gotPath, wantSuffix)
	}

	plain, ok := byID["project/plain"]
	if !ok {
		t.Fatalf("missing project/plain in %v", rows)
	}
	if _, present := plain["report_path"]; present {
		t.Fatalf("project/plain unexpectedly has report_path: %v", plain)
	}

	// Full --json output (no field projection) carries the same contract.
	out, err = runCommand(t, dir, "ls", "-j")
	if err != nil {
		t.Fatalf("ls -j: %v\n%s", err, out)
	}
	if !strings.Contains(out, `"report_path"`) {
		t.Fatalf("full --json output missing report_path key:\n%s", out)
	}
}

// A query naming a directory fiber matches its whole subtree by slug. The
// ancestor stands in for its descendants with a count; -v restores the flat
// listing; --json stays uncollapsed for the daemon and hook consumers.
func TestLsCollapsesMatchesUnderMatchingAncestor(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	created := mustParseTime(t, "2026-04-10T09:00:00Z")
	for _, fiber := range []*felt.Felt{
		{ID: "portolan/swarm", Name: "Swarm", CreatedAt: created},
		{ID: "portolan/swarm/hex-grid", Name: "Hex grid", CreatedAt: created},
		{ID: "portolan/swarm/hex-grid/tiling", Name: "Tiling", CreatedAt: created},
		{ID: "elsewhere/swarm-notes", Name: "Swarm notes", CreatedAt: created},
	} {
		if err := storage.Write(fiber); err != nil {
			t.Fatalf("Write(%s) error: %v", fiber.ID, err)
		}
	}

	out, err := runCommand(t, dir, "ls", "swarm")
	if err != nil {
		t.Fatalf("ls swarm: %v\n%s", err, out)
	}
	if strings.Contains(out, "hex-grid") {
		t.Fatalf("descendants not collapsed:\n%s", out)
	}
	if !strings.Contains(out, "(+2 matching descendants; -v to expand)") {
		t.Fatalf("missing collapse annotation:\n%s", out)
	}
	// A match whose ancestors don't match is listed as before.
	if !strings.Contains(out, "elsewhere/swarm-notes") {
		t.Fatalf("unrelated match dropped:\n%s", out)
	}

	// Re-arm: cobra's per-flag Changed state must not leak between invocations.

	out, err = runCommand(t, dir, "ls", "-v", "swarm")
	if err != nil {
		t.Fatalf("ls -v swarm: %v\n%s", err, out)
	}
	for _, want := range []string{"portolan/swarm", "portolan/swarm/hex-grid", "portolan/swarm/hex-grid/tiling", "elsewhere/swarm-notes"} {
		if !strings.Contains(out, want) {
			t.Fatalf("-v dropped %s:\n%s", want, out)
		}
	}
	if strings.Contains(out, "matching descendants") {
		t.Fatalf("-v should not annotate:\n%s", out)
	}

	out, err = runCommand(t, dir, "ls", "-j", "swarm")
	if err != nil {
		t.Fatalf("ls -j swarm: %v\n%s", err, out)
	}
	var rows []map[string]any
	if err := json.Unmarshal([]byte(out), &rows); err != nil {
		t.Fatalf("unmarshal: %v\n%s", err, out)
	}
	if len(rows) != 4 {
		t.Fatalf("--json collapsed results: got %d rows, want 4\n%s", len(rows), out)
	}
}

// An exact match is the likeliest target of the query, so it survives collapse
// even when an ancestor also matches.
func TestLsCollapseKeepsExactMatch(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	created := mustParseTime(t, "2026-04-10T09:00:00Z")
	for _, fiber := range []*felt.Felt{
		{ID: "swarm-tools", Name: "Swarm tools", CreatedAt: created},
		{ID: "swarm-tools/swarm", Name: "Swarm", CreatedAt: created},
	} {
		if err := storage.Write(fiber); err != nil {
			t.Fatalf("Write(%s) error: %v", fiber.ID, err)
		}
	}

	out, err := runCommand(t, dir, "ls", "swarm")
	if err != nil {
		t.Fatalf("ls swarm: %v\n%s", err, out)
	}
	if !strings.Contains(out, "swarm-tools/swarm") {
		t.Fatalf("exact match suppressed by collapse:\n%s", out)
	}
	if strings.Contains(out, "matching descendant") {
		t.Fatalf("exact match should not be counted as collapsed:\n%s", out)
	}
}

// A search widens past open+active so untracked fibers can match, but closed
// matches are counted rather than printed — a store holds far more finished
// work than live work.
func TestLsQueryHidesClosedBehindHint(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	created := mustParseTime(t, "2026-04-10T09:00:00Z")
	closedAt := mustParseTime(t, "2026-04-11T09:00:00Z")
	for _, fiber := range []*felt.Felt{
		{ID: "shear-live", Name: "Shear live", Status: felt.StatusOpen, CreatedAt: created},
		{ID: "shear-untracked", Name: "Shear untracked", CreatedAt: created},
		{ID: "shear-done", Name: "Shear done", Status: felt.StatusClosed, CreatedAt: created, ClosedAt: &closedAt},
		{ID: "shear-also-done", Name: "Shear also done", Status: felt.StatusClosed, CreatedAt: created, ClosedAt: &closedAt},
	} {
		if err := storage.Write(fiber); err != nil {
			t.Fatalf("Write(%s) error: %v", fiber.ID, err)
		}
	}

	out, err := runCommand(t, dir, "ls", "shear")
	if err != nil {
		t.Fatalf("ls shear: %v\n%s", err, out)
	}
	// Untracked fibers still match — the widening that a filter triggers is
	// unchanged apart from closed.
	for _, want := range []string{"shear-live", "shear-untracked"} {
		if !strings.Contains(out, want) {
			t.Fatalf("ls shear dropped %s:\n%s", want, out)
		}
	}
	if strings.Contains(out, "shear-done") || strings.Contains(out, "shear-also-done") {
		t.Fatalf("closed matches printed:\n%s", out)
	}
	if !strings.Contains(out, "(+2 closed — add -s closed)") {
		t.Fatalf("missing closed hint:\n%s", out)
	}

	// Re-arm: cobra's per-flag Changed state must not leak between invocations.

	out, err = runCommand(t, dir, "ls", "-s", "closed", "shear")
	if err != nil {
		t.Fatalf("ls -s closed shear: %v\n%s", err, out)
	}
	if !strings.Contains(out, "shear-done") {
		t.Fatalf("-s closed did not restore closed matches:\n%s", out)
	}
	if strings.Contains(out, "add -s closed") {
		t.Fatalf("explicit -s should not print the hint:\n%s", out)
	}

	out, err = runCommand(t, dir, "ls", "-s", "all", "shear")
	if err != nil {
		t.Fatalf("ls -s all shear: %v\n%s", err, out)
	}
	for _, want := range []string{"shear-live", "shear-untracked", "shear-done", "shear-also-done"} {
		if !strings.Contains(out, want) {
			t.Fatalf("-s all dropped %s:\n%s", want, out)
		}
	}

	// -n ranks by closed-at: it exists to surface recently finished work, so it
	// lists every status.

	out, err = runCommand(t, dir, "ls", "-n", "10")
	if err != nil {
		t.Fatalf("ls -n 10: %v\n%s", err, out)
	}
	if !strings.Contains(out, "shear-done") {
		t.Fatalf("-n suppressed closed:\n%s", out)
	}

	// --json is the wire the daemon poll, the hook, and the board read: it must
	// still carry every status the filter widened to.

	out, err = runCommand(t, dir, "ls", "-j", "shear")
	if err != nil {
		t.Fatalf("ls -j shear: %v\n%s", err, out)
	}
	var rows []map[string]any
	if err := json.Unmarshal([]byte(out), &rows); err != nil {
		t.Fatalf("unmarshal: %v\n%s", err, out)
	}
	if len(rows) != 4 {
		t.Fatalf("--json dropped closed rows: got %d, want 4\n%s", len(rows), out)
	}
}

// Closed suppression runs before the containment collapse, so a collapsed
// ancestor's count describes lines that would actually have printed.
func TestLsCollapseCountExcludesSuppressedClosed(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	created := mustParseTime(t, "2026-04-10T09:00:00Z")
	closedAt := mustParseTime(t, "2026-04-11T09:00:00Z")
	for _, fiber := range []*felt.Felt{
		{ID: "portolan/swarm", Name: "Swarm", Status: felt.StatusOpen, CreatedAt: created},
		{ID: "portolan/swarm/hex-grid", Name: "Hex grid", Status: felt.StatusOpen, CreatedAt: created},
		{ID: "portolan/swarm/tiling", Name: "Tiling", Status: felt.StatusClosed, CreatedAt: created, ClosedAt: &closedAt},
	} {
		if err := storage.Write(fiber); err != nil {
			t.Fatalf("Write(%s) error: %v", fiber.ID, err)
		}
	}

	out, err := runCommand(t, dir, "ls", "swarm")
	if err != nil {
		t.Fatalf("ls swarm: %v\n%s", err, out)
	}
	if !strings.Contains(out, "(+1 matching descendant; -v to expand)") {
		t.Fatalf("collapse count should exclude the suppressed closed descendant:\n%s", out)
	}
	if !strings.Contains(out, "(+1 closed — add -s closed)") {
		t.Fatalf("missing closed hint:\n%s", out)
	}
}

func TestTreeDepthLimit(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	created := mustParseTime(t, "2026-04-10T09:00:00Z")
	for _, fiber := range []*felt.Felt{
		{ID: "project", Name: "Project", CreatedAt: created},
		{ID: "project/alpha", Name: "Alpha", CreatedAt: created},
		{ID: "project/alpha/deep", Name: "Deep", CreatedAt: created},
		{ID: "project/alpha/deep/deeper", Name: "Deeper", CreatedAt: created},
	} {
		if err := storage.Write(fiber); err != nil {
			t.Fatalf("Write(%s) error: %v", fiber.ID, err)
		}
	}

	out, err := runCommand(t, dir, "tree", "-L", "1")
	if err != nil {
		t.Fatalf("tree -L 1: %v\n%s", err, out)
	}
	if !strings.Contains(out, "alpha") {
		t.Fatalf("tree -L 1 dropped direct child:\n%s", out)
	}
	if strings.Contains(out, "deeper") {
		t.Fatalf("tree -L 1 showed depth 2:\n%s", out)
	}
	if !strings.Contains(out, "… (2 more below)") {
		t.Fatalf("missing elision indicator:\n%s", out)
	}

	full, err := runCommand(t, dir, "tree")
	if err != nil {
		t.Fatalf("tree: %v\n%s", err, full)
	}
	if !strings.Contains(full, "deeper") {
		t.Fatalf("unflagged tree truncated:\n%s", full)
	}
	if strings.Contains(full, "more below") {
		t.Fatalf("unflagged tree showed elision indicator:\n%s", full)
	}
}

// tree --json nests every descendant under its parent, extra fields included.
func TestTreeJSONNestsChildren(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	for _, id := range []string{"project", "project/alpha", "project/alpha/deep", "project/beta"} {
		if err := storage.Write(&felt.Felt{ID: id, Name: id}); err != nil {
			t.Fatal(err)
		}
	}
	if out, err := runCommand(t, dir, "edit", "project/alpha", "--set", "stage=draft"); err != nil {
		t.Fatalf("edit: %v\n%s", err, out)
	}
	out, err := runCommand(t, dir, "tree", "--json")
	if err != nil {
		t.Fatalf("tree --json: %v\n%s", err, out)
	}
	type node struct {
		ID       string `json:"id"`
		Stage    string `json:"stage"`
		Children []node `json:"children"`
	}
	var roots []node
	if err := json.Unmarshal([]byte(out), &roots); err != nil {
		t.Fatal(err)
	}
	want := []node{{ID: "project", Children: []node{
		{ID: "project/alpha", Stage: "draft", Children: []node{{ID: "project/alpha/deep"}}},
		{ID: "project/beta"},
	}}}
	if !reflect.DeepEqual(roots, want) {
		t.Fatalf("tree --json = %+v\nwant %+v", roots, want)
	}
}

// --unreadable lists a file the walk cannot read in place of its fiber, by
// id, canonical path and parse error, through filters, projections and
// --ids-from alike; without the flag the JSON holds fibers only.
func TestLsJSONUnreadableRows(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	if err := storage.Write(&felt.Felt{ID: "fine", Name: "Fine"}); err != nil {
		t.Fatal(err)
	}
	broken := filepath.Join(dir, ".felt", "hub", "hub.md")
	if err := os.MkdirAll(filepath.Dir(broken), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(broken, []byte("---\nname: Hub\nshuttle:\n  kind: oneshot\noutcome: 'the chair's notes'\n---\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	canonical, err := filepath.EvalSymlinks(broken)
	if err != nil {
		t.Fatal(err)
	}
	ids := filepath.Join(t.TempDir(), "ids")
	if err := os.WriteFile(ids, []byte("hub\nfine\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{
		{"ls", "-j", "-s", "all", "--unreadable"},
		{"ls", "-j", "-s", "all", "--unreadable", "--any", "field:shuttle", "--json-field", "id,name"},
		{"ls", "-j", "--unreadable", "--ids-from", ids},
		{"ls", "-j", "-s", "all", "--unreadable", "--has-field", "shuttle"},
	} {
		out, err := runCommand(t, dir, args...)
		if err != nil {
			t.Fatalf("%v: %v\n%s", args, err, out)
		}
		var rows []map[string]any
		if err := json.Unmarshal([]byte(out), &rows); err != nil {
			t.Fatalf("%v: %v\n%s", args, err, out)
		}
		var found map[string]any
		for _, row := range rows {
			if row["unreadable"] != nil {
				found = row
			}
		}
		if found == nil || found["id"] != "hub" || found["path"] != canonical || !strings.Contains(found["unreadable"].(string), "yaml") || strings.Contains(found["unreadable"].(string), "reading file") {
			t.Fatalf("%v: unreadable row = %v\n%s", args, found, out)
		}
	}
	out, err := runCommand(t, dir, "ls", "-j", "-s", "all")
	if err != nil || strings.Contains(out, "unreadable") {
		t.Fatalf("plain listing: %v\n%s", err, out)
	}
	if _, err := runCommand(t, dir, "ls", "--unreadable"); err == nil {
		t.Fatal("--unreadable without --json was accepted")
	}
}
