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

func TestSetHostLocalTakeoverAndRelease(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	projectDir := filepath.Join(dir, "proj")
	if err := os.MkdirAll(projectDir, 0o755); err != nil {
		t.Fatal(err)
	}
	env := remoteLifecycleEnv(t)
	env.Set("SHUTTLE_HOST", "host-b")

	f, err := felt.New("task", "Task")
	if err != nil {
		t.Fatal(err)
	}
	f.Status = felt.StatusActive
	block := &shuttle.Block{
		Kind:       "oneshot",
		Host:       "host-a",
		ProjectDir: "/old/host-a/proj",
		Agent:      "claude-opus",
	}
	if err := shuttle.SetConfig(f, block); err != nil {
		t.Fatal(err)
	}
	if err := shuttle.SetRuntimeField(f, "session_uuid", "old-sess-123"); err != nil {
		t.Fatal(err)
	}
	if err := shuttle.SetRuntimeField(f, "tmux_session", "task-old-shuttle"); err != nil {
		t.Fatal(err)
	}
	if err := storage.Write(f); err != nil {
		t.Fatal(err)
	}

	// Active takeover on own host without valid local project_dir must fail.
	if _, _, err := executeIn(t, env, dir, "set-host", "task", "host-b", "--local"); err == nil {
		t.Fatalf("expected active takeover with missing local project_dir to fail")
	}

	// Active takeover with valid local --project-dir succeeds and clears old session coordinates.
	stdout, _, err := executeIn(t, env, dir, "set-host", "task", "host-b", "--project-dir", projectDir, "--local")
	if err != nil {
		t.Fatalf("set-host takeover failed: %v", err)
	}
	if !strings.Contains(stdout, "→ host-b") {
		t.Fatalf("unexpected stdout: %q", stdout)
	}
	updated := mustRead(t, storage, "task")
	gotBlock, ok, err := shuttle.BlockOf(updated)
	if err != nil || !ok {
		t.Fatalf("BlockOf: ok=%v err=%v", ok, err)
	}
	if gotBlock.Host != "host-b" {
		t.Fatalf("host = %q, want host-b", gotBlock.Host)
	}
	if gotBlock.ProjectDir == "" || !strings.HasSuffix(gotBlock.ProjectDir, "proj") {
		t.Fatalf("project_dir = %q, want %q", gotBlock.ProjectDir, projectDir)
	}
	rawBytes, err := os.ReadFile(filepath.Join(dir, ".felt", "task", "task.md"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(rawBytes), "session_uuid") || strings.Contains(string(rawBytes), "tmux_session") {
		t.Fatalf("expected host-local runtime session markers cleared, got:\n%s", string(rawBytes))
	}

	// Outgoing release to another host accepts a remote project_dir without local existence check.
	if _, _, err := executeIn(t, env, dir, "set-host", "task", "host-c", "--project-dir", "/remote/host-c/proj", "--local"); err != nil {
		t.Fatalf("outgoing set-host failed: %v", err)
	}
	released := mustRead(t, storage, "task")
	relBlock, ok, err := shuttle.BlockOf(released)
	if err != nil || !ok {
		t.Fatalf("BlockOf released: ok=%v err=%v", ok, err)
	}
	if relBlock.Host != "host-c" || relBlock.ProjectDir != "/remote/host-c/proj" {
		t.Fatalf("released block = %+v", relBlock)
	}

	// Carried document takeover writes body + host + project_dir with spaces in one locked pass.
	spacedDir := filepath.Join(dir, "proj with spaces")
	if err := os.MkdirAll(spacedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	carriedFile := filepath.Join(dir, "carried.md")
	carriedContent := "---\nid: " + released.UID + "\nname: Task Updated\nstatus: active\nshuttle:\n  kind: oneshot\n  host: host-c\n  project_dir: /remote/host-c/proj\n  agent: claude-opus\n---\nFresh body from origin.\n"
	if err := os.WriteFile(carriedFile, []byte(carriedContent), 0o600); err != nil {
		t.Fatal(err)
	}
	stdout, _, err = executeIn(t, env, dir, "set-host", "task", "host-b", "--project-dir", spacedDir, "--document-file", carriedFile, "--local")
	if err != nil {
		t.Fatalf("carried set-host failed: %v", err)
	}
	if !strings.Contains(stdout, "project_dir=") || !strings.Contains(stdout, "proj with spaces") {
		t.Fatalf("expected spaced project_dir in stdout, got %q", stdout)
	}
	carriedUpdated := mustRead(t, storage, "task")
	if !strings.Contains(carriedUpdated.Body, "Fresh body from origin.") {
		t.Fatalf("expected carried body, got %q", carriedUpdated.Body)
	}

	// Non-active takeover clears a stale remote project_dir and does not create an empty runtime block.
	draft, err := felt.New("draft", "Draft")
	if err != nil {
		t.Fatal(err)
	}
	draft.Status = felt.StatusOpen
	if err := shuttle.SetConfig(draft, &shuttle.Block{Kind: "oneshot", Host: "host-a", ProjectDir: "/old/nonexistent", Agent: "claude-opus"}); err != nil {
		t.Fatal(err)
	}
	if err := storage.Write(draft); err != nil {
		t.Fatal(err)
	}
	if _, _, err := executeIn(t, env, dir, "set-host", "draft", "host-b", "--local"); err != nil {
		t.Fatalf("non-active set-host failed: %v", err)
	}
	draftAfter := mustRead(t, storage, "draft")
	draftBlock, ok, err := shuttle.BlockOf(draftAfter)
	if err != nil || !ok {
		t.Fatalf("draft BlockOf: ok=%v err=%v", ok, err)
	}
	if draftBlock.Host != "host-b" || draftBlock.ProjectDir != "" {
		t.Fatalf("expected host-b and cleared project_dir, got %+v", draftBlock)
	}
	draftRaw, err := os.ReadFile(filepath.Join(dir, ".felt", "draft", "draft.md"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(draftRaw), "runtime:") {
		t.Fatalf("expected no empty runtime block, got:\n%s", string(draftRaw))
	}
}

func TestSetHostOrchestratedCallsRehomeEndpoint(t *testing.T) {
	t.Parallel()
	dir, storage := newStore(t)
	env := remoteLifecycleEnv(t)
	env.Set("SHUTTLE_HOST", "host-a")

	f, err := felt.New("task", "Task")
	if err != nil {
		t.Fatal(err)
	}
	f.Status = felt.StatusActive
	if err := shuttle.SetConfig(f, &shuttle.Block{Kind: "oneshot", Host: "host-a", ProjectDir: dir, Agent: "claude-opus"}); err != nil {
		t.Fatal(err)
	}
	if err := storage.Write(f); err != nil {
		t.Fatal(err)
	}

	var got map[string]any
	daemonStub(t, env, map[string]http.HandlerFunc{
		"/api/v1/rehome": func(w http.ResponseWriter, r *http.Request) {
			if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
				t.Errorf("decode: %v", err)
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true,"host":"host-b","from_host":"host-a","project_dir":"/srv/proj","previous_host_released":false,"previous_host_warning":"host-a was unreachable"}`))
		},
	})

	stdout, stderr, err := executeIn(t, env, dir, "set-host", "task", "host-b", "--project-dir", "/srv/proj")
	if err != nil {
		t.Fatalf("orchestrated set-host failed: %v", err)
	}
	if got["target_host"] != "host-b" || got["origin"] != "host-a" || got["project_dir"] != "/srv/proj" {
		t.Fatalf("unexpected /api/v1/rehome payload: %#v", got)
	}
	if !strings.Contains(stdout, "moved task: host-a → host-b (/srv/proj)") {
		t.Fatalf("unexpected stdout: %q", stdout)
	}
	if !strings.Contains(stderr, "warning: host-a was unreachable") {
		t.Fatalf("expected warning on stderr, got: %q", stderr)
	}
}

// A move carries the previous host's copy, except over a destination copy that
// is the later version, and never over uncommitted edits the other lacks.
func TestSetHostTakeoverKeepsTheNewerCopy(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name          string
		versions      []string // bodies committed on the destination, oldest first
		working       string   // the destination's working copy
		carried       string
		want, wantErr string
	}{
		{"uncommitted edits over the carried version", []string{"one"}, "two", "one", "two", ""},
		{"committed edits over the carried version", []string{"one", "two"}, "two", "one", "two", ""},
		{"the previous host's copy is ahead", []string{"one"}, "one", "two", "two", ""},
		{"both edited, destination committed", []string{"one", "two"}, "two", "three", "three", ""},
		{"both edited, destination uncommitted", []string{"one"}, "two", "three", "two", "uncommitted edits"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			dir, storage := newStore(t)
			env := remoteLifecycleEnv(t)
			env.Set("SHUTTLE_HOST", "host-b")
			git := func(args ...string) {
				t.Helper()
				cmd := env.Command("git", append([]string{"-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid"}, args...)...)
				if out, err := cmd.CombinedOutput(); err != nil {
					t.Fatalf("git %v: %v\n%s", args, err, out)
				}
			}
			f, err := felt.New("task", "Task")
			if err != nil {
				t.Fatal(err)
			}
			f.Status = felt.StatusOpen
			if err := shuttle.SetConfig(f, &shuttle.Block{Kind: "oneshot", Host: "host-a", ProjectDir: dir, Agent: "claude-opus"}); err != nil {
				t.Fatal(err)
			}
			write := func(body string) {
				t.Helper()
				f.Body = body + "\n"
				if err := storage.Write(f); err != nil {
					t.Fatal(err)
				}
			}
			git("init", "-q")
			for _, body := range tc.versions {
				write(body)
				git("add", "-A")
				git("commit", "-q", "-m", body)
			}
			write(tc.working)

			carried := mustRead(t, storage, "task")
			carried.Body, carried.Outcome = tc.carried+"\n", "where the previous host left it"
			// What a worker says it is thinking is no edit.
			if err := shuttle.SetNodeField(carried, "thinking", map[string]any{"text": "Why?"}); err != nil {
				t.Fatal(err)
			}
			data, err := carried.Marshal()
			if err != nil {
				t.Fatal(err)
			}
			file := filepath.Join(t.TempDir(), "carried.md")
			if err := os.WriteFile(file, data, 0o600); err != nil {
				t.Fatal(err)
			}

			_, _, err = executeIn(t, env, dir, "set-host", "task", "host-b", "--document-file", file, "--local")
			got := mustRead(t, storage, "task")
			if strings.TrimSpace(got.Body) != tc.want {
				t.Errorf("body = %q, want %q", got.Body, tc.want)
			}
			block, _, blockErr := shuttle.BlockOf(got)
			if blockErr != nil {
				t.Fatal(blockErr)
			}
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) || block.Host != "host-a" {
					t.Fatalf("err = %v, host = %q; want a refusal that leaves host-a", err, block.Host)
				}
				return
			}
			if err != nil || block.Host != "host-b" || got.Outcome != "where the previous host left it" {
				t.Fatalf("err = %v, host = %q, outcome = %q", err, block.Host, got.Outcome)
			}
		})
	}
}

// A move rewrites host and project_dir in both copies, so neither decides
// which text is newer; and an owner's closed constitution survives a retried
// move carrying the copy of a host that no longer owns it.
func TestSetHostTakeoverComparesTextAcrossMoves(t *testing.T) {
	t.Parallel()
	type doc struct{ host, body, status, outcome, review string }
	render := func(d doc, dir string) string {
		out := "---\nid: 01ARZ3NDEKTSV4RRFFQ69G5FAX\nname: Task\nstatus: " + d.status + "\n"
		if d.outcome != "" {
			out += "outcome: " + d.outcome + "\n"
		}
		out += "shuttle:\n  kind: oneshot\n  host: " + d.host + "\n  project_dir: " + dir + "\n  agent: claude-opus\n"
		if d.review != "" {
			out += "  review:\n    note: " + d.review + "\n"
		}
		return out + "  runtime:\n    session_uuid: session-of-" + d.host + "\n---\n" + d.body + "\n"
	}
	for _, tc := range []struct {
		name             string
		committed        []doc
		working, carried doc
		breakGit         bool
		want             doc // host left empty: the move is refused
		session          string
	}{
		{name: "moved away and back before a commit",
			committed: []doc{{host: "host-b", body: "one", status: "open"}},
			working:   doc{host: "host-a", body: "one", status: "open"},
			carried:   doc{host: "host-a", body: "two", status: "open"},
			want:      doc{host: "host-b", body: "two", status: "open"}},
		{name: "onward to a host with newer text",
			committed: []doc{{host: "host-a", body: "one", status: "open"}, {host: "host-a", body: "two", status: "open"}},
			working:   doc{host: "host-a", body: "two", status: "open"},
			carried:   doc{host: "host-c", body: "one", status: "open"},
			want:      doc{host: "host-b", body: "two", status: "open"}},
		{name: "retried after this host closed it",
			committed: []doc{{host: "host-a", body: "one", status: "open"}},
			working:   doc{host: "host-b", body: "one", status: "closed", outcome: "Done here."},
			carried:   doc{host: "host-a", body: "one", status: "open"},
			want:      doc{host: "host-b", body: "one", status: "closed", outcome: "Done here."},
			session:   "session-of-host-b"},
		{name: "a stale claim of ownership yields to newer text",
			committed: []doc{{host: "host-b", body: "one", status: "open"}},
			working:   doc{host: "host-b", body: "one", status: "open"},
			carried:   doc{host: "host-a", body: "two", status: "closed", outcome: "Done there."},
			want:      doc{host: "host-b", body: "two", status: "closed", outcome: "Done there."}},
		{name: "the owner's review follows over older text",
			committed: []doc{{host: "host-a", body: "one", status: "open"}},
			working:   doc{host: "host-a", body: "two", status: "open"},
			carried:   doc{host: "host-a", body: "one", status: "closed", review: "look"},
			want:      doc{host: "host-b", body: "two", status: "closed", review: "look"}},
		{name: "Git cannot answer",
			committed: []doc{{host: "host-a", body: "one", status: "open"}},
			working:   doc{host: "host-a", body: "two", status: "open"},
			carried:   doc{host: "host-a", body: "one", status: "open"},
			breakGit:  true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			dir, storage := newStore(t)
			env := remoteLifecycleEnv(t)
			env.Set("SHUTTLE_HOST", "host-b")
			path := filepath.Join(dir, ".felt", "task", "task.md")
			if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
				t.Fatal(err)
			}
			write := func(path string, d doc) {
				t.Helper()
				if err := os.WriteFile(path, []byte(render(d, dir)), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			git := func(args ...string) {
				t.Helper()
				cmd := env.Command("git", append([]string{"-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid"}, args...)...)
				if out, err := cmd.CombinedOutput(); err != nil {
					t.Fatalf("git %v: %v\n%s", args, err, out)
				}
			}
			git("init", "-q")
			for _, d := range tc.committed {
				write(path, d)
				git("add", "-A")
				git("commit", "-q", "-m", d.body)
			}
			write(path, tc.working)
			if tc.breakGit {
				if err := os.WriteFile(filepath.Join(dir, ".git", "HEAD"), []byte("broken"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			file := filepath.Join(t.TempDir(), "carried.md")
			write(file, tc.carried)

			_, _, err := executeIn(t, env, dir, "set-host", "task", "host-b", "--document-file", file, "--local")
			want, refused := tc.want, tc.want.host == ""
			if refused {
				want = tc.working
			}
			if (err != nil) != refused {
				t.Fatalf("err = %v, want refused = %v", err, refused)
			}
			got := mustRead(t, storage, "task")
			raw, readErr := os.ReadFile(path)
			if readErr != nil {
				t.Fatal(readErr)
			}
			block, _, blockErr := shuttle.BlockOf(got)
			if blockErr != nil {
				t.Fatal(blockErr)
			}
			if block.Host != want.host || strings.TrimSpace(got.Body) != want.body || got.Status != want.status || got.Outcome != want.outcome || strings.Contains(string(raw), "note: look") != (want.review != "") {
				t.Errorf("want %+v, got:\n%s", want, raw)
			}
			if !refused && strings.Contains(string(raw), "session-of-") != (tc.session != "") || !strings.Contains(string(raw), tc.session) {
				t.Errorf("session = want %q, got:\n%s", tc.session, raw)
			}
		})
	}
}

// Named regression: `shuttle set` on a draft cut here for another host. The
// draft lives only in this host's store until it is armed, so the owner answers
// fiber_not_found and the fields belong in this copy. A fiber that has been
// armed is the owner's: there the same answer stays an error.
func TestSetWritesADraftItsOwnerHasNotReceived(t *testing.T) {
	t.Parallel()
	for _, status := range []string{felt.StatusOpen, felt.StatusActive} {
		t.Run(status, func(t *testing.T) {
			t.Parallel()
			env := remoteLifecycleEnv(t)
			dir, storage := newStore(t)
			seedShuttleRole(t, storage, "work/task", status, remoteShuttleBlock(t.TempDir()), nil)
			before := fileText(t, mustRead(t, storage, "work/task").Path)
			serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte(`{"error":"no fiber","error_code":"fiber_not_found","host":"worker"}`))
			}))

			out, _, err := executeIn(t, env, dir, "set", "work/task", "effort=high", "kind=standing", "schedule=0 7 * * *", "channel=ops", "outcome=Ready")
			text := fileText(t, mustRead(t, storage, "work/task").Path)
			if status == felt.StatusActive {
				if err == nil || text != before {
					t.Fatalf("set on an armed fiber: err = %v, wrote = %v; want an error and no write", err, text != before)
				}
				return
			}
			if err != nil {
				t.Fatalf("set: %v\n%s", err, out)
			}
			for _, want := range []string{"effort: high", "kind: standing", "0 7 * * *", "channel: ops", "outcome: Ready", "host: worker", "status: open"} {
				if !strings.Contains(text, want) {
					t.Errorf("draft lacks %q:\n%s", want, text)
				}
			}
		})
	}
}
