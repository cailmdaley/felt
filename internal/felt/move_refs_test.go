package felt

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// writeFiberFile plants a fiber's markdown exactly as given, so a test can
// see whether a move rewrote a file byte for byte.
func writeFiberFile(t *testing.T, s *Storage, id, content string) {
	t.Helper()
	path := filepath.Join(s.root, filepath.FromSlash(id), filepath.Base(id)+FileExt)
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		t.Fatalf("mkdir %s: %v", id, err)
	}
	if err := os.WriteFile(path, []byte(content), 0644); err != nil {
		t.Fatalf("write %s: %v", id, err)
	}
}

func readFiberFile(t *testing.T, s *Storage, id string) string {
	t.Helper()
	data, err := os.ReadFile(s.Path(id))
	if err != nil {
		t.Fatalf("read %s: %v", id, err)
	}
	return string(data)
}

func fiber(name, body string) string {
	return "---\nid: fixture-" + name + "\nname: " + name + "\n---\n\n" + body + "\n"
}

// newMoveFixture is the store every move test starts from: a, b, a/x with a
// child a/x/y, and a sibling a/xy whose name begins with x.
// breakFiberLock makes locking fiber id fail at once, as an interruption
// between a move's reference rewrites; a held lock would only fail after
// the lock timeout. The returned func mends it.
func breakFiberLock(t *testing.T, s *Storage, id string) (mend func()) {
	t.Helper()
	lock := s.Path(id) + lockSuffix
	if err := os.RemoveAll(lock); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(lock, 0o755); err != nil {
		t.Fatal(err)
	}
	return func() {
		if err := os.Remove(lock); err != nil {
			t.Fatal(err)
		}
	}
}

func newMoveFixture(t *testing.T) *Storage {
	t.Helper()
	_, s := newStore(t)
	for _, id := range []string{"a", "b", "a/x", "a/x/y", "a/xy"} {
		writeFiberFile(t, s, id, fiber(strings.ToUpper(filepath.Base(id)), ""))
	}
	return s
}

func TestMoveRewritePreservesEditAfterPlanning(t *testing.T) {
	t.Parallel()
	s := newMoveFixture(t)
	writeFiberFile(t, s, "c", fiber("C", "See [[a/x]]."))
	all, err := s.List()
	if err != nil {
		t.Fatal(err)
	}
	writes, err := planMoveRewrites(s.root, all, all, nil, "a/x", "b/x")
	if err != nil {
		t.Fatal(err)
	}
	writeFiberFile(t, s, "c", "---\nid: fixture-C\nname: C\nstatus: closed\ncustom: keep\n---\n\nSee [[a/x]].\nConcurrent result and [[a/x/y]].\n")
	for _, w := range writes {
		if err := w.writeJournaled(s, nil, nil); err != nil {
			t.Fatal(err)
		}
	}
	got := readFiberFile(t, s, "c")
	if !strings.Contains(got, "status: closed") || !strings.Contains(got, "Concurrent result and [[b/x/y]].") || !strings.Contains(got, "[[b/x]]") {
		t.Fatalf("move lost concurrent edit:\n%s", got)
	}
}

func TestMoveSubtreeRetriesInterruptedReferenceRewrites(t *testing.T) {
	t.Parallel()
	s := newMoveFixture(t)
	writeFiberFile(t, s, "c", fiber("C", "See [[a/x]]."))
	mend := breakFiberLock(t, s, "c")
	if _, err := s.MoveSubtree("a/x", "b/x"); err == nil {
		t.Fatal("move bypassed locked reference instead of retaining unfinished rewrites")
	}
	mend()
	if _, err := s.MoveSubtree("a/x", "b/x"); err != nil {
		t.Fatalf("retry interrupted move: %v", err)
	}
	if got := readFiberFile(t, s, "c"); !strings.Contains(got, "[[b/x]]") {
		t.Fatalf("unfinished reference: %s", got)
	}
}

func TestMoveRetryDoesNotReinterpretAnAlreadyRewrittenLink(t *testing.T) {
	t.Parallel()
	s := newMoveFixture(t)
	writeFiberFile(t, s, "b/xy", fiber("XY", ""))
	writeFiberFile(t, s, "c", fiber("C", "See [[a/x]]."))
	writeFiberFile(t, s, "d", fiber("D", "See [[a/x]]."))
	mend := breakFiberLock(t, s, "d")
	if _, err := s.MoveSubtree("a/x", "b/x"); err == nil {
		t.Fatal("expected interrupted rewrite")
	}
	// Model a crash after replacement but before its completion receipt.
	data, err := os.ReadFile(s.moveJournalPath())
	if err != nil {
		t.Fatal(err)
	}
	var journal moveJournal
	if err := json.Unmarshal(data, &journal); err != nil {
		t.Fatal(err)
	}
	for i := range journal.Inside.Writes {
		if journal.Inside.Writes[i].ID == "c" {
			journal.Inside.Writes[i].Done = false
		}
	}
	if err := s.writeMoveJournal(&journal); err != nil {
		t.Fatal(err)
	}
	mend()
	if _, err := s.MoveSubtree("a/x", "b/x"); err != nil {
		t.Fatal(err)
	}
	if got := readFiberFile(t, s, "c"); !strings.Contains(got, "[[b/x]]") {
		t.Fatalf("retry reinterpreted the applied link:\n%s", got)
	}
}

