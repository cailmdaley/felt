package shuttlecli

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/cailmdaley/felt/internal/daemonclient"
)

// The shuttle CLI's window onto the running daemon. Most `shuttle` verbs are
// pure local-frontmatter writes; the daemon-coupled ones are the read verbs
// (snapshot, sessions, status --all) and the soft lifecycle hop for
// standing-role resume/accept, which the daemon applies serialized with its
// Poller's state changes, falling back to a local write only when no
// connection to it could be made (daemonclient.Unreachable).

// daemon is the client every daemon-facing verb goes through, for this host's
// daemon or, over a tunnel, a remote one.
func (a *app) daemon() daemonclient.Client {
	return daemonclient.Client{Env: a.env, Proxy: a.httpProxy}
}

func (a *app) daemonEndpoint(path string) (string, error) { return a.daemon().Endpoint(path) }

func (a *app) getDaemon(url string, timeout time.Duration) ([]byte, error) {
	return a.daemon().Get(url, timeout)
}

func (a *app) postDaemon(url string, payload []byte, timeout time.Duration) ([]byte, error) {
	return a.daemon().Post(context.Background(), url, payload, timeout)
}

// getDaemonJSON is getDaemon plus a decode into T; label names the decode
// failure for the caller's verb.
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

// postLifecycle hands a lifecycle action (resume, accept) on fiberID to the
// daemon, which runs `shuttle <action> --local` serialized with its
// Poller's state changes. The daemon's plain-text response is returned on
// success. A transport failure after the connection was made is a
// *daemonclient.UnansweredError, not a transport error.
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
	respBody, err := a.daemon().PostConfirmed(endpoint, body, a.daemonLifecycleTimeout)
	return string(respBody), err
}
