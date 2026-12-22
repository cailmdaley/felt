package daemonclient

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/cailmdaley/felt/internal/shuttle"
	"github.com/cailmdaley/felt/internal/sysenv"
)

func procAddressHex(address net.IP) string {
	if ipv4 := address.To4(); ipv4 != nil {
		address = ipv4
	} else {
		address = address.To16()
	}
	return procAddressHexBytes(address)
}

func procAddressHex6(address net.IP) string { return procAddressHexBytes(address.To16()) }

func procAddressHexBytes(address net.IP) string {
	if address == nil || (len(address) != 4 && len(address) != 16) {
		panic("invalid proc address fixture")
	}
	encoded := make([]byte, len(address))
	for i := 0; i < len(address); i += 4 {
		binary.NativeEndian.PutUint32(encoded[i:i+4], binary.BigEndian.Uint32(address[i:i+4]))
	}
	return fmt.Sprintf("%X", encoded)
}

func procTCPRowFixture(local net.IP, localPort int, remote net.IP, remotePort int, state string, uid int, inode string, tcp6 bool) string {
	encode := procAddressHex
	if tcp6 {
		encode = procAddressHex6
	}
	return fmt.Sprintf("   0: %s:%04X %s:%04X %s 00000000:00000000 00:00000000 00000000 %5d        0 %s 1\n",
		encode(local), localPort, encode(remote), remotePort, state, uid, inode)
}

func writeProcTCPFixture(t *testing.T, root, tcp, tcp6 string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(root, "net"), 0o755); err != nil {
		t.Fatal(err)
	}
	for name, data := range map[string]string{"tcp": tcp, "tcp6": tcp6} {
		if err := os.WriteFile(filepath.Join(root, "net", name), []byte(data), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func TestParseTCPRows(t *testing.T) {
	t.Parallel()
	loopback4 := procAddressHex(net.IPv4(127, 0, 0, 1))
	loopback6 := procAddressHex(net.ParseIP("::1"))
	v4 := fmt.Sprintf("  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"+
		"   0: %s:0FA0 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 4242 1 0000000000000000 100 0 0 10 0\n"+
		"   1: %s:0FA1 %s:D431 01 00000000:00000000 00:00000000 00000000  1000        0 4343 1 0000000000000000 100 0 0 10 0\n",
		loopback4, loopback4, loopback4)
	// ::1 port 4001, uid 0.
	v6 := fmt.Sprintf("   0: %s:0FA1 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 5151 1 0000000000000000 100 0 0 10 0\n", loopback6)
	got := listeningRows(append(parseTCPRows(v4), parseTCPRows(v6)...))
	want := []TCPRow{
		{Address: "127.0.0.1", Port: 4000, RemoteAddress: "0.0.0.0", State: "0A", UID: 1000, Inode: "4242"},
		{Address: "::1", Port: 4001, RemoteAddress: "::", State: "0A", UID: 0, Inode: "5151"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v\nwant %+v", got, want)
	}
}

// Negative control: changing row.UID != callerUID to == makes the foreign-owner case fail.
func TestCheckEstablishedOwner(t *testing.T) {
	t.Parallel()
	serverIP, clientIP := net.IPv4(127, 0, 0, 1), net.IPv4(127, 0, 0, 1)
	const serverPort, clientPort = 4000, 51432

	t.Run("established row owned by caller", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		writeProcTCPFixture(t, root, procTCPRowFixture(serverIP, serverPort, clientIP, clientPort, "01", 1000, "4242", false), "")
		if err := checkEstablishedOwner(root, "127.0.0.1:4000", "127.0.0.1:51432", 1000); err != nil {
			t.Fatalf("own established row refused: %v", err)
		}
	})

	t.Run("foreign established row refused", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		writeProcTCPFixture(t, root, procTCPRowFixture(serverIP, serverPort, clientIP, clientPort, "01", 2000, "4242", false), "")
		err := checkEstablishedOwner(root, "127.0.0.1:4000", "127.0.0.1:51432", 1000)
		if err == nil || err.Error() != "127.0.0.1:4000 is held by uid 2000, not you" {
			t.Fatalf("foreign owner error = %v", err)
		}
	})

	t.Run("missing established row is one-shot pending", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		writeProcTCPFixture(t, root, procTCPRowFixture(serverIP, serverPort, clientIP, clientPort, "03", 1000, "4242", false), "")
		err := checkEstablishedOwner(root, "127.0.0.1:4000", "127.0.0.1:51432", 1000)
		var owner *OwnerCheckError
		if !errors.As(err, &owner) || !owner.Pending || owner.Foreign || !strings.Contains(err.Error(), "no established row yet") {
			t.Fatalf("missing row error = %v; want one-shot pending", err)
		}
	})

	t.Run("v4-mapped tcp6 row matches", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		mapped := net.ParseIP("::ffff:127.0.0.1")
		writeProcTCPFixture(t, root, "", procTCPRowFixture(mapped, serverPort, mapped, clientPort, "01", 1000, "4242", true))
		if err := checkEstablishedOwner(root, "127.0.0.1:4000", "127.0.0.1:51432", 1000); err != nil {
			t.Fatalf("v4-mapped row refused: %v", err)
		}
	})

	t.Run("uid-0 row is one-shot pending for every caller", func(t *testing.T) {
		t.Parallel()
		// The kernel reports uid 0 on the server-side row until accept(); the
		// one-shot check cannot distinguish an unaccepted connection from a
		// root-owned listener.
		root := t.TempDir()
		writeProcTCPFixture(t, root, procTCPRowFixture(serverIP, serverPort, clientIP, clientPort, "01", 0, "4242", false), "")
		err := checkEstablishedOwner(root, "127.0.0.1:4000", "127.0.0.1:51432", 1000)
		var owner *OwnerCheckError
		if !errors.As(err, &owner) || !owner.Pending || owner.Foreign {
			t.Fatalf("uid-0 row should be pending, got %v", err)
		}
		if !strings.Contains(err.Error(), "not accepted") {
			t.Fatalf("pending message = %v", err)
		}
		rootErr := checkEstablishedOwner(root, "127.0.0.1:4000", "127.0.0.1:51432", 0)
		if !errors.As(rootErr, &owner) || !owner.Pending || owner.Foreign {
			t.Fatalf("root caller should also see uid-0 as pending, got %v", rootErr)
		}
	})

	t.Run("unreadable proc fails closed", func(t *testing.T) {
		t.Parallel()
		err := checkEstablishedOwner(filepath.Join(t.TempDir(), "absent"), "127.0.0.1:4000", "127.0.0.1:51432", 1000)
		if err == nil || !strings.Contains(err.Error(), "cannot read /proc/net/tcp") {
			t.Fatalf("unreadable proc error = %v", err)
		}
	})
}

