package shuttlecli

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/spf13/cobra"
)

const (
	defaultClaudeUsageURL  = "https://api.anthropic.com/api/oauth/usage"
	defaultCopilotUsageURL = "https://api.github.com/copilot_internal/user"

	quotaHTTPTimeout = 8 * time.Second
	quotaAgyTimeout  = 15 * time.Second
)

// QuotaReport is the structured output of `shuttle quota --json`.
type QuotaReport struct {
	Host        string            `json:"host"`
	CheckedAt   string            `json:"checked_at"`
	Claude      *ClaudeQuota      `json:"claude"`
	Antigravity *AntigravityQuota `json:"antigravity"`
	Copilot     *CopilotQuota     `json:"copilot"`
}

// QuotaWindow describes one rate-limit window (e.g. weekly or 5-hour).
type QuotaWindow struct {
	ID               string   `json:"id"`
	Name             string   `json:"name,omitempty"`
	Window           string   `json:"window"`
	RemainingPercent *float64 `json:"remaining_percent,omitempty"`
	UsedPercent      *float64 `json:"used_percent,omitempty"`
	ResetsAt         string   `json:"resets_at,omitempty"`
	Scope            string   `json:"scope,omitempty"`
}

// ClaudeQuota reports live Claude Max OAuth usage headroom.
type ClaudeQuota struct {
	Status        string        `json:"status"`
	Authenticated bool          `json:"authenticated"`
	Plan          string        `json:"plan,omitempty"`
	Windows       []QuotaWindow `json:"windows,omitempty"`
	Error         string        `json:"error,omitempty"`
}

// AntigravityGroup reports one Antigravity model family's quota buckets.
type AntigravityGroup struct {
	Key         string        `json:"key"`
	Name        string        `json:"name"`
	Description string        `json:"description,omitempty"`
	Status      string        `json:"status"`
	Windows     []QuotaWindow `json:"windows,omitempty"`
}

// AntigravityQuota reports live Antigravity usage from `agy usage --json`.
type AntigravityQuota struct {
	Status        string             `json:"status"`
	Authenticated bool               `json:"authenticated"`
	Groups        []AntigravityGroup `json:"groups,omitempty"`
	Error         string             `json:"error,omitempty"`
}

// CopilotQuota reports live GitHub Copilot premium-interaction headroom.
type CopilotQuota struct {
	Status           string   `json:"status"`
	Authenticated    bool     `json:"authenticated"`
	Plan             string   `json:"plan,omitempty"`
	Remaining        *float64 `json:"remaining,omitempty"`
	Entitlement      *float64 `json:"entitlement,omitempty"`
	Used             *float64 `json:"used,omitempty"`
	RemainingPercent *float64 `json:"remaining_percent,omitempty"`
	Unlimited        bool     `json:"unlimited,omitempty"`
	ResetsAt         string   `json:"resets_at,omitempty"`
	Error            string   `json:"error,omitempty"`
}

func (a *app) shuttleQuotaCmd() *cobra.Command {
	var noNetwork bool
	cmd := &cobra.Command{
		Use:   "quota",
		Short: "Report live subscription headroom across installed harnesses",
		Long: `Report live subscription headroom across the active harnesses installed on
this host: Claude Max (OAuth usage API), Antigravity (agy usage --json), and
GitHub Copilot (Pi auth credentials).

Each provider is probed concurrently; missing binaries, missing credentials, or
unreachable endpoints are reported cleanly without failing the command.
Pass --json for structured output or --no-network to inspect local auth only.`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			report := a.collectQuotaReport(cmd.Context(), noNetwork)
			if a.json {
				return a.outputJSON(report)
			}
			_, err := io.WriteString(a.env.Stdout, formatQuotaReport(report, a.eventNow().UTC()))
			return err
		},
	}
	cmd.Flags().BoolVar(&noNetwork, "no-network", false, "Skip live network and CLI usage probes; check local credentials only")
	return cmd
}

