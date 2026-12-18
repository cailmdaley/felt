package transcriptsearch

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/url"
	"strings"

	"github.com/cailmdaley/felt/internal/shuttle"
	"github.com/cailmdaley/felt/internal/sysenv"
	"github.com/cailmdaley/felt/internal/tailnetdial"
)

const remotesFileEnvVar = "SHUTTLE_REMOTES_FILE"

func readRemotesDialDefaults(env *sysenv.Env) (tailscaleSocket, httpsProxy string, err error) {
	path, err := shuttle.ConfigPath(env, remotesFileEnvVar, "remotes.json")
	if err != nil || path == "" {
		return "", "", nil
	}
	defaults, err := tailnetdial.ReadRemotesDefaults(path)
	if err != nil {
		// Ignore malformed remotes.json in transcript search fallback; explicit
		// backend config or direct dialing still applies.
		return "", "", nil
	}
	return defaults.TailscaleSocket, defaults.HTTPSProxy, nil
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
	if !tailnetdial.IsTailnetHost(u.Hostname()) {
		return "", nil, nil
	}
	remSock, remProxy, remErr := readRemotesDialDefaults(env)
	if remErr == nil && (remSock != "" || remProxy != "") {
		return parseDialPair(remSock, remProxy)
	}
	if env == nil {
		env = sysenv.OS()
	}
	candidate, warn := tailnetdial.ResolveDefaultLinuxSocket(env.Getenv("HOME"), goos, euid)
	if warn != "" && env.Stderr != nil {
		fmt.Fprintf(env.Stderr, "shuttle: warning: %s\n", warn)
	}
	return candidate, nil, nil
}

func parseDialPair(rawSock, rawProxy string) (string, *url.URL, error) {
	proxyURL, err := tailnetdial.ParseHTTPSProxyURL(rawProxy)
	if err != nil {
		return "", nil, fmt.Errorf("https_proxy %q: %w", rawProxy, err)
	}
	switch rawSock {
	case "", tailnetdial.SystemSocket:
		return "", proxyURL, nil
	default:
		if err := tailnetdial.ValidateSocketPath(rawSock); err != nil {
			return "", nil, fmt.Errorf("tailscale_socket %q: %w", rawSock, err)
		}
		if proxyURL != nil {
			return "", nil, errors.New("https_proxy and tailscale_socket are mutually exclusive")
		}
		return rawSock, nil, nil
	}
}

func dialLocalAPI(ctx context.Context, socketPath, addr string) (net.Conn, error) {
	return tailnetdial.DialLocalAPI(ctx, socketPath, addr)
}
