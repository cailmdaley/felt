package quota

import (
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"
)

// Format renders the report for a terminal; now dates the resets.
func Format(r *Report, now time.Time) string {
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

func formatClaudeWindow(w Window, now time.Time) string {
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

func formatRemainingWindow(w Window, now time.Time) string {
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