func (a *app) collectQuotaReport(ctx context.Context, noNetwork bool) *QuotaReport {
	if ctx == nil {
		ctx = context.Background()
	}
	now := a.eventNow().UTC()
	host, err := a.resolveOwnHost("")
	if err != nil {
		if raw, herr := a.osHostname(); herr == nil {
			host = normalizeHostname(raw)
		}
	}

	report := &QuotaReport{
		Host:      host,
		CheckedAt: now.Format(time.RFC3339),
	}

	var wg sync.WaitGroup
	wg.Add(3)
	go func() {
		defer wg.Done()
		report.Claude = a.probeClaudeQuota(ctx, noNetwork)
	}()
	go func() {
		defer wg.Done()
		report.Antigravity = a.probeAntigravityQuota(ctx, noNetwork)
	}()
	go func() {
		defer wg.Done()
		report.Copilot = a.probeCopilotQuota(ctx, noNetwork)
	}()
	wg.Wait()
	return report
}

func (a *app) quotaClient() *http.Client {
	if a.quotaHTTPClient != nil {
		return a.quotaHTTPClient
	}
	return &http.Client{
		Timeout: quotaHTTPTimeout,
		Transport: &http.Transport{
			Proxy: a.httpProxy,
		},
	}
}

func (a *app) claudeUsageEndpoint() string {
	if a.quotaClaudeURL != "" {
		return a.quotaClaudeURL
	}
	return defaultClaudeUsageURL
}

func (a *app) copilotUsageEndpoint() string {
	if a.quotaCopilotURL != "" {
		return a.quotaCopilotURL
	}
	return defaultCopilotUsageURL
}

// ── Claude Max ───────────────────────────────────────────────────────────────

