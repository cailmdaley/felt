package shuttlecli

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/sysenv"
	"github.com/cailmdaley/felt/internal/transcriptsearch"
)

func setupHostTranscriptEnv(t *testing.T, hostID, sessionID, project, text, ts string) (*sysenv.Env, string) {
	t.Helper()
	e := testEnv(t)
	root := t.TempDir()
	ownHost(t, e, hostID)
	e.Set("SHUTTLE_DAEMON_URL", "http://127.0.0.1:1")
	e.Set("SHUTTLE_TRANSCRIPT_INDEX", filepath.Join(root, "index.sqlite"))
	e.Set("SHUTTLE_TRANSCRIPT_PUSH_STATE", filepath.Join(root, "push-state.json"))
	claudeDir := filepath.Join(root, "claude", "-proj")
	if err := os.MkdirAll(claudeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	e.Set("SHUTTLE_CLAUDE_PROJECTS_DIR", filepath.Join(root, "claude"))
	e.Set("SHUTTLE_CODEX_SESSIONS_DIR", filepath.Join(root, "codex"))
	e.Set("SHUTTLE_PI_SESSIONS_DIR", filepath.Join(root, "pi"))
	line := `{"type":"assistant","sessionId":"` + sessionID + `","cwd":"` + project + `","timestamp":"` + ts + `","message":{"role":"assistant","content":"` + text + `"}}` + "\n"
	if err := os.WriteFile(filepath.Join(claudeDir, sessionID+".jsonl"), []byte(line), 0o600); err != nil {
		t.Fatal(err)
	}
	return e, root
}

func TestFleetPushSearchFindAndRemoteShow(t *testing.T) {
	store := transcriptsearch.NewShardStore("central", t.TempDir())
	srv := httptest.NewServer(transcriptsearch.NewServer(store, transcriptsearch.ServerOptions{BearerToken: "fleet-secret"}))
	defer srv.Close()

	// Host A: configured to push automatically on `shuttle transcript index`.
	envA, rootA := setupHostTranscriptEnv(t, "box-a", "aaaaaaaa-1111-4111-8111-111111111111", "/work/sky", "Jackknife covariance converged on box-a", "2026-12-01T10:00:00Z")
	envA.Set("MY_SEARCH_TOKEN", "fleet-secret")
	cfgA := filepath.Join(rootA, "search.json")
	if err := os.WriteFile(cfgA, []byte(`{
  "version": 1,
  "backend": "central",
  "backends": {
    "central": {"type": "http", "url": "`+srv.URL+`", "bearer_token_env": "MY_SEARCH_TOKEN"}
  },
  "push": {"enabled": true, "target": "central"}
}`), 0o600); err != nil {
		t.Fatal(err)
	}
	envA.Set("SHUTTLE_SEARCH_CONFIG_FILE", cfgA)

	out, _, err := executeIn(t, envA, rootA, "transcript", "index", "--json")
	if err != nil {
		t.Fatalf("box-a index+push: %v\n%s", err, out)
	}
	var idxResp struct {
		Push struct {
			Target       string `json:"target"`
			MessagesSent int    `json:"messages_sent"`
			Error        string `json:"error"`
		} `json:"push"`
		Errors []string `json:"errors"`
	}
	if err := json.Unmarshal([]byte(out), &idxResp); err != nil {
		t.Fatalf("decode index output: %v\n%s", err, out)
	}
	if idxResp.Push.Target != "central" || idxResp.Push.MessagesSent != 1 || idxResp.Push.Error != "" || len(idxResp.Errors) != 0 {
		t.Fatalf("unexpected auto-push receipt: %s", out)
	}

	// Host B: has its own felt store + local transcript, pushes explicitly, then searches fleet-wide.
	envB, rootB := setupHostTranscriptEnv(t, "box-b", "bbbbbbbb-2222-4222-8222-222222222222", "/work/lens", "Jackknife covariance check on box-b", "2026-12-02T12:00:00Z")
	envB.Set("MY_SEARCH_TOKEN", "fleet-secret")
	cfgB := filepath.Join(rootB, "search.json")
	if err := os.WriteFile(cfgB, []byte(`{
  "version": 1,
  "backend": "central",
  "backends": {
    "central": {"type": "http", "url": "`+srv.URL+`", "bearer_token_env": "MY_SEARCH_TOKEN"}
  },
  "push": {"enabled": true, "target": "central"}
}`), 0o600); err != nil {
		t.Fatal(err)
	}
	envB.Set("SHUTTLE_SEARCH_CONFIG_FILE", cfgB)

	storeDir := filepath.Join(rootB, "felt-store")
	fiberDir := filepath.Join(storeDir, ".felt", "analysis", "cov")
	if err := os.MkdirAll(fiberDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fiberDir, "cov.md"), []byte("---\nname: Covariance note\noutcome: Jackknife covariance baseline.\n---\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	if out, _, err := executeIn(t, envB, storeDir, "transcript", "index", "--no-push"); err != nil {
		t.Fatalf("box-b index --no-push: %v\n%s", err, out)
	}
	out, _, err = executeIn(t, envB, storeDir, "transcript", "push", "--json")
	if err != nil {
		t.Fatalf("box-b push: %v\n%s", err, out)
	}
	if !strings.Contains(out, `"messages_sent": 1`) {
		t.Fatalf("expected 1 message pushed from box-b: %s", out)
	}

	// Fleet-wide `shuttle find` from box-b finds the fiber + sessions from BOTH box-a and box-b!
	out, _, err = executeIn(t, envB, storeDir, "find", "Jackknife covariance")
	if err != nil {
		t.Fatalf("fleet find: %v\n%s", err, out)
	}
	for _, want := range []string{
		"analysis/cov",
		"── sessions ──",
		"scope: fleet via central (2 hosts:",
		"box-a",
		"box-b",
		"→ shuttle show aaaaaaaa@box-a:1",
		"→ shuttle show bbbbbbbb:1",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("fleet find missing %q:\n%s", want, out)
		}
	}

	// Host filter narrows to box-a only.
	out, _, err = executeIn(t, envB, storeDir, "find", "Jackknife covariance", "--host", "box-a", "--json")
	if err != nil {
		t.Fatalf("fleet find --host box-a: %v\n%s", err, out)
	}
	var findDoc struct {
		Scope       transcriptsearch.Scope `json:"scope"`
		Transcripts []transcriptSearchHit  `json:"transcripts"`
	}
	if err := json.Unmarshal([]byte(out), &findDoc); err != nil {
		t.Fatal(err)
	}
	if len(findDoc.Transcripts) != 1 || findDoc.Transcripts[0].Host != "box-a" || findDoc.Transcripts[0].Address != "aaaaaaaa@box-a:1" {
		t.Fatalf("unexpected --host filtered find: %s", out)
	}

	// `shuttle show aaaaaaaa@box-a:1` from box-b opens box-a's transcript via central store!
	out, _, err = executeIn(t, envB, storeDir, "show", "aaaaaaaa@box-a:1")
	if err != nil {
		t.Fatalf("remote shuttle show: %v\n%s", err, out)
	}
	if !strings.Contains(out, "Jackknife covariance converged on box-a") {
		t.Fatalf("remote show missing message body:\n%s", out)
	}

	// `shuttle transcript scope` lists both hosts.
	out, _, err = executeIn(t, envB, storeDir, "transcript", "scope", "--json")
	if err != nil {
		t.Fatalf("transcript scope: %v\n%s", err, out)
	}
	var scopeDoc transcriptsearch.Scope
	if err := json.Unmarshal([]byte(out), &scopeDoc); err != nil {
		t.Fatal(err)
	}
	if scopeDoc.Backend != "central" || len(scopeDoc.Hosts) != 2 {
		t.Fatalf("unexpected scope: %s", out)
	}

	// `--backend local` overrides fleet config back to local-only search.
	out, _, err = executeIn(t, envB, storeDir, "transcript", "search", "Jackknife", "--backend", "local", "--no-index", "--json")
	if err != nil {
		t.Fatalf("--backend local override: %v\n%s", err, out)
	}
	var localRes transcriptSearchResult
	if err := json.Unmarshal([]byte(out), &localRes); err != nil {
		t.Fatal(err)
	}
	if localRes.Scope.Kind != "local" || len(localRes.Hits) != 1 || localRes.Hits[0].Host != "box-b" {
		t.Fatalf("expected only local box-b hit with --backend local: %s", out)
	}
}

