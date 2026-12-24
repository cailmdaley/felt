package quota

import (
	"strings"
	"time"
)

// Headroom is what is left of the subscription one agent spends.
type Headroom struct {
	// Pool names the allowance. Agents with one pool spend the same one,
	// whichever harness runs them.
	Pool string
	// Pace is the share left over the share of the period left: 1 is spending
	// evenly up to the reset, 2 is twice as much left as that. An allowance
	// nobody could read counts as on pace.
	Pace float64
	// UsedUp is true when some window has nearly nothing left.
	UsedUp bool
}

const (
	// usedUpPercent is what a window may have left and still count as used up:
	// a session started on less stops partway.
	usedUpPercent = 5
	// minPeriodLeft keeps the pace of a window about to reset finite.
	minPeriodLeft = 0.05
)

// periods are the lengths of the windows that pace is measured over. A shorter
// window only says whether the allowance is used up for now.
var periods = map[string]time.Duration{
	"weekly":  7 * 24 * time.Hour,
	"monthly": 30 * 24 * time.Hour,
}

// Headroom is what r says is left for an agent of this cli, provider and model.
// A nil report, or one without that subscription, reads as on pace.
func (r *Report) Headroom(cli, provider, model string, now time.Time) Headroom {
	pool, windows := r.windows(cli, provider, model)
	h := Headroom{Pool: pool, Pace: 1}
	measured := false
	for _, w := range windows {
		if w.RemainingPercent == nil {
			continue
		}
		left := *w.RemainingPercent
		resets, err := time.Parse(time.RFC3339, w.ResetsAt)
		if err == nil && !resets.After(now) {
			continue // The window has reset since it was read.
		}
		if left <= usedUpPercent {
			h.UsedUp = true
		}
		period, long := periods[w.Window]
		if !long {
			continue
		}
		share := 1.0
		if err == nil {
			share = min(1, max(minPeriodLeft, float64(resets.Sub(now))/float64(period)))
		}
		if pace := left / 100 / share; !measured || pace < h.Pace {
			h.Pace, measured = pace, true
		}
	}
	return h
}

// windows are the pool an agent spends and the windows that bound it.
func (r *Report) windows(cli, provider, model string) (string, []Window) {
	model = strings.ToLower(model)
	switch {
	case cli == "claude":
		if r == nil || r.Claude == nil {
			return "claude", nil
		}
		var out []Window
		for _, w := range r.Claude.Windows {
			if w.Scope == "" || strings.Contains(model, strings.ToLower(w.Scope)) {
				out = append(out, w)
			}
		}
		return "claude", out
	case provider == "github-copilot":
		if r == nil || r.Copilot == nil {
			return "copilot", nil
		}
		return "copilot", []Window{{Window: "monthly", RemainingPercent: r.Copilot.RemainingPercent, ResetsAt: r.Copilot.ResetsAt}}
	case cli == "antigravity" || strings.HasPrefix(provider, "google"):
		// Google's plan meters Gemini apart from the other makers' models.
		key := "claude_gpt"
		if strings.HasPrefix(model, "gemini") {
			key = "gemini"
		}
		if r != nil && r.Antigravity != nil {
			for _, g := range r.Antigravity.Groups {
				if g.Key == key {
					return "google/" + key, g.Windows
				}
			}
		}
		return "google/" + key, nil
	}
	return cli + "/" + provider, nil
}
