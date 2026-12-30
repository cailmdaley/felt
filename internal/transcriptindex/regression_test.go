package transcriptindex

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPathQueryKeepsFragmentsAdjacent(t *testing.T) {
	i := testIndex(t)
	path := filepath.Join(t.TempDir(), "paths.jsonl")
	text := userLine("src/sky_map.go") + userLine("src contains sky_map and go functions")
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := i.IndexFile(ctx, path, "claude"); err != nil {
		t.Fatal(err)
	}
	hits := search(t, i, "src/sky_map.go", Options{})
	if len(hits) != 1 || hits[0].Line != 1 || hits[0].Snippet != "«src/sky_map.go»" {
		t.Fatalf("path fragments matched unrelated words: %+v", hits)
	}
}

func TestMessageSentWhileClaudeWorksIsAUserTurn(t *testing.T) {
	i := testIndex(t)
	path := filepath.Join(t.TempDir(), "queued.jsonl")
	line := func(mode, prompt string) string {
		return `{"type":"attachment","sessionId":"11111111-1111-4111-8111-111111111111","cwd":"/work/sky","timestamp":"2026-12-29T13:38:00Z","attachment":{"type":"queued_command","commandMode":"` + mode + `","origin":{"kind":"human"},"prompt":` + prompt + "}}\n"
	}
	text := line("prompt", `"those scale cuts were an admission of defeat"`) +
		line("prompt", `[{"type":"text","text":"understood through and through"}]`) +
		line("task-notification", `"<task-notification>defeat</task-notification>"`)
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := i.IndexFile(ctx, path, "claude"); err != nil {
		t.Fatal(err)
	}
	for line, words := range map[int64]string{1: "defeat", 2: "understood"} {
		hits := search(t, i, words, Options{})
		if len(hits) != 1 || hits[0].Line != line || hits[0].Role != "user" {
			t.Fatalf("%q: %+v", words, hits)
		}
	}
}

func TestExplicitRootScanInitializesEmptyAndHookOnlyIndexes(t *testing.T) {
	i := testIndex(t)
	if ready, err := i.Ready(ctx); err != nil || ready {
		t.Fatalf("fresh index ready=%v: %v", ready, err)
	}
	root := Root{"claude", t.TempDir()}
	if _, err := i.CatchUp(ctx, []Root{root}, false); err != nil {
		t.Fatal(err)
	}
	if ready, err := i.Ready(ctx); err != nil || !ready {
		t.Fatalf("empty scan ready=%v: %v", ready, err)
	}
	if stats, err := i.Stats(ctx); err != nil || stats.UpdatedAt == "" || stats.Messages != 0 {
		t.Fatalf("empty scan stats=%+v: %v", stats, err)
	}
	j := testIndex(t)
	if err := j.IndexFile(ctx, fixture(t, "claude"), "claude"); err != nil {
		t.Fatal(err)
	}
	if ready, err := j.Ready(ctx); err != nil || ready {
		t.Fatalf("hook-only index ready=%v: %v", ready, err)
	}
}

func TestSQLiteIncludesWALResetFix(t *testing.T) {
	i := testIndex(t)
	var version string
	if err := i.db.QueryRow("SELECT sqlite_version()").Scan(&version); err != nil {
		t.Fatal(err)
	}
	var major, minor, patch int
	if _, err := fmt.Sscanf(version, "%d.%d.%d", &major, &minor, &patch); err != nil {
		t.Fatal(err)
	}
	if major < 3 || (major == 3 && (minor < 51 || (minor == 51 && patch < 3))) {
		t.Fatalf("SQLite %s predates the WAL-reset corruption fix; use SQLite >=3.51.3", version)
	}
}

func TestEarlyCodexRolloutsKeepCanonicalMessages(t *testing.T) {
	i := testIndex(t)
	if err := i.IndexFile(ctx, fixture(t, "codex-early"), "codex"); err != nil {
		t.Fatal(err)
	}
	hits := search(t, i, "earlyneedle", Options{PerMessage: true})
	if len(hits) != 3 {
		t.Fatalf("early native items lost: %+v", hits)
	}
	for _, hit := range hits {
		if hit.Session != "44444444-4444-4444-8444-444444444444" || hit.Timestamp != "" || hit.Project != "" {
			t.Fatalf("invented or missing provenance: %+v", hit)
		}
	}
}