func TestOfflinePushDoesNotBreakLocalIndex(t *testing.T) {
	env, root := setupHostTranscriptEnv(t, "laptop", "11111111-1111-4111-8111-111111111111", "/work/p", "offline resilience test", "2026-12-03T10:00:00Z")
	cfgPath := filepath.Join(root, "search.json")
	if err := os.WriteFile(cfgPath, []byte(`{
  "version": 1,
  "backend": "local",
  "backends": {
    "central": {"type": "http", "url": "http://127.0.0.1:1", "timeout_seconds": 2}
  },
  "push": {"enabled": true, "target": "central"}
}`), 0o600); err != nil {
		t.Fatal(err)
	}
	env.Set("SHUTTLE_SEARCH_CONFIG_FILE", cfgPath)

	out, _, err := executeIn(t, env, root, "transcript", "index", "--json")
	if err != nil {
		t.Fatalf("offline index must succeed locally: %v\n%s", err, out)
	}
	var doc struct {
		Index struct {
			Sessions int `json:"sessions"`
		} `json:"index"`
		Push struct {
			Error string `json:"error"`
		} `json:"push"`
		Errors []string `json:"errors"`
	}
	if err := json.Unmarshal([]byte(out), &doc); err != nil {
		t.Fatal(err)
	}
	if doc.Index.Sessions != 1 || len(doc.Errors) != 0 || doc.Push.Error == "" {
		t.Fatalf("want local ok + non-fatal push error: %s", out)
	}
}

