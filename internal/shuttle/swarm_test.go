package shuttle

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/sysenv"
)

func TestBlockSwarmValidationAndDefaults(t *testing.T) {
	reg, err := LoadBuiltinAgentRegistry()
	if err != nil {
		t.Fatalf("LoadBuiltinAgentRegistry: %v", err)
	}

	t.Run("swarm defaults unset agent to agy-neon at xhigh", func(t *testing.T) {
		b := &Block{Kind: "oneshot", Swarm: true}
		if errs := Validate(b, reg); len(errs) > 0 {
			t.Fatalf("expected valid swarm block, got %v", errs)
		}
		if reg.Chooses(b) {
			t.Fatalf("swarm block should not rotate across auto agents")
		}
		rec, axes, err := reg.ResolveBlockAgent(b)
		if err != nil {
			t.Fatalf("ResolveBlockAgent: %v", err)
		}
		if rec.ID != "agy-neon" || rec.CLI != "antigravity" {
			t.Fatalf("got agent %s (%s), want agy-neon (antigravity)", rec.ID, rec.CLI)
		}
		if axes.Effort != "xhigh" {
			t.Fatalf("got effort %q, want xhigh", axes.Effort)
		}
	})

	t.Run("swarm rejects non-antigravity explicit agent", func(t *testing.T) {
		b := &Block{Kind: "oneshot", Agent: "claude-opus", Swarm: true}
		errs := Validate(b, reg)
		if len(errs) == 0 || !strings.Contains(errs.Error(), "requires an antigravity agent") {
			t.Fatalf("expected antigravity refusal, got %v", errs)
		}
	})

	t.Run("swarm accepts explicit antigravity agent and effort", func(t *testing.T) {
		b := &Block{Kind: "oneshot", Agent: "agy-argon", Effort: "high", Swarm: true}
		if errs := Validate(b, reg); len(errs) > 0 {
			t.Fatalf("unexpected validation errors: %v", errs)
		}
		res, err := ResolveBlock(b, reg, time.Now())
		if err != nil {
			t.Fatalf("ResolveBlock: %v", err)
		}
		if res.Agent == nil || res.Agent.ID != "agy-argon" || res.Agent.Effort != "high" {
			t.Fatalf("unexpected resolved agent: %+v", res.Agent)
		}
	})

	t.Run("SetConfig and BlockOf round-trip swarm bool", func(t *testing.T) {
		f, err := felt.New("work/swarm-demo", "Swarm demo")
		if err != nil {
			t.Fatalf("felt.New: %v", err)
		}
		in := &Block{Kind: "oneshot", Host: "ada-workstation", ProjectDir: "/work/demo", Swarm: true}
		if err := SetConfig(f, in); err != nil {
			t.Fatalf("SetConfig: %v", err)
		}
		got, ok, err := BlockOf(f)
		if err != nil || !ok {
			t.Fatalf("BlockOf: ok=%v err=%v", ok, err)
		}
		if !got.Swarm {
			t.Fatalf("expected Swarm=true after round-trip")
		}
	})
}

