package quota

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// AntigravityGroup reports one Antigravity model family's quota buckets.
type AntigravityGroup struct {
	Key         string   `json:"key"`
	Name        string   `json:"name"`
	Description string   `json:"description,omitempty"`
	Status      string   `json:"status"`
	Windows     []Window `json:"windows,omitempty"`
}

// Antigravity reports live Antigravity usage from `agy usage --json`.
type Antigravity struct {
	Status        string             `json:"status"`
	Authenticated bool               `json:"authenticated"`
	Groups        []AntigravityGroup `json:"groups,omitempty"`
	Error         string             `json:"error,omitempty"`
}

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

func (p *Prober) agyOnboarded() bool {
	home, err := p.Env.UserHomeDir()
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

func (p *Prober) probeAntigravity(ctx context.Context, noNetwork bool) *Antigravity {
	agyBin := strings.TrimSpace(p.Env.Getenv("SHUTTLE_AGY_BIN"))
	if agyBin == "" {
		agyBin = "agy"
	}
	if _, err := p.Env.LookPath(agyBin); err != nil {
		return &Antigravity{
			Status:        "unavailable",
			Authenticated: false,
			Error:         fmt.Sprintf("%s not found on PATH", agyBin),
		}
	}
	onboarded := p.agyOnboarded()
	if noNetwork {
		if !onboarded {
			return &Antigravity{Status: "unauthenticated", Authenticated: false}
		}
		return &Antigravity{Status: "offline", Authenticated: true}
	}

	cmdCtx, cancel := context.WithTimeout(ctx, agyTimeout)
	defer cancel()
	cmd := p.Env.CommandContext(cmdCtx, agyBin, "usage", "--json")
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
			return &Antigravity{Status: "unauthenticated", Authenticated: false, Error: clipLine(msg, 180)}
		}
		return &Antigravity{Status: "error", Authenticated: true, Error: clipLine(msg, 180)}
	}

	var resp agyUsageResponse
	if err := json.Unmarshal(rawJSON, &resp); err != nil {
		return &Antigravity{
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
			return &Antigravity{Status: "unauthenticated", Authenticated: false, Error: clipLine(msg, 180)}
		}
		return &Antigravity{Status: "error", Authenticated: onboarded, Error: clipLine(msg, 180)}
	}
	if resp.Command == nil || resp.Command.Data == nil {
		return &Antigravity{
			Status:        "error",
			Authenticated: onboarded,
			Error:         "agy usage response missing command.data.groups",
		}
	}

	groups := make([]AntigravityGroup, 0, len(resp.Command.Data.Groups))
	allExhausted := len(resp.Command.Data.Groups) > 0
	anyDegraded := false
	for _, g := range resp.Command.Data.Groups {
		windows := make([]Window, 0, len(g.Buckets))
		for _, b := range g.Buckets {
			var remPtr, usedPtr *float64
			if b.RemainingFraction != nil {
				rem := clampPercent(round1(*b.RemainingFraction * 100))
				used := clampPercent(round1(100 - rem))
				remPtr = &rem
				usedPtr = &used
			}
			windows = append(windows, Window{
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

	return &Antigravity{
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
