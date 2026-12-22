package shuttlecli

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/cailmdaley/felt/internal/tailnetdial"
)

// remoteFixture is one row of daemon/test/fixtures/remotes/expected.json — the shared
// expectation the Elixir suite asserts against too.
type remoteFixture struct {
	Name             string `json:"name"`
	URL              string `json:"url"`
	SSH              string `json:"ssh"`
	Display          string `json:"display"`
	Port             int    `json:"port"`
	RemotePort       int    `json:"remote_port"`
	RemoteSocket     string `json:"remote_socket"`
	PollIntervalMS   int    `json:"poll_interval_ms"`
	RequestTimeoutMS int    `json:"request_timeout_ms"`
	StaleMultiplier  int    `json:"stale_multiplier"`
}

// proxyFixture is expected.json's `https_proxy`: the parsed pair, not a
// rendered string. The string form was where the two readers could disagree
// without the fixture noticing — "localhost:1055" and "localhost:01055" denote
// one endpoint — so the expectation names host and port separately and
// {"", 0} means no proxy at all.
type proxyFixture struct {
	Host string `json:"host"`
	Port int    `json:"port"`
}

type remoteFixtureDoc struct {
	HTTPSProxy      proxyFixture    `json:"https_proxy"`
	TailscaleSocket string          `json:"tailscale_socket"`
	Remotes         []remoteFixture `json:"remotes"`
}

const remotesFixtureDir = "../../daemon/test/fixtures/remotes"

func TestShuttleRemotesPathUsesShuttleConfigLocation(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	home := t.TempDir()
	env.Set("HOME", home)
	env.Set("SHUTTLE_REMOTES_FILE", "")
	env.Set("FELT_REMOTES_FILE", filepath.Join(t.TempDir(), "felt-remotes.json"))

	got, err := newApp(env).shuttleRemotesPath()
	if err != nil {
		t.Fatal(err)
	}
	if want := filepath.Join(home, ".config", "shuttle", "remotes.json"); got != want {
		t.Fatalf("default remotes path = %q, want %q", got, want)
	}
}

// TestRemotesFixtureParity is the anti-drift device: the Go reader and the
// Elixir reader (daemon/test/shuttle/remotes_test.exs) read the SAME fixture files and
// assert the SAME expected.json. A default that changes in one language fails in
// both. SHUTTLE_STORES parity is guarded only by comments; this one is executable.
func TestRemotesFixtureParity(t *testing.T) {
	t.Parallel()
	raw, err := os.ReadFile(filepath.Join(remotesFixtureDir, "expected.json"))
	if err != nil {
		t.Fatalf("read expected.json: %v", err)
	}
	var expected map[string]json.RawMessage
	if err := json.Unmarshal(raw, &expected); err != nil {
		t.Fatalf("parse expected.json: %v", err)
	}

	cases := 0
	for fixture, blob := range expected {
		if strings.HasPrefix(fixture, "_") {
			continue
		}
		cases++
		fixture, blob := fixture, blob
		t.Run(fixture, func(t *testing.T) {
			t.Parallel()
			var want remoteFixtureDoc
			if err := json.Unmarshal(blob, &want); err != nil {
				t.Fatalf("parse expectation: %v", err)
			}
			env := testEnv(t)
			env.Set("SHUTTLE_REMOTES_FILE", filepath.Join(remotesFixtureDir, fixture))

			doc, err := newApp(env).loadRemotesFile()
			if err != nil {
				t.Fatalf("loadRemotesFile: %v", err)
			}
			var gotProxy proxyEndpoint
			if doc.Defaults != nil {
				// loadRemotesFile already refused an unparseable proxy, so an
				// error here cannot happen; the fixture asserts the value.
				gotProxy, _ = doc.Defaults.normalizedHTTPSProxy()
			}
			if (proxyFixture{Host: gotProxy.Host, Port: gotProxy.Port}) != want.HTTPSProxy {
				t.Errorf("defaults.https_proxy = %+v, want %+v", gotProxy, want.HTTPSProxy)
			}
			var gotTailscaleSocket string
			if doc.Defaults != nil {
				gotTailscaleSocket, _ = doc.Defaults.normalizedTailscaleSocket()
			}
			if gotTailscaleSocket != want.TailscaleSocket {
				t.Errorf("defaults.tailscale_socket = %q, want %q", gotTailscaleSocket, want.TailscaleSocket)
			}
			if len(doc.Remotes) != len(want.Remotes) {
				t.Fatalf("got %d remotes, want %d", len(doc.Remotes), len(want.Remotes))
			}
			for i, w := range want.Remotes {
				got := doc.Remotes[i]
				g := remoteFixture{
					Name:             got.Name,
					URL:              got.URL,
					SSH:              got.SSH,
					Display:          got.Display,
					Port:             got.Port,
					RemotePort:       got.RemotePort,
					RemoteSocket:     got.RemoteSocket,
					PollIntervalMS:   got.PollIntervalMS,
					RequestTimeoutMS: got.RequestTimeoutMS,
					StaleMultiplier:  got.StaleMultiplier,
				}
				if g != w {
					t.Errorf("remote #%d:\n got  %+v\n want %+v", i, g, w)
				}
			}
		})
	}
	if cases == 0 {
		t.Fatal("expected.json listed no fixtures")
	}
}