func TestCodexEncodedArgumentsScrubBinaryAndSignatures(t *testing.T) {
	line := `{"type":"response_item","payload":{"type":"function_call","name":"inspect","arguments":"{\"path\":\"src/query.go\",\"image\":{\"data\":\"secretbinary\"},\"thinkingSignature\":\"secretsignature\"}"}}`
	msgs, err := parseLine("codex", []byte(line), &metadata{})
	if err != nil {
		t.Fatal(err)
	}
	if len(msgs) != 1 || !strings.Contains(msgs[0].Text, "src/query.go") || strings.Contains(msgs[0].Text, "secret") {
		t.Fatalf("arguments not scrubbed: %+v", msgs)
	}
}
func TestOpenTightensExistingDatabasePermissions(t *testing.T) {
	path := filepath.Join(t.TempDir(), "index.sqlite")
	if err := os.WriteFile(path, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	i, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer i.Close()
	for _, suffix := range []string{"", "-wal", "-shm"} {
		info, err := os.Stat(path + suffix)
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm()&0o077 != 0 {
			t.Errorf("%s mode %o", suffix, info.Mode().Perm())
		}
	}
}
func TestCatchUpPrunesDeletedFilesButNotUnavailableRoots(t *testing.T) {
	i := testIndex(t)
	p := fixture(t, "claude")
	root := Root{"claude", filepath.Dir(p)}
	if _, err := i.CatchUp(ctx, []Root{root}, false); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(p); err != nil {
		t.Fatal(err)
	}
	if _, err := i.CatchUp(ctx, []Root{root}, false); err != nil {
		t.Fatal(err)
	}
	if len(search(t, i, "VMPZ", Options{})) != 0 {
		t.Fatal("deleted transcript still searchable")
	}
	if err := os.WriteFile(p, []byte(userLine("retainedneedle")), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := i.CatchUp(ctx, []Root{root}, false); err != nil {
		t.Fatal(err)
	}
	gone := root.Path + "-unmounted"
	if err := os.Rename(root.Path, gone); err != nil {
		t.Fatal(err)
	}
	defer os.Rename(gone, root.Path)
	if _, err := i.CatchUp(ctx, []Root{root}, false); err != nil {
		t.Fatal(err)
	}
	if len(search(t, i, "retainedneedle", Options{})) != 1 {
		t.Fatal("unavailable root erased history")
	}
}
func TestGrowingPrefixRewriteWithUnchangedTail(t *testing.T) {
	i := testIndex(t)
	p := filepath.Join(t.TempDir(), "prefix.jsonl")
	first := userLine("oldneedle") + userLine(strings.Repeat("unchangedtail ", 100))
	if err := os.WriteFile(p, []byte(first), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := i.IndexFile(ctx, p, "claude"); err != nil {
		t.Fatal(err)
	}
	next := strings.Replace(first, "oldneedle", "newneedle", 1) + userLine("appended")
	if err := os.WriteFile(p, []byte(next), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := i.IndexFile(ctx, p, "claude"); err != nil {
		t.Fatal(err)
	}
	if len(search(t, i, "oldneedle", Options{})) != 0 || len(search(t, i, "newneedle", Options{})) != 1 {
		t.Fatal("prefix rewrite kept stale text")
	}
}

// An agent searched "falling back to local" and got messages that held the
// four words apart, ahead of the ones that said the phrase.
func TestExactPhraseRanksAboveScatteredWords(t *testing.T) {
	i := testIndex(t)
	path := filepath.Join(t.TempDir(), "phrase.jsonl")
	text := userLine("the local suite is back to green after the falling clock test was fixed") +
		userLine("the client tried the daemon first, then started falling back to local frontmatter writes when the socket was gone")
	for n := range 20 { // BM25 weighs a phrase by its rarity across the corpus.
		text += userLine(fmt.Sprintf("unrelated message %d about shard pruning", n))
	}
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := i.IndexFile(ctx, path, "claude"); err != nil {
		t.Fatal(err)
	}
	hits := search(t, i, "falling back to local", Options{PerMessage: true})
	if len(hits) != 2 || hits[0].Line != 2 {
		t.Fatalf("exact phrase did not rank first: %+v", hits)
	}
}

// The Colab plugin builds the same FTS5 expression in Python
// (extensions/search-colab, test_literal_query_and_agent_key); the two
// backends rank alike only while these strings agree.
func TestLiteralQueryMatchesColabPlugin(t *testing.T) {
	for q, want := range map[string]string{
		"socket timeout":    `"socket timeout" OR ("socket" AND "timeout")`,
		`foo_bar "baz" ---`: `"foo_bar ""baz""" OR ("foo_bar" AND """baz""")`,
		"S2:":               `"S2:"`,
		"   ...   ":         "",
		"seminar tuesday OR wednesday OR thursday room": `"seminar" AND ("tuesday" OR "wednesday" OR "thursday") AND "room"`,
		"OR bureau OR":      `"bureau"`,
		"tuesday or friday": `"tuesday or friday" OR ("tuesday" AND "or" AND "friday")`,
	} {
		if got := LiteralQuery(q); got != want {
			t.Errorf("LiteralQuery(%q) = %s, want %s", q, got, want)
		}
	}
}

// Agents write web-search queries: "Marco seminar Tuesday OR Wednesday OR
// Thursday time room" (dapmcw68, Dec 2026) asked for any of the days, but
// OR was a literal word, so a message had to hold "or" and all three days.
func TestUppercaseORMakesNeighbouringTermsAlternatives(t *testing.T) {
	i := testIndex(t)
	path := filepath.Join(t.TempDir(), "or.jsonl")
	text := userLine("the seminar moved to tuesday") +
		userLine("seminar on wednesday instead") +
		userLine("friday seminar or lunch") +
		userLine("tuesday lunch")
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := i.IndexFile(ctx, path, "claude"); err != nil {
		t.Fatal(err)
	}
	hits := search(t, i, "seminar tuesday OR wednesday", Options{PerMessage: true})
	lines := map[int64]bool{}
	for _, h := range hits {
		lines[h.Line] = true
	}
	if len(hits) != 2 || !lines[1] || !lines[2] {
		t.Fatalf("want the tuesday and wednesday seminars: %+v", hits)
	}
}

// Antigravity stores thousands of step outputs, task logs and scratch files
// beside brain/<id>/.system_generated/logs/, and Claude writes raw tool dumps
// into tool-results/. CatchUp must skip those subtrees so cluster NFS walks
// stay bounded by conversation count instead of step count.
func TestCatchUpSkipsNonTranscriptSubtrees(t *testing.T) {
	i := testIndex(t)
	agRoot := filepath.Join(t.TempDir(), "brain")
	conv := filepath.Join(agRoot, "e63c2d73-3d33-457e-9457-0ab8670fac39")
	logsDir := filepath.Join(conv, ".system_generated", "logs")
	stepsDir := filepath.Join(conv, ".system_generated", "steps")
	scratchDir := filepath.Join(conv, "scratch")
	for _, d := range []string{logsDir, stepsDir, scratchDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	src := filepath.Join("..", "..", "daemon", "test", "fixtures", "harnesses", "antigravity", "transcript.jsonl")
	b, err := os.ReadFile(src)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(logsDir, "transcript_full.jsonl"), b, 0o600); err != nil {
		t.Fatal(err)
	}
	// Plant transcripts inside skipped subtrees and make them unreadable when
	// non-root: CatchUp must neither index them nor report walk errors.
	if err := os.WriteFile(filepath.Join(stepsDir, "stray.jsonl"), b, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(scratchDir, "stray.jsonl"), b, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(stepsDir, 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(stepsDir, 0o700) })
	if err := os.Chmod(scratchDir, 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(scratchDir, 0o700) })

	claudeRoot := filepath.Join(t.TempDir(), "projects")
	proj := filepath.Join(claudeRoot, "-work-sky")
	toolResults := filepath.Join(proj, "11111111-1111-4111-8111-111111111111", "tool-results")
	if err := os.MkdirAll(toolResults, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(proj, "11111111-1111-4111-8111-111111111111.jsonl"), []byte(userLine("claude transcript needle")), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(toolResults, "dump.jsonl"), []byte(userLine("ignored tool dump needle")), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(toolResults, 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(toolResults, 0o700) })

	problems, err := i.CatchUp(ctx, []Root{
		{Harness: "antigravity", Path: agRoot},
		{Harness: "claude", Path: claudeRoot},
	}, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(problems) != 0 {
		t.Fatalf("CatchUp walked skipped subtrees: %v", problems)
	}
	if hits := search(t, i, "VMPZ convention", Options{}); len(hits) != 1 {
		t.Fatalf("want 1 antigravity hit, got %d", len(hits))
	}
	if hits := search(t, i, "claude transcript needle", Options{}); len(hits) != 1 {
		t.Fatalf("want 1 claude hit, got %d", len(hits))
	}
	if hits := search(t, i, "ignored tool dump needle", Options{}); len(hits) != 0 {
		t.Fatalf("indexed tool-results dump: %+v", hits)
	}
}

// 16 Dec 2026: ~/.claude/projects and Antigravity's brain on lensing became
// symlinks to a data disk, and nothing written after that was indexed.
func TestCatchUpFollowsASymlinkedRoot(t *testing.T) {
	i := testIndex(t)
	p := fixture(t, "claude")
	disk := filepath.Dir(p)
	root := Root{"claude", filepath.Join(t.TempDir(), "projects")}
	if err := os.Symlink(disk, root.Path); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(disk, "moved.jsonl"), []byte(userLine("movedneedle")), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := i.CatchUp(ctx, []Root{root}, false); err != nil {
		t.Fatal(err)
	}
	if len(search(t, i, "movedneedle", Options{})) != 1 {
		t.Fatal("transcript under a symlinked root was not indexed")
	}
	// The file keeps its path under the configured root.
	var path string
	if err := i.db.QueryRowContext(ctx, "SELECT path FROM files WHERE path LIKE '%moved.jsonl'").Scan(&path); err != nil {
		t.Fatal(err)
	}
	if want := filepath.Join(root.Path, "moved.jsonl"); path != want {
		t.Fatalf("indexed as %s, want %s", path, want)
	}
}