func TestMoveSubtreeRewritesBodyLinks(t *testing.T) {
	t.Parallel()
	s := newMoveFixture(t)
	writeFiberFile(t, s, "c", fiber("C", strings.Join([]string{
		"Moved: [[a/x]].",
		"Descendant: [[a/x/y]].",
		"Fragment and label: [[a/x#sec|the prior]].",
		"Markdown: [the prior](a/x/y).",
		"Bare slug: [[x]].",
		"Sibling: [[a/xy]].",
		"Unrelated: [[b]].",
		"Code: `[[a/x]]`.",
		"```",
		"[[a/x/y]]",
		"```",
	}, "\n")))

	result, err := s.MoveSubtree("a/x", "b/x")
	if err != nil {
		t.Fatalf("MoveSubtree: %v", err)
	}
	if want := []string{"c"}; !reflect.DeepEqual(result.Rewritten, want) || len(result.Outside) != 0 {
		t.Fatalf("result = %+v, want Rewritten %v", result, want)
	}

	want := fiber("C", strings.Join([]string{
		"Moved: [[b/x]].",
		"Descendant: [[b/x/y]].",
		"Fragment and label: [[b/x#sec|the prior]].",
		"Markdown: [the prior](b/x/y).",
		"Bare slug: [[x]].",
		"Sibling: [[a/xy]].",
		"Unrelated: [[b]].",
		"Code: `[[a/x]]`.",
		"```",
		"[[a/x/y]]",
		"```",
	}, "\n"))
	if got := readFiberFile(t, s, "c"); got != want {
		t.Fatalf("c.md after move:\n%s\nwant:\n%s", got, want)
	}
}

// A file that needs no change is not written, and a rewritten file keeps its
// frontmatter as written: a hand-made fiber without created-at is never
// stamped with the zero time.
func TestMoveSubtreeWritesOnlyChangedFiles(t *testing.T) {
	t.Parallel()
	s := newMoveFixture(t)
	citing := "---\nid: fixture-C\nname: C\n# a comment felt would not round-trip\nextra: [1, 2]\n---\n\nSee [[a/x]].\n"
	writeFiberFile(t, s, "c", citing)
	untouched := "---\nid: fixture-D\nname: D\n---\n\nSee [[b]] and [[x]].\n"
	writeFiberFile(t, s, "d", untouched)
	movedContent := readFiberFile(t, s, "a/x/y")

	if _, err := s.MoveSubtree("a/x", "b/x"); err != nil {
		t.Fatalf("MoveSubtree: %v", err)
	}

	if got, want := readFiberFile(t, s, "c"), strings.Replace(citing, "[[a/x]]", "[[b/x]]", 1); got != want {
		t.Fatalf("c.md = %q, want %q", got, want)
	}
	if got := readFiberFile(t, s, "d"); got != untouched {
		t.Fatalf("d.md rewritten: %q", got)
	}
	if got := readFiberFile(t, s, "b/x/y"); got != movedContent {
		t.Fatalf("moved fiber rewritten: %q, was %q", got, movedContent)
	}
	for _, id := range []string{"c", "d", "b/x/y"} {
		if strings.Contains(readFiberFile(t, s, id), "created-at") {
			t.Fatalf("%s gained a created-at", id)
		}
	}
}

func TestMarshalOmitsUnsetCreatedAt(t *testing.T) {
	t.Parallel()
	data, err := (&Felt{ID: "c", Name: "C"}).Marshal()
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "created-at") {
		t.Fatalf("Marshal wrote a zero created-at:\n%s", data)
	}
}

// Unnest runs through the same rewrite: a/x promoted to x.
func TestMoveSubtreeUnnestRewritesLinks(t *testing.T) {
	t.Parallel()
	s := newMoveFixture(t)
	writeFiberFile(t, s, "c", fiber("C", "See [[a/x]], [[a/x/y#k]] and [[a/xy]]."))

	if _, err := s.MoveSubtree("a/x", "x"); err != nil {
		t.Fatalf("MoveSubtree: %v", err)
	}
	if got, want := readFiberFile(t, s, "c"), fiber("C", "See [[x]], [[x/y#k]] and [[a/xy]]."); got != want {
		t.Fatalf("c.md = %q, want %q", got, want)
	}
}

// Links inside the moved subtree move with it: a scope-relative link that
// still resolves after the move is left alone, while one reaching back out
// through the old parent is rewritten.
func TestMoveSubtreeRewritesLinksFromInsideTheSubtree(t *testing.T) {
	t.Parallel()
	s := newMoveFixture(t)
	writeFiberFile(t, s, "a/q", fiber("Q", ""))
	writeFiberFile(t, s, "a/x/y", fiber("Y", "Parent [[a/x]], sibling-of-parent [[a/q]], self [[x/y]]."))

	if _, err := s.MoveSubtree("a/x", "b/x"); err != nil {
		t.Fatalf("MoveSubtree: %v", err)
	}
	if got, want := readFiberFile(t, s, "b/x/y"), fiber("Y", "Parent [[b/x]], sibling-of-parent [[a/q]], self [[x/y]]."); got != want {
		t.Fatalf("y.md = %q, want %q", got, want)
	}
}

// A path written relative to a scope keeps that shape when the destination is
// still under the same scope.
func TestMoveSubtreeKeepsScopeRelativeSpelling(t *testing.T) {
	t.Parallel()
	_, s := newStore(t)
	for _, id := range []string{"p", "p/a", "p/a/x", "p/b", "p/c", "q"} {
		writeFiberFile(t, s, id, fiber(id, ""))
	}
	// Two x's anywhere in the store, so neither the unique-suffix nor the
	// basename rescue can carry a stale `a/x`.
	writeFiberFile(t, s, "q/x", fiber("other x", ""))
	writeFiberFile(t, s, "p/c", fiber("C", "See [[a/x]]."))

	if _, err := s.MoveSubtree("p/a/x", "p/b/x"); err != nil {
		t.Fatalf("MoveSubtree: %v", err)
	}
	if got, want := readFiberFile(t, s, "p/c"), fiber("C", "See [[b/x]]."); got != want {
		t.Fatalf("c.md = %q, want %q", got, want)
	}
}