// TestRemotesFixtureRejected — the fixtures under expected.json's _rejected
// fail to load, naming the offending remote and field.
func TestRemotesFixtureRejected(t *testing.T) {
	t.Parallel()
	raw, err := os.ReadFile(filepath.Join(remotesFixtureDir, "expected.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Rejected map[string]json.RawMessage `json:"_rejected"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	cases := 0
	for fixture, blob := range doc.Rejected {
		if strings.HasPrefix(fixture, "_") {
			continue
		}
		cases++
		var want struct{ Remote, Field string }
		if err := json.Unmarshal(blob, &want); err != nil {
			t.Fatalf("%s: %v", fixture, err)
		}
		env := testEnv(t)
		env.Set("SHUTTLE_REMOTES_FILE", filepath.Join(remotesFixtureDir, fixture))
		_, err := newApp(env).loadRemotesFile()
		if err == nil {
			t.Errorf("%s loaded; want a refusal of %s.%s", fixture, want.Remote, want.Field)
			continue
		}
		if (want.Remote != "" && !strings.Contains(err.Error(), `"`+want.Remote+`"`)) || !strings.Contains(err.Error(), want.Field) {
			t.Errorf("%s: error %q does not name %s.%s", fixture, err, want.Remote, want.Field)
		}
	}
	if cases == 0 {
		t.Fatal("expected.json lists no _rejected fixtures")
	}
}

func TestNormalizeRemotes_Validation(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		body string
		want string
	}{
		{"empty name", `[{"name":"","port":4001}]`, "name is required"},
		{"duplicate name", `[{"name":"a","port":4001},{"name":"a","port":4002}]`, "duplicate remote name"},
		{"duplicate port", `[{"name":"a","port":4001},{"name":"b","port":4001}]`, "already used by"},
		{"port too high", `[{"name":"a","port":70000}]`, "out of range"},
		{"port negative", `[{"name":"a","port":-1}]`, "out of range"},
		{"remote port too high", `[{"name":"a","port":4001,"remote_port":70000}]`, "remote_port"},
		{"remote port negative", `[{"name":"a","port":4001,"remote_port":-1}]`, "remote_port"},
		{"poll interval negative", `[{"name":"a","port":4001,"poll_interval_ms":-1}]`, "poll_interval_ms"},
		{"request timeout negative", `[{"name":"a","port":4001,"request_timeout_ms":-1}]`, "request_timeout_ms"},
		{"stale multiplier negative", `[{"name":"a","port":4001,"stale_multiplier":-1}]`, "stale_multiplier"},
		{"no port, no url", `[{"name":"a"}]`, "needs a port or an explicit url"},
		{"remote port and socket", `[{"name":"a","port":4001,"remote_port":4000,"remote_socket":"/srv/s.sock"}]`, "mutually exclusive"},
		{"relative remote socket", `[{"name":"a","port":4001,"remote_socket":"sock/daemon.sock"}]`, "absolute"},
		{"remote socket with a colon", `[{"name":"a","port":4001,"remote_socket":"/srv/a:b.sock"}]`, "letters, digits"},
		{"remote socket with a command substitution", `[{"name":"a","port":4001,"remote_socket":"/srv/$(id).sock"}]`, "letters, digits"},
		{"remote socket with a quote", `[{"name":"a","port":4001,"remote_socket":"/srv/a'b.sock"}]`, "letters, digits"},
		{"remote socket with xml", `[{"name":"a","port":4001,"remote_socket":"/srv/</string>.sock"}]`, "letters, digits"},
		{"remote socket with a percent", `[{"name":"a","port":4001,"remote_socket":"/srv/%h.sock"}]`, "letters, digits"},
		{"remote socket with dot-dot", `[{"name":"a","port":4001,"remote_socket":"/srv/../etc/d.sock"}]`, "clean path"},
		{"remote socket with a trailing slash", `[{"name":"a","port":4001,"remote_socket":"/srv/sock/"}]`, "clean path"},
		{"proxy with a path", `{"defaults":{"https_proxy":"http://h:1/x"},"remotes":[{"name":"a","port":4001}]}`, "https_proxy"},
		{"relative tailscale socket", `{"defaults":{"tailscale_socket":"sock/tailscaled.sock"},"remotes":[{"name":"a","port":4001}]}`, "defaults.tailscale_socket"},
		{"unclean tailscale socket", `{"defaults":{"tailscale_socket":"/run/../tailscaled.sock"},"remotes":[{"name":"a","port":4001}]}`, "defaults.tailscale_socket"},
		{"both dial transports", `{"defaults":{"https_proxy":"localhost:1055","tailscale_socket":"/run/tailscaled.sock"},"remotes":[{"name":"a","port":4001}]}`, "mutually exclusive"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			env := testEnv(t)
			writeRemotesIn(t, env, tc.body)
			_, err := newApp(env).loadRemotesFile()
			if err == nil {
				t.Fatalf("want error containing %q, got none", tc.want)
			}
			if !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("error %q does not contain %q", err, tc.want)
			}
		})
	}
}

