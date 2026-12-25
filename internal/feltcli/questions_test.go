package feltcli

import (
	"os"
	"strings"
	"testing"

	"github.com/cailmdaley/felt/internal/felt"
)

const breadQuestion = "Why does the bread collapse after it leaves the oven?"

// mustFelt runs one felt invocation that has to succeed and returns its
// stdout and stderr.
func mustFelt(t *testing.T, dir string, args ...string) (stdout, stderr string) {
	t.Helper()
	stdout, stderr, err := executeCLI(t, dir, args...)
	if err != nil {
		t.Fatalf("felt %s: %v\n%s", strings.Join(args, " "), err, stderr)
	}
	return stdout, stderr
}

func wantIn(t *testing.T, got string, parts ...string) {
	t.Helper()
	for _, part := range parts {
		if !strings.Contains(got, part) {
			t.Fatalf("missing %q in:\n%s", part, got)
		}
	}
}

// TestTriedNamesWhoeverAsks follows an answer home: one note asks, another
// answers, and felt names the asker and the live work that keeps it, on the
// attempt itself and wherever the asking note is read.
func TestTriedNamesWhoeverAsks(t *testing.T) {
	t.Parallel()
	dir, _ := newStore(t)
	mustFelt(t, dir, "add", "bakery", "Bakery")
	mustFelt(t, dir, "add", "bakery/orchestrator", "Bakery desk", "-s", "active", "-R", "baker/sam")
	mustFelt(t, dir, "add", "bakery/rye", "Rye trials", "-o", "Half the loaves fell")
	mustFelt(t, dir, "add", "ovens/steam", "Steam", "-o", "Venting at 20 minutes holds the crumb")

	out, _ := mustFelt(t, dir, "asks", "bakery/rye", breadQuestion)
	wantIn(t, out, "bakery/rye asks: "+breadQuestion)
	out, _ = mustFelt(t, dir, "questions", "--open")
	wantIn(t, out, breadQuestion, "asked by bakery/rye")

	out, _ = mustFelt(t, dir, "tried", "ovens/steam", breadQuestion, "Lower the oven", "--answered", "no", "--how", "It fell at 190 degrees too.")
	wantIn(t, out, "The question stays open", "--answered yes")
	if strings.Contains(out, "Waiting") {
		t.Fatalf("an attempt that did nothing for the question sent somebody word:\n%s", out)
	}
	out, _ = mustFelt(t, dir, "tried", "ovens/steam", breadQuestion, "Vent the steam", "--answered", "yes", "--at", "2026-03-14")
	wantIn(t, out, "Waiting for this", "bakery/rye", "kept by bakery/orchestrator @baker/sam")

	out, _ = mustFelt(t, dir, "show", "bakery/rye")
	wantIn(t, out, "Asks:     "+breadQuestion, "ovens/steam: 2026-03-14  yes     Vent the steam. Venting at 20 minutes")
	if strings.Contains(out, "Frontmatter:") {
		t.Fatalf("show printed the lines twice:\n%s", out)
	}
	out, _ = mustFelt(t, dir, "show", "ovens/steam", "-d", "summary")
	wantIn(t, out, "Tried:    "+breadQuestion+"  2026-03-14  yes     Vent the steam")

	out, _ = mustFelt(t, dir, "questions", breadQuestion)
	wantIn(t, out, "answered, 2 tried", "Lower the oven. It fell", "Asked by:", "bakery/rye")
	if out, _ = mustFelt(t, dir, "questions", "--open"); strings.Contains(out, breadQuestion) {
		t.Fatalf("an answered question is listed as open:\n%s", out)
	}
}

func TestNearCopyOfAQuestionIsShownAndNotFiled(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	mustFelt(t, dir, "add", "a", "A")
	mustFelt(t, dir, "add", "b", "B")
	mustFelt(t, dir, "asks", "a", breadQuestion)

	near := "Does the bread collapse in the oven?"
	for _, args := range [][]string{
		{"asks", "b", near},
		{"tried", "b", near, "Wait", "--answered", "no", "--how", "It fell."},
	} {
		if _, _, err := executeCLI(t, dir, args...); err == nil || !strings.Contains(err.Error(), breadQuestion) {
			t.Fatalf("felt %v: want a refusal that shows the question on file, got %v", args, err)
		}
	}
	if f := mustRead(t, storage, "b"); len(f.ExtraFields) != 0 {
		t.Fatalf("a refused line was filed: %v", f.ExtraFieldsYAML())
	}

	// The same words in another case or with other endings are that question.
	mustFelt(t, dir, "asks", "b", "Why did the breads collapse after leaving the oven?", "--new")
	mustFelt(t, dir, "asks", "b", "why does the bread collapse, after it leaves the oven?")
	mustFelt(t, dir, "asks", "b", near, "--new")
	asks := mustRead(t, storage, "b").Asks()
	if len(asks) != 3 || asks[1] != breadQuestion || asks[2] != near {
		t.Fatalf("asks = %q", asks)
	}

	// An answer mistaken for a question, or two arguments swapped, files nothing.
	if _, _, err := executeCLI(t, dir, "asks", "b", "The bread collapses"); err == nil {
		t.Fatal("filed a statement as a question")
	}
}