func TestExecPluginBackendReceivesOptionsAndEnv(t *testing.T) {
	env, root := setupHostTranscriptEnv(t, "laptop", "11111111-1111-4111-8111-111111111111", "/work/p", "local text", "2026-12-03T10:00:00Z")
	pluginPath := filepath.Join(root, "my-plugin.sh")
	script := `#!/bin/sh
verb="$1"
body=$(cat)
if [ "$verb" != "search" ]; then
  echo "unexpected verb $verb" >&2
  exit 1
fi
case "$body" in
  *'"custom_opt":"alpha"'*) ;;
  *) echo "missing config option in $body" >&2; exit 2 ;;
esac
if [ "$PLUGIN_EXTRA_VAR" != "enabled" ]; then
  echo "missing env" >&2
  exit 3
fi
echo '{"protocol":1,"scope":{"backend":"custom","kind":"fleet","hosts":[{"host":"archive","sessions":7,"messages":99,"updated_at":"2026-12-03T09:00:00Z"}]},"hits":[{"host":"archive","session":"99999999-9999-4999-8999-999999999999","harness":"pi","project":"/work/x","path":"/p/x.jsonl","line":7,"timestamp":"2026-12-03T08:00:00Z","role":"assistant","score":12.5,"snippet":"plugin «hit»","matches":2,"title":"Plugin Session"}],"errors":[]}'
`
	if err := os.WriteFile(pluginPath, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(root, "search.json")
	if err := os.WriteFile(cfgPath, []byte(`{
  "version": 1,
  "backend": "custom",
  "backends": {
    "custom": {
      "type": "exec",
      "command": ["`+pluginPath+`"],
      "env": {"PLUGIN_EXTRA_VAR": "enabled"},
      "options": {"custom_opt": "alpha"}
    }
  }
}`), 0o600); err != nil {
		t.Fatal(err)
	}
	env.Set("SHUTTLE_SEARCH_CONFIG_FILE", cfgPath)

	out, _, err := executeIn(t, env, root, "transcript", "search", "hit", "--json")
	if err != nil {
		t.Fatalf("exec plugin search: %v\n%s", err, out)
	}
	var res transcriptSearchResult
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		t.Fatal(err)
	}
	if res.Scope.Backend != "custom" || len(res.Hits) != 1 || res.Hits[0].Address != "99999999@archive:7" || res.Hits[0].Title != "Plugin Session" {
		t.Fatalf("unexpected plugin result: %s", out)
	}
}