// TestSaveRemotes_RoundTrip checks atomic writes including an empty fleet.
func TestSaveRemotes_RoundTrip(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	path := filepath.Join(t.TempDir(), "remotes.json")
	env.Set("SHUTTLE_REMOTES_FILE", path)

	doc := remotesFile{Remotes: []remoteSpec{{Name: "a", Port: 4001}}}
	if err := newApp(env).saveRemotes(doc); err != nil {
		t.Fatalf("saveRemotes: %v", err)
	}
	reloaded, err := newApp(env).loadRemotesFile()
	if err != nil {
		t.Fatalf("loadRemotesFile: %v", err)
	}
	if len(reloaded.Remotes) != 1 || reloaded.Remotes[0].Name != "a" {
		t.Fatalf("round trip lost the entry: %+v", reloaded)
	}
	if reloaded.Version != 1 {
		t.Errorf("version = %d, want 1", reloaded.Version)
	}

	if err := newApp(env).saveRemotes(remotesFile{}); err != nil {
		t.Fatalf("saveRemotes(empty): %v", err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("empty save should retain the file: %v", err)
	}
}

func TestLoadRemotesFile_IgnoresUnknownFields(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	writeRemotesIn(t, env, `{
	  "version": 1,
	  "launchd_label_prefix": "com.example",
	  "remotes": [
	    {"name": "hub-a", "url": "https://hub-a.example.ts.net", "tunnel": {"manager": "none"}},
	    {"name": "hub-b", "port": 4001, "tunnel": {"manager": "launchd", "multiplex": true}},
	    {"name": "hub-c", "url": "http://127.0.0.1:4002", "ssh": "hub-c-ssh", "tunnel": {"manager": "launchd", "multiplex": true}}
	  ]
	}`)
	doc, err := newApp(env).loadRemotesFile()
	if err != nil {
		t.Fatalf("loadRemotesFile with unknown keys: %v", err)
	}
	if len(doc.Remotes) != 3 {
		t.Fatalf("got %d remotes, want 3: %+v", len(doc.Remotes), doc.Remotes)
	}
	if doc.Remotes[0].Name != "hub-a" || doc.Remotes[0].URL != "https://hub-a.example.ts.net" {
		t.Fatalf("remote[0] = %+v", doc.Remotes[0])
	}
	if doc.Remotes[1].Name != "hub-b" || doc.Remotes[1].Port != 4001 || doc.Remotes[1].URL != "http://127.0.0.1:4001" {
		t.Fatalf("remote[1] = %+v", doc.Remotes[1])
	}
	if doc.Remotes[2].Name != "hub-c" || doc.Remotes[2].URL != "http://127.0.0.1:4002" || doc.Remotes[2].SSH != "hub-c-ssh" {
		t.Fatalf("remote[2] = %+v", doc.Remotes[2])
	}
}

func TestNormalizeRemotes_LoopbackURLPortCollision(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		doc  remotesFile
	}{
		{
			name: "port collides with loopback url",
			doc: remotesFile{Remotes: []remoteSpec{
				{Name: "hub-a", Port: 4001},
				{Name: "hub-b", URL: "http://127.0.0.1:4001", SSH: "hub-b-ssh"},
			}},
		},
		{
			name: "two loopback urls on same port",
			doc: remotesFile{Remotes: []remoteSpec{
				{Name: "hub-a", URL: "http://localhost:4001"},
				{Name: "hub-b", URL: "http://[::1]:4001"},
			}},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			doc := tc.doc
			err := newApp(testEnv(t)).normalizeRemotes(&doc)
			if err == nil || !strings.Contains(err.Error(), "port 4001 already used") {
				t.Fatalf("normalizeRemotes error = %v, want port 4001 collision", err)
			}
		})
	}
}

