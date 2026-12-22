package feltcli

import (
	"fmt"
	"strconv"
	"strings"
	"time"
)

// ParseSince reads the value of a flag that names a moment: an age counted back
// from now, such as 30d or 12h, an ISO date, or an RFC3339 time.
func ParseSince(flag, value string, now time.Time) (time.Time, error) {
	for _, layout := range []string{time.RFC3339, time.DateOnly} {
		if at, err := time.Parse(layout, value); err == nil {
			return at.UTC(), nil
		}
	}
	age, err := time.ParseDuration(value)
	if count, isDays := strings.CutSuffix(value, "d"); isDays {
		// A duration holds about 106751 days.
		if days, dayErr := strconv.ParseUint(count, 10, 32); dayErr == nil && days <= 106751 {
			age, err = time.Duration(days)*24*time.Hour, nil
		}
	}
	if err != nil || age <= 0 {
		return time.Time{}, fmt.Errorf("invalid --%s %q: give an age such as 30d or 12h, an ISO date, or an RFC3339 time", flag, value)
	}
	return now.Add(-age).UTC(), nil
}
