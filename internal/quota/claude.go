package quota

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Claude reports live Claude Max OAuth usage headroom.
type Claude struct {
	Status        string   `json:"status"`
	Authenticated bool     `json:"authenticated"`
	Plan          string   `json:"plan,omitempty"`
	Windows       []Window `json:"windows,omitempty"`
	Error         string   `json:"error,omitempty"`
}

type claudeCredentialsFile struct {
	ClaudeAiOauth *struct {
		AccessToken           string `json:"accessToken"`
		RefreshToken          string `json:"refreshToken"`
		ExpiresAt             int64  `json:"expiresAt"`
		RefreshTokenExpiresAt int64  `json:"refreshTokenExpiresAt"`
		SubscriptionType      string `json:"subscriptionType"`
		RateLimitTier         string `json:"rateLimitTier"`
	} `json:"claudeAiOauth"`
}

type claudeCredentials struct {
	token                 string
	refreshToken          string
	expiresAt             int64
	refreshTokenExpiresAt int64
	plan                  string
}

func (c claudeCredentials) hasValidRefreshToken(now time.Time) bool {
	if c.refreshToken == "" {
		return false
	}
	if c.refreshTokenExpiresAt <= 0 {
		return true
	}
	return now.UnixMilli() < c.refreshTokenExpiresAt
}

type claudeUsageWindowPayload struct {
	Utilization        *float64 `json:"utilization"`
	UtilizationPrecise *float64 `json:"utilization_precise"`
	ResetsAt           string   `json:"resets_at"`
}

type claudeUsagePayload struct {
	FiveHour       *claudeUsageWindowPayload `json:"five_hour"`
	SevenDay       *claudeUsageWindowPayload `json:"seven_day"`
	SevenDayOpus   *claudeUsageWindowPayload `json:"seven_day_opus"`
	SevenDaySonnet *claudeUsageWindowPayload `json:"seven_day_sonnet"`
	Limits         []struct {
		Kind           string   `json:"kind"`
		Group          string   `json:"group"`
		Percent        *float64 `json:"percent"`
		PercentPrecise *float64 `json:"percent_precise"`
		ResetsAt       string   `json:"resets_at"`
		ScopeKey       string   `json:"scope_key"`
		Scope          *struct {
			Model *struct {
				DisplayName string `json:"display_name"`
			} `json:"model"`
		} `json:"scope"`
	} `json:"limits"`
}

func (p *Prober) readClaudeCredentials(ctx context.Context) claudeCredentials {
	if raw := p.readClaudeCredentialsFile(); len(raw) > 0 {
		if creds := parseClaudeCredentials(raw); creds.token != "" {
			return creds
		}
	}
	if p.GOOS == "darwin" {
		if raw := p.readClaudeKeychain(ctx); len(raw) > 0 {
			if creds := parseClaudeCredentials(raw); creds.token != "" {
				return creds
			}
		}
	}
	return claudeCredentials{}
}

func (p *Prober) readClaudeCredentialsFile() []byte {
	configDir := strings.TrimSpace(p.Env.Getenv("CLAUDE_CONFIG_DIR"))
	if configDir == "" {
		home, err := p.Env.UserHomeDir()
		if err != nil {
			return nil
		}
		configDir = filepath.Join(home, ".claude")
	}
	data, err := os.ReadFile(filepath.Join(configDir, ".credentials.json"))
	if err != nil {
		return nil
	}
	return data
}

func (p *Prober) readClaudeKeychain(ctx context.Context) []byte {
	if _, err := p.Env.LookPath("security"); err != nil {
		return nil
	}
	kctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	out, err := p.Env.CommandContext(kctx, "security", "find-generic-password", "-s", "Claude Code-credentials", "-w").Output()
	if err != nil {
		return nil
	}
	return bytes.TrimSpace(out)
}

func parseClaudeCredentials(data []byte) claudeCredentials {
	var creds claudeCredentialsFile
	if err := json.Unmarshal(data, &creds); err != nil || creds.ClaudeAiOauth == nil {
		return claudeCredentials{}
	}
	oauth := creds.ClaudeAiOauth
	return claudeCredentials{
		token:                 strings.TrimSpace(oauth.AccessToken),
		refreshToken:          strings.TrimSpace(oauth.RefreshToken),
		expiresAt:             oauth.ExpiresAt,
		refreshTokenExpiresAt: oauth.RefreshTokenExpiresAt,
		plan:                  normalizeClaudePlan(oauth.RateLimitTier, oauth.SubscriptionType),
	}
}

func normalizeClaudePlan(tier, subType string) string {
	tier = strings.TrimSpace(tier)
	if tier != "" {
		return strings.TrimPrefix(tier, "default_claude_")
	}
	return strings.TrimSpace(subType)
}

