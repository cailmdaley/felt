// Package transcriptsearch defines Shuttle's pluggable transcript search
// backend interface (Protocol v1), per-user backend configuration, the built-in
// sharded SQLite FTS5 central store, HTTP and exec plugin clients, an HTTP
// front-door server, and offline-tolerant incremental push.
package transcriptsearch

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
)

// ProtocolVersion is the wire schema version spoken by HTTP and exec backends.
const ProtocolVersion = 1

// ErrUnsupported is returned when a backend does not implement an optional
// capability such as remote transcript reading (Show) or ingest (Push).
var ErrUnsupported = errors.New("operation not supported by search backend")

// Scope describes which hosts and how fresh an index a search covered.
type Scope struct {
	Backend   string      `json:"backend"`
	Kind      string      `json:"kind"` // "local" or "fleet"
	LocalHost string      `json:"local_host,omitempty"`
	Hosts     []HostScope `json:"hosts"`
	Note      string      `json:"note,omitempty"`
}

// HostScope is one host's coverage and freshness in a search backend.
type HostScope struct {
	Host      string `json:"host"`
	Sessions  int64  `json:"sessions"`
	Messages  int64  `json:"messages"`
	UpdatedAt string `json:"updated_at,omitempty"`
	Stale     bool   `json:"stale,omitempty"`
}

// Hit is one search match returned by a backend.
type Hit struct {
	Host      string  `json:"host,omitempty"`
	Session   string  `json:"session"`
	Harness   string  `json:"harness"`
	Project   string  `json:"project"`
	Path      string  `json:"path"`
	Line      int64   `json:"line"`
	Timestamp string  `json:"timestamp"`
	Role      string  `json:"role"`
	Score     float64 `json:"score"`
	Snippet   string  `json:"snippet"`
	Matches   int     `json:"matches"`
	Title     string  `json:"title,omitempty"`
	Subagent  string  `json:"subagent,omitempty"`
}

// SearchRequest is the Protocol v1 search payload sent to HTTP and exec backends.
type SearchRequest struct {
	Protocol        int            `json:"protocol"`
	Query           string         `json:"query"`
	Hosts           []string       `json:"hosts,omitempty"`
	Sessions        []string       `json:"sessions,omitempty"`
	ExcludeSessions []string       `json:"exclude_sessions,omitempty"`
	Since           string         `json:"since,omitempty"`
	Project         string         `json:"project,omitempty"`
	Harness         string         `json:"harness,omitempty"`
	Limit           int            `json:"limit"`
	PerMessage      bool           `json:"per_message,omitempty"`
	LocalHost       string         `json:"local_host,omitempty"`
	Config          map[string]any `json:"config,omitempty"`
}

// SearchResponse is the Protocol v1 search response from any backend.
type SearchResponse struct {
	Protocol int      `json:"protocol"`
	Scope    Scope    `json:"scope"`
	Hits     []Hit    `json:"hits"`
	Errors   []string `json:"errors"`
}

// PushBatch carries incremental transcript deltas from one host to a central
// store or plugin backend.
type PushBatch struct {
	Protocol int            `json:"protocol"`
	Host     string         `json:"host"`
	SentAt   string         `json:"sent_at"`
	Files    []PushFile     `json:"files"`
	Deletes  []PushDelete   `json:"deletes,omitempty"`
	Config   map[string]any `json:"config,omitempty"`
}

// PushFile is one file's delta inside a PushBatch.
// Mode is "replace" (delete existing messages for (host, path) first) or "append".
type PushFile struct {
	Mode     string        `json:"mode"` // "replace" or "append"
	Path     string        `json:"path"`
	Session  string        `json:"session"`
	Harness  string        `json:"harness"`
	Project  string        `json:"project"`
	Month    string        `json:"month"` // "YYYY-MM" or "undated"
	Title    string        `json:"title,omitempty"`
	Subagent string        `json:"subagent,omitempty"`
	Messages []PushMessage `json:"messages"`
}

// PushMessage is one indexed message inside a PushFile.
// (host, path, line, seq) is the idempotent natural key.
type PushMessage struct {
	Line      int64  `json:"line"`
	Seq       int    `json:"seq"`
	Timestamp string `json:"timestamp"`
	Role      string `json:"role"`
	Text      string `json:"text"`
}

// PushDelete removes a pruned transcript file from a central store.
type PushDelete struct {
	Path    string `json:"path"`
	Session string `json:"session,omitempty"`
	Month   string `json:"month"`
}

// PushAck acknowledges a PushBatch.
type PushAck struct {
	Protocol         int      `json:"protocol"`
	Host             string   `json:"host"`
	StoreID          string   `json:"store_id,omitempty"`
	AcceptedFiles    int      `json:"accepted_files"`
	AcceptedMessages int      `json:"accepted_messages"`
	DeletedFiles     int      `json:"deleted_files"`
	UpdatedAt        string   `json:"updated_at"`
	Errors           []string `json:"errors"`
}

// ShowRequest asks a backend for the indexed messages of a session.
type ShowRequest struct {
	Protocol int            `json:"protocol"`
	Host     string         `json:"host,omitempty"`
	Session  string         `json:"session"`
	Agent    string         `json:"agent,omitempty"`
	Config   map[string]any `json:"config,omitempty"`
}

