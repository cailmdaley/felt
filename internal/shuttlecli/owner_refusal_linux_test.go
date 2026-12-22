package shuttlecli

// The daemon client's owner check reads Linux's /proc, so these run there.

import (
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"

	"github.com/cailmdaley/felt/internal/daemonclient"
	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/shuttle"
	"github.com/cailmdaley/felt/internal/sysenv"
)

// refusedDaemon configures env for a shared host whose daemon port another
// user holds, and returns the bytes that listener was sent.
func refusedDaemon(t *testing.T, env *sysenv.Env) *atomic.Int64 {
	t.Helper()
	listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	received := new(atomic.Int64)
	if os.Geteuid() == 0 {
		// A socket belongs to the filesystem uid of the thread that accepts
		// it; the thread keeps its other identity and dies with the goroutine.
		go func() {
			runtime.LockOSThread()
			_, _, _ = syscall.RawSyscall(syscall.SYS_SETFSUID, 65534, 0, 0)
			for {
				conn, err := listener.Accept()
				if err != nil {
					return
				}
				go func() {
					defer conn.Close()
					n, _ := io.Copy(io.Discard, conn)
					received.Add(n)
				}()
			}
		}()
	}
	settingsPath := filepath.Join(t.TempDir(), "host.json")
	setHostEnvIn(t, env, settingsPath, nil, nil)
	if err := os.WriteFile(settingsPath, []byte(fmt.Sprintf(`{"class":"shared-multi-user","listen":"tcp://%s"}`, listener.Addr())), 0o600); err != nil {
		t.Fatal(err)
	}
	if daemonclient.CheckListenerOwner(shuttle.HostClassShared, shuttle.Listener{Network: "tcp", Address: listener.Addr().String()}) == nil {
		t.Skip("this kernel stamps an unaccepted connection with our own uid, so a non-root test cannot stage a refused owner")
	}
	env.Set("SHUTTLE_DAEMON_URL", "http://"+listener.Addr().String())
	return received
}

// A daemon the owner check refuses is sent nothing, so every verb says the
// request changed nothing, whichever host owns the fiber, and writes nothing
// here either.
func TestOwnerRefusalChangedNothing(t *testing.T) {
	t.Parallel()
	standing := map[string]any{
		"kind": "standing", "host": "hub", "agent": "claude-sonnet",
		"project_dir": "/srv/work",
		"schedule":    map[string]any{"expr": "0 9 * * 1-5", "tz": "Europe/Paris"},
	}
	for _, tc := range []struct {
		args   []string
		status string
		block  map[string]any
	}{
		{[]string{"resume", "f"}, felt.StatusClosed, standing},
		{[]string{"close", "f"}, felt.StatusActive, standing},
		{[]string{"close", "f"}, felt.StatusActive, remoteShuttleBlock("/srv/work")},
		{[]string{"dispatch", "f"}, felt.StatusActive, remoteShuttleBlock("/srv/work")},
		{[]string{"reopen", "f"}, felt.StatusClosed, remoteShuttleBlock("/srv/work")},
	} {
		t.Run(fmt.Sprint(tc.args[0], " on ", tc.block["host"]), func(t *testing.T) {
			t.Parallel()
			env := remoteLifecycleEnv(t)
			received := refusedDaemon(t, env)
			dir, storage := newStore(t)
			seedShuttleRole(t, storage, "f", tc.status, tc.block, nil)
			before := fileText(t, storage.Path("f"))

			out, err := runIn(t, env, dir, tc.args...)
			var ownerErr *daemonclient.OwnerCheckError
			if !errors.As(err, &ownerErr) {
				t.Fatalf("error = %v; want a TCP owner refusal\n%s", err, out)
			}
			if text := err.Error(); !strings.Contains(text, "the request was not sent, so it changed nothing") || strings.Contains(text, "may have been applied") {
				t.Errorf("refusal = %q", text)
			}
			if n := received.Load(); n != 0 {
				t.Errorf("the refused listener was sent %d bytes", n)
			}
			if fileText(t, storage.Path("f")) != before {
				t.Error("owner refusal wrote locally")
			}
		})
	}
}
