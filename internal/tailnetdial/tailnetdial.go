// Package tailnetdial provides the shared Go implementation of Tailscale
// LocalAPI socket validation, StrictModes directory checks, proxy endpoint
// grammar, remotes.json defaults reading, and LocalAPI ts-dial tunneling.
//
// It imports only the Go standard library so standalone deploy helpers
// (scripts/deploy-relay) can compile against it without external module deps.
package tailnetdial

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	// SystemSocket selects the host's default network stack over any private socket.
	SystemSocket = "system"
	// DefaultSocketRelPath is the default Linux userspace tailscaled LocalAPI socket under $HOME.
	DefaultSocketRelPath = ".local/state/tailscale/tailscaled.sock"
)

// ProxyEndpoint is a parsed HTTP CONNECT proxy address (`[scheme://][userinfo@]host:port`).
type ProxyEndpoint struct {
	Host string
	Port int
}

// Configured reports whether a proxy host and port were parsed.
func (p ProxyEndpoint) Configured() bool { return p.Host != "" && p.Port > 0 }

// String formats the endpoint as host:port (bracketing IPv6 literals).
func (p ProxyEndpoint) String() string {
	if !p.Configured() {
		return ""
	}
	return net.JoinHostPort(p.Host, strconv.Itoa(p.Port))
}

// URL returns an http:// URL suitable for http.Transport.Proxy.
func (p ProxyEndpoint) URL() *url.URL {
	if !p.Configured() {
		return nil
	}
	return &url.URL{Scheme: "http", Host: p.String()}
}

// RemotesDefaults holds the dial-related fields of remotes.json's defaults object.
type RemotesDefaults struct {
	HTTPSProxy      string `json:"https_proxy"`
	TailscaleSocket string `json:"tailscale_socket"`
}

type remotesDoc struct {
	Defaults *RemotesDefaults `json:"defaults"`
}

var safeSocketPathPattern = regexp.MustCompile(`^/[A-Za-z0-9._/@+-]+$`)

// ValidateSocketPath checks that path is an absolute, clean path using only
// the allowlisted socket-path alphabet.
func ValidateSocketPath(path string) error {
	if !safeSocketPathPattern.MatchString(path) {
		return fmt.Errorf("must be an absolute path of letters, digits and . _ / @ + - only")
	}
	if filepath.Clean(path) != path {
		return fmt.Errorf("must be a clean path (no '..', '.', '//' or trailing '/')")
	}
	return nil
}

// ParseProxyEndpoint parses the shared HTTP CONNECT proxy grammar
// (`[scheme://][userinfo@]host:port`), matching Shuttle.Remotes.parse_proxy/1
// and daemon/test/fixtures/remotes/proxy_grammar.json.
func ParseProxyEndpoint(raw string) (ProxyEndpoint, error) {
	rest := strings.TrimSpace(raw)
	if rest == "" {
		return ProxyEndpoint{}, nil
	}
	if i := strings.Index(rest, "://"); i >= 0 {
		scheme := strings.ToLower(rest[:i])
		if scheme != "http" && scheme != "https" {
			return ProxyEndpoint{}, fmt.Errorf("scheme %q is not http or https", rest[:i])
		}
		rest = rest[i+len("://"):]
	}
	if strings.ContainsAny(rest, "/?#") {
		return ProxyEndpoint{}, fmt.Errorf("a proxy address has no path, query, or fragment")
	}
	if i := strings.LastIndex(rest, "@"); i >= 0 {
		rest = rest[i+1:]
	}
	host, portText, err := net.SplitHostPort(rest)
	if err != nil {
		return ProxyEndpoint{}, fmt.Errorf("want host:port with the port written out")
	}
	if host == "" {
		return ProxyEndpoint{}, fmt.Errorf("no host")
	}
	if portText == "" || strings.TrimLeft(portText, "0123456789") != "" {
		return ProxyEndpoint{}, fmt.Errorf("port %q is not a number", portText)
	}
	port, err := strconv.Atoi(portText)
	if err != nil || port < 1 || port > 65535 {
		return ProxyEndpoint{}, fmt.Errorf("port %q out of range 1-65535", portText)
	}
	return ProxyEndpoint{Host: host, Port: port}, nil
}

// ParseHTTPSProxyURL parses raw as a proxy endpoint and returns its http:// URL.
func ParseHTTPSProxyURL(raw string) (*url.URL, error) {
	ep, err := ParseProxyEndpoint(raw)
	if err != nil {
		return nil, err
	}
	return ep.URL(), nil
}