// ShowFile identifies the resolved transcript file returned by Show.
type ShowFile struct {
	Host     string `json:"host,omitempty"`
	Path     string `json:"path"`
	Session  string `json:"session"`
	Harness  string `json:"harness"`
	Project  string `json:"project"`
	Title    string `json:"title,omitempty"`
	Subagent string `json:"subagent,omitempty"`
}

// ShowMessage is one message in a ShowResponse.
type ShowMessage struct {
	Line      int64  `json:"line"`
	Timestamp string `json:"timestamp"`
	Role      string `json:"role"`
	Text      string `json:"text"`
}

// ShowResponse returns the resolved file metadata and ordered messages.
type ShowResponse struct {
	Protocol int           `json:"protocol"`
	File     ShowFile      `json:"file"`
	Messages []ShowMessage `json:"messages"`
}

// ScopeRequest is the optional stdin payload sent to `<exec-cmd> scope`.
type ScopeRequest struct {
	Protocol int            `json:"protocol"`
	Config   map[string]any `json:"config,omitempty"`
}

// Backend answers transcript search queries and reports index coverage.
type Backend interface {
	Name() string
	Search(ctx context.Context, req SearchRequest) (SearchResponse, error)
	Scope(ctx context.Context) (Scope, error)
}

// Pusher accepts incremental transcript deltas from hosts.
type Pusher interface {
	Push(ctx context.Context, batch PushBatch) (PushAck, error)
}

// Shower returns indexed messages for a session (enabling remote `shuttle show`).
type Shower interface {
	Show(ctx context.Context, req ShowRequest) (ShowResponse, error)
}

var (
	validHostSegment = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$`)
	validMonthKey    = regexp.MustCompile(`^([0-9]{4}-[0-9]{2}|undated)$`)
)

// ValidateHostSegment ensures a host name is safe as a single directory name.
func ValidateHostSegment(host string) error {
	if !validHostSegment.MatchString(host) || strings.Contains(host, "..") {
		return fmt.Errorf("invalid host segment %q", host)
	}
	return nil
}

// ValidateMonthKey ensures a shard month key is YYYY-MM or "undated".
func ValidateMonthKey(month string) error {
	if !validMonthKey.MatchString(month) {
		return fmt.Errorf("invalid shard month %q (want YYYY-MM or undated)", month)
	}
	return nil
}

// MonthFromTimestamp derives a shard month key ("YYYY-MM" or "undated") from
// an RFC3339 timestamp string.
func MonthFromTimestamp(ts string) string {
	ts = strings.TrimSpace(ts)
	if ts == "" {
		return "undated"
	}
	if t, err := time.Parse(time.RFC3339Nano, ts); err == nil {
		return t.UTC().Format("2006-01")
	}
	if len(ts) >= 7 && validMonthKey.MatchString(ts[:7]) {
		return ts[:7]
	}
	return "undated"
}

// FormatScopeLine renders a concise one-line scope description for CLI output.
func FormatScopeLine(s Scope, now time.Time) string {
	if s.Kind == "local" || (s.Kind == "" && s.Backend == "local") {
		if len(s.Hosts) == 1 {
			h := s.Hosts[0]
			parts := []string{}
			if h.Host != "" {
				parts = append(parts, h.Host)
			}
			parts = append(parts, fmt.Sprintf("%d sessions", h.Sessions))
			if age := formatAge(h.UpdatedAt, now); age != "" {
				parts = append(parts, "updated "+age)
			}
			line := "scope: local (" + strings.Join(parts, " · ") + ")"
			if s.Note != "" {
				line += " — " + s.Note
			}
			return line
		}
		if s.LocalHost != "" {
			return "scope: local (" + s.LocalHost + ")"
		}
		return "scope: local"
	}
	backend := s.Backend
	if backend == "" {
		backend = "remote"
	}
	if len(s.Hosts) == 0 {
		line := fmt.Sprintf("scope: fleet via %s (0 hosts indexed)", backend)
		if s.Note != "" {
			line += " — " + s.Note
		}
		return line
	}
	var hostParts []string
	for _, h := range s.Hosts {
		label := h.Host
		if age := formatAge(h.UpdatedAt, now); age != "" {
			label += " " + age
		}
		if h.Stale {
			label += " [stale]"
		}
		hostParts = append(hostParts, label)
	}
	noun := "hosts"
	if len(s.Hosts) == 1 {
		noun = "host"
	}
	line := fmt.Sprintf("scope: fleet via %s (%d %s: %s)", backend, len(s.Hosts), noun, strings.Join(hostParts, ", "))
	if s.Note != "" {
		line += " — " + s.Note
	}
	return line
}

func formatAge(ts string, now time.Time) string {
	if strings.TrimSpace(ts) == "" {
		return ""
	}
	t, err := time.Parse(time.RFC3339Nano, ts)
	if err != nil {
		return ""
	}
	d := now.Sub(t)
	if d < 0 {
		d = 0
	}
	switch {
	case d < time.Minute:
		return "just now"
	case d < time.Hour:
		return fmt.Sprintf("%dm ago", int(d.Minutes()))
	case d < 48*time.Hour:
		return fmt.Sprintf("%dh ago", int(d.Hours()))
	default:
		return fmt.Sprintf("%dd ago", int(d.Hours()/24))
	}
}