func TestExtractBodyRefsAgreesWithRewrite(t *testing.T) {
	t.Parallel()
	body := "[[one]] `[[code]]` [t](two#f) ```\n[[fenced]]\n``` [[three#s|label]] [`four`](four) `[x](not)`"
	var seen []string
	out, changed := rewriteBodyRefs(body, nil, func(target string) (string, bool) {
		seen = append(seen, target)
		return strings.ToUpper(target), true
	})
	if !changed {
		t.Fatal("the rewrite reported no change")
	}
	var extracted []string
	for _, ref := range ExtractBodyRefs(body) {
		extracted = append(extracted, ref.Target)
	}
	if want := []string{"two", "four", "one", "three"}; !reflect.DeepEqual(extracted, want) || !reflect.DeepEqual(seen, []string{"one", "two", "three", "four"}) {
		t.Fatalf("extracted %v, rewrite saw %v", extracted, seen)
	}
	if want := "[[ONE]] `[[code]]` [t](TWO#f) ```\n[[fenced]]\n``` [[THREE#s|label]] [`four`](FOUR) `[x](not)`"; out != want {
		t.Fatalf("rewritten = %q, want %q", out, want)
	}
}

func TestCheckWarnsOnStalePathLink(t *testing.T) {
	t.Parallel()
	felts := []*Felt{
		{ID: "b", Name: "B"},
		{ID: "b/x", Name: "X"},
		{ID: "c", Name: "C", Body: "Stale [[a/x]], correct [[b/x]], bare [[x]]."},
	}
	issues := checkFelts(felts, nil)
	if len(issues) != 1 {
		t.Fatalf("issues = %+v, want exactly the stale path", issues)
	}
	issue := issues[0]
	if issue.Level != CheckLevelWarning || issue.FiberID != "c" || issue.Path != "body" ||
		!strings.Contains(issue.Message, `"a/x"`) || !strings.Contains(issue.Message, "b/x") {
		t.Fatalf("issue = %+v", issue)
	}
}

func TestCheckWarnsOnStalePathDataFlowRef(t *testing.T) {
	t.Parallel()
	consumer := &Felt{ID: "c", Name: "C"}
	mustExtra(t, consumer, "inputs", []map[string]any{{"id": "in", "from": "a/x"}})
	issues := checkFelts([]*Felt{{ID: "b", Name: "B"}, {ID: "b/x", Name: "X"}, consumer}, nil)
	if len(issues) != 1 || issues[0].Level != CheckLevelWarning || issues[0].Path != "inputs.in.from" {
		t.Fatalf("issues = %+v, want one stale-path warning on inputs.in.from", issues)
	}
}

// A top-level fiber's bare slug is its full path, but nesting it leaves the
// slug resolving by path (it is still unique), so the link stays as written.
func TestMoveSubtreeLeavesTopLevelBareSlugThatStillResolves(t *testing.T) {
	t.Parallel()
	s := newMoveFixture(t)
	writeFiberFile(t, s, "solo", fiber("Solo", ""))
	citing := fiber("C", "See [[solo]] and [[solo#k|it]].")
	writeFiberFile(t, s, "c", citing)

	result, err := s.MoveSubtree("solo", "b/solo")
	if err != nil {
		t.Fatalf("MoveSubtree: %v", err)
	}
	if len(result.Rewritten) != 0 || readFiberFile(t, s, "c") != citing {
		t.Fatalf("rewritten %v; c.md = %q", result.Rewritten, readFiberFile(t, s, "c"))
	}
}

// A bare slug that resolved through its scope and that the move breaks — the
// slug is not unique, so nothing carries it to the new place — is rewritten
// to the fiber's full new id.
func TestMoveSubtreeRewritesBareSlugTheMoveBreaks(t *testing.T) {
	t.Parallel()
	s := newMoveFixture(t)
	writeFiberFile(t, s, "q/x", fiber("Another x", ""))
	writeFiberFile(t, s, "a/c", fiber("C", "See [[x]]."))

	if _, err := s.MoveSubtree("a/x", "b/x"); err != nil {
		t.Fatalf("MoveSubtree: %v", err)
	}
	if got, want := readFiberFile(t, s, "a/c"), fiber("C", "See [[b/x]]."); got != want {
		t.Fatalf("c.md = %q, want %q", got, want)
	}
}

// newCaptureFixture holds a/sib linking [[x]], which names a/xy by prefix
// through its scope (no fiber named x exists yet), and a fiber b/z the move
// tests carry around.
func newCaptureFixture(t *testing.T) (*Storage, string) {
	t.Helper()
	_, s := newStore(t)
	for _, id := range []string{"a", "a/xy", "b", "b/z", "c"} {
		writeFiberFile(t, s, id, fiber(strings.ToUpper(filepath.Base(id)), ""))
	}
	citing := fiber("Sib", "See [[x]] and [[x#k|it]].")
	writeFiberFile(t, s, "a/sib", citing)
	return s, citing
}

// A move that brings a fiber named x into a/ would make a/sib's [[x]] name it
// instead of a/xy; the link is pinned to the fiber it named.
func TestMoveSubtreePinsLinkTheMoveWouldCapture(t *testing.T) {
	t.Parallel()
	s, _ := newCaptureFixture(t)

	result, err := s.MoveSubtree("b/z", "a/x")
	if err != nil {
		t.Fatalf("MoveSubtree: %v", err)
	}
	if got, want := readFiberFile(t, s, "a/sib"), fiber("Sib", "See [[a/xy]] and [[a/xy#k|it]]."); got != want {
		t.Fatalf("sib.md = %q, want %q", got, want)
	}
	if !reflect.DeepEqual(result.Rewritten, []string{"a/sib"}) {
		t.Fatalf("rewritten = %v", result.Rewritten)
	}
}

