//go:build !darwin && !linux

package feltcli

import "time"

func hostBootTime() (time.Time, bool) {
	return time.Time{}, false
}