func TestTriedCorrectsItsOwnLine(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	mustFelt(t, dir, "add", "a", "A")
	if _, _, err := executeCLI(t, dir, "tried", "a", breadQuestion, "Wait", "--answered", "yes"); err == nil {
		t.Fatal("a note without an outcome filed an attempt that doesn't say how far it got")
	}
	mustFelt(t, dir, "tried", "a", breadQuestion, "Wait", "--answered", "yes", "--how", "It: held.", "--at", "2026-03-14")
	before := mustRead(t, storage, "a")
	out, _ := mustFelt(t, dir, "tried", "a", breadQuestion, "Wait", "--answered", "partly")
	wantIn(t, out, "Corrected on a")
	after := mustRead(t, storage, "a")
	want := felt.Attempt{Question: breadQuestion, What: "Wait", Answered: "partly", How: "It: held.", At: "2026-03-14"}
	if tried := after.Tried(); len(tried) != 1 || tried[0] != want {
		t.Fatalf("tried = %+v", tried)
	}
	if !before.UpdatedAt.Equal(*after.UpdatedAt) {
		t.Fatal("filing a line moved the note's own date")
	}
}

func TestQuestionsRenameMergesInEveryStore(t *testing.T) {
	t.Parallel()
	loomProj, subProj := newCrossStoreFixture(t)
	mustFelt(t, subProj, "asks", "debug", breadQuestion)
	mustFelt(t, subProj, "asks", "debug", "What makes a loaf fall?")
	mustFelt(t, loomProj, "tried", "commons", "What makes a loaf fall?", "Wait", "--answered", "partly", "--how", "Less.")

	out, _ := mustFelt(t, subProj, "questions", "--rename", "what makes a loaf fall", breadQuestion)
	wantIn(t, out, "Changed 2 notes", "on file already")
	out, _ = mustFelt(t, subProj, "questions", "--json")
	if strings.Count(out, `"question"`) != 1 {
		t.Fatalf("want one question after the merge:\n%s", out)
	}
	wantIn(t, out, breadQuestion, `"note": "commons"`, `"debug"`)
	if asks := mustRead(t, felt.NewStorage(subProj), "debug").Asks(); len(asks) != 1 {
		t.Fatalf("the merged question is asked twice: %q", asks)
	}
}

func TestFilingAsksForLines(t *testing.T) {
	t.Parallel()
	dir, _ := newStore(t)
	mustFelt(t, dir, "add", "rye", "Rye")
	mustFelt(t, dir, "asks", "rye", breadQuestion)

	stdout, stderr := mustFelt(t, dir, "add", "oven", "Bread collapses after leaving a hot oven", "-o", "Vent it")
	if stdout != "oven\n" {
		t.Fatalf("add's stdout is the new id alone, got %q", stdout)
	}
	wantIn(t, stderr, "felt tried oven", "felt asks oven", breadQuestion)
	_, stderr = mustFelt(t, dir, "edit", "oven", "-o", "Vent it early")
	wantIn(t, stderr, "felt tried oven")

	for _, args := range [][]string{
		{"edit", "oven", "-o", "Vent it early"}, // the same conclusion
		{"edit", "oven", "-t", "crumb"},
		{"add", "todo", "Buy flour", "-s", "open"}, // nothing tried yet
	} {
		if _, stderr = mustFelt(t, dir, args...); strings.Contains(stderr, "felt tried") {
			t.Fatalf("felt %v asked for lines:\n%s", args, stderr)
		}
	}
}

// TestLinesWrittenByHand: a file somebody edits may spell an entry any way YAML
// allows; what doesn't read is reported by check and still shown.
func TestLinesWrittenByHand(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	mustFelt(t, dir, "add", "a", "A")
	raw, err := os.ReadFile(storage.Path("a"))
	if err != nil {
		t.Fatal(err)
	}
	lines := "tried:\n    # by hand\n    - {question: \"" + breadQuestion + "\", what: Wait, answered: maybe, at: 2026-03-14}\n    - what: Nothing asked\nasks:\n    - Is it: the flour?\n---\n"
	text := strings.Replace(string(raw), "\n---\n", "\n"+lines, 1)
	if err := os.WriteFile(storage.Path("a"), []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
	out, _ := mustFelt(t, dir, "check")
	wantIn(t, out, `tried[0]: answered must be yes, partly or no, got "maybe"`, "tried[1]: needs a question", "asks[0]: is not a question")
	out, _ = mustFelt(t, dir, "show", "a")
	wantIn(t, out, "2026-03-14  maybe", "Nothing asked", "the flour?")
	mustFelt(t, dir, "tried", "a", breadQuestion, "Wait", "--answered", "no", "--how", "Fell.")
	if tried := mustRead(t, storage, "a").Tried(); len(tried) != 1 || tried[0].Answered != "no" || tried[0].At != "2026-03-14" {
		t.Fatalf("tried = %+v", tried)
	}
}
