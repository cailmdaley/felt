package transcriptsearch

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/sysenv"
	"github.com/cailmdaley/felt/internal/transcriptindex"
)

func testEnv(t *testing.T) *sysenv.Env {
	t.Helper()
	home := t.TempDir()
	return sysenv.New(home, []string{
		"HOME=" + home,
		"XDG_CACHE_HOME=" + filepath.Join(home, "cache"),
		"XDG_CONFIG_HOME=" + filepath.Join(home, "config"),
		"PATH=" + os.Getenv("PATH"),
	})
}

func TestConfigMissingDefaultsToLocalAndRejectsMalformed(t *testing.T) {
	env := testEnv(t)
	cfg, err := LoadConfig(env)
	if err != nil {
		t.Fatalf("missing config should default cleanly: %v", err)
	}
	if cfg.EffectiveBackendName(env, "") != "local" || cfg.PushEnabled() {
		t.Fatalf("unexpected defaults: %+v", cfg)
	}
	b, isLocal, err := ResolveBackend(env, cfg, cfg.EffectiveBackendName(env, ""))
	if err != nil || !isLocal || b != nil {
		t.Fatalf("want local default: b=%v isLocal=%v err=%v", b, isLocal, err)
	}

	// Malformed JSON fails with file path.
	cfgPath := filepath.Join(t.TempDir(), "search.json")
	env.Set(ConfigEnvVar, cfgPath)
	if err := os.WriteFile(cfgPath, []byte(`{"version": 1, "unknown_key": true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadConfig(env); err == nil || !strings.Contains(err.Error(), cfgPath) {
		t.Fatalf("expected error naming %s, got %v", cfgPath, err)
	}
}

func TestPluginAutoDiscovery(t *testing.T) {
	env := testEnv(t)
	pluginDir := t.TempDir()
	env.Set(BackendsDirEnvVar, pluginDir)
	script := filepath.Join(pluginDir, "shuttle-search-demo")
	body := `#!/bin/sh
verb="$1"
cat >/dev/null
case "$verb" in
  scope)
    echo '{"backend":"demo","kind":"fleet","hosts":[{"host":"box-a","sessions":3,"messages":12,"updated_at":"2026-12-03T10:00:00Z"}]}'
    ;;
  search)
    echo '{"protocol":1,"scope":{"backend":"demo","kind":"fleet","hosts":[{"host":"box-a","sessions":3,"messages":12}]},"hits":[{"host":"box-a","session":"11111111-1111-4111-8111-111111111111","harness":"claude","project":"/work/a","path":"/p/s.jsonl","line":4,"timestamp":"2026-12-03T10:00:00Z","role":"assistant","score":9.5,"snippet":"found «needle»","matches":1,"title":"Demo title"}],"errors":[]}'
    ;;
  *)
    echo "unsupported $verb" >&2
    exit 2
    ;;
