package feltcli

import (
	"fmt"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
)

// formatFeltTwoLine returns a felt in two-line format:
// Line 1: status icon + ID
// Line 2: indented name with metadata (tags)
//
// collapsed is the number of matching descendants folded into this line by the
// containment collapse (0 when nothing was folded). body is set for a hit whose
// query needed the fiber body: it marks the hit and prints the body line that
// matched under it. marks follow in brackets.
func formatFeltTwoLine(f *felt.Felt, collapsed int, body *bodyHit, marks ...string) string {
	icon := felt.StatusIcon(f.Status)

	line1 := fmt.Sprintf("%s %s\n", icon, f.ID)

	metaStr := tagSuffix(f)
	if collapsed > 0 {
		metaStr += fmt.Sprintf(" (+%d matching %s; -v to expand)", collapsed, felt.Pluralize(collapsed, "descendant", "descendants"))
	}
	if body != nil {
		metaStr += " [body]"
	}
	for _, mark := range marks {
		metaStr += " [" + mark + "]"
	}

	line2 := fmt.Sprintf("    %s%s\n", f.DisplayName(), metaStr)

	if body != nil {
		if line := body.line(); line != "" {
			line2 += "    > " + line + "\n"
		}
	}

	return line1 + line2
}

// touchedMark says when f was last touched.
func touchedMark(f *felt.Felt) string {
	at := f.RecencyAnchor()
	if at.IsZero() {
		return "undated"
	}
	return "touched " + at.Local().Format(time.DateOnly)
}

// tagSuffix renders what both two-line renderers append after the display
// name: the fiber's role as @<role>, then its tags in parentheses, each
// omitted when absent.
func tagSuffix(f *felt.Felt) string {
	var s string
	if f.Role != "" {
		s = " @" + f.Role
	}
	if len(f.Tags) > 0 {
		s += fmt.Sprintf(" (%s)", strings.Join(f.Tags, ", "))
	}
	return s
}
