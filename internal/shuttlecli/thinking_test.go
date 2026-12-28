package shuttlecli

import (
	"testing"

	"github.com/cailmdaley/felt/internal/shuttle"
)

// The words are the worker's own, the newest stand alone, and a rewrite of the
// block's configuration leaves them be.
func TestThinkingIsReplacedAndOutlivesConfiguration(t *testing.T) {
	dir, st := newStore(t)
	seedShuttleRole(t, st, "f", "active", oneshot(), nil)
	run := func(args ...string) {
		t.Helper()
		if out, err := runCommand(t, dir, args...); err != nil {
			t.Fatalf("%v: %v\n%s", args, err, out)
		}
	}
	run("thinking", "Why the two\n fits differ", "--unsure", "which one to trust", "--fiber", "f")
	run("thinking", "Whether the mask does it", "--fiber", "f")
	run("set", "f", "channel=ops", "--local")
	var got struct {
		Thinking map[string]string `yaml:"thinking"`
	}
	f := mustRead(t, st, "f")
	if err := f.ExtraFields[shuttle.FacetKey].Decode(&got); err != nil {
		t.Fatal(err)
	}
	if got.Thinking["text"] != "Whether the mask does it" || got.Thinking["unsure"] != "" || got.Thinking["at"] == "" {
		t.Fatalf("thinking=%v", got.Thinking)
	}
	if _, err := runCommand(t, dir, "thinking", "  ", "--fiber", "f"); err == nil {
		t.Fatal("accepted no words")
	}
}