func (p *Prober) probeClaude(ctx context.Context, now time.Time, noNetwork bool) *Claude {
	creds := p.readClaudeCredentials(ctx)
	if creds.token == "" {
		return &Claude{Status: "unauthenticated", Authenticated: false}
	}
	if noNetwork {
		return &Claude{Status: "offline", Authenticated: true, Plan: creds.plan}
	}

	code, body, err := p.get(ctx, cmp.Or(p.ClaudeURL, defaultClaudeURL), map[string]string{
		"Authorization":  "Bearer " + creds.token,
		"anthropic-beta": "oauth-2025-04-20",
		"Accept":         "application/json",
		"User-Agent":     "claude-code/2.1.0",
	})
	if err != nil {
		return &Claude{Status: "error", Authenticated: true, Plan: creds.plan, Error: err.Error()}
	}
	if code == http.StatusUnauthorized {
		// Short-lived OAuth access tokens expire on hosts with no recent Claude
		// session while the refresh token remains valid for weeks. Do not
		// rotate Claude Code's refresh token out from under it; report a stale
		// cached token instead of claiming the host is logged out.
		if creds.hasValidRefreshToken(now) && (creds.expiresAt <= 0 || now.UnixMilli() >= creds.expiresAt) {
			return &Claude{
				Status:        "error",
				Authenticated: true,
				Plan:          creds.plan,
				Error:         "cached OAuth access token expired (refresh token valid; refreshes on next claude run)",
			}
		}
		return &Claude{
			Status:        "unauthenticated",
			Authenticated: false,
			Plan:          creds.plan,
			Error:         httpStatusError(code, body),
		}
	}
	if code < 200 || code >= 300 {
		return &Claude{
			Status:        "error",
			Authenticated: true,
			Plan:          creds.plan,
			Error:         httpStatusError(code, body),
		}
	}

	var payload claudeUsagePayload
	if err := json.Unmarshal(body, &payload); err != nil {
		return &Claude{Status: "error", Authenticated: true, Plan: creds.plan, Error: fmt.Sprintf("invalid JSON response: %v", err)}
	}

	windows := parseClaudeWindows(&payload)
	return &Claude{
		Status:        claudeStatusFromWindows(windows),
		Authenticated: true,
		Plan:          creds.plan,
		Windows:       windows,
	}
}

func parseClaudeWindows(p *claudeUsagePayload) []Window {
	var windows []Window
	seen := map[string]bool{}
	add := func(id, name, window, scope string, used *float64, resetsAt string) {
		if used == nil {
			return
		}
		dedupKey := window + "|" + strings.ToLower(scope)
		if seen[dedupKey] {
			return
		}
		seen[dedupKey] = true
		u := clampPercent(round1(*used))
		r := clampPercent(round1(100 - u))
		windows = append(windows, Window{
			ID:               id,
			Name:             name,
			Window:           window,
			RemainingPercent: &r,
			UsedPercent:      &u,
			ResetsAt:         normalizeUTC(resetsAt),
			Scope:            scope,
		})
	}
	pickUsed := func(w *claudeUsageWindowPayload) *float64 {
		if w == nil {
			return nil
		}
		if w.UtilizationPrecise != nil {
			return w.UtilizationPrecise
		}
		return w.Utilization
	}

	if p.FiveHour != nil {
		add("five_hour", "Five Hour Limit", "5h", "", pickUsed(p.FiveHour), p.FiveHour.ResetsAt)
	}
	if p.SevenDay != nil {
		add("seven_day", "Weekly Limit", "weekly", "", pickUsed(p.SevenDay), p.SevenDay.ResetsAt)
	}
	if p.SevenDayOpus != nil {
		add("seven_day_opus", "Weekly Opus Limit", "weekly", "opus", pickUsed(p.SevenDayOpus), p.SevenDayOpus.ResetsAt)
	}
	if p.SevenDaySonnet != nil {
		add("seven_day_sonnet", "Weekly Sonnet Limit", "weekly", "sonnet", pickUsed(p.SevenDaySonnet), p.SevenDaySonnet.ResetsAt)
	}
	for _, lim := range p.Limits {
		used := lim.PercentPrecise
		if used == nil {
			used = lim.Percent
		}
		if used == nil {
			continue
		}
		window := normalizeWindowName(lim.Group, lim.Kind)
		scope := strings.TrimSpace(lim.ScopeKey)
		if scope == "" && lim.Scope != nil && lim.Scope.Model != nil {
			scope = strings.ToLower(strings.TrimSpace(lim.Scope.Model.DisplayName))
		}
		id := lim.Kind
		if scope != "" && !strings.Contains(strings.ToLower(id), strings.ToLower(scope)) {
			id = id + "_" + scope
		}
		if id == "" {
			id = window
		}
		add(id, "", window, scope, used, lim.ResetsAt)
	}
	return windows
}

func normalizeWindowName(group, kind string) string {
	g := strings.ToLower(strings.TrimSpace(group))
	k := strings.ToLower(strings.TrimSpace(kind))
	switch {
	case strings.Contains(g, "5h") || strings.Contains(g, "five_hour") || strings.Contains(k, "five_hour"):
		return "5h"
	case strings.Contains(g, "week") || strings.Contains(g, "seven_day") || strings.Contains(k, "weekly") || strings.Contains(k, "seven_day"):
		return "weekly"
	case g != "":
		return g
	default:
		return k
	}
}

func claudeStatusFromWindows(windows []Window) string {
	var primary []Window
	for _, w := range windows {
		if w.Scope == "" {
			primary = append(primary, w)
		}
	}
	if len(primary) == 0 {
		primary = windows
	}
	return statusFromWindows(primary, 15)
}
