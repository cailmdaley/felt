package quota

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

// Copilot reports live GitHub Copilot premium-interaction headroom.
type Copilot struct {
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

func (p *Prober) readCopilotToken() string {
	dir := strings.TrimSpace(p.Env.Getenv("PI_CODING_AGENT_DIR"))
	if dir == "" {
		home, err := p.Env.UserHomeDir()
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

func (p *Prober) probeCopilot(ctx context.Context, noNetwork bool) *Copilot {
	token := p.readCopilotToken()
	if token == "" {
		return &Copilot{Status: "unauthenticated", Authenticated: false}
	}
	if noNetwork {
		return &Copilot{Status: "offline", Authenticated: true}
	}

	code, body, err := p.get(ctx, cmp.Or(p.CopilotURL, defaultCopilotURL), map[string]string{
		"Authorization": "token " + token,
		"Accept":        "application/json",
		"User-Agent":    "GitHubCopilotChat/0.26.7",
	})
	if err != nil {
		return &Copilot{Status: "error", Authenticated: true, Error: err.Error()}
	}
	if code == http.StatusUnauthorized {
		return &Copilot{
			Status:        "unauthenticated",
			Authenticated: false,
			Error:         httpStatusError(code, body),
		}
	}
	if code < 200 || code >= 300 {
		return &Copilot{
			Status:        "error",
			Authenticated: true,
			Error:         httpStatusError(code, body),
		}
	}

	var payload copilotUserPayload
	if err := json.Unmarshal(body, &payload); err != nil {
		return &Copilot{Status: "error", Authenticated: true, Error: fmt.Sprintf("invalid JSON response: %v", err)}
	}

	resetRaw := payload.QuotaResetDateUTC
	if resetRaw == "" {
		resetRaw = payload.QuotaResetDate
	}
	result := &Copilot{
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
