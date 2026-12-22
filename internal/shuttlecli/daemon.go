package shuttlecli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/cailmdaley/felt/internal/shuttle"
)

// The daemon HTTP client — the shuttle CLI's window onto the running daemon
// daemon. Most `shuttle` verbs are pure local-frontmatter writes; the
// daemon-coupled ones are the read verbs (snapshot, sessions, status --all) and
// the soft lifecycle hop for standing-role resume/accept, which the daemon
// applies serialized with its Poller's state changes, falling back to a local
// write only when no connection to it could be made.

// daemonURL is the local shuttle daemon's base URL. No CLI flag by design — the
// daemon is a per-machine service. SHUTTLE_DAEMON_URL overrides it outright
// (tests point it at an httptest stub); otherwise it follows the listener the
// daemon binds (resolveHostSettings): http://127.0.0.1:<port> for a TCP
// listener, and the synthetic http://shuttle.invalid for a unix socket, which
// daemonHTTPClient dials through the socket.
//
// A host file or listener setting that does not resolve is an error naming
// its source, never a URL: a malformed operator file must not read as "daemon
// unreachable", which callers answer with a local fallback.
func (a *app) daemonURL() (string, error) {
	if v := a.env.Getenv("SHUTTLE_DAEMON_URL"); v != "" {
		return v, nil
	}
	s, err := a.resolveHostSettings()
	if err != nil {
		return "", fmt.Errorf("resolving the daemon listener: %w", err)
	}
	return s.listen.BaseURL(), nil
}

// daemonEndpoint is daemonURL() plus a path.
func (a *app) daemonEndpoint(path string) (string, error) {
	base, err := a.daemonURL()
	if err != nil {
		return "", err
	}
	return strings.TrimRight(base, "/") + path, nil
}

// daemonHTTPClient is the one constructor for an HTTP client that talks to a
// shuttle daemon. A request to the synthetic host dials the local daemon's
// unix socket; every other host (a remote daemon over its tunnel port) dials
// normally, so one client serves getDaemon's local and remote callers alike.
func (a *app) daemonHTTPClient(timeout time.Duration) *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	// The socket is local; an $HTTP_PROXY must never capture it.
	proxy := a.httpProxy
	transport.Proxy = func(req *http.Request) (*url.URL, error) {
		if req.URL.Host == shuttle.DaemonSocketHost || proxy == nil {
			return nil, nil
		}
		return proxy(req)
	}
	base := transport.DialContext
	transport.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		if addr == shuttle.DaemonSocketHost+":80" {
			s, err := a.resolveHostSettings()
			if err != nil {
				return nil, err
			}
			if s.listen.Network != "unix" {
				return nil, fmt.Errorf("%s names no unix socket (listen is %s)", shuttle.DaemonSocketHost, s.Listen)
			}
			var d net.Dialer
			return d.DialContext(ctx, "unix", s.listen.Address)
		}
		checkOwner, err := a.isSocketClassDaemonTCP(network, addr)
		if err != nil {
			return nil, err
		}
		if checkOwner {
			return dialAndCheckDaemonTCP(ctx, base, network, addr, "/proc", os.Geteuid(), acceptWait)
		}
		return base(ctx, network, addr)
	}
	// The daemon's CORS plug admits only loopback authorities, so the synthetic
	// host must not reach it: the request carries `Host: localhost` on the wire.
	// The daemon never redirects, so a Location header is not a hop to follow:
	// an absolute one would carry the request off the socket onto TCP.
	return &http.Client{
		Timeout:   timeout,
		Transport: socketHostTransport{transport},
		CheckRedirect: func(req *http.Request, _ []*http.Request) error {
			return fmt.Errorf("daemon redirected to %s; the daemon API never redirects, refusing to follow", req.URL)
		},
	}
}

func (a *app) isSocketClassDaemonTCP(network, address string) (bool, error) {
	if runtime.GOOS != "linux" || !strings.HasPrefix(network, "tcp") {
		return false, nil
	}
	host, portText, err := net.SplitHostPort(address)
	if err != nil {
		return false, nil
	}
	ip := net.ParseIP(host)
	if !strings.EqualFold(host, "localhost") && (ip == nil || !ip.IsLoopback()) {
		return false, nil
	}
	settings, err := a.resolveHostSettings()
	if err != nil {
		return false, err
	}
	if !shuttle.HostClass(settings.Class).UsesSocket() || settings.listen.Network != "tcp" {
		return false, nil
	}
	gotPort, err := strconv.Atoi(portText)
	if err != nil {
		return false, nil
	}
	_, wantPort, err := parseTCPEndpoint(settings.listen.Address)
	return err == nil && gotPort == wantPort, nil
}

