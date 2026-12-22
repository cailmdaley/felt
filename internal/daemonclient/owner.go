package daemonclient

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"runtime"
	"strconv"
	"syscall"
	"time"

	"github.com/cailmdaley/felt/internal/shuttle"
)

// ownerChecked reports whether a client of a daemon on l must check that the
// caller owns it: a loopback TCP port on a Linux host whose class calls for a
// socket, where another user could hold the port.
func ownerChecked(class shuttle.HostClass, l shuttle.Listener) bool {
	return runtime.GOOS == "linux" && class.UsesSocket() && l.Network == "tcp"
}

// CheckListenerOwner refuses a daemon port another process owns. A refused
// connection means there is no listener to inspect yet.
func CheckListenerOwner(class shuttle.HostClass, l shuttle.Listener) error {
	if !ownerChecked(class, l) {
		return nil
	}
	conn, err := net.DialTimeout("tcp", l.Address, 2*time.Second)
	if errors.Is(err, syscall.ECONNREFUSED) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("checking owner of %s: %w", l.Address, err)
	}
	defer conn.Close()
	return checkConnOwner(context.Background(), "/proc", conn, os.Geteuid(), AcceptWait)
}

// OwnerCheckError describes a post-connect owner-check refusal.
// UIDKnown marks a matching /proc row, including uid 0 while acceptance is
// ambiguous; Foreign marks a known owner different from the caller.
type OwnerCheckError struct {
	Address  string
	UID      int
	Foreign  bool
	Reason   string
	UIDKnown bool
	// Pending: the connection has no established row yet, or its row still
	// carries uid 0 before accept(). The caller retries.
	Pending bool
}

// AcceptWait bounds how long a client waits for the listener to accept() its
// connection. Non-root callers refuse an unowned row after this interval;
// root callers admit an established uid-0 row only after waiting it out.
const AcceptWait = 2 * time.Second

func (e *OwnerCheckError) Error() string {
	if e.Foreign {
		return fmt.Sprintf("%s is held by uid %d, not you", e.Address, e.UID)
	}
	return fmt.Sprintf("could not verify owner of %s: %s", e.Address, e.Reason)
}

func dialAndCheckOwner(ctx context.Context, dial func(context.Context, string, string) (net.Conn, error), network, address, procRoot string, callerUID int, wait time.Duration) (net.Conn, error) {
	conn, err := dial(ctx, network, address)
	if err != nil {
		return nil, err
	}
	if err := checkConnOwner(ctx, procRoot, conn, callerUID, wait); err != nil {
		_ = conn.Close()
		return nil, err
	}
	return conn, nil
}

// checkConnOwner is the post-connect owner check with the wait the
// kernel imposes: the server-side row carries uid 0 until the listener has
// accept()ed. A root-owned listener also reports uid 0, so root callers wait
// like everyone else and an established uid-0 row is admitted only after the
// wait, when root is the only remaining interpretation.
func checkConnOwner(ctx context.Context, procRoot string, conn net.Conn, callerUID int, wait time.Duration) error {
	deadline := time.Now().Add(wait)
	for {
		err := checkEstablishedOwner(procRoot, conn.RemoteAddr().String(), conn.LocalAddr().String(), callerUID)
		var pending *OwnerCheckError
		if !errors.As(err, &pending) || !pending.Pending {
			return err
		}
		if time.Now().After(deadline) {
			if callerUID == 0 && pending.UIDKnown && pending.UID == 0 {
				return nil
			}
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(5 * time.Millisecond):
		}
	}
}

// checkEstablishedOwner matches the server-side ESTABLISHED row for a
// connected client socket. That row's uid belongs to the process which accepted
// the connection; its endpoint order is the mirror of the daemon's peer gate.
func checkEstablishedOwner(procRoot, serverLocal, clientLocal string, callerUID int) error {
	address, port, err := parseTCPEndpoint(serverLocal)
	if err != nil {
		return &OwnerCheckError{Address: serverLocal, Reason: fmt.Sprintf("invalid server endpoint: %v", err)}
	}
	clientAddress, clientPort, err := parseTCPEndpoint(clientLocal)
	if err != nil {
		return &OwnerCheckError{Address: net.JoinHostPort(address, strconv.Itoa(port)), Reason: fmt.Sprintf("invalid client endpoint: %v", err)}
	}
	display := net.JoinHostPort(address, strconv.Itoa(port))
	rows, err := readTCPRows(procRoot)
	if err != nil {
		return &OwnerCheckError{Address: display, Reason: fmt.Sprintf("cannot read /proc/net/tcp{,6}: %v", err)}
	}
	found := false
	for _, row := range rows {
		if row.State != "01" || row.Address != address || row.Port != port ||
			row.RemoteAddress != clientAddress || row.RemotePort != clientPort {
			continue
		}
		found = true
		if row.UID == 0 {
			return &OwnerCheckError{Address: display, UID: 0, UIDKnown: true, Pending: true,
				Reason: "the listener has not accepted the connection (row uid 0)"}
		}
		if row.UID != callerUID {
			return &OwnerCheckError{Address: display, UID: row.UID, Foreign: true}
		}
	}
	if !found {
		return &OwnerCheckError{Address: display, Pending: true, Reason: "no established row yet"}
	}
	return nil
}

func parseTCPEndpoint(endpoint string) (string, int, error) {
	host, portText, err := net.SplitHostPort(endpoint)
	if err != nil {
		return "", 0, err
	}
	ip := net.ParseIP(host)
	if ip == nil {
		return "", 0, fmt.Errorf("%q is not an IP address", host)
	}
	if v4 := ip.To4(); v4 != nil {
		ip = v4
	}
	port, err := strconv.Atoi(portText)
	if err != nil || port < 1 || port > 65535 {
		return "", 0, fmt.Errorf("invalid port %q", portText)
	}
	return ip.String(), port, nil
}