func TestTranscriptStoreApplyAndQueryCLI(t *testing.T) {
	storeDir := t.TempDir()
	runWithStdin := func(stdin string, args ...string) (string, error) {
		env := testEnv(t)
		var out, errBuf bytes.Buffer
		env.Stdin = strings.NewReader(stdin)
		env.Stdout = &out
		env.Stderr = &errBuf
		a := newApp(env)
		root := a.rootCmd()
		a.dir = t.TempDir()
		root.SetArgs(args)
		err := root.Execute()
		return out.String(), err
	}

	out, err := runWithStdin(`{
  "protocol": 1,
  "host": "node-1",
  "sent_at": "2026-12-03T12:00:00Z",
  "files": [{
    "mode": "replace",
    "path": "/p/s.jsonl",
    "session": "44444444-4444-4444-8444-444444444444",
    "harness": "claude",
    "project": "/work/sim",
    "month": "2026-12",
    "messages": [{"line": 3, "seq": 0, "timestamp": "2026-12-03T11:00:00Z", "role": "user", "text": "baryon feedback test"}]
  }]
}`, "transcript", "store", "apply", "--dir", storeDir)
	if err != nil {
		t.Fatalf("store apply: %v\n%s", err, out)
	}
	if !strings.Contains(out, `"accepted_messages": 1`) {
		t.Fatalf("unexpected apply ack: %s", out)
	}

	out, err = runWithStdin(`{"protocol":1,"query":"baryon feedback","limit":5}`, "transcript", "store", "query", "--dir", storeDir)
	if err != nil {
		t.Fatalf("store query: %v\n%s", err, out)
	}
	if !strings.Contains(out, `"host": "node-1"`) || !strings.Contains(out, "«baryon»") {
		t.Fatalf("unexpected query output: %s", out)
	}
}

func TestTranscriptServeHardening(t *testing.T) {
	storeDir := t.TempDir()

	// Non-loopback TCP without a bearer token must be refused, not merely warned.
	env := testEnv(t)
	_, _, err := executeIn(t, env, storeDir, "transcript", "serve", "--dir", storeDir, "--listen", "0.0.0.0:0")
	if err == nil || !strings.Contains(err.Error(), "refusing to serve transcripts on non-loopback") {
		t.Fatalf("expected non-loopback unauthenticated refusal, got: %v", err)
	}

	// Pre-existing 0755 socket parent dir must be tightened to 0700 (and socket to 0600).
	// Keep the path short so it stays well under macOS's 104-byte sun_path ceiling.
	shortBase, err := os.MkdirTemp("/tmp", "ts-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(shortBase) })
	sockDir := filepath.Join(shortBase, "sock")
	if err := os.MkdirAll(sockDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(sockDir, 0o755); err != nil {
		t.Fatal(err)
	}
	// Cancel immediately once the listener binds by running serve under a short context.
	// Using a subdirectory path verifies chmod without leaving a blocking server.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	sockPath := filepath.Join(sockDir, "search.sock")
	a := newApp(testEnv(t))
	a.dir = storeDir
	root := a.rootCmd()
	root.SetArgs([]string{"transcript", "serve", "--dir", storeDir, "--listen", "unix://" + sockPath})
	done := make(chan error, 1)
	go func() {
		done <- root.ExecuteContext(ctx)
	}()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if _, statErr := os.Stat(sockPath); statErr == nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	dirInfo, err := os.Stat(sockDir)
	if err != nil {
		cancel()
		t.Fatalf("stat sockDir: %v", err)
	}
	sockInfo, err := os.Stat(sockPath)
	if err != nil {
		cancel()
		t.Fatalf("stat sockPath: %v", err)
	}
	cancel()
	if err := <-done; err != nil {
		t.Fatalf("serve exit: %v", err)
	}
	if dirInfo.Mode().Perm() != 0o700 {
		t.Fatalf("sockDir perm = %o, want 0700", dirInfo.Mode().Perm())
	}
	if sockInfo.Mode().Perm() != 0o600 {
		t.Fatalf("sockPath perm = %o, want 0600", sockInfo.Mode().Perm())
	}
}
