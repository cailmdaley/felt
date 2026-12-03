package transcriptsearch

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
)

// ServerOptions configures the Protocol v1 HTTP server.
type ServerOptions struct {
	// BearerToken, when non-empty, requires "Authorization: Bearer <token>"
	// on every route except GET /v1/health.
	BearerToken string
	// MaxPushBytes caps POST /v1/push request bodies (default 64 MiB).
	MaxPushBytes int64
}

// NewServer returns an http.Handler serving Protocol v1 over any Backend.
// Wrapping a ShardStore gives a self-hosted central index; wrapping an
// ExecBackend gives peer hosts an HTTP front door to a single-owner plugin.
func NewServer(backend Backend, opts ServerOptions) http.Handler {
	maxPush := opts.MaxPushBytes
	if maxPush <= 0 {
		maxPush = 64 << 20
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/health", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":       true,
			"protocol": ProtocolVersion,
			"backend":  backend.Name(),
		})
	})

	authed := func(next http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if opts.BearerToken != "" {
				auth := r.Header.Get("Authorization")
				const prefix = "Bearer "
				if !strings.HasPrefix(auth, prefix) ||
					subtle.ConstantTimeCompare([]byte(auth[len(prefix):]), []byte(opts.BearerToken)) != 1 {
					writeJSONError(w, http.StatusUnauthorized, "unauthorized")
					return
				}
			}
			next(w, r)
		}
	}

	mux.HandleFunc("/v1/scope", authed(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		scope, err := backend.Scope(r.Context())
		if err != nil {
			writeBackendError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, scope)
	}))

	mux.HandleFunc("/v1/search", authed(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		var req SearchRequest
		if err := decodeJSONBody(r, 1<<20, &req); err != nil {
			writeJSONError(w, http.StatusBadRequest, err.Error())
			return
		}
		resp, err := backend.Search(r.Context(), req)
		if err != nil {
			writeBackendError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, resp)
	}))

	mux.HandleFunc("/v1/push", authed(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		pusher, ok := backend.(Pusher)
		if !ok {
			writeJSONError(w, http.StatusNotImplemented, "backend does not accept pushes")
			return
		}
		var batch PushBatch
		if err := decodeJSONBody(r, maxPush, &batch); err != nil {
			writeJSONError(w, http.StatusBadRequest, err.Error())
			return
		}
		ack, err := pusher.Push(r.Context(), batch)
		if err != nil {
			writeBackendError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, ack)
	}))

	mux.HandleFunc("/v1/show", authed(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		shower, ok := backend.(Shower)
		if !ok {
			writeJSONError(w, http.StatusNotImplemented, "backend does not support remote show")
			return
		}
		var req ShowRequest
		if err := decodeJSONBody(r, 1<<20, &req); err != nil {
			writeJSONError(w, http.StatusBadRequest, err.Error())
			return
		}
		resp, err := shower.Show(r.Context(), req)
		if err != nil {
			writeBackendError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, resp)
	}))

	return mux
}

func decodeJSONBody(r *http.Request, maxBytes int64, dst any) error {
	body, err := io.ReadAll(io.LimitReader(r.Body, maxBytes+1))
	if err != nil {
		return err
	}
	if int64(len(body)) > maxBytes {
		return errors.New("request body too large")
	}
	return json.Unmarshal(body, dst)
}

func writeBackendError(w http.ResponseWriter, err error) {
	if errors.Is(err, ErrUnsupported) {
		writeJSONError(w, http.StatusNotImplemented, err.Error())
		return
	}
	writeJSONError(w, http.StatusBadGateway, err.Error())
}

func writeJSONError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