// socketHostTransport rewrites the wire Host of a request to the synthetic
// socket host to `localhost`, leaving the URL (and so the dial) untouched.
type socketHostTransport struct{ next http.RoundTripper }

func (t socketHostTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.URL.Host == shuttle.DaemonSocketHost {
		req = req.Clone(req.Context())
		req.Host = "localhost"
	}
	return t.next.RoundTrip(req)
}

// Timeouts for the daemon transport. A read may cross the tailnet to another
// machine's daemon (validate-identity fans out over every configured remote).
//
// Writes that run inside a Poller form a ladder in which every hop outlasts the
// hop beneath it, so the innermost party with an answer gives it — "launched",
// "refused", or "still queued" — instead of an outer client hanging up first
// and reporting an action that "may have been applied":
//
//	owner Poller call      30 s  Shuttle.Poller @dispatch_call_timeout_ms
//	daemon → owner forward 40 s  Shuttle.OriginRouter.default_forward_timeout_ms/0
//	CLI → local daemon     35 s  daemonPostTimeout (this host owns the fiber;
//	                             also app.daemonLifecycleTimeout's default)
//	CLI → routed owner     45 s  daemonRoutedPostTimeout (another host owns it)
const (
	daemonReadTimeout       = 15 * time.Second
	daemonOwnerCallBudget   = 30 * time.Second
	daemonForwardBudget     = daemonOwnerCallBudget + 10*time.Second
	daemonPostTimeout       = daemonOwnerCallBudget + 5*time.Second
	daemonRoutedPostTimeout = daemonForwardBudget + 5*time.Second
)

// daemonStatusError is a non-2xx response — the daemon was reached but rejected
// the request (a logic error, NOT a transport failure). A distinct type so
// isLifecycleTransportError can tell "daemon down, fall back to a local write"
// from "daemon said no, surface it."
type daemonStatusError struct {
	url    string
	status int
	body   string
}

func (e daemonStatusError) Error() string {
	if code, reason, ok := e.refusal(); ok {
		return fmt.Sprintf("daemon at %s refused this connection (%d %s): %s", e.url, e.status, code, reason)
	}
	return fmt.Sprintf("daemon at %s returned %d: %s", e.url, e.status, e.body)
}

// refusal reports why the daemon turned the caller away before any route
// ran: the peer gate's 403 {"error":"peer_refused","reason":...}, or the
// caller check's 401 caller_unknown or 403 owner_only, whose "message" says
// who the daemon takes the caller to be.
func (e daemonStatusError) refusal() (code, reason string, ok bool) {
	var body struct {
		Error   string `json:"error"`
		Reason  string `json:"reason"`
		Message string `json:"message"`
	}
	if json.Unmarshal([]byte(e.body), &body) != nil {
		return "", "", false
	}
	switch {
	case e.status == http.StatusForbidden && body.Error == "peer_refused" && body.Reason != "":
		return body.Error, body.Reason, true
	case e.status == http.StatusUnauthorized && body.Error == "caller_unknown" && body.Message != "",
		e.status == http.StatusForbidden && body.Error == "owner_only" && body.Message != "":
		return body.Error, body.Message, true
	}
	return "", "", false
}

// getDaemon and postDaemon are the CLI's only HTTP transport to a shuttle
// daemon — local or, over a tunnel, a remote one. Every daemon-facing verb goes
// through them, so "reaching daemon at %s" reads the same everywhere and
// isLifecycleTransportError has one error shape to recognize. Callers that want
// JSON unmarshal the returned bytes themselves.
func (a *app) getDaemon(url string, timeout time.Duration) ([]byte, error) {
	client := a.daemonHTTPClient(timeout)
	resp, err := client.Get(url)
	if err != nil {
		return nil, fmt.Errorf("reaching daemon at %s: %w", url, err)
	}
	defer resp.Body.Close()
	return readDaemonResponse(url, resp)
}

