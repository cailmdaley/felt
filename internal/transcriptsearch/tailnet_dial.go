package transcriptsearch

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

	"github.com/cailmdaley/felt/internal/shuttle"
	"github.com/cailmdaley/felt/internal/sysenv"
)

const (
	systemTailscaleSocket      = "system"
	defaultTailscaleSocketPath = ".local/state/tailscale/tailscaled.sock"
	remotesFileEnvVar          = "SHUTTLE_REMOTES_FILE"
)

var safeSocketPathPattern = regexp.MustCompile(`^/[A-Za-z0-9._/@+-]+$`)

type remotesDefaultsDoc struct {
	Defaults *struct {
		HTTPSProxy      string `json:"https_proxy"`
		TailscaleSocket string `json:"tailscale_socket"`
	} `json:"defaults"`
}

type bufferedConn struct {
	net.Conn
	r *bufio.Reader
}

func (c *bufferedConn) Read(p []byte) (int, error) {
	return c.r.Read(p)
}

func isTailnetHost(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if len(h) > len(".ts.net") && strings.HasSuffix(h, ".ts.net") {
		return true
	}
	ip := net.ParseIP(h)
	if ip == nil {
		return false
	}
	if ip4 := ip.To4(); ip4 != nil {
		// Tailscale CGNAT range: 100.64.0.0/10
		return ip4[0] == 100 && ip4[1] >= 64 && ip4[1] <= 127
	}
	// Tailscale IPv6 ULA prefix: fd7a:115c:a1e0::/48
	return len(ip) == net.IPv6len &&
		ip[0] == 0xfd && ip[1] == 0x7a &&
		ip[2] == 0x11 && ip[3] == 0x5c &&
		ip[4] == 0xa1 && ip[5] == 0xe0
}

func validateTailscaleSocketPath(path string) error {
	if !safeSocketPathPattern.MatchString(path) {
		return fmt.Errorf("must be an absolute path of letters, digits and . _ / @ + - only")
	}
	if filepath.Clean(path) != path {
		return fmt.Errorf("must be a clean path (no '..', '.', '//' or trailing '/')")
	}
	return nil
}

func parseHTTPSProxyURL(raw string) (*url.URL, error) {
	rest := strings.TrimSpace(raw)
	if rest == "" {
		return nil, nil
	}
	if i := strings.Index(rest, "://"); i >= 0 {
		s := strings.ToLower(rest[:i])
		if s != "http" && s != "https" {
			return nil, fmt.Errorf("scheme %q is not http or https", rest[:i])
		}
		rest = rest[i+len("://"):]
	}
	if strings.ContainsAny(rest, "/?#") {
		return nil, fmt.Errorf("a proxy address has no path, query, or fragment")
	}
	if i := strings.LastIndex(rest, "@"); i >= 0 {
		rest = rest[i+1:]
	}
	host, portText, err := net.SplitHostPort(rest)
	if err != nil {
		return nil, fmt.Errorf("want host:port with the port written out")
	}
	if host == "" {
		return nil, fmt.Errorf("no host")
	}
	if portText == "" || strings.TrimLeft(portText, "0123456789") != "" {
		return nil, fmt.Errorf("port %q must be in 1..65535", portText)
	}
	port, err := strconv.Atoi(portText)
	if err != nil || port < 1 || port > 65535 {
		return nil, fmt.Errorf("port %q must be in 1..65535", portText)
	}
	return &url.URL{Scheme: "http", Host: net.JoinHostPort(host, strconv.Itoa(port))}, nil
}