func TestReadSwarmAndCollect(t *testing.T) {
	brainRoot := t.TempDir()
	sessionID := "5c5ba231-0650-4246-af91-99f7aee62353"
	swarmDir := SwarmDir(brainRoot, sessionID)
	if err := os.MkdirAll(swarmDir, 0o755); err != nil {
		t.Fatal(err)
	}

	// Create a tiny real git repo to exercise workspace git inspection.
	wsDir := filepath.Join(t.TempDir(), "worker-ws")
	runGit := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=Ada", "GIT_AUTHOR_EMAIL=ada@example.test",
			"GIT_COMMITTER_NAME=Ada", "GIT_COMMITTER_EMAIL=ada@example.test",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	runGit("init", "-b", "main", wsDir)
	if err := os.WriteFile(filepath.Join(wsDir, "README.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit("-C", wsDir, "add", "README.md")
	runGit("-C", wsDir, "commit", "-m", "initial")
	runGit("-C", wsDir, "checkout", "-b", "swarm-parser")
	if err := os.WriteFile(filepath.Join(wsDir, "parser.go"), []byte("package p\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit("-C", wsDir, "add", "parser.go")
	runGit("-C", wsDir, "commit", "-m", "feat: add parser")

	writeFile := func(name, body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(swarmDir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	writeFile("swarm.json", `{"version":1,"backend":"local","swarm_id":"`+sessionID+`","created_at":"2027-01-02T01:19:21Z"}`)
	writeFile("members.json", `{
		"title": "Parser and UI Constellation",
		"members": {
			"coordinator": {"conversation_id":"`+sessionID+`","role":"coordinator","phase":"RUNNING","wake_mode":"anything","killed":false,"model":"gemini-4-neon-xhigh","workspace_mode":"inherit"},
			"parser": {"conversation_id":"aaaa1111-1111-1111-1111-111111111111","role":"worker","phase":"RUNNING","wake_mode":"mentions","killed":false,"model":"gemini-4-neon-xhigh","workspace_mode":"share","workspace":"`+wsDir+`"},
			"ui": {"conversation_id":"bbbb2222-2222-2222-2222-222222222222","role":"worker","phase":"RUNNING","wake_mode":"working","killed":false,"model":"gemini-4-neon-xhigh","workspace_mode":"share"},
			"verifier": {"conversation_id":"cccc3333-3333-3333-3333-333333333333","role":"worker","phase":"RUNNING","wake_mode":"mentions","killed":false,"model":"gemini-4-neon-xhigh","workspace_mode":"inherit"},
			"old-helper": {"conversation_id":"dddd4444-4444-4444-4444-444444444444","role":"worker","phase":"RUNNING","wake_mode":"mentions","killed":true,"model":"gemini-4-neon-xhigh","workspace_mode":"inherit"},
			"monitor": {"conversation_id":"eeee5555-5555-5555-5555-555555555555","role":"worker","phase":"RUNNING","wake_mode":"mentions","killed":false,"model":"gemini-4-neon-xhigh","workspace_mode":"inherit"}
		}
	}`)
	writeFile("plan.json", `{
		"goal": {"title": "Ship parser and constellation", "line": "Implement parser, build UI, verify end-to-end."},
		"tasks": {"parser": "Parse swarm JSON on disk", "ui": "Draw satellite orbs on map", "verifier": "Verify diff and tests"}
	}`)
	writeFile("board.jsonl", strings.Join([]string{
		`{"seq":1,"agent":"coordinator","text":"@parser Implement swarm parser","time":"2027-01-02 01:20:00","kind":"brief"}`,
		`{"seq":2,"agent":"parser","text":"@coordinator [done] Implemented parser with 100% fixture coverage.\nScreenshot: /tmp/shot.png | Swarm constellation","time":"2027-01-02 01:25:00"}`,
		`{"seq":3,"agent":"ui","text":"@coordinator blocked: should satellites show stopped workers too?","time":"2027-01-02 01:26:00"}`,
	}, "\n")+"\n")

	state, err := ReadSwarm(sysenv.OS(), brainRoot, sessionID, SwarmReadOptions{Collect: true, InspectGit: true})
	if err != nil {
		t.Fatalf("ReadSwarm: %v", err)
	}
	if state.Summary.Title != "Parser and UI Constellation" {
		t.Fatalf("unexpected title: %q", state.Summary.Title)
	}
	if state.Summary.WorkerCount != 5 || state.Summary.WorkingCount != 1 || state.Summary.DoneCount != 1 || state.Summary.WaitingCount != 2 || state.Summary.KilledCount != 1 {
		t.Fatalf("unexpected counts: %+v", state.Summary)
	}
	if state.Summary.LastSeq != 3 || state.Summary.PostCount != 3 {
		t.Fatalf("unexpected seq/post counts: last=%d posts=%d", state.Summary.LastSeq, state.Summary.PostCount)
	}

	var parserWorker *SwarmWorker
	for i := range state.Workers {
		if state.Workers[i].Name == "parser" {
			parserWorker = &state.Workers[i]
		}
	}
	if parserWorker == nil || parserWorker.Status != "done" || parserWorker.Task != "Parse swarm JSON on disk" {
		t.Fatalf("unexpected parser worker: %+v", parserWorker)
	}
	if parserWorker.Git == nil || parserWorker.Git.Branch != "swarm-parser" || parserWorker.Git.CommitCount != 1 {
		t.Fatalf("unexpected parser git info: %+v", parserWorker.Git)
	}

	col := state.Collection
	if col == nil || len(col.Done) != 1 || col.Done[0].Agent != "parser" {
		t.Fatalf("unexpected done collection: %+v", col)
	}
	if len(col.Blockers) != 1 || col.Blockers[0].Agent != "ui" {
		t.Fatalf("unexpected blockers: %+v", col.Blockers)
	}
	if len(col.Screenshots) != 1 || !strings.Contains(col.Screenshots[0], "/tmp/shot.png") {
		t.Fatalf("unexpected screenshots: %+v", col.Screenshots)
	}
	// monitor is a support worker and excluded from Pending; ui and verifier remain pending.
	if len(col.Pending) != 2 {
		t.Fatalf("expected 2 pending deliverable workers (ui, verifier), got %+v", col.Pending)
	}

	md := FormatCollectionMarkdown(col)
	if !strings.Contains(md, "feat: add parser") || !strings.Contains(md, "**parser** (#2") || !strings.Contains(md, "Open Questions & Blockers") {
		t.Fatalf("unexpected markdown:\n%s", md)
	}

	// Verify SinceSeq filtering
	sinceState, err := ReadSwarm(sysenv.OS(), brainRoot, sessionID, SwarmReadOptions{SinceSeq: 2})
	if err != nil {
		t.Fatalf("ReadSwarm since=2: %v", err)
	}
	if len(sinceState.Posts) != 1 || sinceState.Posts[0].Seq != 3 {
		t.Fatalf("expected only seq 3 after since=2, got %+v", sinceState.Posts)
	}
}