// A journal can survive either side of the directory rename, before the
// document gets its destination basename. Recovery must finish both steps.
func TestMoveSubtreeRecoversLeafDocumentRename(t *testing.T) {
	t.Parallel()
	for _, directoryMoved := range []bool{false, true} {
		t.Run(fmt.Sprint(directoryMoved), func(t *testing.T) {
			t.Parallel()
			s := newMoveFixture(t)
			original := readFiberFile(t, s, "a/x")
			if err := s.writeMoveJournal(newMoveJournal("a/x", "a/renamed", nil, nil, nil, nil, nil)); err != nil {
				t.Fatal(err)
			}
			if directoryMoved {
				if err := os.Rename(filepath.Join(s.Root(), "a/x"), filepath.Join(s.Root(), "a/renamed")); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := s.MoveSubtree("a/x", "a/renamed"); err != nil {
				t.Fatal(err)
			}
			if got := readFiberFile(t, s, "a/renamed"); got != original {
				t.Fatalf("document changed: %s", got)
			}
			readFiberFile(t, s, "a/renamed/y")
			if _, err := os.Stat(filepath.Join(s.Root(), "a/renamed/x.md")); !os.IsNotExist(err) {
				t.Fatalf("old document remains: %v", err)
			}
		})
	}
}

// A move elsewhere leaves [[x]] naming a/xy, so nothing is written.
func TestMoveSubtreeLeavesLinkTheMoveDoesNotCapture(t *testing.T) {
	t.Parallel()
	s, citing := newCaptureFixture(t)

	result, err := s.MoveSubtree("b/z", "c/z")
	if err != nil {
		t.Fatalf("MoveSubtree: %v", err)
	}
	if len(result.Rewritten) != 0 || readFiberFile(t, s, "a/sib") != citing {
		t.Fatalf("rewritten %v; sib.md = %q", result.Rewritten, readFiberFile(t, s, "a/sib"))
	}
}

// A markdown link to a file resolves against the directory of the document
// that holds it. A move carries the links into the moved subtree, the moved
// fiber's own document under its new basename, and the links out of it whose
// depth changed; links inside the subtree, code, URLs and fragments stay.
func TestMoveSubtreeCarriesFileLinks(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		newID              string
		c, xy, x, y, other string
	}{
		{
			newID: "a/z",
			c:     "[d](../a/z/z.md#s) [p](../a/z/plot.png) ![q](../a/z/y/y.md) [u](../b/b.md) [w](https://h/a/x/p.png) `[k](../a/x/x.md)`",
			xy:    "[p](../z/plot.png?raw=1) [o](../xy-other.png)",
			x:     "[up](../../c/c.md) [own](plot.png) [kid](y/y.md)",
			y:     "[parent](../z.md) [plot](../plot.png)",
		},
		{
			newID: "b/q/x",
			c:     "[d](../b/q/x/x.md#s) [p](../b/q/x/plot.png) ![q](../b/q/x/y/y.md) [u](../b/b.md) [w](https://h/a/x/p.png) `[k](../a/x/x.md)`",
			xy:    "[p](../../b/q/x/plot.png?raw=1) [o](../xy-other.png)",
			x:     "[up](../../../c/c.md) [own](plot.png) [kid](y/y.md)",
			y:     "[parent](../x.md) [plot](../plot.png)",
		},
	} {
		t.Run(tc.newID, func(t *testing.T) {
			t.Parallel()
			s := newMoveFixture(t)
			writeFiberFile(t, s, "c", fiber("C", "[d](../a/x/x.md#s) [p](../a/x/plot.png) ![q](../a/x/y/y.md) [u](../b/b.md) [w](https://h/a/x/p.png) `[k](../a/x/x.md)`"))
			writeFiberFile(t, s, "a/xy", fiber("XY", "[p](../x/plot.png?raw=1) [o](../xy-other.png)"))
			writeFiberFile(t, s, "a/x", fiber("X", "[up](../../c/c.md) [own](plot.png) [kid](y/y.md)"))
			writeFiberFile(t, s, "a/x/y", fiber("Y", "[parent](../x.md) [plot](../plot.png)"))

			if _, err := s.MoveSubtree("a/x", tc.newID); err != nil {
				t.Fatalf("MoveSubtree: %v", err)
			}
			for id, want := range map[string]string{"c": fiber("C", tc.c), "a/xy": fiber("XY", tc.xy), tc.newID: fiber("X", tc.x), tc.newID + "/y": fiber("Y", tc.y)} {
				if got := readFiberFile(t, s, id); got != want {
					t.Errorf("%s after move:\n%s\nwant:\n%s", id, got, want)
				}
			}
		})
	}
}

// A move leaves every fiber it does not concern byte for byte, however its
// file links are spelled, in the store and in a symlink-mounted repository.
func TestMoveSubtreeLeavesUnrelatedFileLinks(t *testing.T) {
	t.Parallel()
	for _, move := range [][2]string{{"a/x", "b/x"}, {"a", "anew"}, {"a/x", "a/x2"}} {
		t.Run(move[1], func(t *testing.T) {
			t.Parallel()
			s := newMoveFixture(t)
			mount := t.TempDir()
			if err := os.Symlink(mount, filepath.Join(s.Root(), "proj")); err != nil {
				t.Fatal(err)
			}
			unrelated := map[string]string{
				"unrelated":  fiber("U", "[u](../unrelated/u.png) [v](./v.png) [w](../b/../unrelated/w.png)"),
				"ba":         fiber("BA", "[ba](../ba/ba.md) [ax](../a/../ba/f.png)"),
				"proj/notes": fiber("N", "[fig](../../proj/fig.png) [sib](../notes/x.png) [deep](./sub/../y.png)"),
				"proj/fig":   fiber("F", "[own](../fig/fig.md)"),
				"b/keep":     fiber("K", "[k](../../b/keep/k.png)"),
			}
			for id, content := range unrelated {
				writeFiberFile(t, s, id, content)
			}
			if _, err := s.MoveSubtree(move[0], move[1]); err != nil {
				t.Fatalf("MoveSubtree: %v", err)
			}
			for id, want := range unrelated {
				if got := readFiberFile(t, s, id); got != want {
					t.Errorf("%s changed:\n%s\nwant:\n%s", id, got, want)
				}
			}
		})
	}
}

