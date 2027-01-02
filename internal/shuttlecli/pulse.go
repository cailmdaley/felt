package shuttlecli

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/spf13/cobra"
)

type pulseResponse struct {
	Host      string `json:"host"`
	CheckedAt int64  `json:"checked_at"`
	Hosts     struct {
		Up          int      `json:"up"`
		Total       int      `json:"total"`
		Skewed      []string `json:"skewed"`
		Unreachable []string `json:"unreachable"`
	} `json:"hosts"`
	Workers struct {
		Working            int `json:"working"`
		Idle               int `json:"idle"`
		Blocked            int `json:"blocked"`
		AwaitingReview     int `json:"awaiting_review"`
		OrchestratorReview int `json:"orchestrator_review"`
	} `json:"workers"`
	Attention struct {
		Asks    int `json:"asks"`
		Waiting int `json:"waiting"`
		Human6h int `json:"human_6h"`
		Total6h int `json:"total_6h"`
	} `json:"attention"`
	Fuel map[string]any `json:"fuel"`
}

func (a *app) pulseCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "pulse",
		Short: "Print a 4-line fleet pulse: hosts, workers, attention, and fuel",
		Long: `Queries GET /api/v1/pulse on the local Shuttle daemon and prints a compact
four-line summary of fleet health, live workers, human attention load, and
cached subscription fuel headroom. Pass --json for structured output.`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			endpoint, err := a.daemonEndpoint("/api/v1/pulse")
			if err != nil {
				return err
			}
			body, err := a.getDaemon(endpoint, daemonReadTimeout)
			if err != nil {
				return err
			}
			if a.json {
				_, err = a.env.Stdout.Write(body)
				return err
			}
			var p pulseResponse
			if err := json.Unmarshal(body, &p); err != nil {
				return fmt.Errorf("parsing pulse: %w", err)
			}
			fmt.Fprint(a.env.Stdout, formatPulse(p))
			return nil
		},
	}
}

func formatPulse(p pulseResponse) string {
	var hostNotes []string
	if len(p.Hosts.Unreachable) > 0 {
		hostNotes = append(hostNotes, fmt.Sprintf("%d down: %s", len(p.Hosts.Unreachable), strings.Join(p.Hosts.Unreachable, ", ")))
	}
	if len(p.Hosts.Skewed) > 0 {
		hostNotes = append(hostNotes, fmt.Sprintf("%d skewed: %s", len(p.Hosts.Skewed), strings.Join(p.Hosts.Skewed, ", ")))
	}
	hostLine := fmt.Sprintf("%d/%d up", p.Hosts.Up, p.Hosts.Total)
	if len(hostNotes) > 0 {
		hostLine += " (" + strings.Join(hostNotes, "; ") + ")"
	}
	workersLine := fmt.Sprintf("%d working · %d idle · %d blocked · %d awaiting review",
		p.Workers.Working, p.Workers.Idle, p.Workers.Blocked, p.Workers.AwaitingReview)
	if p.Workers.OrchestratorReview > 0 {
		workersLine += fmt.Sprintf(" (%d orch)", p.Workers.OrchestratorReview)
	}
	attentionLine := fmt.Sprintf("%d ask · %d waiting · %d/%d human signal (6h)",
		p.Attention.Asks, p.Attention.Waiting, p.Attention.Human6h, p.Attention.Total6h)
	fuelLine := formatPulseFuel(p.Fuel)
	return fmt.Sprintf("Hosts:     %s\nWorkers:   %s\nAttention: %s\nFuel:      %s\n",
		hostLine, workersLine, attentionLine, fuelLine)
}

func formatPulseFuel(fuel map[string]any) string {
	if len(fuel) == 0 {
		return "unavailable"
	}
	order := []string{"claude", "antigravity", "copilot"}
	parts := make([]string, 0, len(order))
	for _, name := range order {
		raw, ok := fuel[name]
		if !ok {
			continue
		}
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		if pct, ok := fuelRemainingPct(m); ok {
			parts = append(parts, fmt.Sprintf("%s %.0f%%", name, pct))
			continue
		}
		if status, ok := m["status"].(string); ok && status != "" {
			parts = append(parts, fmt.Sprintf("%s %s", name, status))
		}
	}
	if len(parts) == 0 {
		if msg, ok := fuel["error"].(string); ok && msg != "" {
			return msg
		}
		return "unavailable"
	}
	return strings.Join(parts, " · ")
}

func fuelRemainingPct(m map[string]any) (float64, bool) {
	for _, key := range []string{"remaining_pct", "remaining_percent", "min_remaining_pct"} {
		if v, ok := m[key].(float64); ok {
			return v, true
		}
	}
	if pct, ok := minWindowRemainingPct(m["windows"]); ok {
		return pct, true
	}
	if groups, ok := m["groups"].([]any); ok && len(groups) > 0 {
		for _, item := range groups {
			gm, ok := item.(map[string]any)
			if ok && gm["key"] == "gemini" {
				if pct, ok := minWindowRemainingPct(gm["windows"]); ok {
					return pct, true
				}
			}
		}
		minPct := -1.0
		for _, item := range groups {
			gm, ok := item.(map[string]any)
			if !ok {
				continue
			}
			if pct, ok := minWindowRemainingPct(gm["windows"]); ok && (minPct < 0 || pct < minPct) {
				minPct = pct
			}
		}
		if minPct >= 0 {
			return minPct, true
		}
	}
	return 0, false
}

func minWindowRemainingPct(raw any) (float64, bool) {
	windows, ok := raw.([]any)
	if !ok || len(windows) == 0 {
		return 0, false
	}
	minPrimary := -1.0
	minAll := -1.0
	for _, item := range windows {
		wm, ok := item.(map[string]any)
		if !ok {
			continue
		}
		pct, ok := wm["remaining_percent"].(float64)
		if !ok {
			pct, ok = wm["remaining_pct"].(float64)
		}
		if !ok {
			continue
		}
		if minAll < 0 || pct < minAll {
			minAll = pct
		}
		scope, _ := wm["scope"].(string)
		if strings.TrimSpace(scope) == "" && (minPrimary < 0 || pct < minPrimary) {
			minPrimary = pct
		}
	}
	if minPrimary >= 0 {
		return minPrimary, true
	}
	if minAll >= 0 {
		return minAll, true
	}
	return 0, false
}