func unsafeDirReason(info os.FileInfo, euid int) string {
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

// literalSocketProblem verifies that path lives under top with no symlink in
// any component below top, every ancestor directory owned by euid (or root)
// and not group-/world-writable without the sticky bit, and path itself is a
// Unix domain socket owned by euid.
func literalSocketProblem(path, top string, euid int) string {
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
	if reason := unsafeDirReason(info, euid); reason != "" {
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
			if reason := unsafeDirReason(info, euid); reason != "" {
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

func readRemotesDialDefaults(env *sysenv.Env) (tailscaleSocket, httpsProxy string, err error) {
	path, err := shuttle.ConfigPath(env, remotesFileEnvVar, "remotes.json")
	if err != nil || path == "" {
		return "", "", nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", "", nil
		}
		return "", "", err
	}
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || trimmed[0] == '[' {
		return "", "", nil
	}
	var doc remotesDefaultsDoc
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return "", "", nil
	}
	if doc.Defaults == nil {
		return "", "", nil
	}
	return strings.TrimSpace(doc.Defaults.TailscaleSocket), strings.TrimSpace(doc.Defaults.HTTPSProxy), nil
}

// resolveHTTPDialSettings determines whether an http/https backend should dial
// through a userspace Tailscale LocalAPI socket or an HTTP CONNECT proxy.
//
// Precedence:
//  1. Explicit tailscale_socket / https_proxy on the backend in search.json.
//  2. For tailnet URLs (*.ts.net or Tailscale CGNAT/ULA IPs), fleet defaults
//     from remotes.json (defaults.tailscale_socket / defaults.https_proxy).
//  3. On Linux, for tailnet URLs with neither set, the private userspace
//     tailscaled socket at $HOME/.local/state/tailscale/tailscaled.sock after
//     verifying its directory ancestry and ownership.
func resolveHTTPDialSettings(env *sysenv.Env, rawURL string, bcfg BackendConfig, goos string, euid int) (socketPath string, proxyURL *url.URL, err error) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || strings.EqualFold(u.Scheme, "unix") {
		return "", nil, nil
	}
	rawSock := strings.TrimSpace(bcfg.TailscaleSocket)
	rawProxy := strings.TrimSpace(bcfg.HTTPSProxy)
	if rawSock != "" || rawProxy != "" {
		return parseDialPair(rawSock, rawProxy)
	}
	if !isTailnetHost(u.Hostname()) {
		return "", nil, nil
	}
	remSock, remProxy, remErr := readRemotesDialDefaults(env)
	if remErr == nil && (remSock != "" || remProxy != "") {
		return parseDialPair(remSock, remProxy)
	}
	if goos != "linux" {
		return "", nil, nil
	}
	home := ""
	if env != nil {
		home = env.Getenv("HOME")
	} else {
		home = os.Getenv("HOME")
	}
	if !filepath.IsAbs(home) {
		return "", nil, nil
	}
	candidate := filepath.Join(home, defaultTailscaleSocketPath)
	if validateTailscaleSocketPath(candidate) != nil {
		return "", nil, nil
	}
	if _, err := os.Lstat(candidate); err != nil {
		return "", nil, nil
	}
	if reason := literalSocketProblem(candidate, home, euid); reason != "" {
		if env != nil && env.Stderr != nil {
			fmt.Fprintf(env.Stderr, "shuttle: warning: default tailscale LocalAPI socket %s refused: %s\n", candidate, reason)
		}
		return "", nil, nil
	}
	return candidate, nil, nil
}

func parseDialPair(rawSock, rawProxy string) (string, *url.URL, error) {
	proxyURL, err := parseHTTPSProxyURL(rawProxy)
	if err != nil {
		return "", nil, fmt.Errorf("https_proxy %q: %w", rawProxy, err)
	}
	switch rawSock {
	case "", systemTailscaleSocket:
		return "", proxyURL, nil
	default:
		if err := validateTailscaleSocketPath(rawSock); err != nil {
			return "", nil, fmt.Errorf("tailscale_socket %q: %w", rawSock, err)
		}
		if proxyURL != nil {
			return "", nil, errors.New("https_proxy and tailscale_socket are mutually exclusive")
		}
		return rawSock, nil, nil
	}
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

// dialLocalAPI opens a TCP tunnel to addr (host:port) through a userspace
// tailscaled LocalAPI Unix socket via POST /localapi/v0/dial (Upgrade: ts-dial).
func dialLocalAPI(ctx context.Context, socketPath, addr string) (net.Conn, error) {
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
