package felt

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/sysenv"
)

// ageStoreFiles backdates every file and directory under root so subsequent
// cached reads exercise the non-racy warm-cache path.
func ageStoreFiles(t *testing.T, root string, age time.Duration) {
	t.Helper()
	past := time.Now().Add(-age)
	var dirs []string
	err := filepath.WalkDir(root, func(p string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			dirs = append(dirs, p)
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 {
			return nil
		}
		return os.Chtimes(p, past, past)
	})
	if err != nil {
		t.Fatalf("ageStoreFiles walk: %v", err)
	}
	// Age directories bottom-up so child updates don't bump parent mtime.
	for i := len(dirs) - 1; i >= 0; i-- {
		if err := os.Chtimes(dirs[i], past, past); err != nil {
			t.Fatalf("ageStoreFiles dir %s: %v", dirs[i], err)
		}
	}
}

func writeRawMD(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestStoreIndexParityWithUncachedStorage(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	cacheDir := t.TempDir()
	plain := NewStorage(dir)
	if err := plain.Init(); err != nil {
		t.Fatal(err)
	}

	writeRawMD(t, filepath.Join(plain.Root(), "root.md"), `---
id: 01J00000000000000000000001
name: Project Root
status: active
tags: [hub, root]
created-at: 2026-05-01T10:00:00+02:00
updated-at: 2026-05-02T12:30:45+01:00
outcome: Hub outcome citing [[analysis/cov#method]]
role: orchestrator/alex
shuttle:
  agent: claude-opus
  enabled: true
  count: 3
  ratio: 1.5
  empty_val: null
  nested:
    - a
    - b
asks:
  - "Does the covariance matrix converge?"
---

Root body mentioning covariance and [method](analysis/cov).
`)
	writeRawMD(t, filepath.Join(plain.Root(), "analysis", "cov", "companion.md"), "Just a companion note.\n")
	writeRawMD(t, filepath.Join(plain.Root(), "analysis", "cov", "cov.md"), `---
id: 01J00000000000000000000002
name: Covariance Analysis
status: open
tags: [science, rule:cov]
created-at: 2026-05-03T08:00:00Z
description: Detailed covariance work
inputs:
  - id: catalog
    from: data/sample.v1
tried:
  - question: "Does the covariance matrix converge?"
    what: "Ran 500 jackknife patches"
    answered: partly
    at: "2026-05-04"
---

## Method

Jackknife covariance details referencing [[data/sample]], [notes](companion.md), and `+"`[[ignored-code-ref]]`"+`.
`)
	writeRawMD(t, filepath.Join(plain.Root(), "analysis", "cov", "tapestry.html"), "<html></html>")
	writeRawMD(t, filepath.Join(plain.Root(), "data", "sample", "sample.md"), `---
id: 01J00000000000000000000003
name: Sample Data
status: closed
created-at: 2026-05-01T00:00:00Z
closed-at: 2026-05-05T00:00:00Z
anchors:
  base: &shared
    k: v
  copy: *shared
outputs:
  - id: v1
---

Sample catalog description with unique token zymurgy.
`)
	writeRawMD(t, filepath.Join(plain.Root(), "broken", "broken.md"), "---\nname: [unclosed\n---\nbody\n")
	ageStoreFiles(t, plain.Root(), 10*time.Second)

	cached := NewStorage(dir).WithCacheDir(cacheDir)
	plain.SilenceWalkWarnings()
	cached.SilenceWalkWarnings()

	// Warm cold -> warm on cached storage.
	for pass := range 2 {
		wantMeta, err := plain.ListMetadataHavingFrontmatterFields(nil, true)
		if err != nil {
			t.Fatalf("pass %d plain ListMetadata: %v", pass, err)
		}
		gotMeta, err := cached.ListMetadataHavingFrontmatterFields(nil, true)
		if err != nil {
			t.Fatalf("pass %d cached ListMetadata: %v", pass, err)
		}
		wantJSON, err := json.Marshal(wantMeta)
		if err != nil {
			t.Fatal(err)
		}
		gotJSON, err := json.Marshal(gotMeta)
		if err != nil {
			t.Fatal(err)
		}
		if string(wantJSON) != string(gotJSON) {
			t.Fatalf("pass %d ListMetadata JSON mismatch\nwant: %s\n got: %s", pass, wantJSON, gotJSON)
		}
		if !reflect.DeepEqual(plain.Unreadable(), cached.Unreadable()) {
			t.Fatalf("pass %d Unreadable mismatch\nwant: %#v\n got: %#v", pass, plain.Unreadable(), cached.Unreadable())
		}

		// Check ExtraFieldsYAML parity (including anchors/aliases).
		for i := range wantMeta {
			if wantMeta[i].ExtraFieldsYAML() != gotMeta[i].ExtraFieldsYAML() {
				t.Fatalf("pass %d ExtraFieldsYAML mismatch for %s:\nwant:\n%s\ngot:\n%s",
					pass, wantMeta[i].ID, wantMeta[i].ExtraFieldsYAML(), gotMeta[i].ExtraFieldsYAML())
			}
			if wantMeta[i].SearchText() != gotMeta[i].SearchText() {
				t.Fatalf("pass %d SearchText mismatch for %s", pass, wantMeta[i].ID)
			}
		}

		// Status pushdown parity.
		wantOpen, wantTotal, err := plain.ListMetadataMatching(nil, []string{StatusOpen, StatusActive}, true)
		if err != nil {
			t.Fatal(err)
		}
		gotOpen, gotTotal, err := cached.ListMetadataMatching(nil, []string{StatusOpen, StatusActive}, true)
		if err != nil {
			t.Fatal(err)
		}
		if wantTotal != gotTotal || len(wantOpen) != len(gotOpen) {
			t.Fatalf("pass %d ListMetadataMatching = (%d, total=%d), want (%d, total=%d)",
				pass, len(gotOpen), gotTotal, len(wantOpen), wantTotal)
		}

		// Frontmatter key prefilter parity (both native and extra keys).
		wantShuttle, err := plain.ListMetadataHavingFrontmatterFields([]string{"shuttle"}, false)
		if err != nil {
			t.Fatal(err)
		}
		gotShuttle, err := cached.ListMetadataHavingFrontmatterFields([]string{"shuttle"}, false)
		if err != nil {
			t.Fatal(err)
		}
		if len(wantShuttle) != len(gotShuttle) || gotShuttle[0].ID != wantShuttle[0].ID {
			t.Fatalf("pass %d shuttle prefilter mismatch: got %d, want %d", pass, len(gotShuttle), len(wantShuttle))
		}

		// Full body search parity (ListMentioning + FilesHolding).
		for _, term := range []string{"covariance", "zymurgy"} {
			wantFound, wantRuled, err := plain.ListMentioning([]string{term}, ParseFull, true)
			if err != nil {
				t.Fatal(err)
			}
			gotFound, gotRuled, err := cached.ListMentioning([]string{term}, ParseFull, true)
			if err != nil {
				t.Fatal(err)
			}
			wJ, _ := json.Marshal(wantFound)
			gJ, _ := json.Marshal(gotFound)
			if string(wJ) != string(gJ) || !reflect.DeepEqual(wantRuled, gotRuled) {
				t.Fatalf("pass %d ListMentioning(%q) mismatch", pass, term)
			}
		}

		wantHold, err := plain.FilesHolding([]string{"covariance", "zymurgy"}, ParseFull)
		if err != nil {
			t.Fatal(err)
		}
		gotHold, err := cached.FilesHolding([]string{"covariance", "zymurgy"}, ParseFull)
		if err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(wantHold, gotHold) {
			t.Fatalf("pass %d FilesHolding mismatch\nwant: %#v\n got: %#v", pass, wantHold, gotHold)
		}

		// Relationships parity (citations + data-flow consumers).
		for _, target := range []string{"analysis/cov", "data/sample"} {
			wantCites, wantCons, err := plain.ScanRelationships(target)
			if err != nil {
				t.Fatal(err)
			}
			gotCites, gotCons, err := cached.ScanRelationships(target)
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(wantCites, gotCites) || !reflect.DeepEqual(wantCons, gotCons) {
				t.Fatalf("pass %d ScanRelationships(%q) mismatch\ncites: %#v vs %#v\ncons: %#v vs %#v",
					pass, target, gotCites, wantCites, gotCons, wantCons)
			}
		}

		// UID lookup parity (with broken/broken.md present, both must agree on result/error).
		wantUID, wantUIDErr := plain.ListMetadataByUID("01J00000000000000000000002")
		gotUID, gotUIDErr := cached.ListMetadataByUID("01J00000000000000000000002")
		if (wantUIDErr == nil) != (gotUIDErr == nil) {
			t.Fatalf("pass %d ListMetadataByUID err mismatch: got %v, want %v", pass, gotUIDErr, wantUIDErr)
		}
		if wantUIDErr == nil && (len(wantUID) != len(gotUID) || gotUID[0].ID != wantUID[0].ID) {
			t.Fatalf("pass %d ListMetadataByUID mismatch: got %#v, want %#v", pass, gotUID, wantUID)
		}

		// Questions parity.
		wantQ, err := plain.Questions()
		if err != nil {
			t.Fatal(err)
		}
		gotQ, err := cached.Questions()
		if err != nil {
			t.Fatal(err)
		}
		if len(wantQ) != len(gotQ) || len(gotQ) != 1 || len(gotQ[0].Tried) != 1 || len(gotQ[0].Asked) != 1 {
			t.Fatalf("pass %d Questions mismatch: got %d, want %d", pass, len(gotQ), len(wantQ))
		}
	}

	// Remove the broken fiber and verify clean UID lookup parity on warm cache.
	if err := os.RemoveAll(filepath.Join(plain.Root(), "broken")); err != nil {
		t.Fatal(err)
	}
	wantUID, err := plain.ListMetadataByUID("01J00000000000000000000002")
	if err != nil {
		t.Fatal(err)
	}
	gotUID, err := cached.ListMetadataByUID("01J00000000000000000000002")
	if err != nil {
		t.Fatal(err)
	}
	if len(wantUID) != 1 || len(gotUID) != 1 || gotUID[0].ID != wantUID[0].ID || gotUID[0].Name != wantUID[0].Name {
		t.Fatalf("clean ListMetadataByUID mismatch: got %#v, want %#v", gotUID, wantUID)
	}
}

func TestStoreIndexInvalidatesOnAllMutations(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	cacheDir := t.TempDir()
	st := NewStorage(dir).WithCacheDir(cacheDir)
	if err := st.Init(); err != nil {
		t.Fatal(err)
	}

	alphaPath := filepath.Join(st.Root(), "alpha", "alpha.md")
	betaPath := filepath.Join(st.Root(), "beta", "beta.md")
	writeRawMD(t, alphaPath, "---\nname: Alpha v1\nstatus: open\n---\nalpha body tokenone\n")
	writeRawMD(t, betaPath, "---\nname: Beta\nstatus: open\n---\nSee [[alpha]].\n")
	ageStoreFiles(t, st.Root(), 10*time.Second)

	// 1. Cold build + warm body pack build.
	found, _, err := st.ListMentioning([]string{"tokenone"}, ParseFull, false)
	if err != nil || len(found) != 1 || found[0].Name != "Alpha v1" {
		t.Fatalf("initial search = %v, %v", found, err)
	}

	// 2. Edit body ONLY (same byte length as tokenone -> tokentwo!) and verify immediate freshness.
	writeRawMD(t, alphaPath, "---\nname: Alpha v1\nstatus: open\n---\nalpha body tokentwo\n")
	foundOld, _, err := st.ListMentioning([]string{"tokenone"}, ParseFull, false)
	if err != nil || len(foundOld) != 0 {
		t.Fatalf("stale body hit for tokenone: %d, err=%v", len(foundOld), err)
	}
	foundNew, _, err := st.ListMentioning([]string{"tokentwo"}, ParseFull, false)
	if err != nil || len(foundNew) != 1 {
		t.Fatalf("missing updated body hit for tokentwo: %d, err=%v", len(foundNew), err)
	}

	// 3. Rapid back-to-back racy overwrite (same byte length, within milliseconds).
	writeRawMD(t, alphaPath, "---\nname: Alpha v2\nstatus: open\n---\nalpha body tokenthr\n")
	foundRacy, _, err := st.ListMentioning([]string{"tokenthr"}, ParseFull, false)
	if err != nil || len(foundRacy) != 1 || foundRacy[0].Name != "Alpha v2" {
		t.Fatalf("racy edit not seen: %#v, err=%v", foundRacy, err)
	}

	// 4. Add a new fiber and a citation to beta; verify directory invalidation and ScanRelationships.
	gammaPath := filepath.Join(st.Root(), "nested", "gamma", "gamma.md")
	writeRawMD(t, gammaPath, "---\nname: Gamma\nstatus: active\n---\nCites [[beta]].\n")
	cites, _, err := st.ScanRelationships("beta")
	if err != nil || len(cites) != 1 || cites[0].SourceID != "nested/gamma" {
		t.Fatalf("ScanRelationships(beta) after add = %#v, err=%v", cites, err)
	}

	// 5. Add companion report.html beside alpha; verify ReportPath updates immediately.
	reportPath := filepath.Join(filepath.Dir(alphaPath), "report.html")
	writeRawMD(t, reportPath, "<html>report</html>")
	felts, err := st.ListMetadata()
	if err != nil {
		t.Fatal(err)
	}
	var gotReport string
	for _, f := range felts {
		if f.ID == "alpha" {
			gotReport = f.ReportPath
		}
	}
	if !strings.HasSuffix(gotReport, "report.html") {
		t.Fatalf("alpha ReportPath after adding report.html = %q, want suffix report.html", gotReport)
	}

	// 6. Delete nested/gamma; verify immediate removal.
	if err := os.RemoveAll(filepath.Join(st.Root(), "nested")); err != nil {
		t.Fatal(err)
	}
	cites, _, err = st.ScanRelationships("beta")
	if err != nil || len(cites) != 0 {
		t.Fatalf("ScanRelationships(beta) after delete = %#v, err=%v", cites, err)
	}
}

func TestStoreIndexMountedSubstoreSharingAndFreshness(t *testing.T) {
	t.Parallel()
	tmp := t.TempDir()
	cacheDir := t.TempDir()

	outerDir := filepath.Join(tmp, "outer")
	innerDir := filepath.Join(tmp, "inner")
	outer := NewStorage(outerDir).WithCacheDir(cacheDir)
	inner := NewStorage(innerDir).WithCacheDir(cacheDir)
	if err := outer.Init(); err != nil {
		t.Fatal(err)
	}
	if err := inner.Init(); err != nil {
		t.Fatal(err)
	}

	writeRawMD(t, filepath.Join(inner.Root(), "inner.md"), "---\nname: Inner Root\nstatus: active\n---\nInner root body.\n")
	writeRawMD(t, filepath.Join(inner.Root(), "topic", "topic.md"), "---\nname: Topic\nstatus: open\n---\nTopic body.\n")
	writeRawMD(t, filepath.Join(outer.Root(), "work", "work.md"), "---\nname: Work\nstatus: open\n---\nCites [[mounted/topic]].\n")
	if err := os.Symlink(inner.Root(), filepath.Join(outer.Root(), "mounted")); err != nil {
		t.Fatal(err)
	}
	ageStoreFiles(t, inner.Root(), 10*time.Second)
	ageStoreFiles(t, outer.Root(), 10*time.Second)

	// Warm inner first, then query outer.
	innerMeta, err := inner.ListMetadata()
	if err != nil || len(innerMeta) != 2 {
		t.Fatalf("inner ListMetadata = %d, err=%v", len(innerMeta), err)
	}
	var innerEP bool
	for _, f := range innerMeta {
		if f.ID == "inner" {
			innerEP = f.EntryPoint
		}
	}
	if !innerEP {
		t.Fatalf("expected inner root fiber to have EntryPoint=true inside inner store")
	}

	outerMeta, err := outer.ListMetadata()
	if err != nil || len(outerMeta) != 3 {
		t.Fatalf("outer ListMetadata = %d, err=%v", len(outerMeta), err)
	}
	for _, f := range outerMeta {
		if f.ID == "mounted/inner" && f.EntryPoint {
			t.Fatalf("mounted entry-point fiber must have EntryPoint=false in outer store")
		}
	}

	cites, _, err := outer.ScanRelationships("mounted/topic")
	if err != nil || len(cites) != 1 || cites[0].SourceID != "work" {
		t.Fatalf("outer ScanRelationships(mounted/topic) = %#v, err=%v", cites, err)
	}

	// Edit a fiber inside inner store; outer store must see the update immediately.
	writeRawMD(t, filepath.Join(inner.Root(), "topic", "topic.md"), "---\nname: Topic Updated\nstatus: open\n---\nUpdated topic body.\n")
	outerMeta2, err := outer.ListMetadata()
	if err != nil {
		t.Fatal(err)
	}
	foundUpdated := false
	for _, f := range outerMeta2 {
		if f.ID == "mounted/topic" && f.Name == "Topic Updated" {
			foundUpdated = true
		}
	}
	if !foundUpdated {
		t.Fatalf("outer store did not observe edit inside mounted inner store")
	}
}

func TestStoreIndexRecoversFromCorruptionAndReadOnlyCache(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	cacheDir := t.TempDir()
	st := NewStorage(dir).WithCacheDir(cacheDir)
	if err := st.Init(); err != nil {
		t.Fatal(err)
	}
	writeRawMD(t, filepath.Join(st.Root(), "note", "note.md"), "---\nname: Resilient Note\nstatus: open\n---\nbody keyword quasar\n")
	ageStoreFiles(t, st.Root(), 10*time.Second)

	// Populate cache + body pack.
	got, _, err := st.ListMentioning([]string{"quasar"}, ParseFull, false)
	if err != nil || len(got) != 1 {
		t.Fatalf("initial ListMentioning = %d, err=%v", len(got), err)
	}

	entries, err := os.ReadDir(cacheDir)
	if err != nil || len(entries) == 0 {
		t.Fatalf("expected cache files in %s, got %v (%v)", cacheDir, entries, err)
	}

	// Corrupt every cache file (.idx and .body) with truncated/garbage bytes.
	for _, e := range entries {
		p := filepath.Join(cacheDir, e.Name())
		if err := os.WriteFile(p, []byte("FELTIDX3corrupt-garbage"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	got, _, err = st.ListMentioning([]string{"quasar"}, ParseFull, false)
	if err != nil || len(got) != 1 || got[0].Name != "Resilient Note" {
		t.Fatalf("recovery from corrupt cache failed: %#v, err=%v", got, err)
	}

	// Flip a byte in Section 1 of the rebuilt .idx to test lazy section CRC recovery.
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".idx") {
			p := filepath.Join(cacheDir, e.Name())
			raw, err := os.ReadFile(p)
			if err != nil {
				t.Fatal(err)
			}
			raw[len(raw)-1] ^= 0xFF
			if err := os.WriteFile(p, raw, 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}
	meta, err := st.ListMetadata()
	if err != nil || len(meta) != 1 || meta[0].Name != "Resilient Note" {
		t.Fatalf("recovery from flipped section byte failed: %#v, err=%v", meta, err)
	}

	// Read-only cache directory must never fail commands.
	roCache := filepath.Join(t.TempDir(), "ro-cache")
	if err := os.MkdirAll(roCache, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(roCache, 0o700) })
	roStore := NewStorage(dir).WithCacheDir(roCache)
	roMeta, err := roStore.ListMetadata()
	if err != nil || len(roMeta) != 1 || roMeta[0].Name != "Resilient Note" {
		t.Fatalf("read-only cache dir failed: %#v, err=%v", roMeta, err)
	}

	// FELT_NO_CACHE=1 disables disk caching through sysenv.Env.
	noCacheDir := t.TempDir()
	env := sysenv.New(dir, []string{"XDG_CACHE_HOME=" + noCacheDir, "FELT_NO_CACHE=1"})
	noCacheStore := NewStorageWithEnv(env, dir)
	if noCacheStore.cacheDir != "" {
		t.Fatalf("FELT_NO_CACHE=1 left cacheDir = %q", noCacheStore.cacheDir)
	}
}

func TestStoreIndexConcurrentReadersAndWriters(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	cacheDir := t.TempDir()
	setup := NewStorage(dir).WithCacheDir(cacheDir)
	if err := setup.Init(); err != nil {
		t.Fatal(err)
	}
	for i := range 20 {
		id := fmt.Sprintf("item-%02d", i)
		writeRawMD(t, filepath.Join(setup.Root(), id, id+".md"),
			fmt.Sprintf("---\nname: Item %02d\nstatus: open\n---\nBody for %s referencing [[item-00]].\n", i, id))
	}

	var wg sync.WaitGroup
	errCh := make(chan error, 64)

	// 6 concurrent readers sharing cacheDir.
	for r := range 6 {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			s := NewStorage(dir).WithCacheDir(cacheDir)
			s.SilenceWalkWarnings()
			for range 12 {
				if _, err := s.ListMetadata(); err != nil {
					errCh <- fmt.Errorf("reader %d ListMetadata: %w", id, err)
					return
				}
				if _, _, err := s.ListMentioning([]string{"referencing"}, ParseFull, false); err != nil {
					errCh <- fmt.Errorf("reader %d ListMentioning: %w", id, err)
					return
				}
				if _, _, err := s.ScanRelationships("item-00"); err != nil {
					errCh <- fmt.Errorf("reader %d ScanRelationships: %w", id, err)
					return
				}
			}
		}(r)
	}

	// 2 concurrent writers updating fibers atomically.
	for w := range 2 {
		wg.Add(1)
		go func(wid int) {
			defer wg.Done()
			s := NewStorage(dir).WithCacheDir(cacheDir)
			for iter := range 10 {
				target := fmt.Sprintf("item-%02d", (wid*5+iter)%20)
				if _, err := s.Update(target, func(f *Felt) error {
					f.Outcome = fmt.Sprintf("writer %d iter %d", wid, iter)
					return nil
				}); err != nil {
					errCh <- fmt.Errorf("writer %d update %s: %w", wid, target, err)
					return
				}
			}
		}(w)
	}

	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}
}