// A link's target ends before its title, or at the closing > of a <...>
// target, so titled and bracketed links are carried like bare ones.
func TestMoveSubtreeCarriesTitledAndBracketedFileLinks(t *testing.T) {
	t.Parallel()
	_, s := newStore(t)
	for _, id := range []string{"top", "top/deep"} {
		writeFiberFile(t, s, id, fiber("T", ""))
	}
	writeFiberFile(t, s, "top/m", fiber("M", `[a](../x.png) [b](../x.png "t ../q/r") [c](<../x y.png>) [d](<../x.png> "t") [e](../x.png#f 'g') [h](../my plot.png "T")`))
	writeFiberFile(t, s, "c", fiber("C", `[f](../top/m "t") [g](<../top/m/m.md> "t")`))
	if _, err := s.MoveSubtree("top/m", "top/deep/m"); err != nil {
		t.Fatalf("MoveSubtree: %v", err)
	}
	for id, want := range map[string]string{
		"top/deep/m": fiber("M", `[a](../../x.png) [b](../../x.png "t ../q/r") [c](<../../x y.png>) [d](<../../x.png> "t") [e](../../x.png#f 'g') [h](../../my plot.png "T")`),
		"c":          fiber("C", `[f](../top/deep/m "t") [g](<../top/deep/m/m.md> "t")`),
	} {
		if got := readFiberFile(t, s, id); got != want {
			t.Errorf("%s after move:\n%s\nwant:\n%s", id, got, want)
		}
	}
}

// Fibers outside the slug convention stay addressable: links to them in every
// form felt reads are carried when an ancestor moves.
func TestMoveSubtreeCarriesLinksToNonConformingSlugs(t *testing.T) {
	t.Parallel()
	_, s := newStore(t)
	for _, id := range []string{"u", "u/shear_2d", "u/c-ℓ-space", "u/Caps"} {
		writeFiberFile(t, s, id, fiber("F", ""))
	}
	writeFiberFile(t, s, "c", "---\nid: fixture-C\nname: C\ninputs:\n  - from: u/shear_2d\n  - {from: u/c-ℓ-space}\n---\n\n"+
		"[[u/shear_2d]] [s](u/shear_2d) [[u/c-ℓ-space|l]] [e](../u/c-ℓ-space) [[u/Caps]] [f](../u/shear_2d/plot.png)\n")

	if _, err := s.MoveSubtree("u", "v"); err != nil {
		t.Fatalf("MoveSubtree: %v", err)
	}
	want := "---\nid: fixture-C\nname: C\ninputs:\n  - from: v/shear_2d\n  - {from: v/c-ℓ-space}\n---\n\n" +
		"[[v/shear_2d]] [s](v/shear_2d) [[v/c-ℓ-space|l]] [e](../v/c-ℓ-space) [[v/Caps]] [f](../v/shear_2d/plot.png)\n"
	if got := readFiberFile(t, s, "c"); got != want {
		t.Fatalf("c after move:\n%s\nwant:\n%s", got, want)
	}
	felts, err := s.List()
	if err != nil {
		t.Fatal(err)
	}
	if issues, err := s.Check(felts); err != nil || len(issues) != 0 {
		t.Fatalf("check after move: %v %v", issues, err)
	}
}

// inputs.from is rewritten in every YAML spelling of an inputs sequence.
func TestMoveSubtreeRewritesEveryInputsForm(t *testing.T) {
	t.Parallel()
	s := newMoveFixture(t)
	writeFiberFile(t, s, "a/x", "---\nid: fixture-X\nname: X\noutputs:\n  - id: out\n---\n\n")
	frontmatter := func(id string) string {
		return "inputs:\n" +
			"  - from: " + id + "\n" +
			"  - {from: " + id + "}\n" +
			"  - id: q\n    from: \"" + id + "\"\n" +
			"  - id: f\n    from: " + id + ".out\n" +
			"  - from: " + id + " # comment\n" +
			"  - from: '" + id + "'\n" +
			"  - from: >-\n      " + id + "\n" +
			"flow: 1\n"
	}
	writeFiberFile(t, s, "c", "---\nid: fixture-C\nname: C\n"+frontmatter("a/x")+"---\n\n")
	writeFiberFile(t, s, "d", "---\nid: fixture-D\nname: D\ninputs: [{from: a/x/y}, {id: o, from: a/x.out}]\n---\n\n")

	if _, err := s.MoveSubtree("a/x", "b/x"); err != nil {
		t.Fatalf("MoveSubtree: %v", err)
	}
	if got, want := readFiberFile(t, s, "c"), "---\nid: fixture-C\nname: C\n"+frontmatter("b/x")+"---\n\n"; got != want {
		t.Errorf("c after move:\n%s\nwant:\n%s", got, want)
	}
	if got, want := readFiberFile(t, s, "d"), "---\nid: fixture-D\nname: D\ninputs: [{from: b/x/y}, {id: o, from: b/x.out}]\n---\n\n"; got != want {
		t.Errorf("d after move:\n%s\nwant:\n%s", got, want)
	}
}

