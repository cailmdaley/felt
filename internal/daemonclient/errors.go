package daemonclient

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
)

// TransportError is a request that got no response: nothing listens, the
// connection dropped, the client timed out, or the owner check refused the
// listener (an *OwnerCheckError inside it).
type TransportError struct {
	URL string
	Err error
	// Connected: the client had a connection to send the request on, so some
	// of it may have been sent. Until then nothing is.
	Connected bool
}

func (e *TransportError) Error() string {
	var owner *OwnerCheckError
	if errors.As(e.Err, &owner) {
		return fmt.Sprintf("reaching daemon at %s: %v; the request was not sent, so it changed nothing", e.URL, owner)
	}
	return fmt.Sprintf("reaching daemon at %s: %v", e.URL, e.Err)
}

func (e *TransportError) Unwrap() error { return e.Err }

// ReadError is a response that broke off before its end.
type ReadError struct {
	URL string
	Err error
}

func (e *ReadError) Error() string {
	return fmt.Sprintf("reading daemon response from %s: %v", e.URL, e.Err)
}

func (e *ReadError) Unwrap() error { return e.Err }

// StatusError is a non-2xx response — the daemon was reached but rejected the
// request (a logic error, NOT a transport failure).
type StatusError struct {
	URL    string
	Status int
	Body   string
}

func (e StatusError) Error() string {
	if code, reason, ok := e.Refusal(); ok {
		return fmt.Sprintf("daemon at %s refused this connection (%d %s): %s", e.URL, e.Status, code, reason)
	}
	return fmt.Sprintf("daemon at %s returned %d: %s", e.URL, e.Status, e.Body)
}

// Refusal reports why the daemon turned the caller away before any route
// ran: the peer gate's 403 {"error":"peer_refused","reason":...}, or the
// caller check's 401 caller_unknown or 403 owner_only, whose "message" says
// who the daemon takes the caller to be.
func (e StatusError) Refusal() (code, reason string, ok bool) {
	var body struct {
		Error   string `json:"error"`
		Reason  string `json:"reason"`
		Message string `json:"message"`
	}
	if json.Unmarshal([]byte(e.Body), &body) != nil {
		return "", "", false
	}
	switch {
	case e.Status == http.StatusForbidden && body.Error == "peer_refused" && body.Reason != "":
		return body.Error, body.Reason, true
	case e.Status == http.StatusUnauthorized && body.Error == "caller_unknown" && body.Message != "",
		e.Status == http.StatusForbidden && body.Error == "owner_only" && body.Message != "":
		return body.Error, body.Message, true
	}
	return "", "", false
}

// UnansweredError is a PostConfirmed request that reached the daemon — a
// connection was made — but got no response: the client timed out or the
// connection dropped. The daemon may still apply it, so the caller must
// neither fall back to a local write (which would then refuse, the request
// having landed) nor report a refusal.
type UnansweredError struct {
	URL string
	Err error
}

func (e *UnansweredError) Error() string {
	return fmt.Sprintf("daemon at %s %s: %v", e.URL, e.What(), e.Err)
}

// What says how the answer failed to arrive.
func (e *UnansweredError) What() string {
	var netErr net.Error
	if errors.As(e.Err, &netErr) && netErr.Timeout() {
		return "did not answer in time"
	}
	return "dropped the connection before answering"
}

func (e *UnansweredError) Unwrap() error { return e.Err }

// Unreachable reports whether err means "daemon unreachable" (so the caller
// may fall back to a local document write) rather than a daemon refusal, an
// owner-check failure or a request the daemon received but did not answer, all
// of which must surface to the user.
func Unreachable(err error) bool {
	var transport *TransportError
	var owner *OwnerCheckError
	var unanswered *UnansweredError
	return errors.As(err, &transport) && !errors.As(err, &owner) && !errors.As(err, &unanswered)
}

// MayHaveReached reports whether the daemon may have acted on a request that
// failed with err and no status. Without a connection — nothing listens, or
// the owner check refused the listener — it never had the request; with one it
// may have forwarded the action before its response was lost.
func MayHaveReached(err error) bool {
	var transport *TransportError
	if errors.As(err, &transport) {
		return transport.Connected
	}
	return ResponseLost(err)
}

// ResponseLost reports whether the daemon's response broke off (a ReadError).
func ResponseLost(err error) bool {
	var read *ReadError
	return errors.As(err, &read)
}
