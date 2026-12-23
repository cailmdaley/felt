package shuttlecli

import (
	"encoding/json"
	"fmt"
	"net/http"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// recordingDaemon answers every POST with reply and records each path and body.
func recordingDaemon(t *testing.T, reply string) (http.Handler, *requestBodies, *[]string) {
	bodies, paths := &requestBodies{}, &[]string{}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "unexpected "+r.URL.String(), http.StatusNotFound)
			return
		}
		bodies.record(t, r)
		*paths = append(*paths, r.URL.Path)
		fmt.Fprint(w, reply)
	}), bodies, paths
}

func TestKillStopsTheWorkerOnItsOwner(t *testing.T) {
	t.Parallel()
	for host, seededHost := range map[string]string{"hub": "", "worker": "worker"} {
		t.Run(host, func(t *testing.T) {
			t.Parallel()
			env := remoteLifecycleEnv(t)
			dir, storage := newStore(t)
			block := oneshot()
			if seededHost != "" {
				block["host"] = seededHost
			}
			seedFiber(t, storage, "work/reports", clearTestUID, "active", block, nil)
			handler, bodies, paths := recordingDaemon(t, `{"fiber_id":"x","killed":true,"session":"the-session"}`)
			serveDaemon(t, env, handler)
			out, err := runIn(t, env, dir, "kill", "work/reports")
			if err != nil || !strings.Contains(out, "killed the-session") {
				t.Fatalf("%v: %s", err, out)
			}
			want := map[string]any{"fiber_id": clearTestUID, "origin": host}
			if len(bodies.bodies) != 1 || (*paths)[0] != "/api/v1/kill" || !reflect.DeepEqual(bodies.bodies[0], want) {
				t.Fatalf("sent %v %v", *paths, bodies.bodies)
			}
		})
	}
}

func TestKillReportsNoWorkerAndRefusesAGuess(t *testing.T) {
	t.Parallel()
	env := remoteLifecycleEnv(t)
	dir, storage := newStore(t)
	seedFiber(t, storage, "work/reports", clearTestUID, "active", oneshot(), nil)
	handler, bodies, _ := recordingDaemon(t, `{"fiber_id":"x","killed":false}`)
	serveDaemon(t, env, handler)
	if out, err := runIn(t, env, dir, "kill", "work/reports"); err != nil || !strings.Contains(out, "no live worker") {
		t.Fatalf("%v: %s", err, out)
	}
	if out, err := runIn(t, env, dir, "kill", "work/rep"); err == nil {
		t.Fatalf("killed by prefix: %s", out)
	}
	if len(bodies.bodies) != 1 {
		t.Fatalf("a guess reached the daemon: %v", bodies.bodies)
	}
}

// A worker with no fiber is killed by its terminal name, on this host or,
// with --host, on its own.
func TestKillStopsAWorkerTerminalOnItsHost(t *testing.T) {
	t.Parallel()
	for host, flag := range map[string][]string{"hub": nil, "worker": {"--host", "worker"}} {
		t.Run(host, func(t *testing.T) {
			t.Parallel()
			env := remoteLifecycleEnv(t)
			handler, bodies, paths := recordingDaemon(t, `{"terminal":"capture-1a2b3c4d","killed":true,"session":"capture-1a2b3c4d"}`)
			serveDaemon(t, env, handler)
			out, err := runIn(t, env, "", append([]string{"kill", "capture-1a2b3c4d"}, flag...)...)
			if err != nil || !strings.Contains(out, "killed capture-1a2b3c4d on "+host) {
				t.Fatalf("%v: %s", err, out)
			}
			want := map[string]any{"terminal": "capture-1a2b3c4d", "origin": host}
			if len(bodies.bodies) != 1 || (*paths)[0] != "/api/v1/kill" || !reflect.DeepEqual(bodies.bodies[0], want) {
				t.Fatalf("sent %v %v", *paths, bodies.bodies)
			}
		})
	}
}

