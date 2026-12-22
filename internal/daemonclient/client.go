// Package daemonclient is the shuttle CLI's HTTP client for a shuttle daemon:
// this host's, over its unix socket or loopback port, or another host's over a
// tunnel port. It names each way a request can fail (errors.go).
package daemonclient

import (
	"bytes"
	"context"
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
	"github.com/cailmdaley/felt/internal/sysenv"
)

// Client reaches the daemon that Env's host configuration names.
type Client struct {
	Env *sysenv.Env
	// Proxy picks the proxy for a request to any host but the local socket;
	// nil is none.
	Proxy func(*http.Request) (*url.URL, error)
}

// URL is the local shuttle daemon's base URL. No CLI flag by design — the
// daemon is a per-machine service. SHUTTLE_DAEMON_URL overrides it outright
// (tests point it at an httptest stub); otherwise it follows the listener the
// daemon binds (shuttle.ResolveHostConfig): http://127.0.0.1:<port> for a TCP
// listener, and the synthetic http://shuttle.invalid for a unix socket, which
// this client dials through the socket.
//
// A host file or listener setting that does not resolve is an error naming
// its source, never a URL: a malformed operator file must not read as "daemon
// unreachable", which callers answer with a local fallback.
func (c Client) URL() (string, error) {
	if v := c.Env.Getenv("SHUTTLE_DAEMON_URL"); v != "" {
		return v, nil
	}
	host, err := shuttle.ResolveHostConfig(c.Env)
	if err != nil {
		return "", fmt.Errorf("resolving the daemon listener: %w", err)
	}
	return host.Listen.BaseURL(), nil
}

// Endpoint is URL plus a path.
func (c Client) Endpoint(path string) (string, error) {
	base, err := c.URL()
	if err != nil {
		return "", err
	}
	return strings.TrimRight(base, "/") + path, nil
}

// Open GETs url and leaves the body to the caller to stream and close.
func (c Client) Open(url string, timeout time.Duration) (*http.Response, error) {
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		return nil, &TransportError{URL: url, Err: err}
	}
	return c.send(req, url, timeout)
}

// send sends req; no response is a *TransportError that says whether there
// was a connection to send it on.
func (c Client) send(req *http.Request, url string, timeout time.Duration) (*http.Response, error) {
	var connected atomic.Bool
	req = req.WithContext(httptrace.WithClientTrace(req.Context(), &httptrace.ClientTrace{
		GotConn: func(httptrace.GotConnInfo) { connected.Store(true) },
	}))
	resp, err := c.http(timeout).Do(req)
	if err != nil {
		return nil, &TransportError{URL: url, Err: err, Connected: connected.Load()}
	}
	return resp, nil
}

// Get is the body of a 2xx answer to a GET of url; any other is a StatusError.
func (c Client) Get(url string, timeout time.Duration) ([]byte, error) {
	resp, err := c.Open(url, timeout)
	if err != nil {
		return nil, err
	}
	return readReply(url, resp, 0).accepted()
}

// Post is the body of a 2xx answer to the JSON payload; any other is a
// StatusError.
func (c Client) Post(ctx context.Context, url string, payload []byte, timeout time.Duration) ([]byte, error) {
	reply, err := c.Exchange(ctx, url, payload, timeout, 0)
	if err != nil {
		return nil, err
	}
	return reply.accepted()
}

// PostConfirmed is Post for a request the caller would otherwise carry out
// itself: a failure after the connection was made is an *UnansweredError, not
// one that Unreachable reports.
func (c Client) PostConfirmed(url string, payload []byte, timeout time.Duration) ([]byte, error) {
	body, err := c.Post(context.Background(), url, payload, timeout)
	var transport *TransportError
	if errors.As(err, &transport) && transport.Connected {
		return nil, &UnansweredError{URL: url, Err: err}
	}
	return body, err
}

// Reply is a daemon's answer with any status, for a route whose refusals carry
// a body of their own.
type Reply struct {
	URL    string
	Status int
	Body   []byte
	// ReadErr is why Body is incomplete.
	ReadErr error
}

// Exchange POSTs the JSON payload and returns the answer whatever its status,
// with at most limit bytes of its body (0 is no limit).
func (c Client) Exchange(ctx context.Context, url string, payload []byte, timeout time.Duration, limit int64) (Reply, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(payload))
	if err != nil {
		return Reply{}, fmt.Errorf("building daemon request to %s: %w", url, err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.send(req, url, timeout)
	if err != nil {
		return Reply{}, err
	}
	return readReply(url, resp, limit), nil
}

func readReply(url string, resp *http.Response, limit int64) Reply {
	defer resp.Body.Close()
	body := io.Reader(resp.Body)
	if limit > 0 {
		body = io.LimitReader(body, limit)
	}
	reply := Reply{URL: url, Status: resp.StatusCode}
	reply.Body, reply.ReadErr = io.ReadAll(body)
	return reply
}

// Text is the body as an error message quotes it.
func (r Reply) Text() string { return strings.TrimSpace(string(r.Body)) }

// StatusError is the reply as the refusal its status makes it.
func (r Reply) StatusError() StatusError {
	return StatusError{URL: r.URL, Status: r.Status, Body: r.Text()}
}

func (r Reply) accepted() ([]byte, error) {
	if r.ReadErr != nil {
		return nil, &ReadError{URL: r.URL, Err: r.ReadErr}
	}
	if r.Status < 200 || r.Status >= 300 {
		return nil, r.StatusError()
	}
	return r.Body, nil
}

// http is the one constructor for an HTTP client that talks to a shuttle
// daemon. A request to the synthetic host dials the local daemon's unix
// socket; every other host (a remote daemon over its tunnel port) dials
// normally, so one client serves local and remote callers alike.
func (c Client) http(timeout time.Duration) *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	// The socket is local; an $HTTP_PROXY must never capture it.
	transport.Proxy = func(req *http.Request) (*url.URL, error) {
		if req.URL.Host == shuttle.DaemonSocketHost || c.Proxy == nil {
			return nil, nil
		}
		return c.Proxy(req)
	}
	base := transport.DialContext
	transport.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		if addr == shuttle.DaemonSocketHost+":80" {
			host, err := shuttle.ResolveHostConfig(c.Env)
			if err != nil {
				return nil, err
			}
			if host.Listen.Network != "unix" {
				return nil, fmt.Errorf("%s names no unix socket (listen is %s)", shuttle.DaemonSocketHost, host.Listen)
			}
			var d net.Dialer
			return d.DialContext(ctx, "unix", host.Listen.Address)
		}
		check, err := c.checksOwner(network, addr)
		if err != nil {
			return nil, err
		}
		if check {
			return dialAndCheckOwner(ctx, base, network, addr, "/proc", os.Geteuid(), AcceptWait)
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

// checksOwner reports whether address is the local daemon's own port on a host
// where another user could hold it.
func (c Client) checksOwner(network, address string) (bool, error) {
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
	config, err := shuttle.ResolveHostConfig(c.Env)
	if err != nil {
		return false, err
	}
	if !ownerChecked(config.Class, config.Listen) {
		return false, nil
	}
	gotPort, err := strconv.Atoi(portText)
	if err != nil {
		return false, nil
	}
	_, wantPort, err := parseTCPEndpoint(config.Listen.Address)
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