// TestDialAndCheckOwnerWaitsForAccept holds the post-connect owner check
// to its wait: a connection whose server-side row stays uid 0 (not yet
// accept()ed) is refused only once the wait has elapsed, a root caller is
// admitted only after it, and a cancelled context ends the polling early. The
// waits are the behaviour under test, so they run on the real clock. On a
// Linux kernel that shows an unaccepted connection as uid 0 the rows come
// from the real /proc; everywhere else a fixture /proc holds that row for each
// dialed connection, so the wait logic runs on every platform.
func TestDialAndCheckOwnerWaitsForAccept(t *testing.T) {
	t.Parallel()
	const callerUID = 1 // Exercise the non-root refusal even when the test process is root.
	wait := 100 * time.Millisecond
	realProc := runtime.GOOS == "linux" && kernelShowsUnacceptedRowAsUIDZero(t)
	listen := func(t *testing.T) *net.TCPListener {
		t.Helper()
		listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = listener.Close() })
		return listener
	}
	// dialer returns the dial func and the proc root the check reads for it.
	dialer := func(t *testing.T) (func(context.Context, string, string) (net.Conn, error), string) {
		t.Helper()
		dial := func(ctx context.Context, network, address string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, network, address)
		}
		if realProc {
			return dial, "/proc"
		}
		root := t.TempDir()
		return func(ctx context.Context, network, address string) (net.Conn, error) {
			conn, err := dial(ctx, network, address)
			if err != nil {
				return nil, err
			}
			server, client := conn.RemoteAddr().(*net.TCPAddr), conn.LocalAddr().(*net.TCPAddr)
			writeProcTCPFixture(t, root, procTCPRowFixture(server.IP, server.Port, client.IP, client.Port, "01", 0, "4242", false), "")
			return conn, nil
		}, root
	}

	t.Run("refuses an unaccepted socket after the wait", func(t *testing.T) {
		t.Parallel()
		listener := listen(t)
		dial, procRoot := dialer(t)
		started := time.Now()
		conn, err := dialAndCheckOwner(context.Background(), dial, "tcp4", listener.Addr().String(), procRoot, callerUID, wait)
		elapsed := time.Since(started)
		if conn != nil {
			_ = conn.Close()
			t.Fatal("unaccepted socket was returned as an owned connection")
		}
		var ownerErr *OwnerCheckError
		if !errors.As(err, &ownerErr) || !ownerErr.Pending || ownerErr.Foreign {
			t.Fatalf("owner check error = %v; want a pending refusal", err)
		}
		if elapsed < wait || elapsed > wait+time.Second {
			t.Fatalf("refusal took %s; want about %s", elapsed, wait)
		}
	})

	t.Run("root waits before admitting uid zero", func(t *testing.T) {
		t.Parallel()
		listener := listen(t)
		dial, procRoot := dialer(t)
		started := time.Now()
		conn, err := dialAndCheckOwner(context.Background(), dial, "tcp4", listener.Addr().String(), procRoot, 0, wait)
		elapsed := time.Since(started)
		if err != nil || conn == nil {
			t.Fatalf("root owner result = %v, %v; want admission after the wait", conn, err)
		}
		_ = conn.Close()
		if elapsed < wait || elapsed > wait+time.Second {
			t.Fatalf("root admission took %s; want about %s", elapsed, wait)
		}
	})

	t.Run("context cancellation stops polling", func(t *testing.T) {
		t.Parallel()
		listener := listen(t)
		dial, procRoot := dialer(t)
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
		defer cancel()
		started := time.Now()
		conn, err := dialAndCheckOwner(ctx, dial, "tcp4", listener.Addr().String(), procRoot, callerUID, time.Second)
		elapsed := time.Since(started)
		if conn != nil {
			_ = conn.Close()
			t.Fatal("connection returned after its context expired")
		}
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("owner check error = %v; want context deadline exceeded", err)
		}
		if elapsed >= time.Second {
			t.Fatalf("cancellation took %s; want it before the one-second wait", elapsed)
		}
	})
}