// Conforming slugs that look like something else, a number or a ULID, are
// links like any other.
func TestMoveSubtreeCarriesNumericAndULIDShapedSlugs(t *testing.T) {
	t.Parallel()
	_, s := newStore(t)
	ulidish := "01h0000000000000000000000a"
	if !ValidSlug(ulidish) || !LooksLikeUID(ulidish) {
		t.Fatal("fixture slug must conform and look like a ULID")
	}
	for _, id := range []string{"p", "p/0", "p/2026", "p/" + ulidish} {
		writeFiberFile(t, s, id, fiber("F", ""))
	}
	doc := func(p string) string {
		return "---\nid: fixture-C\nname: C\ninputs:\n  - from: " + p + "/0\n  - from: " + p + "/2026\n  - from: " + p + "/" + ulidish + "\n---\n\n" +
			"[[" + p + "/0]] [z](../" + p + "/0) [[" + p + "/2026]] [y](" + p + "/2026) [[" + p + "/" + ulidish + "]] [u](../" + p + "/" + ulidish + ")\n"
	}
	writeFiberFile(t, s, "c", doc("p"))
	felts, err := s.List()
	if err != nil {
		t.Fatal(err)
	}
	if issues, err := s.Check(felts); err != nil || len(issues) != 0 {
		t.Fatalf("check before move: %v %v", issues, err)
	}
	if _, err := s.MoveSubtree("p", "q"); err != nil {
		t.Fatalf("MoveSubtree: %v", err)
	}
	if got := readFiberFile(t, s, "c"); got != doc("q") {
		t.Fatalf("c after move:\n%s\nwant:\n%s", got, doc("q"))
	}
}

// A link to a file whose name has spaces is not read as a link to the fiber
// its first word names, so renaming that fiber leaves it byte for byte.
func TestMoveSubtreeLeavesFileLinksWithSpaces(t *testing.T) {
	t.Parallel()
	_, s := newStore(t)
	for _, id := range []string{"meeting", "src/plot"} {
		writeFiberFile(t, s, id, fiber("F", ""))
	}
	src := fiber("S", "![m](../meeting notes.pdf) [s](plot v2.png)")
	writeFiberFile(t, s, "src", src)
	for _, move := range [][2]string{{"meeting", "mtg"}, {"src/plot", "src/chart"}} {
		if _, err := s.MoveSubtree(move[0], move[1]); err != nil {
			t.Fatalf("MoveSubtree %v: %v", move, err)
		}
	}
	if got := readFiberFile(t, s, "src"); got != src {
		t.Fatalf("src after renames:\n%s\nwant:\n%s", got, src)
	}
}

