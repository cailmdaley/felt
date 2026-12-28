package shuttlecli

import (
	"fmt"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/shuttle"
	"github.com/spf13/cobra"
)

// thinking is `shuttle.thinking`: what a worker says it is working out, shown
// on its light on the Fleet Map. The newest words replace the last.
type thinking struct {
	Text   string `yaml:"text"`
	Unsure string `yaml:"unsure,omitempty"`
	At     string `yaml:"at"`
	// Session is whose words they are: they go out when another takes the fiber.
	Session string `yaml:"session,omitempty"`
}

func (a *app) thinkingCmd() *cobra.Command {
	var unsure, fiber string
	cmd := &cobra.Command{
		Use:   `thinking "<what you are trying to figure out>"`,
		Short: "Say what you are working out, on your light on the Fleet Map",
		Long: `The human points at a worker's light on the Fleet Map to see what it is
thinking, and can answer it there. Say what you are trying to figure out, and
with --unsure the choice you are least sure of, each in a sentence someone who
has not followed the work understands: name things as the field does, without
paths, ids or names coined along the way.

New words replace the last, so say it again when the question moves on. It asks
nothing of the human and changes no status; 'shuttle ask' does that.`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			var own []string
			if fiber != "" {
				own = []string{fiber}
			}
			own, err := a.implicitWorkerArgs(own)
			if err != nil {
				return err
			}
			words := thinking{Text: strings.Join(strings.Fields(args[0]), " "), Unsure: strings.Join(strings.Fields(unsure), " "), At: time.Now().UTC().Format(time.RFC3339Nano)}
			if words.Text == "" {
				return fmt.Errorf("say what you are trying to figure out")
			}
			f, st, _, ref, unlock, err := a.resolveOwnedShuttleFiber(own[0], "")
			if err != nil {
				return err
			}
			defer unlock()
			if err := a.ensureOwnedHere(f, own[0]); err != nil {
				return err
			}
			words.Session = shuttle.RuntimeString(f, "session_uuid")
			if err := shuttle.SetNodeField(f, "thinking", words); err != nil {
				return err
			}
			if err := a.writeFiber(st, f); err != nil {
				return fmt.Errorf("writing fiber: %w", err)
			}
			fmt.Fprintf(a.env.Stdout, "on the light of %s%s\n", f.ID, ref.Location())
			return nil
		},
	}
	cmd.Flags().StringVar(&unsure, "unsure", "", "The choice you are least sure of")
	cmd.Flags().StringVar(&fiber, "fiber", "", "The fiber whose light it is (default: the one you work on)")
	return cmd
}