type claudeCredentialsFile struct {
	ClaudeAiOauth *struct {
		AccessToken      string `json:"accessToken"`
		SubscriptionType string `json:"subscriptionType"`
		RateLimitTier    string `json:"rateLimitTier"`
	} `json:"claudeAiOauth"`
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

func (a *app) readClaudeCredentials(ctx context.Context) (token, plan string) {
	if raw := a.readClaudeCredentialsFile(); len(raw) > 0 {
		if tok, p := parseClaudeCredentials(raw); tok != "" {
			return tok, p
		}
	}
	if a.hostGOOS == "darwin" {
		if raw := a.readClaudeKeychain(ctx); len(raw) > 0 {
			if tok, p := parseClaudeCredentials(raw); tok != "" {
				return tok, p
			}
		}
	}
	return "", ""
}

func (a *app) readClaudeCredentialsFile() []byte {
	configDir := strings.TrimSpace(a.env.Getenv("CLAUDE_CONFIG_DIR"))
	if configDir == "" {
		home, err := a.env.UserHomeDir()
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

func (a *app) readClaudeKeychain(ctx context.Context) []byte {
	if _, err := a.env.LookPath("security"); err != nil {
		return nil
	}
	kctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	out, err := a.env.CommandContext(kctx, "security", "find-generic-password", "-s", "Claude Code-credentials", "-w").Output()
	if err != nil {
		return nil
	}
	return bytes.TrimSpace(out)
}

func parseClaudeCredentials(data []byte) (token, plan string) {
	var creds claudeCredentialsFile
	if err := json.Unmarshal(data, &creds); err != nil || creds.ClaudeAiOauth == nil {
		return "", ""
	}
	oauth := creds.ClaudeAiOauth
	token = strings.TrimSpace(oauth.AccessToken)
	plan = normalizeClaudePlan(oauth.RateLimitTier, oauth.SubscriptionType)
	return token, plan
}

func normalizeClaudePlan(tier, subType string) string {
	tier = strings.TrimSpace(tier)
	if tier != "" {
		return strings.TrimPrefix(tier, "default_claude_")
	}
	return strings.TrimSpace(subType)
}

func (a *app) probeClaudeQuota(ctx context.Context, noNetwork bool) *ClaudeQuota {
	token, plan := a.readClaudeCredentials(ctx)
	if token == "" {
		return &ClaudeQuota{Status: "unauthenticated", Authenticated: false}
	}
	if noNetwork {
		return &ClaudeQuota{Status: "offline", Authenticated: true, Plan: plan}
	}

	reqCtx, cancel := context.WithTimeout(ctx, quotaHTTPTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, a.claudeUsageEndpoint(), nil)
	if err != nil {
		return &ClaudeQuota{Status: "error", Authenticated: true, Plan: plan, Error: err.Error()}
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("anthropic-beta", "oauth-2025-04-20")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "claude-code/2.1.0")

	resp, err := a.quotaClient().Do(req)
	if err != nil {
		return &ClaudeQuota{Status: "error", Authenticated: true, Plan: plan, Error: err.Error()}
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return &ClaudeQuota{Status: "error", Authenticated: true, Plan: plan, Error: err.Error()}
	}
	if resp.StatusCode == http.StatusUnauthorized {
		return &ClaudeQuota{
			Status:        "unauthenticated",
			Authenticated: false,
			Plan:          plan,
			Error:         httpStatusError(resp.StatusCode, body),
		}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return &ClaudeQuota{
			Status:        "error",
			Authenticated: true,
			Plan:          plan,
			Error:         httpStatusError(resp.StatusCode, body),
		}
	}

	var payload claudeUsagePayload
	if err := json.Unmarshal(body, &payload); err != nil {
		return &ClaudeQuota{Status: "error", Authenticated: true, Plan: plan, Error: fmt.Sprintf("invalid JSON response: %v", err)}
	}

	windows := parseClaudeWindows(&payload)
	return &ClaudeQuota{
		Status:        claudeStatusFromWindows(windows),
		Authenticated: true,
		Plan:          plan,
		Windows:       windows,
	}
}

func parseClaudeWindows(p *claudeUsagePayload) []QuotaWindow {
	var windows []QuotaWindow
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
		windows = append(windows, QuotaWindow{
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

func claudeStatusFromWindows(windows []QuotaWindow) string {
	var primary []QuotaWindow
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

// ── Antigravity (`agy usage --json`) ─────────────────────────────────────────

type agyOnboardingFile struct {
	OnboardingComplete bool `json:"onboardingComplete"`
}

type agyUsageResponse struct {
	Status  string `json:"status"`
	Error   string `json:"error"`
	Command *struct {
		Name string `json:"name"`
		Data *struct {
			Groups []struct {
				Name        string `json:"name"`
				Description string `json:"description"`
				Buckets     []struct {
					ID                string   `json:"id"`
					Name              string   `json:"name"`
					Window            string   `json:"window"`
					RemainingFraction *float64 `json:"remaining_fraction"`
					ResetTime         string   `json:"reset_time"`
				} `json:"buckets"`
			} `json:"groups"`
		} `json:"data"`
	} `json:"command"`
}

func (a *app) agyOnboarded() bool {
	home, err := a.env.UserHomeDir()
	if err != nil {
		return false
	}
	data, err := os.ReadFile(filepath.Join(home, ".gemini", "antigravity-cli", "cache", "onboarding.json"))
	if err != nil {
		return false
	}
	var doc agyOnboardingFile
	return json.Unmarshal(data, &doc) == nil && doc.OnboardingComplete
}

func (a *app) probeAntigravityQuota(ctx context.Context, noNetwork bool) *AntigravityQuota {
	agyBin := strings.TrimSpace(a.env.Getenv("SHUTTLE_AGY_BIN"))
	if agyBin == "" {
		agyBin = "agy"
	}
	if _, err := a.env.LookPath(agyBin); err != nil {
		return &AntigravityQuota{
			Status:        "unavailable",
			Authenticated: false,
			Error:         fmt.Sprintf("%s not found on PATH", agyBin),
		}
	}
	onboarded := a.agyOnboarded()
	if noNetwork {
		if !onboarded {
			return &AntigravityQuota{Status: "unauthenticated", Authenticated: false}
		}
		return &AntigravityQuota{Status: "offline", Authenticated: true}
	}

	cmdCtx, cancel := context.WithTimeout(ctx, quotaAgyTimeout)
	defer cancel()
	cmd := a.env.CommandContext(cmdCtx, agyBin, "usage", "--json")
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	runErr := cmd.Run()

	rawJSON := extractJSONObject(stdout.Bytes())
	if runErr != nil && len(rawJSON) == 0 {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = strings.TrimSpace(stdout.String())
		}
		if msg == "" {
			msg = runErr.Error()
		}
		if !onboarded || looksUnauthenticated(msg) {
			return &AntigravityQuota{Status: "unauthenticated", Authenticated: false, Error: clipLine(msg, 180)}
		}
		return &AntigravityQuota{Status: "error", Authenticated: true, Error: clipLine(msg, 180)}
	}

	var resp agyUsageResponse
	if err := json.Unmarshal(rawJSON, &resp); err != nil {
		return &AntigravityQuota{
			Status:        "error",
			Authenticated: onboarded,
			Error:         fmt.Sprintf("invalid agy usage JSON: %v", err),
		}
	}
	if resp.Status != "" && !strings.EqualFold(resp.Status, "SUCCESS") {
		msg := strings.TrimSpace(resp.Error)
		if msg == "" {
			msg = fmt.Sprintf("agy usage returned status %q", resp.Status)
		}
		if !onboarded || looksUnauthenticated(msg) {
			return &AntigravityQuota{Status: "unauthenticated", Authenticated: false, Error: clipLine(msg, 180)}
		}
		return &AntigravityQuota{Status: "error", Authenticated: onboarded, Error: clipLine(msg, 180)}
	}
	if resp.Command == nil || resp.Command.Data == nil {
		return &AntigravityQuota{
			Status:        "error",
			Authenticated: onboarded,
			Error:         "agy usage response missing command.data.groups",
		}
	}

	groups := make([]AntigravityGroup, 0, len(resp.Command.Data.Groups))
	allExhausted := len(resp.Command.Data.Groups) > 0
	anyDegraded := false
	for _, g := range resp.Command.Data.Groups {
		windows := make([]QuotaWindow, 0, len(g.Buckets))
		for _, b := range g.Buckets {
			var remPtr, usedPtr *float64
			if b.RemainingFraction != nil {
				rem := clampPercent(round1(*b.RemainingFraction * 100))
				used := clampPercent(round1(100 - rem))
				remPtr = &rem
				usedPtr = &used
			}
			windows = append(windows, QuotaWindow{
				ID:               b.ID,
				Name:             b.Name,
				Window:           b.Window,
				RemainingPercent: remPtr,
				UsedPercent:      usedPtr,
				ResetsAt:         normalizeUTC(b.ResetTime),
			})
		}
		gStatus := statusFromWindows(windows, 15)
		if gStatus != "exhausted" {
			allExhausted = false
		}
		if gStatus == "low" || gStatus == "exhausted" {
			anyDegraded = true
		}
		groups = append(groups, AntigravityGroup{
			Key:         antigravityGroupKey(g.Name),
			Name:        g.Name,
			Description: g.Description,
			Status:      gStatus,
			Windows:     windows,
		})
	}

	overall := "ok"
	switch {
	case allExhausted:
		overall = "exhausted"
	case anyDegraded:
		overall = "low"
	}

	return &AntigravityQuota{
		Status:        overall,
		Authenticated: true,
		Groups:        groups,
	}
}

func antigravityGroupKey(name string) string {
	lower := strings.ToLower(strings.TrimSpace(name))
	switch {
	case strings.Contains(lower, "gemini"):
		return "gemini"
	case strings.Contains(lower, "claude") || strings.Contains(lower, "gpt"):
		return "claude_gpt"
	}
	var b strings.Builder
	prevUnderscore := false
	for _, r := range lower {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			prevUnderscore = false
		} else if !prevUnderscore && b.Len() > 0 {
			b.WriteByte('_')
			prevUnderscore = true
		}
	}
	return strings.TrimRight(b.String(), "_")
}

// ── GitHub Copilot ───────────────────────────────────────────────────────────

type piAuthEntry struct {
	Refresh string `json:"refresh"`
	Access  string `json:"access"`
}

type copilotUserPayload struct {
	CopilotPlan       string `json:"copilot_plan"`
	QuotaResetDateUTC string `json:"quota_reset_date_utc"`
	QuotaResetDate    string `json:"quota_reset_date"`
	QuotaSnapshots    *struct {
		PremiumInteractions *struct {
			Remaining        *float64 `json:"remaining"`
			QuotaRemaining   *float64 `json:"quota_remaining"`
			Entitlement      *float64 `json:"entitlement"`
			CreditsUsed      *float64 `json:"credits_used"`
			PercentRemaining *float64 `json:"percent_remaining"`
			Unlimited        bool     `json:"unlimited"`
		} `json:"premium_interactions"`
	} `json:"quota_snapshots"`
}

func (a *app) readCopilotToken() string {
	dir := strings.TrimSpace(a.env.Getenv("PI_CODING_AGENT_DIR"))
	if dir == "" {
		home, err := a.env.UserHomeDir()
		if err != nil {
			return ""
		}
		dir = filepath.Join(home, ".pi", "agent")
	}
	data, err := os.ReadFile(filepath.Join(dir, "auth.json"))
	if err != nil {
		return ""
	}
	var entries map[string]piAuthEntry
	if err := json.Unmarshal(data, &entries); err != nil {
		return ""
	}
	gc, ok := entries["github-copilot"]
	if !ok {
		return ""
	}
	if tok := strings.TrimSpace(gc.Refresh); tok != "" {
		return tok
	}
	return strings.TrimSpace(gc.Access)
}

func (a *app) probeCopilotQuota(ctx context.Context, noNetwork bool) *CopilotQuota {
	token := a.readCopilotToken()
	if token == "" {
		return &CopilotQuota{Status: "unauthenticated", Authenticated: false}
	}
	if noNetwork {
		return &CopilotQuota{Status: "offline", Authenticated: true}
	}

	reqCtx, cancel := context.WithTimeout(ctx, quotaHTTPTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, a.copilotUsageEndpoint(), nil)
	if err != nil {
		return &CopilotQuota{Status: "error", Authenticated: true, Error: err.Error()}
	}
	req.Header.Set("Authorization", "token "+token)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "GitHubCopilotChat/0.26.7")

	resp, err := a.quotaClient().Do(req)
	if err != nil {
		return &CopilotQuota{Status: "error", Authenticated: true, Error: err.Error()}
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return &CopilotQuota{Status: "error", Authenticated: true, Error: err.Error()}
	}
	if resp.StatusCode == http.StatusUnauthorized {
		return &CopilotQuota{
			Status:        "unauthenticated",
			Authenticated: false,
			Error:         httpStatusError(resp.StatusCode, body),
		}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return &CopilotQuota{
			Status:        "error",
			Authenticated: true,
			Error:         httpStatusError(resp.StatusCode, body),
		}
	}

	var payload copilotUserPayload
	if err := json.Unmarshal(body, &payload); err != nil {
		return &CopilotQuota{Status: "error", Authenticated: true, Error: fmt.Sprintf("invalid JSON response: %v", err)}
	}

	resetRaw := payload.QuotaResetDateUTC
	if resetRaw == "" {
		resetRaw = payload.QuotaResetDate
	}
	result := &CopilotQuota{
		Status:        "ok",
		Authenticated: true,
		Plan:          payload.CopilotPlan,
		ResetsAt:      normalizeUTC(resetRaw),
	}
	if payload.QuotaSnapshots != nil && payload.QuotaSnapshots.PremiumInteractions != nil {
		snap := payload.QuotaSnapshots.PremiumInteractions
		rem := snap.Remaining
		if rem == nil {
			rem = snap.QuotaRemaining
		}
		result.Remaining = rem
		result.Entitlement = snap.Entitlement
		result.Used = snap.CreditsUsed
		result.Unlimited = snap.Unlimited
		if snap.PercentRemaining != nil {
			pct := clampPercent(round1(*snap.PercentRemaining))
			result.RemainingPercent = &pct
		}
		if !snap.Unlimited {
			if (result.RemainingPercent != nil && *result.RemainingPercent <= 0) || (rem != nil && *rem <= 0) {
				result.Status = "exhausted"
			} else if result.RemainingPercent != nil && *result.RemainingPercent <= 20 {
				result.Status = "low"
			}
		}
	}
	return result
}

// ── Shared helpers & formatting ──────────────────────────────────────────────

func statusFromWindows(windows []QuotaWindow, lowThreshold float64) string {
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

func formatQuotaReport(r *QuotaReport, now time.Time) string {
	var b strings.Builder
	checked := r.CheckedAt
	if t, err := time.Parse(time.RFC3339, r.CheckedAt); err == nil {
		checked = t.UTC().Format("2006-01-02 15:04Z")
	}
	host := r.Host
	if host == "" {
		host = "local"
	}
	fmt.Fprintf(&b, "Subscription quotas on %s (%s)\n\n", host, checked)

	// 1. Claude Max
	if r.Claude != nil {
		c := r.Claude
		switch c.Status {
		case "unauthenticated":
			detail := "not logged in (claude auth login)"
			if c.Error != "" {
				detail = c.Error
			}
			fmt.Fprintf(&b, "%-17s %-13s %s\n", "Claude Max", "[unauth]", detail)
		case "offline":
			detail := "network skipped (--no-network)"
			if c.Plan != "" {
				detail = c.Plan + " · " + detail
			}
			fmt.Fprintf(&b, "%-17s %-13s %s\n", "Claude Max", "[offline]", detail)
		case "error":
			fmt.Fprintf(&b, "%-17s %-13s %s\n", "Claude Max", "[error]", c.Error)
		default:
			var parts []string
			if c.Plan != "" {
				parts = append(parts, c.Plan)
			}
			for _, w := range c.Windows {
				if w.Scope != "" {
					continue
				}
				parts = append(parts, formatClaudeWindow(w, now))
			}
			if len(parts) == 0 {
				parts = append(parts, "no active limit windows")
			}
			fmt.Fprintf(&b, "%-17s %-13s %s\n", "Claude Max", "["+c.Status+"]", strings.Join(parts, " · "))
		}
	}

	// 2. Antigravity
	if r.Antigravity != nil {
		ag := r.Antigravity
		switch ag.Status {
		case "unavailable":
			fmt.Fprintf(&b, "%-17s %-13s %s\n", "Antigravity", "[unavail]", ag.Error)
		case "unauthenticated":
			detail := "not logged in (agy login)"
			if ag.Error != "" {
				detail = ag.Error
			}
			fmt.Fprintf(&b, "%-17s %-13s %s\n", "Antigravity", "[unauth]", detail)
		case "offline":
			fmt.Fprintf(&b, "%-17s %-13s %s\n", "Antigravity", "[offline]", "network skipped (--no-network)")
		case "error":
			fmt.Fprintf(&b, "%-17s %-13s %s\n", "Antigravity", "[error]", ag.Error)
		default:
			if len(ag.Groups) == 0 {
				fmt.Fprintf(&b, "%-17s %-13s %s\n", "Antigravity", "["+ag.Status+"]", "no quota groups reported")
			}
			for _, g := range ag.Groups {
				label := antigravityDisplayLabel(g)
				var parts []string
				for _, w := range g.Windows {
					parts = append(parts, formatRemainingWindow(w, now))
				}
				fmt.Fprintf(&b, "%-17s %-13s %s\n", label, "["+g.Status+"]", strings.Join(parts, " · "))
			}
		}
	}

	// 3. GitHub Copilot
	if r.Copilot != nil {
		cp := r.Copilot
		switch cp.Status {
		case "unauthenticated":
			detail := "not logged in (~/.pi/agent/auth.json)"
			if cp.Error != "" {
				detail = cp.Error
			}
			fmt.Fprintf(&b, "%-17s %-13s %s\n", "GitHub Copilot", "[unauth]", detail)
		case "offline":
			fmt.Fprintf(&b, "%-17s %-13s %s\n", "GitHub Copilot", "[offline]", "network skipped (--no-network)")
		case "error":
			fmt.Fprintf(&b, "%-17s %-13s %s\n", "GitHub Copilot", "[error]", cp.Error)
		default:
			var detail string
			switch {
			case cp.Unlimited:
				detail = "unlimited"
				if cp.Plan != "" {
					detail = cp.Plan + " · unlimited"
				}
			case cp.Remaining != nil && cp.Entitlement != nil:
				pct := ""
				if cp.RemainingPercent != nil {
					pct = fmt.Sprintf(" (%.1f%%)", *cp.RemainingPercent)
				}
				detail = fmt.Sprintf("%s/%s premium left%s", formatNum(*cp.Remaining), formatNum(*cp.Entitlement), pct)
				if cp.ResetsAt != "" {
					detail += ", resets " + formatResetUTC(cp.ResetsAt, now)
				}
			case cp.RemainingPercent != nil:
				detail = fmt.Sprintf("%.1f%% remaining", *cp.RemainingPercent)
				if cp.ResetsAt != "" {
					detail += ", resets " + formatResetUTC(cp.ResetsAt, now)
				}
			default:
				detail = "no quota snapshot"
				if cp.Plan != "" {
					detail = cp.Plan + " · " + detail
				}
			}
			fmt.Fprintf(&b, "%-17s %-13s %s\n", "GitHub Copilot", "["+cp.Status+"]", detail)
		}
	}

	return b.String()
}

func antigravityDisplayLabel(g AntigravityGroup) string {
	switch g.Key {
	case "gemini":
		return "Agy · Gemini"
	case "claude_gpt":
		return "Agy · Claude/GPT"
	default:
		if len(g.Name) > 17 {
			return g.Name[:17]
		}
		return g.Name
	}
}

func formatClaudeWindow(w QuotaWindow, now time.Time) string {
	label := w.Window
	if label == "" {
		label = w.ID
	}
	var seg string
	if w.RemainingPercent != nil && w.UsedPercent != nil {
		seg = fmt.Sprintf("%s %.0f%% left (%.0f%% used", label, math.Round(*w.RemainingPercent), math.Round(*w.UsedPercent))
		if w.ResetsAt != "" {
			seg += ", resets " + formatResetUTC(w.ResetsAt, now)
		}
		seg += ")"
		return seg
	}
	return formatRemainingWindow(w, now)
}

func formatRemainingWindow(w QuotaWindow, now time.Time) string {
	label := w.Window
	if label == "" {
		label = w.ID
	}
	if w.RemainingPercent == nil {
		return label + " unknown"
	}
	seg := fmt.Sprintf("%s %.0f%% left", label, math.Round(*w.RemainingPercent))
	if w.ResetsAt != "" {
		seg += " (resets " + formatResetUTC(w.ResetsAt, now) + ")"
	}
	return seg
}

func formatResetUTC(rfc3339 string, now time.Time) string {
	t, err := time.Parse(time.RFC3339, rfc3339)
	if err != nil {
		return rfc3339
	}
	utc := t.UTC()
	stamp := utc.Format("2006-01-02T15:04Z")
	diff := utc.Sub(now)
	if diff <= 0 {
		return stamp
	}
	return fmt.Sprintf("%s, in %s", stamp, formatRelativeDuration(diff))
}

func formatRelativeDuration(d time.Duration) string {
	totalMins := int(math.Round(d.Minutes()))
	if totalMins < 1 {
		return "<1m"
	}
	days := totalMins / (24 * 60)
	remMins := totalMins % (24 * 60)
	hours := remMins / 60
	mins := remMins % 60
	switch {
	case days > 0 && hours > 0:
		return fmt.Sprintf("%dd%dh", days, hours)
	case days > 0:
		return fmt.Sprintf("%dd", days)
	case hours > 0:
		return fmt.Sprintf("%dh%02dm", hours, mins)
	default:
		return fmt.Sprintf("%dm", mins)
	}
}

func formatNum(v float64) string {
	if math.Trunc(v) == v {
		return strconv.FormatInt(int64(v), 10)
	}
	return strconv.FormatFloat(v, 'f', 1, 64)
}