// TestSaveRemotes_KeepsDeployOnlyKeys — `remotes add`/`rm` re-encode the WHOLE
// document from remoteSpec, so every key the struct does not name is dropped
// from every entry the next time anyone edits the fleet. The deploy-side keys
// are read only by bin/shuttle-deploy, never by the CLI or the daemon, and that
// is exactly why they are declared: an operator who marks a cluster login node
// `"build_ui": false` and later runs `remotes add` on an unrelated host must not
// silently get a six-minute `npm ci` back.
func TestSaveRemotes_EmptyFleetPreservesPolicy(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	path := writeRemotesIn(t, env, `{"version":1,"defaults":{"discover":false,"tailscale_socket":"/tmp/private.sock"},"remotes":[{"name":"a","port":4001}]}`)
	a := newApp(env)
	doc, err := a.loadRemotesFileRaw()
	if err != nil {
		t.Fatal(err)
	}
	doc.Remotes = doc.Remotes[:0]
	if err := a.saveRemotes(doc); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"discover": false`, `"tailscale_socket": "/tmp/private.sock"`} {
		if !strings.Contains(string(raw), want) {
			t.Fatalf("lost %s: %s", want, raw)
		}
	}
}

func TestSaveRemotes_KeepsDeployOnlyKeys(t *testing.T) {
	t.Parallel()
	env := testEnv(t)
	path := writeRemotesIn(t, env, `{"version":1,"remotes":[
	  {"name":"hub-a","port":4001,"checkout":"/srv/felt","auth":"interactive",
	   "ssh_flags":["-o","ClearAllForwardings=yes"],"build_ui":false,"build_wrap":"srun -p serial"}]}`)

	doc, err := newApp(env).loadRemotesFileRaw()
	if err != nil {
		t.Fatalf("loadRemotesFileRaw: %v", err)
	}
	if err := newApp(env).saveRemotes(doc); err != nil {
		t.Fatalf("saveRemotes: %v", err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"checkout"`, `"auth"`, `"ssh_flags"`, `"build_ui": false`, `"build_wrap": "srun -p serial"`} {
		if !strings.Contains(string(raw), want) {
			t.Errorf("round trip dropped %s:\n%s", want, raw)
		}
	}

	reloaded, err := newApp(env).loadRemotesFileRaw()
	if err != nil {
		t.Fatalf("reload: %v", err)
	}
	if got := reloaded.Remotes[0].BuildUI; got == nil || *got {
		t.Errorf("build_ui = %v, want a pointer to false", got)
	}

	// Absent means "this host builds its own UI", and the sparse file says so by
	// omitting the key rather than writing true.
	doc.Remotes[0].BuildUI = nil
	if err := newApp(env).saveRemotes(doc); err != nil {
		t.Fatalf("saveRemotes(absent): %v", err)
	}
	raw, _ = os.ReadFile(path)
	if strings.Contains(string(raw), "build_ui") {
		t.Errorf("absent build_ui should not be written:\n%s", raw)
	}
}