func TestKillTerminalReportsNoneAndKeepsHostForTerminals(t *testing.T) {
	t.Parallel()
	env := remoteLifecycleEnv(t)
	dir, storage := newStore(t)
	seedFiber(t, storage, "work/reports", clearTestUID, "active", oneshot(), nil)
	handler, bodies, _ := recordingDaemon(t, `{"terminal":"capture-1a2b3c4d","killed":false}`)
	serveDaemon(t, env, handler)
	if out, err := runIn(t, env, dir, "kill", "capture-1a2b3c4d"); err != nil || !strings.Contains(out, "not a live worker terminal on hub") {
		t.Fatalf("%v: %s", err, out)
	}
	if out, err := runIn(t, env, dir, "kill", "work/reports", "--host", "worker"); err == nil {
		t.Fatalf("--host took a fiber: %s", out)
	}
	if len(bodies.bodies) != 1 {
		t.Fatalf("sent %v", bodies.bodies)
	}
}

// ps --host lists another host's worker terminals, fiberless ones included,
// attributing those whose fiber this host's stores hold.
func TestPsListsAnotherHostsWorkerTerminals(t *testing.T) {
	t.Parallel()
	env := remoteLifecycleEnv(t)
	dir, storage := newStore(t)
	seedFiber(t, storage, "work/reports", clearTestUID, "active", oneshot(), nil)
	worker := shuttleTmuxSessionName("work/reports", clearTestUID)
	var query string
	serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/terminals" {
			http.Error(w, "unexpected "+r.URL.String(), http.StatusNotFound)
			return
		}
		query = r.URL.RawQuery
		fmt.Fprintf(w, `{"host":"worker","terminals":["capture-1a2b3c4d",%q]}`, worker)
	}))
	out, err := runIn(t, env, dir, "ps", "--host", "worker", "--json")
	if err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	if query != "origin=worker" {
		t.Fatalf("query %q", query)
	}
	want := `[{"session":"capture-1a2b3c4d"},{"fiber_id":"work/reports","session":"` + worker + `"}]`
	var got, expected any
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	_ = json.Unmarshal([]byte(want), &expected)
	if !reflect.DeepEqual(got, expected) {
		t.Fatalf("ps --host = %s", out)
	}
}

func TestCaptureLaunchesFromAPrompt(t *testing.T) {
	t.Parallel()
	env := remoteLifecycleEnv(t)
	project := t.TempDir()
	const reply = `{"spawned":true,"agent":"claude-opus","surface":"cli","terminal":"tmux","tmux_session":"capture-1","session_uuid":"native"}`
	handler, bodies, paths := recordingDaemon(t, reply)
	serveDaemon(t, env, handler)

	out, err := runIn(t, env, "", "capture", "read the mocks", "--project-dir", project)
	if err != nil || !strings.Contains(out, "claude-opus on hub") || !strings.Contains(out, "capture-1") || !strings.Contains(out, "native") {
		t.Fatalf("%v: %s", err, out)
	}
	want := map[string]any{"prompt": "read the mocks", "project_dir": project, "origin": "hub"}
	if (*paths)[0] != "/api/v1/capture" || !reflect.DeepEqual(bodies.bodies[0], want) {
		t.Fatalf("sent %v %v", *paths, bodies.bodies)
	}

	out, err = runIn(t, env, "", "capture", "p", "--project-dir", project, "--agent", "a", "--effort", "high", "--chrome", "--ultracode", "--json")
	if err != nil || strings.TrimSpace(out) != reply {
		t.Fatalf("--json: %v: %s", err, out)
	}
	want = map[string]any{"prompt": "p", "project_dir": project, "origin": "hub", "agent": "a", "effort": "high", "chrome": true, "ultracode": true}
	if !reflect.DeepEqual(bodies.bodies[1], want) {
		t.Fatalf("sent %v", bodies.bodies[1])
	}

	for _, args := range [][]string{
		{"capture", "p"},
		{"capture", "  ", "--project-dir", project},
		{"capture", "p", "--project-dir", filepath.Join(project, "absent")},
	} {
		if out, err := runIn(t, env, "", args...); err == nil {
			t.Fatalf("%v launched: %s", args, out)
		}
	}
	if len(bodies.bodies) != 2 {
		t.Fatalf("a refused capture reached the daemon: %v", bodies.bodies)
	}
}

