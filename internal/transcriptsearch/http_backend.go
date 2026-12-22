package transcriptsearch

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/shuttle"
)

// HTTPOptions configures an HTTPBackend client.
type HTTPOptions struct {
	BearerToken     string
	Timeout         time.Duration
	TailscaleSocket string
	HTTPSProxy      *url.URL
}

// HTTPBackend speaks Protocol v1 over HTTP, HTTPS, or a Unix domain socket.
type HTTPBackend struct {
	name    string
	baseURL string
	token   string
	client  *http.Client
}

// NewHTTPBackend constructs an HTTPBackend for an http://, https://, or unix:// URL.
func NewHTTPBackend(name, rawURL string, opts HTTPOptions) (*HTTPBackend, error) {
	u := strings.TrimRight(strings.TrimSpace(rawURL), "/")
	if u == "" {
		return nil, fmt.Errorf("empty backend url")
	}
	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = DefaultHTTPTimeout
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	baseURL := u
	if strings.HasPrefix(u, "unix://") {
		sockPath := strings.TrimPrefix(u, "unix://")
		if sockPath == "" {
			return nil, fmt.Errorf("invalid unix url %q", rawURL)
		}
		baseURL = "http://" + shuttle.DaemonSocketHost
		dialer := &net.Dialer{Timeout: 10 * time.Second}
		transport.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, "unix", sockPath)
		}
	} else if opts.TailscaleSocket != "" {
		sockPath := opts.TailscaleSocket
		transport.Proxy = nil
		transport.DialContext = func(ctx context.Context, _, addr string) (net.Conn, error) {
			return dialLocalAPI(ctx, sockPath, addr)
		}
	} else if opts.HTTPSProxy != nil {
		transport.Proxy = http.ProxyURL(opts.HTTPSProxy)
	}
	return &HTTPBackend{
		name:    name,
		baseURL: baseURL,
		token:   opts.BearerToken,
		client:  &http.Client{Timeout: timeout, Transport: transport},
	}, nil
}

func (h *HTTPBackend) Name() string { return h.name }

func (h *HTTPBackend) Search(ctx context.Context, req SearchRequest) (SearchResponse, error) {
	req.Protocol = ProtocolVersion
	var resp SearchResponse
	if err := h.postJSON(ctx, "/v1/search", req, &resp); err != nil {
		return SearchResponse{}, err
	}
	if resp.Hits == nil {
		resp.Hits = []Hit{}
	}
	if resp.Errors == nil {
		resp.Errors = []string{}
	}
	if resp.Scope.Backend == "" {
		resp.Scope.Backend = h.name
	}
	if resp.Scope.Kind == "" {
		resp.Scope.Kind = "fleet"
	}
	if resp.Scope.Hosts == nil {
		resp.Scope.Hosts = []HostScope{}
	}
	return resp, nil
}

func (h *HTTPBackend) Scope(ctx context.Context) (Scope, error) {
	var scope Scope
	if err := h.getJSON(ctx, "/v1/scope", &scope); err != nil {
		return Scope{}, err
	}
	if scope.Backend == "" {
		scope.Backend = h.name
	}
	if scope.Kind == "" {
		scope.Kind = "fleet"
	}
	if scope.Hosts == nil {
		scope.Hosts = []HostScope{}
	}
	return scope, nil
}

func (h *HTTPBackend) Push(ctx context.Context, batch PushBatch) (PushAck, error) {
	batch.Protocol = ProtocolVersion
	var ack PushAck
	if err := h.postJSON(ctx, "/v1/push", batch, &ack); err != nil {
		return PushAck{}, err
	}
	if ack.Errors == nil {
		ack.Errors = []string{}
	}
	return ack, nil
}

func (h *HTTPBackend) Show(ctx context.Context, req ShowRequest) (ShowResponse, error) {
	req.Protocol = ProtocolVersion
	var resp ShowResponse
	if err := h.postJSON(ctx, "/v1/show", req, &resp); err != nil {
		return ShowResponse{}, err
	}
	if resp.Messages == nil {
		resp.Messages = []ShowMessage{}
	}
	return resp, nil
}

func (h *HTTPBackend) getJSON(ctx context.Context, path string, out any) error {
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, h.baseURL+path, nil)
	if err != nil {
		return err
	}
	return h.doJSON(httpReq, out)
}

func (h *HTTPBackend) postJSON(ctx context.Context, path string, in, out any) error {
	payload, err := json.Marshal(in)
	if err != nil {
		return err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, h.baseURL+path, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	return h.doJSON(httpReq, out)
}

func (h *HTTPBackend) doJSON(httpReq *http.Request, out any) error {
	httpReq.Header.Set("Accept", "application/json")
	if h.token != "" {
		httpReq.Header.Set("Authorization", "Bearer "+h.token)
	}
	resp, err := h.client.Do(httpReq)
	if err != nil {
		return fmt.Errorf("search backend %q (%s): %w", h.name, httpReq.URL.Path, err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if err != nil {
		return fmt.Errorf("search backend %q reading response: %w", h.name, err)
	}
	if resp.StatusCode == http.StatusNotImplemented {
		return fmt.Errorf("%w: backend %q (%s)", ErrUnsupported, h.name, httpReq.URL.Path)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg := strings.TrimSpace(string(body))
		var errDoc struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(body, &errDoc) == nil && errDoc.Error != "" {
			msg = errDoc.Error
		}
		if len(msg) > 500 {
			msg = strings.ToValidUTF8(msg[:500], "") + "…"
		}
		return fmt.Errorf("search backend %q returned HTTP %d: %s", h.name, resp.StatusCode, msg)
	}
	if err := json.Unmarshal(body, out); err != nil {
		return fmt.Errorf("search backend %q returned invalid JSON: %w", h.name, err)
	}
	return nil
}