// UnsafeDirReason implements StrictModes' ownership and write-bit check for one directory.
func UnsafeDirReason(info os.FileInfo, euid int) string {
	st, ok := info.Sys().(*syscall.Stat_t)
	if ok && int(st.Uid) != euid && st.Uid != 0 {
		return fmt.Sprintf("owned by uid %d", st.Uid)
	}
	mode := info.Mode()
	if mode.Perm()&0o022 != 0 && mode&os.ModeSticky == 0 {
		return fmt.Sprintf("mode %04o is group- or other-writable without the sticky bit", mode.Perm())
	}
	return ""
}

// LiteralSocketProblem mirrors Shuttle.Host.private_socket_problem/3: top is
// stat'ed (a cluster $HOME may itself be a symlink) and checked with
// UnsafeDirReason, every component below top is lstat'ed with no symlinks
// allowed, intermediate directories must pass UnsafeDirReason, and path itself
// must be a Unix domain socket owned by euid.
func LiteralSocketProblem(path, top string, euid int) string {
	rel, err := filepath.Rel(top, path)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, "../") {
		return fmt.Sprintf("%s is not under %s", path, top)
	}
	info, err := os.Stat(top)
	if err != nil {
		return fmt.Sprintf("%s: %v", top, err)
	}
	if !info.IsDir() {
		return top + ": not a directory"
	}
	if reason := UnsafeDirReason(info, euid); reason != "" {
		return fmt.Sprintf("%s: %s", top, reason)
	}
	parts := strings.Split(rel, string(filepath.Separator))
	current := top
	for i, name := range parts {
		current = filepath.Join(current, name)
		info, err := os.Lstat(current)
		switch {
		case err != nil:
			return fmt.Sprintf("%s: %v", current, err)
		case info.Mode()&os.ModeSymlink != 0:
			return current + " is a symlink"
		case i < len(parts)-1:
			if !info.IsDir() {
				return current + ": not a directory"
			}
			if reason := UnsafeDirReason(info, euid); reason != "" {
				return fmt.Sprintf("%s: %s", current, reason)
			}
		case info.Mode()&os.ModeSocket == 0:
			return current + ": not a Unix socket"
		default:
			if st, ok := info.Sys().(*syscall.Stat_t); ok && int(st.Uid) != euid {
				return fmt.Sprintf("%s: owned by uid %d, not this uid %d", current, st.Uid, euid)
			}
		}
	}
	return ""
}

// IsTailnetHost reports whether host is a Tailscale MagicDNS name (*.ts.net)
// or IP in Tailscale's CGNAT (100.64.0.0/10) or ULA (fd7a:115c:a1e0::/48) ranges.
func IsTailnetHost(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if len(h) > len(".ts.net") && strings.HasSuffix(h, ".ts.net") {
		return true
	}
	ip := net.ParseIP(h)
	if ip == nil {
		return false
	}
	if ip4 := ip.To4(); ip4 != nil {
		return ip4[0] == 100 && ip4[1] >= 64 && ip4[1] <= 127
	}
	return len(ip) == net.IPv6len &&
		ip[0] == 0xfd && ip[1] == 0x7a &&
		ip[2] == 0x11 && ip[3] == 0x5c &&
		ip[4] == 0xa1 && ip[5] == 0xe0
}

// ReadRemotesDefaults reads defaults.{https_proxy,tailscale_socket} from a
// remotes.json file. Missing files return empty defaults and nil error.
func ReadRemotesDefaults(path string) (RemotesDefaults, error) {
	if path == "" {
		return RemotesDefaults{}, nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return RemotesDefaults{}, nil
		}
		return RemotesDefaults{}, err
	}
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || trimmed[0] == '[' {
		var list []json.RawMessage
		if len(trimmed) > 0 {
			if err := json.Unmarshal(trimmed, &list); err != nil {
				return RemotesDefaults{}, fmt.Errorf("%s: %w", path, err)
			}
		}
		return RemotesDefaults{}, nil
	}
	var doc remotesDoc
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return RemotesDefaults{}, fmt.Errorf("%s: %w", path, err)
	}
	if doc.Defaults == nil {
		return RemotesDefaults{}, nil
	}
	return RemotesDefaults{
		HTTPSProxy:      strings.TrimSpace(doc.Defaults.HTTPSProxy),
		TailscaleSocket: strings.TrimSpace(doc.Defaults.TailscaleSocket),
	}, nil
}

// ResolveDefaultLinuxSocket checks $HOME/.local/state/tailscale/tailscaled.sock
// on Linux and returns it if present and passing StrictModes checks, or a
// refusal warning when present but unsafe.
func ResolveDefaultLinuxSocket(home, goos string, euid int) (socketPath, warning string) {
	if goos != "linux" || !filepath.IsAbs(home) {
		return "", ""
	}
	candidate := filepath.Join(home, DefaultSocketRelPath)
	if ValidateSocketPath(candidate) != nil {
		return "", ""
	}
	if _, err := os.Lstat(candidate); err != nil {
		return "", ""
	}
	if reason := LiteralSocketProblem(candidate, home, euid); reason != "" {
		return "", fmt.Sprintf("default tailscale LocalAPI socket %s refused: %s", candidate, reason)
	}
	return candidate, ""
}

