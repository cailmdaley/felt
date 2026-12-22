package shuttlecli

import (
	"net/http"
	"strings"
	"testing"

	"github.com/cailmdaley/felt/internal/felt"
)

// A flag a path would not read is refused by name, before anything is written
// or asked of a daemon.
func TestUnreadFlagsAreRefused(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ flag, args string }{
		{"--carry", "arm note --project-dir /srv/work --carry"},
		{"--carry", "arm mine --carry"},
		{"--carry", "arm mine --agent claude-sonnet --carry"},
		{"--carry", "arm draft --draft --carry"},
		{"--carry", "reopen mine --carry"},
		{"--carry", "resume draft --carry"},
		{"--carry", "dispatch mine --carry"},
		{"--carry", "dispatch nowhere --carry"},
		{"--session-uuid", "take mine --from draft --session-uuid 0d9a1c52-9c53-4a53-8f0e-0c4f3a1b2c3d"},
		{"--closed", "status --workers --closed"},
		{"--include-orphans", "status --all --include-orphans"},
		{"--dir", "sessions mine --dir out"},
		{"--turns", "board mine --files --turns"},
		{"--daemon-url", "doctor --store --daemon-url http://127.0.0.1:1"},
		{"--fiber", "say --voices --fiber mine"},
		{"held", "say --voices --held"},
		{"--since", "find note --fibers --since 3d"},
		{"--host", "find -r note --host worker"},
		{"--fiber", "find -t decision --fiber mine"},
		{"--tag", "find note --transcripts -t decision"},
		{"--tail", "show mine --tail 3"},
		{"--around", "show 4d5bce8a --around 6"},
		{"--around", "show 4d5bce8a:10 --tail 3 --around 6"},
		{"--detail", "show 4d5bce8a:10 -d full"},
	} {
		t.Run(tc.args, func(t *testing.T) {
			t.Parallel()
			env := testEnv(t)
			ownHost(t, env, "hub")
			serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				// Resolving a fiber this host lacks reads the fleet's list.
				if r.URL.Path != "/api/v1/fibers/composite" {
					t.Errorf("asked the daemon: %s %s", r.Method, r.URL.Path)
				}
				http.NotFound(w, r)
			}))
			dir, storage := newStore(t)
			block := oneshot()
			block["host"] = "hub"
			seedPlainFiber(t, storage, "note", "")
			seedShuttleRole(t, storage, "mine", felt.StatusClosed, block, nil)
			seedShuttleRole(t, storage, "draft", felt.StatusOpen, block, nil)
			before := map[string]string{}
			for _, id := range []string{"note", "mine", "draft"} {
				before[id] = fileText(t, storage.Path(id))
			}
			out, err := runIn(t, env, dir, strings.Fields(tc.args)...)
			if err == nil || !strings.Contains(err.Error(), tc.flag) {
				t.Fatalf("want a refusal naming %s, got %v\n%s", tc.flag, err, out)
			}
			for id, text := range before {
				if fileText(t, storage.Path(id)) != text {
					t.Errorf("the refused command wrote %s", id)
				}
			}
		})
	}
}

// arm --local gives a new block without asking a daemon for anything, and
// refuses one another host would own, a draft included.
func TestArmLocalOnANoteStaysHere(t *testing.T) {
	t.Parallel()
	pdir := t.TempDir()
	for _, tc := range []struct {
		name, status string
		args         []string
		wantErr      string
	}{
		{name: "new", args: []string{"--project-dir", pdir}},
		{name: "closed", status: felt.StatusClosed, args: []string{"--project-dir", pdir}},
		{name: "scheduled", args: []string{"--project-dir", pdir, "--schedule", "0 9 * * *"}},
		{name: "another host's", args: []string{"--host", "worker", "--project-dir", pdir}, wantErr: `owned by host "worker"`},
		{name: "another host's draft", args: []string{"--host", "worker", "--draft"}, wantErr: `owned by host "worker"`},
		{name: "another host's schedule", args: []string{"--host", "worker", "--project-dir", pdir, "--schedule", "0 9 * * *"}, wantErr: `owned by host "worker"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			env := remoteLifecycleEnv(t)
			serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				// A local write only tells the daemon to read the file again.
				if r.URL.Path != "/api/v1/document-changed" {
					t.Errorf("asked the daemon: %s %s", r.Method, r.URL.Path)
				}
				http.NotFound(w, r)
			}))
			dir, storage := newStore(t)
			seedPlainFiber(t, storage, "note", tc.status)
			before := fileText(t, storage.Path("note"))
			out, err := runIn(t, env, dir, append([]string{"arm", "note", "--local"}, tc.args...)...)
			if tc.wantErr == "" {
				if err != nil {
					t.Fatalf("arm --local: %v\n%s", err, out)
				}
				if f := mustRead(t, storage, "note"); f.Status != felt.StatusActive {
					t.Fatalf("status = %q", f.Status)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("want %q, got %v", tc.wantErr, err)
			}
			if fileText(t, storage.Path("note")) != before {
				t.Fatal("the refused arm wrote the fiber")
			}
		})
	}
}
