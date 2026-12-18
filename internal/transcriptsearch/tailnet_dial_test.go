package transcriptsearch

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/sysenv"
	"github.com/cailmdaley/felt/internal/tailnetdial"
)

func shortTempDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "ts-*")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}

func TestIsTailnetHost(t *testing.T) {
	cases := []struct {
		host string
		want bool
	}{
		{"hub.example.ts.net", true},
		{"HUB.EXAMPLE.TS.NET.", true},
		{".ts.net", false},
		{"ts.net", false},
		{"100.64.0.1", true},
		{"100.127.255.254", true},
		{"100.63.255.255", false},
		{"100.128.0.1", false},
		{"fd7a:115c:a1e0::1", true},
		{"fd7a:115c:a1e1::1", false},
		{"search.example.com", false},
		{"127.0.0.1", false},
	}
	for _, tc := range cases {
		if got := tailnetdial.IsTailnetHost(tc.host); got != tc.want {
			t.Errorf("IsTailnetHost(%q) = %v, want %v", tc.host, got, tc.want)
		}
	}
}

func TestResolveHTTPDialSettings(t *testing.T) {
	home := shortTempDir(t)
	sockDir := filepath.Join(home, ".local", "state", "tailscale")
	if err := os.MkdirAll(sockDir, 0o700); err != nil {
		t.Fatal(err)
	}
	// Ensure intermediate dirs are 0700 despite host umask.
	for _, d := range []string{
		filepath.Join(home, ".local"),
		filepath.Join(home, ".local", "state"),
		sockDir,
	} {
		if err := os.Chmod(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	defaultSock := filepath.Join(sockDir, "tailscaled.sock")
	ln, err := net.Listen("unix", defaultSock)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })

	env := sysenv.New(home, []string{
		"HOME=" + home,
		"XDG_CONFIG_HOME=" + filepath.Join(home, "config"),
	})
	euid := os.Geteuid()

	// Linux tailnet URL auto-detects the private default socket.
	sock, proxy, err := resolveHTTPDialSettings(env, "https://hub.example.ts.net:4747", BackendConfig{Type: "http"}, "linux", euid)
	if err != nil || sock != defaultSock || proxy != nil {
		t.Fatalf("linux default socket: got (%q, %v, %v), want (%q, nil, nil)", sock, proxy, err, defaultSock)
	}

	// Non-tailnet URL does NOT route through the tailscale socket.
	sock, proxy, err = resolveHTTPDialSettings(env, "https://search.example.com", BackendConfig{Type: "http"}, "linux", euid)
	if err != nil || sock != "" || proxy != nil {
		t.Fatalf("non-tailnet url: got (%q, %v, %v), want empty", sock, proxy, err)
	}

	// macOS skips the Linux default socket.
	sock, proxy, err = resolveHTTPDialSettings(env, "https://hub.example.ts.net:4747", BackendConfig{Type: "http"}, "darwin", euid)
	if err != nil || sock != "" || proxy != nil {
		t.Fatalf("darwin skip default socket: got (%q, %v, %v), want empty", sock, proxy, err)
	}

	// Explicit "system" opts out on Linux.
	sock, proxy, err = resolveHTTPDialSettings(env, "https://hub.example.ts.net:4747", BackendConfig{Type: "http", TailscaleSocket: "system"}, "linux", euid)
	if err != nil || sock != "" || proxy != nil {
		t.Fatalf("explicit system opt-out: got (%q, %v, %v), want empty", sock, proxy, err)
	}

	// Mutual exclusion fails cleanly.
	if _, _, err := resolveHTTPDialSettings(env, "https://hub.example.ts.net:4747", BackendConfig{
		Type:            "http",
		TailscaleSocket: defaultSock,
		HTTPSProxy:      "http://127.0.0.1:1055",
	}, "linux", euid); err == nil {
		t.Fatalf("expected mutual exclusion error")
	}

	// remotes.json defaults.https_proxy is inherited for tailnet URLs.
	remotesPath := filepath.Join(home, "remotes.json")
	if err := os.WriteFile(remotesPath, []byte(`{"defaults":{"https_proxy":"127.0.0.1:1055"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	env.Set(remotesFileEnvVar, remotesPath)
	sock, proxy, err = resolveHTTPDialSettings(env, "https://hub.example.ts.net:4747", BackendConfig{Type: "http"}, "linux", euid)
	if err != nil || sock != "" || proxy == nil || proxy.Host != "127.0.0.1:1055" {
		t.Fatalf("remotes.json proxy fallback: got (%q, %v, %v)", sock, proxy, err)
	}
	env.Set(remotesFileEnvVar, filepath.Join(home, "missing-remotes.json"))

	// Group-writable ancestor directory causes default socket to be refused.
	if err := os.Chmod(sockDir, 0o775); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(sockDir, 0o700) })
	sock, proxy, err = resolveHTTPDialSettings(env, "https://hub.example.ts.net:4747", BackendConfig{Type: "http"}, "linux", euid)
	if err != nil || sock != "" || proxy != nil {
		t.Fatalf("group-writable socket dir must be refused: got (%q, %v, %v)", sock, proxy, err)
	}
}

func TestHTTPBackendDialsLocalAPITunnel(t *testing.T) {
	store := NewShardStore("central", t.TempDir())
	upstream := httptest.NewServer(NewServer(store, ServerOptions{BearerToken: "test-token"}))
	defer upstream.Close()
	upstreamAddr := upstream.Listener.Addr().String()

	dir := shortTempDir(t)
	sockPath := filepath.Join(dir, "tailscaled.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	var mu sync.Mutex
	var gotHost, gotPort string
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(client net.Conn) {
				defer client.Close()
				br := bufio.NewReader(client)
				req, err := http.ReadRequest(br)
				if err != nil {
					return
				}
				mu.Lock()
				gotHost = req.Header.Get("Dial-Host")
				gotPort = req.Header.Get("Dial-Port")
				mu.Unlock()
				if req.URL.Path != "/localapi/v0/dial" || req.Header.Get("Upgrade") != "ts-dial" {
					_, _ = io.WriteString(client, "HTTP/1.1 400 Bad Request\r\nContent-Length: 3\r\n\r\nbad")
					return
				}
				if gotHost == "unreachable.example.ts.net" {
					msg := "peer offline"
					_, _ = fmt.Fprintf(client, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: %d\r\n\r\n%s", len(msg), msg)
					return
				}
				up, err := net.DialTimeout("tcp", upstreamAddr, 5*time.Second)
				if err != nil {
					_, _ = io.WriteString(client, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 4\r\n\r\ndial")
					return
				}
				defer up.Close()
				_, _ = io.WriteString(client, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: ts-dial\r\nConnection: upgrade\r\n\r\n")
				done := make(chan struct{}, 2)
				go func() {
					_, _ = io.Copy(up, br)
					done <- struct{}{}
				}()
				go func() {
					_, _ = io.Copy(client, up)
					done <- struct{}{}
				}()
				<-done
			}(c)
		}
	}()

	// Reachable peer tunneled through LocalAPI /localapi/v0/dial.
	b, err := NewHTTPBackend("central", "http://hub.example.ts.net:4747", HTTPOptions{
		BearerToken:     "test-token",
		Timeout:         10 * time.Second,
		TailscaleSocket: sockPath,
	})
	if err != nil {
		t.Fatal(err)
	}
	sc, err := b.Scope(context.Background())
	if err != nil {
		t.Fatalf("Scope via LocalAPI tunnel failed: %v", err)
	}
	if sc.Backend != "central" {
		t.Fatalf("unexpected scope: %+v", sc)
	}
	mu.Lock()
	h, p := gotHost, gotPort
	mu.Unlock()
	if h != "hub.example.ts.net" || p != "4747" {
		t.Fatalf("LocalAPI saw Dial-Host=%q Dial-Port=%q, want hub.example.ts.net:4747", h, p)
	}

	// Unreachable peer surfaces LocalAPI 502 error cleanly.
	bBad, err := NewHTTPBackend("central", "http://unreachable.example.ts.net:4747", HTTPOptions{
		BearerToken:     "test-token",
		Timeout:         10 * time.Second,
		TailscaleSocket: sockPath,
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = bBad.Scope(context.Background())
	if err == nil || !strings.Contains(err.Error(), "HTTP 502: peer offline") {
		t.Fatalf("expected LocalAPI 502 error, got: %v", err)
	}
}