// ResolveDialSettings resolves LocalAPI socket vs HTTP CONNECT proxy from
// remotes.json defaults plus the Linux private socket fallback.
func ResolveDialSettings(remotesFile, home, goos string, euid int) (socketPath string, proxyURL *url.URL, warning string, err error) {
	if remotesFile == "" && home != "" {
		remotesFile = filepath.Join(home, ".config", "shuttle", "remotes.json")
	}
	defaults, err := ReadRemotesDefaults(remotesFile)
	if err != nil {
		return "", nil, "", err
	}
	proxyURL, err = ParseHTTPSProxyURL(defaults.HTTPSProxy)
	if err != nil {
		return "", nil, "", fmt.Errorf("defaults.https_proxy %q: %w", defaults.HTTPSProxy, err)
	}
	switch defaults.TailscaleSocket {
	case SystemSocket:
		return "", proxyURL, "", nil
	case "":
		if proxyURL != nil {
			return "", proxyURL, "", nil
		}
		sock, warn := ResolveDefaultLinuxSocket(home, goos, euid)
		return sock, nil, warn, nil
	default:
		if err := ValidateSocketPath(defaults.TailscaleSocket); err != nil {
			return "", nil, "", fmt.Errorf("defaults.tailscale_socket %q: %w", defaults.TailscaleSocket, err)
		}
		if proxyURL != nil {
			return "", nil, "", errors.New("defaults.https_proxy and defaults.tailscale_socket are mutually exclusive")
		}
		return defaults.TailscaleSocket, nil, "", nil
	}
}

type bufferedConn struct {
	net.Conn
	r *bufio.Reader
}

func (c *bufferedConn) Read(p []byte) (int, error) {
	return c.r.Read(p)
}

func headerHasToken(values []string, want string) bool {
	for _, v := range values {
		for _, tok := range strings.Split(v, ",") {
			if strings.EqualFold(strings.TrimSpace(tok), want) {
				return true
			}
		}
	}
	return false
}

// DialLocalAPI opens a TCP tunnel to addr (host:port) through a userspace
// tailscaled LocalAPI Unix socket via POST /localapi/v0/dial (Upgrade: ts-dial).
func DialLocalAPI(ctx context.Context, socketPath, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	if strings.ContainsAny(host, "\r\n") || strings.ContainsAny(port, "\r\n") {
		return nil, fmt.Errorf("invalid dial target %q", addr)
	}
	dialCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	conn, err := (&net.Dialer{}).DialContext(dialCtx, "unix", socketPath)
	if err != nil {
		return nil, fmt.Errorf("localapi connect %s: %w", socketPath, err)
	}
	if deadline, ok := dialCtx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	stop := context.AfterFunc(dialCtx, func() {
		_ = conn.SetDeadline(time.Now())
	})
	defer stop()

	reqText := fmt.Sprintf(
		"POST /localapi/v0/dial HTTP/1.1\r\n"+
			"Host: local-tailscaled.sock\r\n"+
			"Upgrade: ts-dial\r\n"+
			"Connection: upgrade\r\n"+
			"Dial-Host: %s\r\n"+
			"Dial-Port: %s\r\n"+
			"Sec-Tailscale: localapi\r\n"+
			"Content-Length: 0\r\n\r\n",
		host, port,
	)
	if _, err := io.WriteString(conn, reqText); err != nil {
		conn.Close()
		return nil, fmt.Errorf("localapi write: %w", err)
	}
	br := bufio.NewReader(conn)
	dummyReq, _ := http.NewRequest("POST", "http://local-tailscaled.sock/localapi/v0/dial", nil)
	resp, err := http.ReadResponse(br, dummyReq)
	if err != nil {
		conn.Close()
		return nil, fmt.Errorf("localapi read response: %w", err)
	}
	if resp.StatusCode != http.StatusSwitchingProtocols ||
		!headerHasToken(resp.Header.Values("Upgrade"), "ts-dial") ||
		!headerHasToken(resp.Header.Values("Connection"), "upgrade") {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		conn.Close()
		detail := strings.TrimSpace(string(body))
		if detail == "" {
			detail = resp.Status
		}
		return nil, fmt.Errorf("localapi dial %s: HTTP %d: %s", addr, resp.StatusCode, detail)
	}
	if !stop() && dialCtx.Err() != nil {
		conn.Close()
		return nil, dialCtx.Err()
	}
	_ = conn.SetDeadline(time.Time{})
	if br.Buffered() > 0 {
		return &bufferedConn{Conn: conn, r: br}, nil
	}
	return conn, nil
}
