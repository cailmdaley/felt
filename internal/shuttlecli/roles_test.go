package shuttlecli

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/cailmdaley/felt/internal/felt"
)

func TestShuttleRolesSharedNamespace(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	loomDir, project := newCrossStoreFixture(t)
	loom := felt.NewStorage(loomDir)
	for _, f := range []*felt.Felt{
		{ID: "roles", Name: "Offices"},
		{ID: "roles/editor", Name: "Editor", Outcome: "Keeps text true."},
		{ID: "roles/editor/guide", Name: "Not an office"},
		{ID: "roles/warden", Name: "Warden"},
	} {
		if err := loom.Write(f); err != nil {
			t.Fatal(err)
		}
	}
	local := felt.NewStorage(project)
	if err := local.Write(&felt.Felt{ID: "roles/shadow", Name: "Project shadow"}); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{loomDir, project} {
		out, err := runIn(t, env, dir, "roles", "--json")
		if err != nil {
			t.Fatal(err)
		}
		var records []map[string]string
		if err := json.Unmarshal([]byte(out), &records); err != nil {
			t.Fatal(err)
		}
		if len(records) != 2 || records[0]["slug"] != "editor" || records[0]["name"] != "Editor" || records[0]["outcome"] != "Keeps text true." || records[1]["slug"] != "warden" || records[0]["id"] != "roles/editor" || len(records[0]) != 4 {
			t.Fatalf("roles: %s", out)
		}
	}
	out, err := runIn(t, env, project, "roles")
	if err != nil || !strings.Contains(out, "editor\tEditor\tKeeps text true.") {
		t.Fatalf("text: %s %v", out, err)
	}
}

func TestShuttleRolesEmptyJSON(t *testing.T) {
	t.Parallel()
	dir, _ := newStore(t)
	out, err := runIn(t, testEnv(t), dir, "roles", "--json")
	if err != nil || strings.TrimSpace(out) != "[]" {
		t.Fatalf("%q %v", out, err)
	}
}