// kernelShowsUnacceptedRowAsUIDZero reports whether the server-side row of a
// connection the listener has not accept()ed carries uid 0 in /proc/net/tcp.
// Some kernels stamp it with the listener's uid from the handshake instead,
// which answers the owner check at once and leaves no pending window.
func kernelShowsUnacceptedRowAsUIDZero(t *testing.T) bool {
	t.Helper()
	listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	conn, err := net.Dial("tcp4", listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	deadline := time.Now().Add(time.Second)
	for {
		err := checkEstablishedOwner("/proc", conn.RemoteAddr().String(), conn.LocalAddr().String(), -1)
		var owner *OwnerCheckError
		if errors.As(err, &owner) && owner.UIDKnown {
			return owner.Pending
		}
		if errors.As(err, &owner) && owner.Foreign {
			return false
		}
		if time.Now().After(deadline) {
			t.Fatalf("cannot observe the unaccepted connection's row: %v", err)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestCheckListenerOwnerSkipsOtherListeners(t *testing.T) {
	t.Parallel()
	for class, l := range map[shuttle.HostClass]shuttle.Listener{
		"single-user":       {Network: "tcp", Address: "127.0.0.1:4000"},
		"shared-multi-user": {Network: "unix", Address: "/tmp/daemon.sock"},
	} {
		if err := CheckListenerOwner(class, l); err != nil {
			t.Fatalf("check for %s %+v: %v", class, l, err)
		}
	}
}

func TestChecksOwnerMatchesLoopbackAddresses(t *testing.T) {
	t.Parallel()
	if runtime.GOOS != "linux" {
		t.Skip("the owner check applies to Linux socket-class TCP listeners")
	}
	hostFile := filepath.Join(t.TempDir(), "host.json")
	client := Client{Env: sysenv.New(t.TempDir(), []string{"SHUTTLE_HOST_CONFIG_FILE=" + hostFile})}
	if err := os.WriteFile(hostFile, []byte(`{"class":"shared-multi-user","listen":"tcp://127.0.0.1:4102"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		address string
		want    bool
	}{
		{"127.0.0.1:4102", true},
		{"127.0.0.2:4102", true},
		{"[::1]:4102", true},
		{"localhost:4102", true},
		{"10.0.0.1:4102", false},
		{"127.0.0.1:4103", false},
	} {
		t.Run(tc.address, func(t *testing.T) {
			t.Parallel()
			got, err := client.checksOwner("tcp", tc.address)
			if err != nil || got != tc.want {
				t.Fatalf("checksOwner(%q) = %v, %v; want %v", tc.address, got, err, tc.want)
			}
		})
	}
}
