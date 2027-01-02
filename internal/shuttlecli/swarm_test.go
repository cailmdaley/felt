package shuttlecli

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/shuttle"
)

func TestThreadSwarmAndSetSwarm(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	ownHost(t, env, "test-host")
	root, st := newStore(t)
	project := t.TempDir()

	parent, err := felt.New("work/parent", "Parent")
	if err != nil {
		t.Fatal(err)
	}
	parent.Status = felt.StatusActive
	if err := shuttle.SetConfig(parent, &shuttle.Block{
		Kind: "oneshot", Host: "test-host", ProjectDir: project,
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.Write(parent); err != nil {
		t.Fatal(err)
	}

	// shuttle thread --swarm sets swarm: true and defaults agent to agy-neon at xhigh
	out, err := runIn(t, env, root, "thread", "work/parent", "Build swarm feature", "--swarm")
	if err != nil {
		t.Fatalf("shuttle thread --swarm: %v\n%s", err, out)
	}
	childID := strings.TrimSpace(out)
	child := mustRead(t, st, childID)
	block, ok, err := shuttle.BlockOf(child)
	if err != nil || !ok {
		t.Fatalf("BlockOf child: ok=%v err=%v", ok, err)
	}
	if !block.Swarm || block.Agent != "agy-neon" || block.Effort != "xhigh" {
		t.Fatalf("unexpected child block: %+v", block)
	}

	// shuttle set swarm=false clears it, and swarm=true with non-antigravity agent refuses
	if out, err := runIn(t, env, root, "set", childID, "swarm=false", "--local"); err != nil {
		t.Fatalf("set swarm=false: %v\n%s", err, out)
	}
	if out, err := runIn(t, env, root, "set", childID, "agent=claude-opus", "swarm=true", "--local"); err == nil || !strings.Contains(err.Error(), "requires an antigravity agent") {
		t.Fatalf("expected non-antigravity refusal, got err=%v out=%s", err, out)
	}
}

func TestSwarmCLILocalAndDaemonCommands(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	ownHost(t, env, "test-host")
	root, st := newStore(t)
	project := t.TempDir()

	sessionUUID := "5c5ba231-0650-4246-af91-99f7aee62353"
	brainDir := env.Getenv("SHUTTLE_ANTIGRAVITY_BRAIN_DIR")
	swarmDir := shuttle.SwarmDir(brainDir, sessionUUID)
	if err := os.MkdirAll(swarmDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writeSwarm := func(name, content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(swarmDir, name), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	writeSwarm("swarm.json", `{"version":1,"backend":"local","swarm_id":"`+sessionUUID+`","created_at":"2027-01-02T01:19:21Z"}`)
	writeSwarm("members.json", `{
		"title": "CLI Swarm Check",
		"members": {
			"coordinator": {"conversation_id":"`+sessionUUID+`","role":"coordinator","phase":"RUNNING","wake_mode":"anything","killed":false,"model":"gemini-4-neon-xhigh","workspace_mode":"inherit"},
			"builder": {"conversation_id":"11111111-1111-1111-1111-111111111111","role":"worker","phase":"RUNNING","wake_mode":"mentions","killed":false,"model":"gemini-4-neon-xhigh","workspace_mode":"share"}
		}
	}`)
	writeSwarm("plan.json", `{"goal":{"title":"Verify CLI","line":"Status, board, and collect work end to end."},"tasks":{"builder":"Ship CLI commands"}}`)
	writeSwarm("board.jsonl", strings.Join([]string{
		`{"seq":1,"agent":"coordinator","text":"@builder Build the CLI","time":"2027-01-02 01:20:00","kind":"brief"}`,
		`{"seq":2,"agent":"builder","text":"@coordinator [done] All CLI verbs implemented and tested.","time":"2027-01-02 01:25:00"}`,
	}, "\n")+"\n")

	f, err := felt.New("work/swarm-run", "Swarm run")
	if err != nil {
		t.Fatal(err)
	}
	f.Status = felt.StatusActive
	if err := shuttle.SetConfig(f, &shuttle.Block{
		Kind: "oneshot", Host: "test-host", ProjectDir: project, Agent: "agy-neon", Effort: "xhigh", Swarm: true,
	}); err != nil {
		t.Fatal(err)
	}
	if err := shuttle.SetRuntimeField(f, "session_uuid", sessionUUID); err != nil {
		t.Fatal(err)
	}
	if err := st.Write(f); err != nil {
		t.Fatal(err)
	}

	// Local fallback status, board, collect
	statusOut, err := runIn(t, env, root, "swarm", "status", "work/swarm-run", "--local")
	if err != nil {
		t.Fatalf("swarm status --local: %v\n%s", err, statusOut)
	}
	if !strings.Contains(statusOut, "CLI Swarm Check") || !strings.Contains(statusOut, "builder") || !strings.Contains(statusOut, "done") {
		t.Fatalf("unexpected status output:\n%s", statusOut)
	}

	boardOut, err := runIn(t, env, root, "swarm", "board", "work/swarm-run", "--since", "1", "--local")
	if err != nil {
		t.Fatalf("swarm board --local: %v\n%s", err, boardOut)
	}
	if strings.Contains(boardOut, "#1 ") || !strings.Contains(boardOut, "#2 [2027-01-02 01:25:00] builder [done]") {
		t.Fatalf("unexpected board output:\n%s", boardOut)
	}

	collectOut, err := runIn(t, env, root, "swarm", "collect", "work/swarm-run", "--local")
	if err != nil {
		t.Fatalf("swarm collect --local: %v\n%s", err, collectOut)
	}
	if !strings.Contains(collectOut, "All CLI verbs implemented and tested.") {
		t.Fatalf("unexpected collect output:\n%s", collectOut)
	}

	// Daemon-routed dispatch + swarm start + status
	var gotDispatch map[string]any
	var gotSwarmQuery string
	serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/dispatch":
			_ = json.NewDecoder(r.Body).Decode(&gotDispatch)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"dispatched":true,"session":"swarm-run-shuttle"}`))
		case "/api/v1/swarm":
			gotSwarmQuery = r.URL.RawQuery
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"fiber_id":"work/swarm-run","uid":"` + f.UID + `","origin":"test-host","session_uuid":"` + sessionUUID + `","active":true,"swarm":{"swarm_id":"` + sessionUUID + `","title":"From Daemon","worker_count":1,"working_count":1,"workers":[{"name":"builder","role":"worker","status":"working"}]},"workers":[{"name":"builder","role":"worker","status":"working"}],"posts":[]}`))
		default:
			http.NotFound(w, r)
		}
	}))

	startOut, err := runIn(t, env, root, "swarm", "start", "work/swarm-run", "Split across 3 workers", "--local")
	if err != nil {
		t.Fatalf("swarm start: %v\n%s", err, startOut)
	}
	if gotDispatch["swarm"] != true || gotDispatch["force"] != true || gotDispatch["user_message"] != "Split across 3 workers" {
		t.Fatalf("unexpected dispatch payload: %#v", gotDispatch)
	}

	daemonStatusOut, err := runIn(t, env, root, "swarm", "status", "work/swarm-run")
	if err != nil {
		t.Fatalf("swarm status via daemon: %v\n%s", err, daemonStatusOut)
	}
	if !strings.Contains(daemonStatusOut, "From Daemon") || !strings.Contains(gotSwarmQuery, "origin=test-host") {
		t.Fatalf("unexpected daemon status output=%q query=%q", daemonStatusOut, gotSwarmQuery)
	}
}