esac
`
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadConfig(env)
	if err != nil {
		t.Fatal(err)
	}
	b, isLocal, err := ResolveBackend(env, cfg, "demo")
	if err != nil || isLocal || b == nil {
		t.Fatalf("auto-discovery failed: b=%v isLocal=%v err=%v", b, isLocal, err)
	}
	resp, err := b.Search(context.Background(), SearchRequest{Query: "needle", Limit: 10})
	if err != nil {
		t.Fatalf("exec search: %v", err)
	}
	if len(resp.Hits) != 1 || resp.Hits[0].Host != "box-a" || resp.Hits[0].Title != "Demo title" {
		t.Fatalf("unexpected exec response: %+v", resp)
	}
	sc, err := b.Scope(context.Background())
	if err != nil || sc.Backend != "demo" || len(sc.Hosts) != 1 {
		t.Fatalf("unexpected scope: %+v err=%v", sc, err)
	}
}

func TestShardStoreMultiHostPushSearchPruneShowAndIdempotency(t *testing.T) {
	ctx := context.Background()
	store := NewShardStore("central", t.TempDir())
	store.now = func() time.Time { return time.Date(2026, 12, 3, 22, 0, 0, 0, time.UTC) }

	batchA := PushBatch{
		Protocol: ProtocolVersion,
		Host:     "workstation",
		SentAt:   "2026-12-03T22:00:00Z",
		Files: []PushFile{
			{
				Mode:    "replace",
				Path:    "/home/dev/.claude/projects/-app/aaaaaaaa-1111-4111-8111-111111111111.jsonl",
				Session: "aaaaaaaa-1111-4111-8111-111111111111",
				Harness: "claude",
				Project: "/work/app",
				Month:   "2026-10",
				Title:   "Old covariance run",
				Messages: []PushMessage{
					{Line: 1, Seq: 0, Timestamp: "2026-10-15T10:00:00Z", Role: "user", Text: "Check the covariance matrix inversion"},
					{Line: 2, Seq: 0, Timestamp: "2026-10-15T10:01:00Z", Role: "tool_result", Text: "covariance matrix converged"},
				},
			},
			{
				Mode:    "replace",
				Path:    "/home/dev/.claude/projects/-app/bbbbbbbb-2222-4222-8222-222222222222.jsonl",
				Session: "bbbbbbbb-2222-4222-8222-222222222222",
				Harness: "claude",
				Project: "/work/app",
				Month:   "2026-12",
				Title:   "Recent covariance fix",
				Messages: []PushMessage{
					{Line: 5, Seq: 0, Timestamp: "2026-12-02T14:00:00Z", Role: "assistant", Text: "Fixed the covariance matrix conditioning"},
				},
			},
			{
				Mode:     "replace",
				Path:     "/home/dev/.claude/projects/-app/bbbbbbbb-2222-4222-8222-222222222222/subagents/agent-check-12345678abcd.jsonl",
				Session:  "bbbbbbbb-2222-4222-8222-222222222222",
				Harness:  "claude",
				Project:  "/work/app",
				Month:    "2026-12",
				Subagent: "verify math",
				Messages: []PushMessage{
					{Line: 1, Seq: 0, Timestamp: "2026-12-02T14:05:00Z", Role: "assistant", Text: "covariance covariance covariance matrix check"},
				},
			},
		},
	}

	ack, err := store.Push(ctx, batchA)
	if err != nil {
		t.Fatalf("push workstation: %v", err)
	}
	if ack.AcceptedFiles != 3 || ack.AcceptedMessages != 4 {
		t.Fatalf("unexpected ack: %+v", ack)
	}
	// Idempotent retry must not duplicate messages.
	if _, err := store.Push(ctx, batchA); err != nil {
		t.Fatalf("retry push: %v", err)
	}

	batchB := PushBatch{
		Protocol: ProtocolVersion,
		Host:     "cluster-a",
		SentAt:   "2026-12-03T22:00:00Z",
		Files: []PushFile{
			{
				Mode:    "replace",
				Path:    "/home/dev/.codex/sessions/rollout-cccccccc-3333-4333-8333-333333333333.jsonl",
				Session: "cccccccc-3333-4333-8333-333333333333",
				Harness: "codex",
				Project: "/work/sim",
				Month:   "2026-12",
				Title:   "Cluster covariance run",
				Messages: []PushMessage{
					{Line: 10, Seq: 0, Timestamp: "2026-12-03T09:00:00Z", Role: "assistant", Text: "Running covariance matrix on cluster"},
				},
			},
		},
	}
	if _, err := store.Push(ctx, batchB); err != nil {
		t.Fatalf("push cluster-a: %v", err)
	}

	// Fleet-wide search sees both hosts and groups main-thread over subagent.
	resp, err := store.Search(ctx, SearchRequest{Query: "covariance matrix", Limit: 10})
	if err != nil {
		t.Fatalf("search: %v", err)
	}
	if resp.Scope.Kind != "fleet" || len(resp.Scope.Hosts) != 2 {
		t.Fatalf("unexpected scope: %+v", resp.Scope)
	}
	if len(resp.Hits) != 3 {
		t.Fatalf("want 3 sessions across 2 hosts, got %d: %+v", len(resp.Hits), resp.Hits)
	}
	for _, h := range resp.Hits {
		if h.Session == "bbbbbbbb-2222-4222-8222-222222222222" {
			if transcriptindex.IsSubagentPath(h.Path) {
				t.Fatalf("expected main thread to represent session bbbbbbbb, got %s", h.Path)
			}
			if h.Matches != 2 {
				t.Fatalf("expected 2 matches (main + subagent), got %d", h.Matches)
			}
		}
		if !strings.Contains(h.Snippet, "«covariance") {
			t.Fatalf("snippet missing markers: %q", h.Snippet)
		}
	}

	// Host filter narrows to cluster-a only.
	resp, err = store.Search(ctx, SearchRequest{Query: "covariance", Hosts: []string{"cluster-a"}, Limit: 10})
	if err != nil || len(resp.Hits) != 1 || resp.Hits[0].Host != "cluster-a" {
		t.Fatalf("host filter failed: %+v err=%v", resp.Hits, err)
	}

	// Session filters match by prefix, the form search prints.
	resp, err = store.Search(ctx, SearchRequest{Query: "covariance", Sessions: []string{"cccccccc"}, Limit: 10})
	if err != nil || len(resp.Hits) != 1 || resp.Hits[0].Host != "cluster-a" {
		t.Fatalf("session prefix filter: %+v err=%v", resp.Hits, err)
	}
	resp, err = store.Search(ctx, SearchRequest{Query: "covariance", ExcludeSessions: []string{"cccccccc"}, Limit: 10})
	if err != nil || len(resp.Hits) != 2 {
		t.Fatalf("session prefix exclusion: %+v err=%v", resp.Hits, err)
	}

	// Shard pruning by --since: remove the 2026-10 shard file from disk; a
	// December-only query must prune it via manifest without touching disk.
	oldShard := filepath.Join(store.Dir(), "shards", "workstation", "2026-10.sqlite")
	if err := os.Remove(oldShard); err != nil {
		t.Fatal(err)
	}
	resp, err = store.Search(ctx, SearchRequest{Query: "covariance", Since: "2026-12-01T00:00:00Z", Limit: 10})
	if err != nil || len(resp.Errors) != 0 || len(resp.Hits) != 2 {
		t.Fatalf("expected clean pruned search with 2 hits and 0 errors, got hits=%d errs=%v err=%v", len(resp.Hits), resp.Errors, err)
	}

	// Show reads remote session messages cleanly.
	shown, err := store.Show(ctx, ShowRequest{Host: "cluster-a", Session: "cccccccc"})
	if err != nil {
		t.Fatalf("show: %v", err)
	}
	if shown.File.Title != "Cluster covariance run" || len(shown.Messages) != 1 || shown.Messages[0].Line != 10 {
		t.Fatalf("unexpected show: %+v", shown)
	}

	// Delete removes file from shard.
	delAck, err := store.Push(ctx, PushBatch{
		Protocol: ProtocolVersion,
		Host:     "cluster-a",
		Deletes: []PushDelete{
			{Path: "/home/dev/.codex/sessions/rollout-cccccccc-3333-4333-8333-333333333333.jsonl", Month: "2026-12"},
		},
	})
	if err != nil || delAck.DeletedFiles != 1 {
		t.Fatalf("delete push: %+v err=%v", delAck, err)
	}
	resp, err = store.Search(ctx, SearchRequest{Query: "covariance", Hosts: []string{"cluster-a"}, Limit: 10})
	if err != nil || len(resp.Hits) != 0 {
		t.Fatalf("expected 0 hits after delete, got %+v err=%v", resp.Hits, err)
	}
}

func TestHTTPServerAndClientWithAuthAndUnixSocket(t *testing.T) {
	ctx := context.Background()
	store := NewShardStore("central", t.TempDir())
	srv := httptest.NewServer(NewServer(store, ServerOptions{BearerToken: "secret-tok"}))
	defer srv.Close()

	// Unauthenticated request fails with 401.
	badClient, err := NewHTTPBackend("central", srv.URL, HTTPOptions{BearerToken: "wrong"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := badClient.Scope(ctx); err == nil || !strings.Contains(err.Error(), "401") {
		t.Fatalf("expected 401 for bad token, got %v", err)
	}

	// Authenticated client can push, search, scope, and show.
	client, err := NewHTTPBackend("central", srv.URL, HTTPOptions{BearerToken: "secret-tok"})
	if err != nil {
		t.Fatal(err)
	}
	ack, err := client.Push(ctx, PushBatch{
		Host: "box-1",
		Files: []PushFile{{
			Mode: "replace", Path: "/p/s.jsonl", Session: "12345678-1111-4111-8111-111111111111",
			Harness: "claude", Project: "/repo", Month: "2026-12", Title: "HTTP Test",
			Messages: []PushMessage{{Line: 1, Seq: 0, Timestamp: "2026-12-03T10:00:00Z", Role: "user", Text: "hello central search"}},
		}},
	})
	if err != nil || ack.AcceptedMessages != 1 {
		t.Fatalf("http push: %+v err=%v", ack, err)
	}
	resp, err := client.Search(ctx, SearchRequest{Query: "central search", Limit: 10})
	if err != nil || len(resp.Hits) != 1 || resp.Hits[0].Host != "box-1" {
		t.Fatalf("http search: %+v err=%v", resp, err)
	}
	shown, err := client.Show(ctx, ShowRequest{Host: "box-1", Session: "12345678"})
	if err != nil || len(shown.Messages) != 1 {
		t.Fatalf("http show: %+v err=%v", shown, err)
	}

	// Unix socket round-trip (short /tmp dir to fit macOS 104-byte sun_path limit).
	sockDir, err := os.MkdirTemp("/tmp", "ts-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(sockDir) })
	sockPath := filepath.Join(sockDir, "s.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	httpSrv := &http.Server{Handler: NewServer(store, ServerOptions{})}
	go func() { _ = httpSrv.Serve(ln) }()
	defer httpSrv.Close()

	unixClient, err := NewHTTPBackend("central-unix", "unix://"+sockPath, HTTPOptions{})
	if err != nil {
		t.Fatal(err)
	}
	sc, err := unixClient.Scope(ctx)
	if err != nil || len(sc.Hosts) != 1 || sc.Hosts[0].Host != "box-1" {
		t.Fatalf("unix scope: %+v err=%v", sc, err)
	}
}

type flakyPusher struct {
	inner     Pusher
	failAfter int
	calls     int
}

func (f *flakyPusher) Push(ctx context.Context, batch PushBatch) (PushAck, error) {
	f.calls++
	if f.failAfter > 0 && f.calls >= f.failAfter {
		return PushAck{}, errors.New("network offline")
	}
	return f.inner.Push(ctx, batch)
}

func TestPushIncrementalOfflineResumeAppendAndDelete(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "local.sqlite")
	statePath := filepath.Join(dir, "push-state.json")
	store := NewShardStore("central", filepath.Join(dir, "central-store"))

	// Create two local transcripts and index them.
	claudeDir := filepath.Join(dir, "claude")
	if err := os.MkdirAll(claudeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	t1 := filepath.Join(claudeDir, "11111111-1111-4111-8111-111111111111.jsonl")
	t2 := filepath.Join(claudeDir, "22222222-2222-4222-8222-222222222222.jsonl")
	body1 := `{"type":"user","sessionId":"11111111-1111-4111-8111-111111111111","cwd":"/work/a","timestamp":"2026-12-01T10:00:00Z","message":{"role":"user","content":"alpha message one"}}` + "\n" +
		`{"type":"assistant","sessionId":"11111111-1111-4111-8111-111111111111","cwd":"/work/a","timestamp":"2026-12-01T10:01:00Z","message":{"role":"assistant","content":"alpha message two"}}` + "\n"
	body2 := `{"type":"user","sessionId":"22222222-2222-4222-8222-222222222222","cwd":"/work/b","timestamp":"2026-12-02T10:00:00Z","message":{"role":"user","content":"beta message one"}}` + "\n"
	if err := os.WriteFile(t1, []byte(body1), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(t2, []byte(body2), 0o600); err != nil {
		t.Fatal(err)
	}

	idx, err := transcriptindex.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer idx.Close()
	roots := []transcriptindex.Root{{Harness: "claude", Path: claudeDir}}
	if _, err := idx.CatchUp(ctx, roots, false); err != nil {
		t.Fatal(err)
	}

	// Simulate going offline on batch 2 (batch size 2 => t1 is batch 1, t2 is batch 2).
	flaky := &flakyPusher{inner: store, failAfter: 2}
	rep, err := PushIncremental(ctx, idx, "laptop", "central", flaky, PushOptions{
		StatePath:     statePath,
		BatchMessages: 2,
	})
	if err == nil || !strings.Contains(err.Error(), "network offline") {
		t.Fatalf("expected offline error on batch 2, got rep=%+v err=%v", rep, err)
	}
	if rep.Batches != 1 || rep.MessagesSent != 2 {
		t.Fatalf("expected batch 1 committed before failure, got %+v", rep)
	}

	// Back online: resumes from batch 2 without re-sending t1.
	rep, err = PushIncremental(ctx, idx, "laptop", "central", store, PushOptions{
		StatePath:     statePath,
		BatchMessages: 2,
	})
	if err != nil {
		t.Fatalf("resume push: %v", err)
	}
	if rep.Batches != 1 || rep.MessagesSent != 1 || !rep.UpToDate {
		t.Fatalf("expected only remaining 1 message pushed, got %+v", rep)
	}

	// No-op push when nothing changed.
	rep, err = PushIncremental(ctx, idx, "laptop", "central", store, PushOptions{StatePath: statePath})
	if err != nil || rep.Batches != 0 || !rep.UpToDate {
		t.Fatalf("expected up-to-date no-op, got %+v err=%v", rep, err)
	}

	// Append a new line to t1, catch up, and push: only 1 appended message sent!
	f, err := os.OpenFile(t1, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(`{"type":"user","sessionId":"11111111-1111-4111-8111-111111111111","cwd":"/work/a","timestamp":"2026-12-01T10:05:00Z","message":{"role":"user","content":"appended omega token"}}` + "\n"); err != nil {
		t.Fatal(err)
	}
	_ = f.Close()
	if _, err := idx.CatchUp(ctx, roots, false); err != nil {
		t.Fatal(err)
	}
	rep, err = PushIncremental(ctx, idx, "laptop", "central", store, PushOptions{StatePath: statePath})
	if err != nil || rep.MessagesSent != 1 {
		t.Fatalf("expected 1 appended message, got %+v err=%v", rep, err)
	}
	resp, err := store.Search(ctx, SearchRequest{Query: "omega token", Limit: 10})
	if err != nil || len(resp.Hits) != 1 {
		t.Fatalf("expected omega hit in central store, got %+v err=%v", resp, err)
	}

	// Delete t2 locally, catch up, and push: deleted in central store too.
	if err := os.Remove(t2); err != nil {
		t.Fatal(err)
	}
	if _, err := idx.CatchUp(ctx, roots, false); err != nil {
		t.Fatal(err)
	}
	rep, err = PushIncremental(ctx, idx, "laptop", "central", store, PushOptions{StatePath: statePath})
	if err != nil || rep.FilesDeleted != 1 {
		t.Fatalf("expected 1 deleted file, got %+v err=%v", rep, err)
	}
	resp, err = store.Search(ctx, SearchRequest{Query: "beta message", Limit: 10})
	if err != nil || len(resp.Hits) != 0 {
		t.Fatalf("expected beta deleted from central store, got %+v err=%v", resp, err)
	}

	// Verify state JSON is valid and tracks only t1 now.
	raw, err := os.ReadFile(statePath)
	if err != nil {
		t.Fatal(err)
	}
	var doc PushStateDocument
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	if len(doc.Targets["central"]) != 1 {
		t.Fatalf("expected 1 tracked file in state, got %+v", doc.Targets["central"])
	}
}

func TestPushDetectsInPlaceRewriteEvenWithReusedSQLiteRowIDs(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "local.sqlite")
	statePath := filepath.Join(dir, "push-state.json")
	store := NewShardStore("central", filepath.Join(dir, "central-store"))

	claudeDir := filepath.Join(dir, "claude")
	if err := os.MkdirAll(claudeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	t1 := filepath.Join(claudeDir, "11111111-1111-4111-8111-111111111111.jsonl")
	orig := `{"type":"user","sessionId":"11111111-1111-4111-8111-111111111111","cwd":"/work/a","timestamp":"2026-12-01T10:00:00Z","message":{"role":"user","content":"stale original phrase"}}` + "\n"
	if err := os.WriteFile(t1, []byte(orig), 0o600); err != nil {
		t.Fatal(err)
	}
	idx, err := transcriptindex.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer idx.Close()
	roots := []transcriptindex.Root{{Harness: "claude", Path: claudeDir}}
	if _, err := idx.CatchUp(ctx, roots, false); err != nil {
		t.Fatal(err)
	}
	if _, err := PushIncremental(ctx, idx, "laptop", "central", store, PushOptions{StatePath: statePath}); err != nil {
		t.Fatal(err)
	}

	// Rewrite t1 in place with a larger body so local index deletes & reinserts
	// the file's rows, reusing rowid 1.
	rewritten := `{"type":"user","sessionId":"11111111-1111-4111-8111-111111111111","cwd":"/work/a","timestamp":"2026-12-01T10:00:00Z","message":{"role":"user","content":"freshly rewritten replacement phrase"}}` + "\n" +
		`{"type":"assistant","sessionId":"11111111-1111-4111-8111-111111111111","cwd":"/work/a","timestamp":"2026-12-01T10:01:00Z","message":{"role":"assistant","content":"second line after rewrite"}}` + "\n"
	if err := os.WriteFile(t1, []byte(rewritten), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := idx.CatchUp(ctx, roots, false); err != nil {
		t.Fatal(err)
	}
	if _, err := PushIncremental(ctx, idx, "laptop", "central", store, PushOptions{StatePath: statePath}); err != nil {
		t.Fatal(err)
	}

	oldResp, err := store.Search(ctx, SearchRequest{Query: "stale original phrase", Limit: 5})
	if err != nil || len(oldResp.Hits) != 0 {
		t.Fatalf("stale text survived rewrite: hits=%+v err=%v", oldResp.Hits, err)
	}
	newResp, err := store.Search(ctx, SearchRequest{Query: "freshly rewritten replacement", Limit: 5})
	if err != nil || len(newResp.Hits) != 1 {
		t.Fatalf("rewritten text missing from central store: hits=%+v err=%v", newResp.Hits, err)
	}
}

func TestPushMonthMoveDeletesOldShardAndKeepsNewCheckpoint(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "local.sqlite")
	statePath := filepath.Join(dir, "push-state.json")
	store := NewShardStore("central", filepath.Join(dir, "central-store"))

	claudeDir := filepath.Join(dir, "claude")
	if err := os.MkdirAll(claudeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	t1 := filepath.Join(claudeDir, "11111111-1111-4111-8111-111111111111.jsonl")
	// Initially undated (empty timestamp).
	if err := os.WriteFile(t1, []byte(`{"type":"user","sessionId":"11111111-1111-4111-8111-111111111111","cwd":"/work/a","timestamp":"","message":{"role":"user","content":"moving shard token"}}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	idx, err := transcriptindex.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer idx.Close()
	roots := []transcriptindex.Root{{Harness: "claude", Path: claudeDir}}
	if _, err := idx.CatchUp(ctx, roots, false); err != nil {
		t.Fatal(err)
	}
	if _, err := PushIncremental(ctx, idx, "laptop", "central", store, PushOptions{StatePath: statePath}); err != nil {
		t.Fatal(err)
	}

	// Now rewrite with a December timestamp so it moves from "undated" -> "2026-12".
	if err := os.WriteFile(t1, []byte(`{"type":"user","sessionId":"11111111-1111-4111-8111-111111111111","cwd":"/work/a","timestamp":"2026-12-03T12:00:00Z","message":{"role":"user","content":"moving shard token updated"}}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := idx.CatchUp(ctx, roots, false); err != nil {
		t.Fatal(err)
	}
	rep, err := PushIncremental(ctx, idx, "laptop", "central", store, PushOptions{StatePath: statePath})
	if err != nil {
		t.Fatal(err)
	}
	if rep.FilesDeleted != 1 || rep.FilesSent != 1 {
		t.Fatalf("expected 1 old-shard delete and 1 file sent, got %+v", rep)
	}

	// Subsequent push must be a clean no-op (checkpoint was NOT wiped!).
	noop, err := PushIncremental(ctx, idx, "laptop", "central", store, PushOptions{StatePath: statePath})
	if err != nil || noop.Batches != 0 || !noop.UpToDate {
		t.Fatalf("checkpoint was lost after month move: %+v err=%v", noop, err)
	}

	// Exactly one hit (in 2026-12, not duplicated in undated).
	resp, err := store.Search(ctx, SearchRequest{Query: "moving shard token", PerMessage: true, Limit: 10})
	if err != nil || len(resp.Hits) != 1 || resp.Hits[0].Timestamp != "2026-12-03T12:00:00Z" {
		t.Fatalf("expected single moved hit, got %+v err=%v", resp.Hits, err)
	}
}

func TestExecBackendIgnoresCallerInjectedConfig(t *testing.T) {
	env := testEnv(t)
	script := filepath.Join(t.TempDir(), "plugin.sh")
	body := `#!/bin/sh
body=$(cat)
case "$body" in
  *'"injected"'*) echo "caller config leaked into plugin" >&2; exit 9 ;;
  *'"owner_opt":"safe"'*) ;;
  *) echo "missing owner config in $body" >&2; exit 8 ;;
esac
echo '{"protocol":1,"scope":{"backend":"p","kind":"fleet","hosts":[]},"hits":[],"errors":[]}'
`
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	eb := NewExecBackend("p", []string{script}, ExecOptions{
		Options: map[string]any{"owner_opt": "safe"},
		Env:     env,
	})
	srv := httptest.NewServer(NewServer(eb, ServerOptions{}))
	defer srv.Close()

	client, err := NewHTTPBackend("p", srv.URL, HTTPOptions{})
	if err != nil {
		t.Fatal(err)
	}
	// Caller attempts to inject config via HTTP SearchRequest.
	_, err = client.Search(context.Background(), SearchRequest{
		Query:  "hello",
		Limit:  5,
		Config: map[string]any{"injected": true},
	})
	if err != nil {
		t.Fatalf("server should overwrite caller config with owner options: %v", err)
	}
}