func TestShuttleRoleNewSharedCharter(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	loomDir, project := newCrossStoreFixture(t)
	local := felt.NewStorage(project)
	loom := felt.NewStorage(loomDir)
	seedShuttleRole(t, local, "hub", felt.StatusOpen, oneshot(), nil)
	before := mustRead(t, local, "hub")
	if out, err := runIn(t, env, project, "role", "hub", "editor", "--new", "Office editor"); err != nil {
		t.Fatalf("%s: %v", out, err)
	}
	charter := mustRead(t, loom, "roles/editor")
	if !slices.Contains(charter.Tags, "role") {
		t.Fatalf("charter lacks the role tag that `felt find -t role` lists: %v", charter.Tags)
	}
	if charter.Name != "Office editor" || !strings.Contains(charter.Body, before.Name) || !strings.Contains(charter.Body, "holders grow this charter") {
		t.Fatalf("charter: %+v", charter)
	}
	if _, err := os.Stat(local.Path("roles/editor")); !os.IsNotExist(err) {
		t.Fatalf("created project-local charter: %v", err)
	}
	if b := officeOf(t, local, "hub"); b.Role != "editor" || b.Seat {
		t.Fatalf("block: %+v", b)
	}
	if mustRead(t, local, "hub").Status != before.Status {
		t.Fatal("changed lifecycle")
	}
	data, err := os.ReadFile(loom.Path("roles/editor"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := runIn(t, env, project, "role", "hub", "editor", "--new", "Replacement"); err != nil {
		t.Fatal(err)
	}
	after, _ := os.ReadFile(loom.Path("roles/editor"))
	if string(data) != string(after) {
		t.Fatal("rewrote existing charter")
	}
}

func TestShuttleRoleNewValidatesBeforeCreation(t *testing.T) {
	t.Parallel()
	dir, st := newStore(t)
	env := testEnv(t)
	seedShuttleRole(t, st, "hub", felt.StatusOpen, oneshot(), nil)
	before, _ := os.ReadFile(st.Path("hub"))
	for _, args := range [][]string{
		{"role", "hub", "../escape", "--new", "Escape"},
		{"role", "hub", "roles/editor", "--new", "Editor"},
		{"role", "hub", "Bad", "--new", "Bad"},
		{"role", "hub", "bad--slug", "--new", "Bad"},
		{"role", "hub", "editor", "--new", " "},
		{"role", "hub", "--clear", "--new", "Editor"},
		{"role", "missing", "editor", "--new", "Editor"},
		{"role", "hub", "editor"},
	} {
		if _, err := runIn(t, env, dir, args...); err == nil {
			t.Fatalf("accepted %v", args)
		}
	}
	if _, err := runIn(t, env, dir, "role", "hub", "Bad_Office", "--new", "Bad"); err == nil || !strings.Contains(err.Error(), `slug "Bad_Office" is not lowercase letters, digits and hyphens; use "bad-office"`) {
		t.Fatalf("role --new refusal does not name the conforming slug: %v", err)
	}
	after, _ := os.ReadFile(st.Path("hub"))
	if string(before) != string(after) {
		t.Fatal("changed constitution")
	}
	charters, _, err := st.RoleCharters()
	if err != nil || len(charters) != 0 {
		t.Fatalf("created charter: %+v %v", charters, err)
	}
}

func TestShuttleRoleNewPreservesMalformedCharter(t *testing.T) {
	t.Parallel()
	for _, layout := range []string{"directory", "mounted-bare"} {
		t.Run(layout, func(t *testing.T) {
			dir, st := newStore(t)
			seedShuttleRole(t, st, "hub", felt.StatusOpen, oneshot(), nil)
			if layout == "mounted-bare" {
				if err := os.Symlink(t.TempDir(), filepath.Join(dir, ".felt", "roles")); err != nil {
					t.Fatal(err)
				}
			}
			charterPath := st.Path("roles/editor")
			if layout == "mounted-bare" {
				charterPath = filepath.Join(dir, ".felt", "roles", "editor.md")
			}
			if err := os.MkdirAll(filepath.Dir(charterPath), 0755); err != nil {
				t.Fatal(err)
			}
			malformed := []byte("---\nname: [broken\n---\n\nKeep this charter exactly.\n")
			if err := os.WriteFile(charterPath, malformed, 0644); err != nil {
				t.Fatal(err)
			}
			if st.Path("roles/editor") != charterPath {
				t.Fatal("fixture is not the storage-resolved destination")
			}
			if charters, _, _ := st.RoleCharters(); charters["editor"] != nil {
				t.Fatal("malformed charter unexpectedly indexed")
			}
			before, err := os.ReadFile(st.Path("hub"))
			if err != nil {
				t.Fatal(err)
			}
			if _, err := runIn(t, testEnv(t), dir, "role", "hub", "editor", "--new", "Replacement"); err == nil {
				t.Fatal("accepted malformed existing charter")
			}
			after, err := os.ReadFile(charterPath)
			if err != nil {
				t.Fatal(err)
			}
			if string(after) != string(malformed) {
				t.Fatal("modified malformed charter bytes")
			}
			hub, err := os.ReadFile(st.Path("hub"))
			if err != nil {
				t.Fatal(err)
			}
			if string(hub) != string(before) {
				t.Fatal("modified constitution on refusal")
			}
		})
	}
}

func TestCreateRoleCharterRefusesDestinationErrors(t *testing.T) {
	t.Parallel()
	dir, st := newStore(t)
	// A non-directory ancestor yields ENOTDIR, not a missing charter.
	if err := os.WriteFile(filepath.Join(dir, ".felt", "roles"), []byte("occupied"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := createRoleCharter(st, &felt.Felt{ID: "roles/editor", Name: "Editor"}); err == nil {
		t.Fatal("ignored destination lookup error")
	}
}

func TestCreateRoleCharterSerializesCompetingCreators(t *testing.T) {
	t.Parallel()
	dir, st := newStore(t)
	type result struct {
		name string
		err  error
	}
	results := make(chan result, 2)
	start := make(chan struct{})
	for _, name := range []string{"First", "Second"} {
		go func(name string) {
			<-start
			err := createRoleCharter(felt.NewStorage(dir), &felt.Felt{ID: "roles/editor", Name: name})
			results <- result{name, err}
		}(name)
	}
	close(start)
	var winner string
	for range 2 {
		r := <-results
		if r.err == nil {
			if winner != "" {
				t.Fatal("both competing creations succeeded")
			}
			winner = r.name
		}
	}
	if winner == "" {
		t.Fatal("neither creator succeeded")
	}
	if got := mustRead(t, st, "roles/editor").Name; got != winner {
		t.Fatalf("winner %q was overwritten by %q", winner, got)
	}
}

// A charter may live in a repository linked in at the top of the store:
// <mount>/roles/<slug>. The store's own charter wins a collision, and check
// names the one it hides.
func TestRoleChartersInMounts(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	dir, st := newStore(t)
	shared := felt.NewStorage(t.TempDir())
	if err := shared.Init(); err != nil {
		t.Fatal(err)
	}
	for _, f := range []*felt.Felt{
		{ID: "roles/analyst", Name: "Analyst", Outcome: "Reads the data."},
		{ID: "roles/analyst/sam", Name: "Sam's analyst"},
		{ID: "roles/editor", Name: "Shared editor"},
		{ID: "notes/roles/deep", Name: "Too deep"},
	} {
		if err := shared.Write(f); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(shared.Root(), filepath.Join(st.Root(), "shared")); err != nil {
		t.Fatal(err)
	}
	if err := st.Write(&felt.Felt{ID: "roles/editor", Name: "Editor"}); err != nil {
		t.Fatal(err)
	}

	out, err := runIn(t, env, dir, "roles", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var records []map[string]string
	if err := json.Unmarshal([]byte(out), &records); err != nil {
		t.Fatal(err)
	}
	if len(records) != 2 || records[0]["slug"] != "analyst" || records[0]["id"] != "shared/roles/analyst" ||
		records[1]["slug"] != "editor" || records[1]["id"] != "roles/editor" || records[1]["name"] != "Editor" {
		t.Fatalf("roles: %s", out)
	}

	seedShuttleRole(t, st, "hub", felt.StatusOpen, oneshot(), nil)
	if out, err := runIn(t, env, dir, "role", "hub", "analyst"); err != nil {
		t.Fatalf("%s: %v", out, err)
	}
	if b := officeOf(t, st, "hub"); b.Role != "analyst" {
		t.Fatalf("block: %+v", b)
	}
	if _, err := runIn(t, env, dir, "role", "hub", "deep"); err == nil || !strings.Contains(err.Error(), "<mount>/roles/deep") {
		t.Fatalf("a charter two levels deep was accepted: %v", err)
	}
	out, err = runIn(t, env, dir, "check")
	if err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	if !strings.Contains(out, "shared/roles/editor") || !strings.Contains(out, "shadowed by roles/editor") || strings.Contains(out, "has no charter") {
		t.Fatalf("check:\n%s", out)
	}
}

// The role is the fiber's top-level `role:`. Shuttle writes it there,
// qualifies a bare office with the checkout's felt.person, still reads a
// role left in the shuttle block, and projects the office and the person.
func TestRoleIsTopLevelAndNamesAPerson(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	dir, st := newStore(t)
	for _, args := range [][]string{{"init", "-q"}, {"config", felt.PersonConfigKey, "sam"}} {
		if out, err := exec.Command("git", append([]string{"-C", dir}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	for _, id := range []string{"roles/analyst", "roles/editor"} {
		if err := st.Write(&felt.Felt{ID: id, Name: id}); err != nil {
			t.Fatal(err)
		}
	}
	seedShuttleRole(t, st, "hub", felt.StatusOpen, oneshot(), nil)
	legacy := oneshot()
	legacy["role"] = "editor"
	seedShuttleRole(t, st, "old", felt.StatusOpen, legacy, nil)

	if out, err := runIn(t, env, dir, "role", "hub", "analyst"); err != nil || !strings.Contains(out, "has role analyst/sam") {
		t.Fatalf("%s: %v", out, err)
	}
	hub := mustRead(t, st, "hub")
	if hub.Role != "analyst/sam" || felt.MappingValueNode(hub.ExtraFields["shuttle"], "role") != nil {
		t.Fatalf("role %q, block %v", hub.Role, hub.ExtraFields["shuttle"])
	}
	if _, err := runIn(t, env, dir, "role", "hub", "editor/carol"); err != nil {
		t.Fatal(err)
	}
	if got := mustRead(t, st, "hub").Role; got != "editor/carol" {
		t.Fatalf("two-segment role stored as %q", got)
	}

	projection := func(id string) map[string]any {
		t.Helper()
		out, err := runIn(t, env, dir, "show", "--json", id)
		if err != nil {
			t.Fatal(err)
		}
		var shown map[string]any
		if err := json.Unmarshal([]byte(out), &shown); err != nil {
			t.Fatal(err)
		}
		return shown["shuttle"].(map[string]any)
	}
	if facet := projection("old"); facet["role"] != "editor" || facet["person"] != "editor" {
		t.Fatalf("legacy role projection: %v", facet)
	}
	if facet := projection("hub"); facet["role"] != "editor" || facet["person"] != "carol" {
		t.Fatalf("role projection: %v", facet)
	}

	out, err := runIn(t, env, dir, "check")
	if err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	if !strings.Contains(out, "role is in the shuttle block; `shuttle set old role=editor` moves it") {
		t.Fatalf("check:\n%s", out)
	}
	if _, err := runIn(t, env, dir, "set", "old", "role=editor"); err != nil {
		t.Fatal(err)
	}
	old := mustRead(t, st, "old")
	if old.Role != "editor/sam" || felt.MappingValueNode(old.ExtraFields["shuttle"], "role") != nil {
		t.Fatalf("legacy role not moved: %q", old.Role)
	}
}

// A person's desk is an office like any other: a constitution held at
// `role: sam` in sam's own checkout still needs the charter roles/sam.
func TestCheckAsksADeskForItsCharter(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	dir, st := newStore(t)
	for _, args := range [][]string{{"init", "-q"}, {"config", felt.PersonConfigKey, "sam"}} {
		if out, err := exec.Command("git", append([]string{"-C", dir}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	seedShuttleRole(t, st, "desk", felt.StatusOpen, oneshot(), nil)
	f := mustRead(t, st, "desk")
	f.Role = "sam"
	if err := st.Write(f); err != nil {
		t.Fatal(err)
	}
	out, err := runIn(t, env, dir, "check")
	if err != nil || !strings.Contains(out, `role "sam" has no charter`) {
		t.Fatalf("check without roles/sam: %v\n%s", err, out)
	}
	if err := st.Write(&felt.Felt{ID: "roles/sam", Name: "Sam"}); err != nil {
		t.Fatal(err)
	}
	if out, err := runIn(t, env, dir, "check"); err != nil || strings.Contains(out, "has no charter") {
		t.Fatalf("check with roles/sam: %v\n%s", err, out)
	}
}
