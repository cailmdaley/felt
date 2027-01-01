package shuttlecli

import "github.com/spf13/cobra"

// channelsCmd writes the board records behind the human's Channels view:
// `dismissed` sets a channel aside, hides or shows it, unpins it, or clears a
// worker's line in it, or marks a channel or a line read; `pinned` keeps it
// listed; `ordered` holds the human's order of the rail.
func (a *app) channelsCmd() *cobra.Command {
	cmd := &cobra.Command{Use: "channels", Short: "Manage the human's channels"}
	record := func(kind, use, short string, count cobra.PositionalArgs) *cobra.Command {
		var fiber string
		verb := &cobra.Command{
			Use: use, Short: short, Args: count,
			RunE: func(cmd *cobra.Command, args []string) error {
				for _, key := range args {
					if err := a.appendBoard(boardRecord{Kind: kind, Text: key, Fiber: fiber}); err != nil {
						return err
					}
				}
				return nil
			},
		}
		verb.Flags().StringVar(&fiber, "fiber", "", "Fiber uid the record names")
		return verb
	}
	cmd.AddCommand(
		record("dismissed", "dismiss <key>...", "Set a channel aside, hide or show it, unpin it, mark it or a line in it read, or clear a line in it, across the fleet", cobra.MinimumNArgs(1)),
		record("pinned", "pin <key>", "Pin a channel across the fleet; it lapses with the board's reach unless pinned again", cobra.ExactArgs(1)),
		&cobra.Command{
			Use: "order <key>...", Short: "Order the channels across the fleet; the newest order wins, and it lapses with the board's reach unless ordered again",
			Args: cobra.MinimumNArgs(1),
			RunE: func(cmd *cobra.Command, args []string) error {
				return a.appendBoard(boardRecord{Kind: "ordered", Keys: args})
			},
		},
	)
	return cmd
}
