package shuttlecli

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/cailmdaley/felt/internal/shuttle"
	"github.com/cailmdaley/felt/internal/sysenv"
)

const provenanceSession = "01a02f80-b023-7ed2-8f3d-8f5b7b94ce21"

// The one-record composite body that names the session's owning host.
const provenanceOwnerRecords = `{"records":[{"session":"` + provenanceSession + `","host":"candide"}]}`

// daemonStub serves the given routes as env's daemon. Every other path 404s,
// so an unexpected request still fails loudly.
func daemonStub(t testing.TB, env *sysenv.Env, routes map[string]http.HandlerFunc) *httptest.Server {
	t.Helper()
	return serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if h, ok := routes[r.URL.Path]; ok {
			h(w, r)
			return
		}
		http.NotFound(w, r)
	}))
}

func jsonBody(body string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(body)) }
}

func TestShuttleSessions_FollowsUIDAndDedupesHistory(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	daemonStub(t, env, map[string]http.HandlerFunc{
		sessionsCompositePath: func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"records":[
          {"fiber":"old/name","uid":"01UID","session":"` + provenanceSession + `","host":"candide","harness":"codex","kind":"dispatch","agent":"codex-luna","model":"gpt-6","collaboration":{"collaborator":{"uid":"01ARZ3NDEKTSV4RRFFQ69G5FAV","origin":"candide"}},"at":1,"transcript":{"availability":"available_remote","host":"candide","source_path":"/remote/codex.jsonl","byte_count":3,"sha256":"abc"}},
          {"fiber":"new/name","uid":"01UID","session":"` + provenanceSession + `","host":"candide","harness":"codex","kind":"resume","agent":"codex-sol","model":"gpt-6.1","role":"vizier","at":2,"transcript":{"availability":"available_remote","host":"candide","source_path":"/remote/codex.jsonl","byte_count":3,"sha256":"abc"}},
          {"fiber":"new/name","uid":"01UID","session":"other","host":"cineca","harness":"claude-code","kind":"dispatch","at":3,"transcript":{"availability":"transcript_missing"}},
          {"fiber":"other","uid":"02UID","session":"ignored","host":"candide","harness":"codex","kind":"dispatch","at":4}
        ]}`))
		},
	})
	out, _, err := executeIn(t, env, t.TempDir(), "sessions", "new/name", "--json")
	if err != nil {
		t.Fatalf("sessions: %v\n%s", err, out)
	}
	var rows []SessionProvenance
	if err := json.Unmarshal([]byte(out), &rows); err != nil {
		t.Fatalf("decode: %v\n%s", err, out)
	}
	if len(rows) != 2 {
		t.Fatalf("expected two distinct host/harness/session rows, got %#v", rows)
	}
	if rows[0].Fiber != "old/name" || rows[1].Fiber != "new/name" {
		t.Fatalf("historical fiber paths/order were not retained: %#v", rows)
	}
	if len(rows[0].Events) != 2 || rows[0].Events[0].Kind != "dispatch" || rows[0].Events[1].Kind != "resume" {
		t.Fatalf("duplicate ledger rows did not preserve ordered lifecycle events: %#v", rows[0].Events)
	}
	if rows[0].Agent != "codex-luna" || rows[0].Model != "gpt-6" || !strings.Contains(string(rows[0].Collaboration), `"collaborator"`) {
		t.Fatalf("dispatch attribution missing from row: %#v", rows[0])
	}
	if rows[0].Address != "shuttle://candide/codex/"+provenanceSession {
		t.Fatalf("codex address = %q", rows[0].Address)
	}
	if rows[1].Harness != "claude-code" || rows[1].Address != "shuttle://cineca/claude/other" {
		t.Fatalf("ledger harness spelling did not produce a canonical address: %#v", rows[1])
	}
	if rows[0].Events[1].Agent != "codex-sol" || rows[0].Events[1].Model != "gpt-6.1" || rows[0].Events[1].Role != "vizier" || len(rows[0].Events[1].Collaboration) != 0 {
		t.Fatalf("resume attribution missing from event: %#v", rows[0].Events[1])
	}
}

func TestShuttleTranscript_RemoteVerifiesAndCachesExactBytes(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	body := []byte("{\"type\":\"response_item\"}\n")
	digest := sha256.Sum256(body)
	daemonStub(t, env, map[string]http.HandlerFunc{
		sessionsCompositePath: jsonBody(provenanceOwnerRecords),
		transcriptPath:        jsonBody(`{"session":"` + provenanceSession + `","availability":"available_remote","host":"candide","harness":"codex","source_path":"/remote/codex.jsonl","byte_count":` + strconv.Itoa(len(body)) + `,"sha256":"` + hex.EncodeToString(digest[:]) + `"}`),
		"/api/v1/transcript/raw": func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("X-Transcript-Byte-Count", "25")
			w.Header().Set("X-Transcript-SHA256", hex.EncodeToString(digest[:]))
			_, _ = w.Write(body)
		},
	})
	cache := t.TempDir()
	env.Set("SHUTTLE_TRANSCRIPT_CACHE_DIR", cache)
	out, _, err := executeIn(t, env, t.TempDir(), "transcript", provenanceSession)
	if err != nil {
		t.Fatalf("transcript: %v\n%s", err, out)
	}
	path := strings.TrimSpace(out)
	if filepath.Dir(path) != cache {
		t.Fatalf("cache path = %q, want under %q", path, cache)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read cache: %v", err)
	}
	if string(got) != string(body) {
		t.Fatalf("cache changed transcript bytes: %q", got)
	}
}

func TestShuttleTranscript_RemoteAcceptsEmptyFileWithoutSourcePath(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	digest := sha256.Sum256(nil)
	daemonStub(t, env, map[string]http.HandlerFunc{
		sessionsCompositePath: jsonBody(provenanceOwnerRecords),
		transcriptPath:        jsonBody(`{"session":"` + provenanceSession + `","availability":"available_remote","host":"candide","byte_count":0,"sha256":"` + hex.EncodeToString(digest[:]) + `"}`),
		"/api/v1/transcript/raw": func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("X-Transcript-Byte-Count", "0")
			w.Header().Set("X-Transcript-SHA256", hex.EncodeToString(digest[:]))
		},
	})
	env.Set("SHUTTLE_TRANSCRIPT_CACHE_DIR", t.TempDir())
	out, _, err := executeIn(t, env, t.TempDir(), "transcript", provenanceSession)
	if err != nil {
		t.Fatalf("empty transcript: %v\n%s", err, out)
	}
	info, err := os.Stat(strings.TrimSpace(out))
	if err != nil {
		t.Fatal(err)
	}
	if info.Size() != 0 {
		t.Fatalf("cached empty transcript has %d bytes", info.Size())
	}
}

func TestShuttleTranscript_RawSnapshotReceiptWinsWhenLiveFileGrew(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	old := []byte("old\n")
	current := []byte("old\nnew\n")
	oldDigest := sha256.Sum256(old)
	currentDigest := sha256.Sum256(current)
	daemonStub(t, env, map[string]http.HandlerFunc{
		sessionsCompositePath: jsonBody(provenanceOwnerRecords),
		transcriptPath:        jsonBody(`{"session":"` + provenanceSession + `","availability":"available_remote","host":"candide","source_path":"/remote/live.jsonl","byte_count":` + strconv.Itoa(len(old)) + `,"sha256":"` + hex.EncodeToString(oldDigest[:]) + `"}`),
		"/api/v1/transcript/raw": func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("X-Transcript-Byte-Count", strconv.Itoa(len(current)))
			w.Header().Set("X-Transcript-SHA256", hex.EncodeToString(currentDigest[:]))
			_, _ = w.Write(current)
		},
	})
	env.Set("SHUTTLE_TRANSCRIPT_CACHE_DIR", t.TempDir())
	out, _, err := executeIn(t, env, t.TempDir(), "transcript", provenanceSession)
	if err != nil {
		t.Fatalf("growing transcript: %v\n%s", err, out)
	}
	got, err := os.ReadFile(strings.TrimSpace(out))
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(current) {
		t.Fatalf("cached bytes = %q, want current raw snapshot %q", got, current)
	}
}

func TestShuttleTranscript_RejectsNonUUIDBeforeHTTP(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	env.Set("SHUTTLE_DAEMON_URL", "http://127.0.0.1:1")
	if _, _, err := executeIn(t, env, t.TempDir(), "transcript", "not-a-session"); err == nil || !strings.Contains(err.Error(), "invalid session ID") {
		t.Fatalf("expected UUID validation error, got %v", err)
	}
}

func TestShuttleTranscript_HashMismatchPreservesExistingCache(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	good := []byte("previous verified transcript\n")
	bad := []byte("truncated transfer\n")
	goodDigest := sha256.Sum256(good)
	daemonStub(t, env, map[string]http.HandlerFunc{
		sessionsCompositePath:    jsonBody(provenanceOwnerRecords),
		transcriptPath:           jsonBody(`{"session":"` + provenanceSession + `","availability":"available_remote","host":"candide","source_path":"/remote/codex.jsonl","byte_count":` + strconv.Itoa(len(good)) + `,"sha256":"` + hex.EncodeToString(goodDigest[:]) + `"}`),
		"/api/v1/transcript/raw": func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(bad) },
	})
	cache := t.TempDir()
	env.Set("SHUTTLE_TRANSCRIPT_CACHE_DIR", cache)
	_, destination, err := newApp(env).transcriptCachePath(provenanceSession)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(destination, good, 0o600); err != nil {
		t.Fatal(err)
	}

	if _, _, err := executeIn(t, env, t.TempDir(), "transcript", provenanceSession); err == nil || !strings.Contains(err.Error(), "byte count") {
		t.Fatalf("expected verified transfer failure, got %v", err)
	}
	got, err := os.ReadFile(destination)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(good) {
		t.Fatalf("failed transfer replaced verified cache: %q", got)
	}
	matches, err := filepath.Glob(filepath.Join(cache, ".*.tmp"))
	if err != nil {
		t.Fatal(err)
	}
	if len(matches) != 0 {
		t.Fatalf("failed transfer left temporary files: %v", matches)
	}
}

func TestShuttleTranscript_LocalJSONCarriesBothPaths(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	native := "/Users/cail/.codex/sessions/rollout.jsonl"
	daemonStub(t, env, map[string]http.HandlerFunc{
		sessionsCompositePath: jsonBody(`{"records":[{"session":"` + provenanceSession + `","host":"local"}]}`),
		transcriptPath:        jsonBody(`{"session":"` + provenanceSession + `","availability":"available_local","host":"local","harness":"codex","source_path":"` + native + `","byte_count":12,"sha256":"abc"}`),
	})
	out, _, err := executeIn(t, env, t.TempDir(), "transcript", provenanceSession, "--json")
	if err != nil {
		t.Fatalf("transcript --json: %v\n%s", err, out)
	}
	var result transcriptCommandResult
	if err := json.Unmarshal([]byte(out), &result); err != nil {
		t.Fatal(err)
	}
	if result.SourcePath != native || result.LocalPath != native {
		t.Fatalf("local JSON paths = source %q local %q, want %q", result.SourcePath, result.LocalPath, native)
	}
}

func TestIdentityPendingAppendsAlongsideHistoricalSessions(t *testing.T) {
	t.Parallel()
	f := shuttleFeltWithBlock(t, map[string]any{
		"kind":    "oneshot",
		"runtime": map[string]any{"dispatched_at": "2026-08-23T18:00:00Z"},
	})
	rows := []SessionProvenance{{Session: provenanceSession, UID: "01UID"}}
	got := addIdentityPending("new/name", "01UID", rows, f)
	if len(got) != 2 || got[1].Transcript.Availability != "identity_pending" {
		t.Fatalf("pending dispatch should append to historical rows: %#v", got)
	}
	if !runtimeDispatched(f) {
		t.Fatal("dispatched_at without session_uuid should be pending")
	}
	if err := shuttle.SetRuntimeField(f, "session_uuid", provenanceSession); err != nil {
		t.Fatal(err)
	}
	if runtimeDispatched(f) {
		t.Fatal("captured session_uuid must clear identity_pending")
	}
}

func TestCompositeFiberRuntimePendingRequiresMissingSession(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	daemonStub(t, env, map[string]http.HandlerFunc{
		"/api/v1/fibers/composite": jsonBody(`{"fibers":[{"fiber":{"id":"01UID","slug":"remote/name","shuttle":{"runtime":{"dispatched_at":"2026-08-23T18:00:00Z"}}}}]}`),
	})
	if !newApp(env).compositeFiberRuntimePending("remote/name") {
		t.Fatal("remote dispatched_at without session_uuid should be pending")
	}
}

func TestApplyOriginFreshnessDoesNotChangeAvailability(t *testing.T) {
	t.Parallel()
	rows := []SessionProvenance{{
		Host: "cineca",
		Transcript: TranscriptReceipt{
			Availability: "available_remote",
		},
	}}
	got := applyOriginFreshness(rows, map[string]any{"cineca": map[string]any{"stale": true}})
	if !got[0].Stale || got[0].Transcript.Availability != "available_remote" {
		t.Fatalf("origin freshness and transcript availability were conflated: %#v", got[0])
	}
}

// One daemon fake serving all four composite/transcript surfaces, so reverse
// lookup and materialization can be exercised end to end.
func provenanceDaemon(t *testing.T, env *sysenv.Env, transcriptBody []byte) *httptest.Server {
	t.Helper()
	digest := sha256.Sum256(transcriptBody)
	return daemonStub(t, env, map[string]http.HandlerFunc{
		sessionsCompositePath: jsonBody(`{"records":[
              {"fiber":"old/name","uid":"01UID","session":"` + provenanceSession + `","host":"candide","harness":"codex","kind":"dispatch","at":1},
              {"fiber":"new/name","uid":"01UID","session":"` + provenanceSession + `","host":"candide","harness":"codex","kind":"resume","at":2}
            ]}`),
		"/api/v1/commits/composite": jsonBody(`{"records":[{"sha":"79def80abc123","session":"` + provenanceSession + `","kind":"commit","at":5}]}`),
		"/api/v1/fibers/composite":  jsonBody(`{"fibers":[{"fiber":{"id":"01UID","slug":"new/name","status":"closed","tempered":true}}]}`),
		transcriptPath:              jsonBody(`{"session":"` + provenanceSession + `","availability":"available_remote","host":"candide","harness":"codex","source_path":"/remote/codex.jsonl","byte_count":` + strconv.Itoa(len(transcriptBody)) + `,"sha256":"` + hex.EncodeToString(digest[:]) + `"}`),
		"/api/v1/transcript/raw": func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("X-Transcript-Byte-Count", strconv.Itoa(len(transcriptBody)))
			w.Header().Set("X-Transcript-SHA256", hex.EncodeToString(digest[:]))
			_, _ = w.Write(transcriptBody)
		},
	})
}

func TestShuttleSessions_ProvenanceTableIncludesAddress(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	provenanceDaemon(t, env, []byte("x\n"))
	out, _, err := executeIn(t, env, t.TempDir(), "sessions", "new/name")
	if err != nil {
		t.Fatalf("sessions: %v\n%s", err, out)
	}
	if !strings.Contains(out, "ADDRESS") || !strings.Contains(out, "shuttle://candide/codex/"+provenanceSession) {
		t.Fatalf("provenance table omitted address column or address: %s", out)
	}
}

func TestShuttleSessions_ProvenanceTablePrintsCanonicalHarness(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	const session = "d8c9c483-4c45-4e67-85fd-9d21f92417ee"
	daemonStub(t, env, map[string]http.HandlerFunc{
		sessionsCompositePath:      jsonBody(`{"records":[{"fiber":"work/worker","uid":"01UID","session":"` + session + `","host":"node","harness":"claude-code","kind":"dispatch","at":1,"transcript":{"availability":"transcript_missing"}}]}`),
		"/api/v1/fibers/composite": jsonBody(`{"fibers":[]}`),
	})
	out, _, err := executeIn(t, env, t.TempDir(), "sessions", "work/worker")
	if err != nil {
		t.Fatalf("sessions: %v\n%s", err, out)
	}
	if strings.Contains(out, "claude-code") || !strings.Contains(out, "claude") ||
		!strings.Contains(out, "shuttle://node/claude/"+session) {
		t.Fatalf("provenance table did not use canonical harness addressing: %s", out)
	}
}

func TestShuttleSessions_AppTranscriptAddressUsesThreadID(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	const transcriptID = "22222222-2222-4222-8222-222222222222"
	const threadID = "11111111-1111-4111-8111-111111111111"
	daemonStub(t, env, map[string]http.HandlerFunc{
		sessionsCompositePath:      jsonBody(`{"records":[{"fiber":"work/worker","uid":"01UID","session":"` + transcriptID + `","thread_id":"` + threadID + `","host":"node","harness":"codex","kind":"claim","at":1,"transcript":{"availability":"transcript_missing"}}]}`),
		"/api/v1/fibers/composite": jsonBody(`{"fibers":[]}`),
	})
	out, _, err := executeIn(t, env, t.TempDir(), "sessions", "work/worker", "--json")
	if err != nil {
		t.Fatalf("sessions: %v\n%s", err, out)
	}
	var rows []SessionProvenance
	if err := json.Unmarshal([]byte(out), &rows); err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 || rows[0].Session != transcriptID || rows[0].Address != "shuttle://node/codex/"+threadID {
		t.Fatalf("app transcript/thread pairing = %#v", rows)
	}
}

func TestShuttleSessions_ReverseLookupBySessionUUID(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	provenanceDaemon(t, env, []byte("x\n"))
	out, _, err := executeIn(t, env, t.TempDir(), "sessions", provenanceSession, "--json")
	if err != nil {
		t.Fatalf("reverse lookup: %v\n%s", err, out)
	}
	var result struct {
		Owner    sessionOwner        `json:"owner"`
		Sessions []SessionProvenance `json:"sessions"`
	}
	if err := json.Unmarshal([]byte(out), &result); err != nil {
		t.Fatalf("decode: %v\n%s", err, out)
	}
	if result.Owner.Fiber != "new/name" || result.Owner.UID != "01UID" {
		t.Fatalf("owner = %#v, want most-recent fiber new/name", result.Owner)
	}
	if result.Owner.Status != "closed" || !result.Owner.Tempered {
		t.Fatalf("disposition not resolved: %#v", result.Owner)
	}
	if len(result.Sessions) != 1 || len(result.Sessions[0].Events) != 2 {
		t.Fatalf("owning fiber's session rows missing: %#v", result.Sessions)
	}
}

func TestShuttleSessions_ReverseLookupByCodexThreadID(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	const transcriptID = "22222222-2222-4222-8222-222222222222"
	const threadID = "11111111-1111-4111-8111-111111111111"
	daemonStub(t, env, map[string]http.HandlerFunc{
		sessionsCompositePath:      jsonBody(`{"records":[{"fiber":"work/worker","uid":"01UID","session":"` + transcriptID + `","thread_id":"` + threadID + `","host":"node","harness":"codex","kind":"claim","at":1,"transcript":{"availability":"transcript_missing"}}]}`),
		"/api/v1/fibers/composite": jsonBody(`{"fibers":[]}`),
	})
	out, _, err := executeIn(t, env, t.TempDir(), "sessions", threadID, "--json")
	if err != nil {
		t.Fatalf("sessions: %v\n%s", err, out)
	}
	var result struct {
		Owner sessionOwner        `json:"owner"`
		Rows  []SessionProvenance `json:"sessions"`
	}
	if err := json.Unmarshal([]byte(out), &result); err != nil {
		t.Fatal(err)
	}
	if result.Owner.Session != threadID || result.Owner.Fiber != "work/worker" || len(result.Rows) != 1 ||
		result.Rows[0].Address != "shuttle://node/codex/"+threadID {
		t.Fatalf("thread-id lookup did not preserve the peer address: %#v", result)
	}
}

func TestShuttleSessions_ReverseLookupByCommit(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	provenanceDaemon(t, env, []byte("x\n"))
	out, _, err := executeIn(t, env, t.TempDir(), "sessions", "--commit", "79def80", "--json")
	if err != nil {
		t.Fatalf("commit lookup: %v\n%s", err, out)
	}
	var result struct {
		Owner sessionOwner `json:"owner"`
	}
	if err := json.Unmarshal([]byte(out), &result); err != nil {
		t.Fatal(err)
	}
	if result.Owner.Session != provenanceSession || result.Owner.Fiber != "new/name" {
		t.Fatalf("commit did not resolve through the ledgers: %#v", result.Owner)
	}
}

func TestShuttleSessions_UnrecordedCommitIsHonest(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	provenanceDaemon(t, env, []byte("x\n"))
	_, _, err := executeIn(t, env, t.TempDir(), "sessions", "--commit", "deadbeef")
	if err == nil || !strings.Contains(err.Error(), "not recorded") {
		t.Fatalf("want honest not-recorded error, got %v", err)
	}
}

func TestShuttleSessions_MaterializeWritesManifestAndTranscripts(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	body := []byte("{\"type\":\"response_item\"}\n")
	provenanceDaemon(t, env, body)
	env.Set("SHUTTLE_TRANSCRIPT_CACHE_DIR", t.TempDir())
	dir := t.TempDir()
	out, _, err := executeIn(t, env, t.TempDir(), "sessions", "new/name", "--materialize", "--dir", dir, "--json")
	if err != nil {
		t.Fatalf("materialize: %v\n%s", err, out)
	}
	var result struct {
		Manifest string `json:"manifest"`
	}
	if err := json.Unmarshal([]byte(out), &result); err != nil {
		t.Fatal(err)
	}
	if result.Manifest != filepath.Join(dir, "manifest.json") {
		t.Fatalf("manifest path = %q", result.Manifest)
	}
	raw, err := os.ReadFile(result.Manifest)
	if err != nil {
		t.Fatal(err)
	}
	var manifest transcriptManifest
	if err := json.Unmarshal(raw, &manifest); err != nil {
		t.Fatal(err)
	}
	if manifest.Fiber != "new/name" || manifest.UID != "01UID" || len(manifest.Sessions) != 1 {
		t.Fatalf("manifest = %#v", manifest)
	}
	item := manifest.Sessions[0]
	if item.Availability != "available_remote" || item.LocalPath == "" || len(item.Events) != 2 {
		t.Fatalf("manifest item incomplete: %#v", item)
	}
	got, err := os.ReadFile(item.LocalPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(body) {
		t.Fatalf("materialized transcript bytes changed: %q", got)
	}
}

func TestShuttleSessions_ReverseLookupKeysOnLedgerUIDNotPath(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	// Fiber-less ledger rows: path round-tripping would match the first
	// fiber-less row (01OTHER); keying on the ledger's own UID must not.
	daemonStub(t, env, map[string]http.HandlerFunc{
		sessionsCompositePath: jsonBody(`{"records":[
              {"uid":"01OTHER","session":"aaaaaaaa-0000-4000-8000-000000000000","host":"h","harness":"codex","kind":"dispatch","at":1,"transcript":{"availability":"transcript_missing"}},
              {"uid":"01UID","session":"` + provenanceSession + `","host":"h","harness":"codex","kind":"dispatch","at":2,"transcript":{"availability":"transcript_missing"}}
            ]}`),
		"/api/v1/fibers/composite": jsonBody(`{"fibers":[]}`),
	})
	out, _, err := executeIn(t, env, t.TempDir(), "sessions", provenanceSession, "--json")
	if err != nil {
		t.Fatalf("reverse lookup: %v\n%s", err, out)
	}
	var result struct {
		Owner    sessionOwner        `json:"owner"`
		Sessions []SessionProvenance `json:"sessions"`
	}
	if err := json.Unmarshal([]byte(out), &result); err != nil {
		t.Fatal(err)
	}
	if result.Owner.UID != "01UID" {
		t.Fatalf("owner = %#v", result.Owner)
	}
	if len(result.Sessions) != 1 || result.Sessions[0].UID != "01UID" || result.Sessions[0].Session != provenanceSession {
		t.Fatalf("listed a different fiber's sessions: %#v", result.Sessions)
	}
}

func TestShuttleSessions_AmbiguousCommitPrefixErrors(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	daemonStub(t, env, map[string]http.HandlerFunc{
		"/api/v1/commits/composite": jsonBody(`{"records":[
              {"sha":"79def80aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","session":"s1"},
              {"sha":"79def80bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","session":"s2"}
            ]}`),
		sessionsCompositePath: jsonBody(`{"records":[]}`),
	})
	_, _, err := executeIn(t, env, t.TempDir(), "sessions", "--commit", "79def80")
	if err == nil || !strings.Contains(err.Error(), "ambiguous") {
		t.Fatalf("want ambiguous-prefix error, got %v", err)
	}
}

func TestMaterialize_LocalWithoutPathIsAnErrorNotAbsence(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	rows := []SessionProvenance{{
		Session:    provenanceSession,
		Transcript: TranscriptReceipt{Availability: "available_local"},
	}}
	dir := t.TempDir()
	path, err := newApp(env).materializeFiberTranscripts("f", "01UID", rows, dir)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var manifest transcriptManifest
	if err := json.Unmarshal(raw, &manifest); err != nil {
		t.Fatal(err)
	}
	item := manifest.Sessions[0]
	if item.Error == "" || item.LocalPath != "" || item.Availability != "available_local" {
		t.Fatalf("pathless local transcript must carry an explicit error: %#v", item)
	}
}

func TestShuttleTranscript_ExplicitHostResolvesUnlistedRemoteSession(t *testing.T) {
	t.Parallel()
	const session = "a62d21c1-908a-4730-b106-ef6ac0209580"
	body := []byte("{\"type\":\"user\"}\n")
	digest := sha256.Sum256(body)
	for _, tc := range []struct {
		name string
		args []string
	}{
		{name: "host-flag", args: []string{"transcript", session, "--host", "trillium"}},
		{name: "at-host", args: []string{"transcript", session + "@trillium"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			env := testEnv(t)
			var seenHost string
			daemonStub(t, env, map[string]http.HandlerFunc{
				sessionsCompositePath: jsonBody(`{"records":[]}`),
				transcriptPath: func(w http.ResponseWriter, r *http.Request) {
					seenHost = r.URL.Query().Get("host")
					if got := r.URL.Query().Get("session"); got != session {
						t.Errorf("session query = %q, want %q", got, session)
					}
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"session":"` + session + `","availability":"available_remote","host":"trillium","harness":"claude-code","source_path":"/remote/session.jsonl","byte_count":` + strconv.Itoa(len(body)) + `,"sha256":"` + hex.EncodeToString(digest[:]) + `"}`))
				},
				"/api/v1/transcript/raw": func(w http.ResponseWriter, _ *http.Request) {
					w.Header().Set("X-Transcript-Byte-Count", strconv.Itoa(len(body)))
					w.Header().Set("X-Transcript-SHA256", hex.EncodeToString(digest[:]))
					_, _ = w.Write(body)
				},
			})
			out, _, err := executeIn(t, env, t.TempDir(), tc.args...)
			if err != nil {
				t.Fatalf("transcript %v: %v\n%s", tc.args, err, out)
			}
			if seenHost != "trillium" {
				t.Fatalf("daemon query host = %q, want trillium", seenHost)
			}
			gotPath := strings.TrimSpace(out)
			data, err := os.ReadFile(gotPath)
			if err != nil || string(data) != string(body) {
				t.Fatalf("materialized file %q: err=%v data=%q", gotPath, err, data)
			}
		})
	}
}

func TestShuttleTranscript_ConflictingHostErrors(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	_, _, err := executeIn(t, env, t.TempDir(), "transcript", provenanceSession+"@trillium", "--host", "nibi")
	if err == nil || !strings.Contains(err.Error(), "conflicting hosts") {
		t.Fatalf("want conflicting-hosts error, got %v", err)
	}
}
