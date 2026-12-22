package daemonclient

import (
	"encoding/json"
	"errors"
	"fmt"
	"testing"
)

// The daemon's caller check answers 401 caller_unknown or 403 owner_only with
// a message saying who it takes the caller to be; the CLI prints that message.
func TestCallerRefusalSurfacesItsMessage(t *testing.T) {
	t.Parallel()
	for _, e := range []StatusError{
		{URL: "u", Status: 401, Body: `{"error":"caller_unknown","message":"GET /x is for the owner alone, and this daemon does not know who you are: why."}`},
		{URL: "u", Status: 403, Body: `{"error":"owner_only","message":"GET /x is for the owner alone. This daemon takes you to be sam (sam@example.org), a trusted person."}`},
	} {
		var body struct{ Error, Message string }
		if err := json.Unmarshal([]byte(e.Body), &body); err != nil {
			t.Fatal(err)
		}
		want := fmt.Sprintf("daemon at u refused this connection (%d %s): %s", e.Status, body.Error, body.Message)
		if got := e.Error(); got != want {
			t.Errorf("Error() = %q, want %q", got, want)
		}
	}
}

func TestStatusErrorKeepsOtherBodiesVerbatim(t *testing.T) {
	t.Parallel()
	for _, e := range []StatusError{
		{URL: "u", Status: 403, Body: `{"error":"forbidden"}`},
		{URL: "u", Status: 500, Body: `{"error":"peer_refused","reason":"x"}`},
		{URL: "u", Status: 403, Body: "not json"},
		{URL: "u", Status: 403, Body: `{"error":"caller_unknown","message":"x"}`},
		{URL: "u", Status: 401, Body: `{"error":"owner_only","message":"x"}`},
	} {
		if got, want := e.Error(), fmt.Sprintf("daemon at u returned %d: %s", e.Status, e.Body); got != want {
			t.Errorf("Error() = %q, want %q", got, want)
		}
	}
}

func TestOwnerCheckRefusalIsNotUnreachable(t *testing.T) {
	t.Parallel()
	refusal := fmt.Errorf("wrapped: %w", &TransportError{URL: "http://127.0.0.1:4000", Err: &OwnerCheckError{
		Address: "127.0.0.1:4000", UID: 2000, Foreign: true,
	}})
	var ownerErr *OwnerCheckError
	if !errors.As(refusal, &ownerErr) {
		t.Fatalf("error chain lost owner refusal: %v", refusal)
	}
	if Unreachable(refusal) {
		t.Fatalf("owner refusal was classified as a transport outage: %v", refusal)
	}
}
