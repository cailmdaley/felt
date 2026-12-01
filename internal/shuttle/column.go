package shuttle

import (
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"gopkg.in/yaml.v3"
)

// TemperedKey is the top-level frontmatter key holding the human review
// verdict: true tempered, false discarded, absent awaiting review.
const TemperedKey = "tempered"

// Tempered returns the fiber's review verdict, nil when it has none.
func Tempered(f *felt.Felt) *bool {
	node, ok := f.ExtraFields[TemperedKey]
	if !ok || node == nil || node.Kind != yaml.ScalarNode {
		return nil
	}
	var v bool
	if err := node.Decode(&v); err != nil {
		return nil
	}
	return &v
}

// Verdict names a closed fiber's review verdict ("tempered" or "discarded"),
// or "" when it has none.
func Verdict(f *felt.Felt) string {
	if f.Status != felt.StatusClosed {
		return ""
	}
	switch v := Tempered(f); {
	case v == nil:
		return ""
	case *v:
		return "tempered"
	default:
		return "discarded"
	}
}

// Column is the Desk column a constitution sits in: drafts, in_flight,
// awaiting_review, orchestrator_review, tempered, discarded, resting (a draft
// put down, or a standing constitution between firings or with its schedule
// paused) or roles (a seat at rest, or an armed seat with a pulse between
// sessions). A closed constitution without a verdict
// awaits the human's review when it is top-level or marked for review
// (block.Review); an unmarked thread is its orchestrator's to review, and a
// closed constitution whose live worker launched after it closed
// (LaunchedAfterClose) is in flight until that worker ends. An armed
// standing constitution whose last run asked a question waits in flight, on
// the human's turn, as does an armed pulsed seat whose session asked one.
// live is whether its worker runs; today is the civil day a
// due date is read against.
// The daemon, which holds the live runtime, serves the same column on every
// board row (Shuttle.Lifecycle.column/3); daemon/test/fixtures/columns holds
// the two equal.
func Column(f *felt.Felt, block *Block, live bool, today time.Time) string {
	if f.Status == felt.StatusClosed && !(live && LaunchedAfterClose(f)) {
		if verdict := Verdict(f); verdict != "" {
			return verdict
		}
		if block.ThreadParent != nil && block.Review == nil {
			return "orchestrator_review"
		}
		return "awaiting_review"
	}
	asking := f.Status == felt.StatusActive && block.Ask != nil && strings.TrimSpace(block.Ask.Text) != ""
	switch {
	case live:
		return "in_flight"
	case block.Seat && block.Role != "" && (f.Status != felt.StatusActive || block.Kind == "standing" || (block.Pulse != nil && !asking)):
		return "roles"
	case block.Kind == "standing" && !asking:
		return "resting"
	case f.Status == felt.StatusActive:
		return "in_flight"
	case stashed(f, today):
		return "resting"
	default:
		return "drafts"
	}
}

// LaunchedAfterClose reports whether a closed fiber's current worker launched
// after it closed: a past session the human resumed on the card. The close
// that first stamped closed_at ends the worker it found running; one launched
// after that stamp leaves the card closed and runs until the human ends it,
// and closing the card again keeps the stamp.
func LaunchedAfterClose(f *felt.Felt) bool {
	dispatched := DispatchedAt(f)
	return f.Status == felt.StatusClosed && f.ClosedAt != nil && !dispatched.IsZero() &&
		dispatched.After(*f.ClosedAt)
}

// DispatchedAt is the current worker's launch stamp (shuttle.runtime.dispatched_at),
// zero when none is recorded.
func DispatchedAt(f *felt.Felt) time.Time {
	runtime := felt.MappingValueNode(f.ExtraFields[FacetKey], RuntimeKey)
	stamp := felt.MappingValueNode(runtime, "dispatched_at")
	if stamp == nil {
		return time.Time{}
	}
	return RuntimeTimestamp(stamp.Value)
}

// stashed reports a fiber put down (horizon: stashed) that no due day which
// has come pulls back onto the desk.
func stashed(f *felt.Felt, today time.Time) bool {
	node, ok := f.ExtraFields["horizon"]
	if !ok || node == nil || node.Kind != yaml.ScalarNode || node.Value != "stashed" {
		return false
	}
	return f.Due == nil || f.Due.UTC().Format(time.DateOnly) > today.Format(time.DateOnly)
}