// A moved fiber carries its links to files and directories outside the store
// that are shaped like fiber references (Makefile, LICENSE, a directory), so
// each still reaches its path; links to fibers stay fiber references.
func TestMoveSubtreeCarriesRefShapedFileLinksOfAMovedFiber(t *testing.T) {
	t.Parallel()
	dir, s := newStore(t)
	for _, name := range []string{"Makefile", "LICENSE"} {
		if err := os.WriteFile(filepath.Join(dir, name), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Mkdir(filepath.Join(dir, "docs"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"a", "a/sib", "c"} {
		writeFiberFile(t, s, id, fiber("F", ""))
	}
	writeFiberFile(t, s, "a/b", fiber("B", "[m](../../../Makefile) [l](../../../LICENSE) [d](../../../docs) [c](../c) [s](../a/sib)"))
	if _, err := s.MoveSubtree("a/b", "out"); err != nil {
		t.Fatalf("MoveSubtree: %v", err)
	}
	want := fiber("B", "[m](../../Makefile) [l](../../LICENSE) [d](../../docs) [c](../c) [s](../a/sib)")
	if got := readFiberFile(t, s, "out"); got != want {
		t.Fatalf("out after move:\n%s\nwant:\n%s", got, want)
	}
	for _, target := range []string{"../../Makefile", "../../LICENSE", "../../docs"} {
		if _, err := os.Stat(filepath.Join(s.root, "out", filepath.FromSlash(target))); err != nil {
			t.Errorf("%s from out: %v", target, err)
		}
	}
}

// A moved fiber's link to a fiber whose path also exists on disk stays a fiber
// reference, and an unresolved one that reaches nothing stays as written.
func TestMoveSubtreeLeavesFiberAndMissingRefShapedLinksOfAMovedFiber(t *testing.T) {
	t.Parallel()
	_, s := newStore(t)
	for _, id := range []string{"a", "a/sib", "a/deep"} {
		writeFiberFile(t, s, id, fiber("F", ""))
	}
	b := fiber("B", "[t](../sib) [n](../../../nope)")
	writeFiberFile(t, s, "a/b", b)
	if _, err := s.MoveSubtree("a/b", "a/deep/b"); err != nil {
		t.Fatalf("MoveSubtree: %v", err)
	}
	if got := readFiberFile(t, s, "a/deep/b"); got != b {
		t.Fatalf("b after move:\n%s\nwant:\n%s", got, b)
	}
}

// Whether a moved fiber's ref-shaped link reaches a path is decided before the
// move: a link that reached nothing stays as written even when the move puts
// the fiber itself at that path.
func TestMoveSubtreeDecidesFileLinksBeforeTheMove(t *testing.T) {
	t.Parallel()
	dir, s := newStore(t)
	if err := os.WriteFile(filepath.Join(dir, "Makefile"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"a", "c", "c/d"} {
		writeFiberFile(t, s, id, fiber("F", ""))
	}
	writeFiberFile(t, s, "a/b", fiber("B", "[mk](../../../Makefile) [x](../../c/d/b) [x2](../../c/d/b/img)"))
	if _, err := s.MoveSubtree("a/b", "c/d/b"); err != nil {
		t.Fatalf("MoveSubtree: %v", err)
	}
	want := fiber("B", "[mk](../../../../Makefile) [x](../../c/d/b) [x2](../../c/d/b/img)")
	if got := readFiberFile(t, s, "c/d/b"); got != want {
		t.Fatalf("b after move:\n%s\nwant:\n%s", got, want)
	}
}

// Regression: a-file-link-named-like-a-fiber-moves-with-it.
// A relative markdown link that reaches a non-fiber file or directory on disk
// (project/paper/) stays a file link even when a fiber shares its basename:
// moving or renaming fiber `paper` leaves [dir](../../paper) untouched, while
// moving `x` carries [dir](../../paper) to keep pointing at project/paper/.
func TestMoveSubtreeKeepsOnDiskFileLinkDistinctFromSameNamedFiber(t *testing.T) {
	t.Parallel()
	t.Run("rename and nest of same-named fiber leave file link untouched", func(t *testing.T) {
		t.Parallel()
		dir, s := newStore(t)
		if err := os.MkdirAll(filepath.Join(dir, "paper"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "paper", "main.tex"), []byte("\\doc"), 0o644); err != nil {
			t.Fatal(err)
		}
		for _, id := range []string{"paper", "w"} {
			writeFiberFile(t, s, id, fiber(strings.ToUpper(id), ""))
		}
		xBody := "[dir](../../paper) and [fib](../paper)"
		writeFiberFile(t, s, "x", fiber("X", xBody))

		// Citations of fiber `paper` count the fiber link, not the on-disk dir link.
		cites, _, err := s.ScanRelationships("paper")
		if err != nil {
			t.Fatalf("ScanRelationships: %v", err)
		}
		if len(cites) != 1 || cites[0].SourceID != "x" {
			t.Fatalf("citations = %+v, want 1 (only ../paper)", cites)
		}

		// Rename fiber `paper` -> `manuscript`: file link stays ../../paper, fiber link moves.
		if _, err := s.MoveSubtree("paper", "manuscript"); err != nil {
			t.Fatalf("rename paper -> manuscript: %v", err)
		}
		wantAfterRename := fiber("X", "[dir](../../paper) and [fib](../manuscript)")
		if got := readFiberFile(t, s, "x"); got != wantAfterRename {
			t.Fatalf("after rename:\n%s\nwant:\n%s", got, wantAfterRename)
		}

		// Rename back and nest `paper` under `w`: file link still stays ../../paper.
		if _, err := s.MoveSubtree("manuscript", "paper"); err != nil {
			t.Fatalf("rename manuscript -> paper: %v", err)
		}
		if _, err := s.MoveSubtree("paper", "w/paper"); err != nil {
			t.Fatalf("nest paper -> w/paper: %v", err)
		}
		wantAfterNest := fiber("X", "[dir](../../paper) and [fib](../paper)")
		// Note: `../paper` still resolves to `w/paper` by unique basename, so
		// neither link needs rewriting; the key invariant is ../../paper stayed ../../paper.
		if got := readFiberFile(t, s, "x"); got != wantAfterNest {
			t.Fatalf("after nest:\n%s\nwant:\n%s", got, wantAfterNest)
		}
	})

	t.Run("moving the citing fiber carries its on-disk dir link", func(t *testing.T) {
		t.Parallel()
		dir, s := newStore(t)
		if err := os.MkdirAll(filepath.Join(dir, "paper"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "paper", "main.tex"), []byte("\\doc"), 0o644); err != nil {
			t.Fatal(err)
		}
		for _, id := range []string{"paper", "w"} {
			writeFiberFile(t, s, id, fiber(strings.ToUpper(id), ""))
		}
		writeFiberFile(t, s, "x", fiber("X", "[dir](../../paper)"))

		if _, err := s.MoveSubtree("x", "w/x"); err != nil {
			t.Fatalf("nest x -> w/x: %v", err)
		}
		want := fiber("X", "[dir](../../../paper)")
		if got := readFiberFile(t, s, "w/x"); got != want {
			t.Fatalf("w/x after move:\n%s\nwant:\n%s", got, want)
		}
		if _, err := os.Stat(filepath.Join(s.root, "w", "x", filepath.FromSlash("../../../paper/main.tex"))); err != nil {
			t.Fatalf("carried link does not reach project/paper/main.tex: %v", err)
		}
	})
}

// Regression: nesting-a-symlinked-fiber-leaves-it-dangling.
// Nesting or unnesting a fiber whose directory is a relative symlink (or holds
// relative symlinks pointing outside the moved subtree) rewrites each relative
// target for its new depth so the symlink stays valid.
func TestMoveSubtreeRewritesRelativeSymlinksForNewDepth(t *testing.T) {
	t.Parallel()
	t.Run("nesting and unnesting a relative-symlinked fiber root", func(t *testing.T) {
		t.Parallel()
		base := t.TempDir()
		storeDir := filepath.Join(base, "store")
		otherDir := filepath.Join(base, "other")
		s := NewStorage(storeDir)
		if err := s.Init(); err != nil {
			t.Fatal(err)
		}
		other := NewStorage(otherDir)
		if err := other.Init(); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(otherDir, "data.txt"), []byte("payload"), 0o644); err != nil {
			t.Fatal(err)
		}
		writeFiberFile(t, other, "m", fiber("Mounted", "See [data](../../data.txt) and [own](plot.png)."))
		if err := os.WriteFile(filepath.Join(other.root, "m", "plot.png"), []byte("png"), 0o644); err != nil {
			t.Fatal(err)
		}
		writeFiberFile(t, s, "a", fiber("A", ""))
		writeFiberFile(t, s, "c", fiber("C", "See [p](../m/plot.png)."))

		relTarget := filepath.Join("..", "..", "other", ".felt", "m")
		if err := os.Symlink(relTarget, filepath.Join(s.root, "m")); err != nil {
			t.Fatal(err)
		}

		// Nest m under a -> a/m (one level deeper).
		if _, err := s.MoveSubtree("m", "a/m"); err != nil {
			t.Fatalf("MoveSubtree(m, a/m): %v", err)
		}
		gotLink, err := os.Readlink(filepath.Join(s.root, "a", "m"))
		if err != nil {
			t.Fatalf("Readlink a/m: %v", err)
		}
		wantLink := filepath.Join("..", "..", "..", "other", ".felt", "m")
		if gotLink != wantLink {
			t.Fatalf("a/m target = %q, want %q", gotLink, wantLink)
		}
		got, err := s.Read("a/m")
		if err != nil {
			t.Fatalf("Read(a/m) after nest: %v", err)
		}
		if got.Name != "Mounted" {
			t.Fatalf("a/m name = %q, want Mounted", got.Name)
		}
		// The physical document in other/.felt/m did not move, so its own
		// relative file links stay unchanged and reachable on disk.
		if wantBody := "See [data](../../data.txt) and [own](plot.png)."; got.Body != wantBody {
			t.Fatalf("a/m body = %q, want %q", got.Body, wantBody)
		}
		realDocDir, err := filepath.EvalSymlinks(filepath.Dir(got.Path))
		if err != nil {
			t.Fatalf("EvalSymlinks: %v", err)
		}
		if _, err := os.Stat(filepath.Join(realDocDir, filepath.FromSlash("../../data.txt"))); err != nil {
			t.Fatalf("data.txt unreachable from physical document: %v", err)
		}
		// Meanwhile a store-local fiber linking into the symlinked fiber gets carried.
		if gotC, wantC := readFiberFile(t, s, "c"), fiber("C", "See [p](../a/m/plot.png)."); gotC != wantC {
			t.Fatalf("c after nest:\n%s\nwant:\n%s", gotC, wantC)
		}
		if _, err := os.Stat(filepath.Join(s.root, "c", filepath.FromSlash("../a/m/plot.png"))); err != nil {
			t.Fatalf("carried link from c does not reach plot.png: %v", err)
		}

		// Unnest a/m back to m -> target returns to original relative depth.
		if _, err := s.MoveSubtree("a/m", "m"); err != nil {
			t.Fatalf("MoveSubtree(a/m, m): %v", err)
		}
		gotBack, err := os.Readlink(filepath.Join(s.root, "m"))
		if err != nil {
			t.Fatalf("Readlink m: %v", err)
		}
		if gotBack != relTarget {
			t.Fatalf("m target after unnest = %q, want %q", gotBack, relTarget)
		}
		if _, err := s.Read("m"); err != nil {
			t.Fatalf("Read(m) after unnest: %v", err)
		}
	})

	t.Run("nesting a parent directory rewrites external relative symlinks and keeps internal ones", func(t *testing.T) {
		t.Parallel()
		base := t.TempDir()
		storeDir := filepath.Join(base, "store")
		otherDir := filepath.Join(base, "other")
		s := NewStorage(storeDir)
		if err := s.Init(); err != nil {
			t.Fatal(err)
		}
		other := NewStorage(otherDir)
		if err := other.Init(); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(otherDir, "data.txt"), []byte("ext-data"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(storeDir, "README.md"), []byte("readme"), 0o644); err != nil {
			t.Fatal(err)
		}
		writeFiberFile(t, other, "ext", fiber("Ext", "See [data](../../data.txt)."))
		writeFiberFile(t, s, "a", fiber("A", ""))
		writeFiberFile(t, s, "p", fiber("P", "See [readme](../../README.md)."))
		if err := os.WriteFile(filepath.Join(s.root, "p", "real.txt"), []byte("hi"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(filepath.Join("..", "..", "..", "other", ".felt", "ext"), filepath.Join(s.root, "p", "ext")); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink("real.txt", filepath.Join(s.root, "p", "alias.txt")); err != nil {
			t.Fatal(err)
		}

		if _, err := s.MoveSubtree("p", "a/p"); err != nil {
			t.Fatalf("MoveSubtree(p, a/p): %v", err)
		}
		extTarget, err := os.Readlink(filepath.Join(s.root, "a", "p", "ext"))
		if err != nil {
			t.Fatalf("Readlink a/p/ext: %v", err)
		}
		if want := filepath.Join("..", "..", "..", "..", "other", ".felt", "ext"); extTarget != want {
			t.Fatalf("a/p/ext target = %q, want %q", extTarget, want)
		}
		gotExt, err := s.Read("a/p/ext")
		if err != nil {
			t.Fatalf("Read(a/p/ext): %v", err)
		}
		if gotExt.Body != "See [data](../../data.txt)." {
			t.Fatalf("a/p/ext body = %q, want unchanged relative link", gotExt.Body)
		}
		if gotP := readFiberFile(t, s, "a/p"); gotP != fiber("P", "See [readme](../../../README.md).") {
			t.Fatalf("a/p body not carried:\n%s", gotP)
		}
		if _, err := os.Stat(filepath.Join(s.root, "a", "p", filepath.FromSlash("../../../README.md"))); err != nil {
			t.Fatalf("a/p carried link does not reach README.md: %v", err)
		}
		aliasTarget, err := os.Readlink(filepath.Join(s.root, "a", "p", "alias.txt"))
		if err != nil {
			t.Fatalf("Readlink a/p/alias.txt: %v", err)
		}
		if aliasTarget != "real.txt" {
			t.Fatalf("internal symlink rewritten: %q, want real.txt", aliasTarget)
		}
	})
}
