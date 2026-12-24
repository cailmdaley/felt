package shuttlecli

import (
	"fmt"
	"strings"

	"github.com/cailmdaley/felt/internal/messaging"
)

// holdForUnreadLines refuses, once per line, to end this session's own work
// while a line the human typed to it is still unread. Close and rest start no
// successor, so the line would wait in the inbox for a worker nobody has asked
// for; this worker is here, and holds the context the line is about. Showing
// the line delivers it, so the next try goes through even where the harness
// keeps it queued until the turn ends.
func (a *app) holdForUnreadLines(fiber string) error {
	harness, id := a.currentSession()
	if id == "" {
		return nil
	}
	f, _, _, err := a.shuttleResolveFiberRef(fiber, true)
	if err != nil || f.UID == "" || !a.isOwnFiber(f) {
		return nil
	}
	lines, err := messaging.TakeUnreadLines(a.env, messaging.FiberKey(f.UID), harness, id)
	if err != nil {
		fmt.Fprintf(a.env.Stderr, "warning: could not check for unread lines from the human: %v\n", err)
	}
	if len(lines) == 0 {
		return nil
	}
	var b strings.Builder
	for _, l := range lines {
		text := l.Text
		if text == "" {
			text = "(a message whose text the transcript does not record; it reaches you when this command returns)"
		}
		fmt.Fprintf(&b, "\n[from the human, typed at %s]\n%s\n", l.At.UTC().Format("15:04:05 UTC"), text)
	}
	return fmt.Errorf("%s is unchanged: the human wrote to you while you were working, and leaving now would leave it unanswered.\n%s\nAct on it, then run the command again if leaving is still right. The harness may show you the same words again", f.ID, b.String())
}