// A remote capture's directory is the owner's, and a failure names the host
// without repeating the prompt.
func TestCaptureOnAnotherHost(t *testing.T) {
	t.Parallel()
	env := remoteLifecycleEnv(t)
	var captured requestBodies
	fail := false
	serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/api/v1/project-dir/resolve":
			fmt.Fprint(w, `{"path":"/far/home/project"}`)
		case fail:
			w.WriteHeader(http.StatusBadGateway)
			fmt.Fprint(w, `{"spawned":false,"reason":"forward_failed","origin":"worker","error":"timeout"}`)
		default:
			captured.record(t, r)
			fmt.Fprint(w, `{"spawned":true,"agent":"claude-opus","tmux_session":"capture-1"}`)
		}
	}))
	out, err := runIn(t, env, "", "capture", "a private prompt", "--host", "worker", "--project-dir", "~/project")
	if err != nil || !strings.Contains(out, "on worker in /far/home/project") {
		t.Fatalf("%v: %s", err, out)
	}
	if body := captured.bodies[0]; body["origin"] != "worker" || body["project_dir"] != "/far/home/project" {
		t.Fatalf("sent %v", body)
	}
	fail = true
	_, err = runIn(t, env, "", "capture", "a private prompt", "--host", "worker", "--project-dir", "~/project")
	if err == nil || !strings.Contains(err.Error(), `"worker" is unreachable`) || strings.Contains(err.Error(), "private") {
		t.Fatalf("err = %v", err)
	}
}

// Nothing launches in a directory the owner would not resolve, except on an
// owner too old to be asked, which checks the raw path itself.
func TestRemoteCaptureResolvesItsDirectoryFirst(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, host string
		status     int
		wantDir    string
	}{
		{"unknown host", "stranger", 200, ""},
		{"refused", "worker", 422, ""},
		{"owner unreachable", "worker", 502, ""},
		{"owner without the route", "worker", 404, "~/project"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			env := remoteLifecycleEnv(t)
			var captured requestBodies
			serveDaemon(t, env, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/api/v1/project-dir/resolve":
					w.WriteHeader(tc.status)
					fmt.Fprint(w, `{"error":"no"}`)
				case "/api/v1/capture":
					captured.record(t, r)
					fmt.Fprint(w, `{"spawned":true,"agent":"claude-opus","tmux_session":"capture-1"}`)
				default:
					http.Error(w, "unexpected", http.StatusNotFound)
				}
			}))
			_, stderr, err := executeIn(t, env, "", "capture", "a private prompt", "--host", tc.host, "--project-dir", "~/project")
			if strings.Contains(stderr, "before dispatch") || err != nil && strings.Contains(err.Error(), "private") {
				t.Fatalf("stderr %q, err %v", stderr, err)
			}
			if tc.wantDir == "" {
				if err == nil || stderr != "" || len(captured.bodies) != 0 {
					t.Fatalf("err %v, stderr %q, launched %v", err, stderr, captured.bodies)
				}
				return
			}
			if err != nil || len(captured.bodies) != 1 || captured.bodies[0]["project_dir"] != tc.wantDir {
				t.Fatalf("err %v, launched %v", err, captured.bodies)
			}
		})
	}
}

// A capture's bound Rex block is a live worker terminal; a bound name Shuttle
// never gives a worker is not.
func TestRexListsAFiberlessCaptureAsALiveWorker(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	writeRexBindings(t, env, map[string]rexBinding{
		"capture-1a2b3c4d": {SessionID: "session:capture", BlockID: "block:capture", CreatedAt: "stamp"},
		"notes":            {SessionID: "session:capture", BlockID: "block:notes", CreatedAt: "stamp"},
	})
	stubRex(t, env, `{"sessions":[{"session_id":"session:capture","label":"capture"}]}`, 0)
	env.Set("REX_TEST_BLOCKS", `{"blocks":[{"block_id":"block:capture"},{"block_id":"block:notes"}]}`)
	live, err := (&rexTerminal{a: newApp(env)}).LiveWorkers()
	if err != nil || !reflect.DeepEqual(live, map[string]bool{"capture-1a2b3c4d": true}) {
		t.Fatalf("live %v: %v", live, err)
	}
}