// TestParseProxyEndpoint is the proxy grammar's full table, and it is mirrored
// line for line by the Elixir suite's table over Shuttle.Remotes.parse_proxy/1.
// The two readers share the fixture files for everything a fleet file can
// legally say, but a fixture can only hold readings that SUCCEED — the rejected
// inputs are the half where the readers can drift (a path, a query, a
// fragment, a leading-zero port or a socks5:// scheme accepted by one reader
// and read as no proxy by the other would let `remotes list` validate a file
// clean while the daemon silently connected direct and every ts.net remote
// went stale). So
// the table lives in both suites instead: change a rule in one language and the
// other language's table is what fails.
func TestParseProxyEndpoint(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		in   string
		want proxyEndpoint // zero value with wantErr means "rejected"
		// wantErr: the string is present but not a usable proxy address. Note
		// that the empty input is NOT an error — an absent proxy is an ordinary
		// fleet, and only a present-but-broken one is worth refusing.
		wantErr bool
	}{
		{"absent", "", proxyEndpoint{}, false},
		{"bare host:port", "h:1", proxyEndpoint{Host: "h", Port: 1}, false},
		{"surrounding whitespace", "  h:1  ", proxyEndpoint{Host: "h", Port: 1}, false},
		{"http scheme", "http://localhost:1055", proxyEndpoint{Host: "localhost", Port: 1055}, false},
		{"https scheme", "https://h:443", proxyEndpoint{Host: "h", Port: 443}, false},
		{"scheme is case-insensitive", "HTTP://h:1", proxyEndpoint{Host: "h", Port: 1}, false},
		{"userinfo is dropped", "http://user:pass@h:3128", proxyEndpoint{Host: "h", Port: 3128}, false},
		{"ipv6 loses its brackets", "[::1]:1055", proxyEndpoint{Host: "::1", Port: 1055}, false},

		// A path, query, or fragment means the operator pasted something that is
		// not a proxy address. Ignoring the tail accepts a string whose meaning
		// we would be guessing at, and the guess is invisible once it is wrong.
		{"path", "http://h:1/x", proxyEndpoint{}, true},
		{"deeper path", "http://h:1/x/y", proxyEndpoint{}, true},
		{"query", "http://h:1?a=b", proxyEndpoint{}, true},
		{"fragment", "http://h:1#f", proxyEndpoint{}, true},

		// The port is parsed as a number and bounded. A leading-zero port is not
		// a different endpoint, which is exactly why the expectation is the
		// integer and not the source text.
		{"leading zeros normalize", "http://h:01055", proxyEndpoint{Host: "h", Port: 1055}, false},
		{"port zero", "http://h:0", proxyEndpoint{}, true},
		{"port above the range", "http://h:99999", proxyEndpoint{}, true},
		{"empty port", "h:", proxyEndpoint{}, true},
		{"no port at all", "https://h", proxyEndpoint{}, true},

		{"no host", "http://:1055", proxyEndpoint{}, true},
		// An HTTP CONNECT proxy is the only kind the daemon's client speaks;
		// reading a SOCKS URL as one fails the same silent way a dropped proxy
		// does, so it is refused rather than coerced.
		{"socks is not an http proxy", "socks5://h:1080", proxyEndpoint{}, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got, err := tailnetdial.ParseProxyEndpoint(tc.in)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("ParseProxyEndpoint(%q) = %+v, want an error", tc.in, got)
				}
				return
			}
			if err != nil {
				t.Fatalf("ParseProxyEndpoint(%q): %v", tc.in, err)
			}
			if got != tc.want {
				t.Fatalf("ParseProxyEndpoint(%q) = %+v, want %+v", tc.in, got, tc.want)
			}
		})
	}
}

// TestProxyEndpoint_String — the human line `remotes list` prints. An IPv6
// proxy comes back bracketed so an operator can paste the line straight back
// into the fleet file and have it parse.
func TestProxyEndpoint_String(t *testing.T) {
	t.Parallel()
	if got := (proxyEndpoint{Host: "localhost", Port: 1055}).String(); got != "localhost:1055" {
		t.Errorf("String() = %q", got)
	}
	if got := (proxyEndpoint{Host: "::1", Port: 1055}).String(); got != "[::1]:1055" {
		t.Errorf("String() = %q, want the brackets back", got)
	}
	if got := (proxyEndpoint{}).String(); got != "" {
		t.Errorf("an absent proxy should render empty, got %q", got)
	}
}
