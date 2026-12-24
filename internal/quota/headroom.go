package quota

import (
	"strings"
	"time"
)

// Headroom is what is left of the subscription one agent spends.
type Headroom struct {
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
	h := Headroom{Pace: 1}
	measured := false
	for _, w := range r.windows(cli, provider, model) {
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

// windows bound the allowance an agent spends; none when nobody can read it, as
// for a Google plan used from Pi, which spends a monthly allowance apart from
// Antigravity's.
func (r *Report) windows(cli, provider, model string) []Window {
	if r == nil {
		return nil
	}
	model = strings.ToLower(model)
	switch {
	case cli == "claude" && r.Claude != nil:
		var out []Window
		for _, w := range r.Claude.Windows {
			if w.Scope == "" || strings.Contains(model, strings.ToLower(w.Scope)) {
				out = append(out, w)
			}
		}
		return out
	case provider == "github-copilot" && r.Copilot != nil:
		return []Window{{Window: "monthly", RemainingPercent: r.Copilot.RemainingPercent, ResetsAt: r.Copilot.ResetsAt}}
	case cli == "antigravity" && r.Antigravity != nil:
		// Antigravity meters Gemini apart from the other makers' models.
		key := "claude_gpt"
		if strings.HasPrefix(model, "gemini") {
			key = "gemini"
		}
		for _, g := range r.Antigravity.Groups {
			if g.Key == key {
				return g.Windows
			}
		}
	}
	return nil
}