func (a *app) postDaemon(url string, payload []byte, timeout time.Duration) ([]byte, error) {
	return a.postDaemonContext(context.Background(), url, payload, timeout)
}

// postDaemonContext is postDaemon under ctx, for a caller that traces the
// request (postLifecycle).
func (a *app) postDaemonContext(ctx context.Context, url string, payload []byte, timeout time.Duration) ([]byte, error) {
	client := a.daemonHTTPClient(timeout)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(payload))
	if err != nil {
		return nil, fmt.Errorf("building daemon request to %s: %w", url, err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("reaching daemon at %s: %w", url, err)
	}
	defer resp.Body.Close()
	return readDaemonResponse(url, resp)
}

// getDaemonJSON is getDaemon plus a decode into T; label names the decode
// failure for the caller's verb. The transport error is returned unwrapped so
// isLifecycleTransportError still recognizes it.
func getDaemonJSON[T any](a *app, url, label string) (T, error) {
	var out T
	body, err := a.getDaemon(url, daemonReadTimeout)
	if err != nil {
		return out, err
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return out, fmt.Errorf("%s: %w", label, err)
	}
	return out, nil
}

func readDaemonResponse(url string, resp *http.Response) ([]byte, error) {
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("reading daemon response from %s: %w", url, err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, daemonStatusError{
			url:    url,
			status: resp.StatusCode,
			body:   strings.TrimSpace(string(body)),
		}
	}
	return body, nil
}

// daemonUnansweredError is a lifecycle request that reached the daemon — a
// connection was made — but got no response: the client timed out or the
// connection dropped. The daemon may still apply the transition, so the caller
// must neither fall back to a local write (which would then refuse, the accept
// having landed) nor report a refusal.
type daemonUnansweredError struct {
	url string
	err error
}

func (e *daemonUnansweredError) Error() string {
	return fmt.Sprintf("daemon at %s %s: %v", e.url, e.what(), e.err)
}

// what says how the answer failed to arrive.
func (e *daemonUnansweredError) what() string {
	var netErr net.Error
	if errors.As(e.err, &netErr) && netErr.Timeout() {
		return "did not answer in time"
	}
	return "dropped the connection before answering"
}

func (e *daemonUnansweredError) Unwrap() error { return e.err }

// postLifecycle hands a lifecycle action (resume, accept) on fiberID to the
// daemon, which runs `shuttle <action> --local` serialized with its
// Poller's state changes. The daemon's plain-text response is returned on
// success. A transport failure after the connection was made is a
// *daemonUnansweredError, not a transport error.
func (a *app) postLifecycle(action, fiberID string, fields ...map[string]any) (string, error) {
	payload := map[string]any{"action": action, "fiber": fiberID}
	for _, extra := range fields {
		for key, value := range extra {
			payload[key] = value
		}
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return "", fmt.Errorf("encoding lifecycle request: %w", err)
	}

	endpoint, err := a.daemonEndpoint("/api/v1/lifecycle")
	if err != nil {
		return "", err
	}
	var connected atomic.Bool
	ctx := httptrace.WithClientTrace(context.Background(), &httptrace.ClientTrace{
		GotConn: func(httptrace.GotConnInfo) { connected.Store(true) },
	})
	respBody, err := a.postDaemonContext(ctx, endpoint, body, a.daemonLifecycleTimeout)
	if err != nil {
		if connected.Load() && isLifecycleTransportError(err) {
			return "", &daemonUnansweredError{url: endpoint, err: err}
		}
		return "", err
	}
	return string(respBody), nil
}

// isLifecycleTransportError reports whether err means "daemon unreachable" (so
// the caller should fall back to a local document write) rather than a daemon
// refusal, an owner-check failure or a request the daemon received but did not
// answer, all of which must surface to the user.
func isLifecycleTransportError(err error) bool {
	if err == nil {
		return false
	}
	var ownerErr *daemonTCPOwnerCheckError
	if errors.As(err, &ownerErr) {
		return false
	}
	var unanswered *daemonUnansweredError
	if errors.As(err, &unanswered) {
		return false
	}
	var refused daemonStatusError
	if errors.As(err, &refused) {
		return false
	}
	return strings.Contains(err.Error(), "reaching daemon")
}
