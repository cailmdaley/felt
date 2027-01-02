// Package quota reports how much of each harness subscription is left on this
// machine: Claude Max, Antigravity and GitHub Copilot.
package quota

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/cailmdaley/felt/internal/sysenv"
)

// Report is the structured output of `shuttle quota --json`.
type Report struct {
	Host        string       `json:"host"`
	CheckedAt   string       `json:"checked_at"`
	Claude      *Claude      `json:"claude"`
	Antigravity *Antigravity `json:"antigravity"`
	Copilot     *Copilot     `json:"copilot"`
}

// Window describes one rate-limit window (e.g. weekly or 5-hour).
type Window struct {
	ID               string   `json:"id"`
	Name             string   `json:"name,omitempty"`
	Window           string   `json:"window"`
	RemainingPercent *float64 `json:"remaining_percent,omitempty"`
	UsedPercent      *float64 `json:"used_percent,omitempty"`
	ResetsAt         string   `json:"resets_at,omitempty"`
	Scope            string   `json:"scope,omitempty"`
}

// Prober reads one machine's credentials and asks each provider for its usage.
type Prober struct {
	Env *sysenv.Env
	// GOOS is the platform: on darwin Claude's credentials may be in the
	// Keychain.
	GOOS string
	// Proxy picks the proxy for the providers' usage APIs.
	Proxy func(*http.Request) (*url.URL, error)
	// HTTP, ClaudeURL and CopilotURL replace the live usage endpoints when set.
	HTTP       *http.Client
	ClaudeURL  string
	CopilotURL string
}

const (
	defaultClaudeURL  = "https://api.anthropic.com/api/oauth/usage"
	defaultCopilotURL = "https://api.github.com/copilot_internal/user"

	httpTimeout = 8 * time.Second
	// agy signs in and starts before it answers: about 30 s on a loaded host after
	// a quiet spell, 2 s right after. The daemon allows the whole reading 45 s.
	agyTimeout = 40 * time.Second
)

// Collect probes every provider at once. A provider that is missing, logged
// out or unreachable is reported as such. With noNetwork only the local
// credentials are read.
func (p *Prober) Collect(ctx context.Context, host string, now time.Time, noNetwork bool) *Report {
	report := &Report{Host: host, CheckedAt: now.UTC().Format(time.RFC3339)}
	var wg sync.WaitGroup
	wg.Go(func() { report.Claude = p.probeClaude(ctx, now, noNetwork) })
	wg.Go(func() { report.Antigravity = p.probeAntigravity(ctx, noNetwork) })
	wg.Go(func() { report.Copilot = p.probeCopilot(ctx, noNetwork) })
	wg.Wait()
	return report
}

// get reads one usage endpoint, at most 1 MiB of it.
func (p *Prober) get(ctx context.Context, url string, header map[string]string) (int, []byte, error) {
	ctx, cancel := context.WithTimeout(ctx, httpTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return 0, nil, err
	}
	for name, value := range header {
		req.Header.Set(name, value)
	}
	client := p.HTTP
	if client == nil {
		client = &http.Client{Timeout: httpTimeout, Transport: &http.Transport{Proxy: p.Proxy}}
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return resp.StatusCode, body, err
}

func statusFromWindows(windows []Window, lowThreshold float64) string {
	status := "ok"
	for _, w := range windows {
		if w.RemainingPercent == nil {
			continue
		}
		if *w.RemainingPercent <= 0 {
			return "exhausted"
		}
		if *w.RemainingPercent <= lowThreshold {
			status = "low"
		}
	}
	return status
}

func round1(v float64) float64 {
	return math.Round(v*10) / 10
}

func clampPercent(v float64) float64 {
	if v < 0 {
		return 0
	}
	if v > 100 {
		return 100
	}
	return v
}

func normalizeUTC(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "2006-01-02"} {
		if t, err := time.Parse(layout, raw); err == nil {
			return t.UTC().Format(time.RFC3339)
		}
	}
	return raw
}

func extractJSONObject(b []byte) []byte {
	start := bytes.IndexByte(b, '{')
	end := bytes.LastIndexByte(b, '}')
	if start < 0 || end <= start {
		return nil
	}
	return b[start : end+1]
}

func looksUnauthenticated(msg string) bool {
	lower := strings.ToLower(msg)
	for _, needle := range []string{"unauthenticated", "not logged in", "not authenticated", "login required", "sign in", "unauthorized"} {
		if strings.Contains(lower, needle) {
			return true
		}
	}
	return false
}

func httpStatusError(code int, body []byte) string {
	snippet := clipLine(string(body), 160)
	if snippet == "" {
		return fmt.Sprintf("HTTP %d", code)
	}
	return fmt.Sprintf("HTTP %d: %s", code, snippet)
}

func clipLine(s string, maxLen int) string {
	s = strings.Join(strings.Fields(s), " ")
	if len(s) <= maxLen {
		return s
	}
	return strings.ToValidUTF8(s[:maxLen], "") + "..."
}
