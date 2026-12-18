package shuttlecli

import (
	"fmt"

	"github.com/cailmdaley/felt/internal/shuttle"
	"github.com/spf13/cobra"
)

// ---- uninstall -------------------------------------------------------------

func (a *app) uninstallShuttleCmd() *cobra.Command {
	uninstallShuttleCmd := &cobra.Command{
		Use:   "uninstall <fiber>",
		Short: "Remove the shuttle: block from a fiber",
		Long: `Removes the shuttle: block entirely. The fiber is left in place; the
daemon will no longer dispatch it. The fiber's status and tags are not changed,
and a live worker is left running.`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			f, st, ref, err := a.shuttleResolveFiberRef(args[0], true)
			if err != nil {
				return err
			}
			if !shuttle.HasFacet(f) {
				fmt.Fprintf(a.env.Stdout, "fiber %s has no shuttle: block (nothing to do)\n", args[0])
				return nil
			}
			f, unlock, err := lockAndReloadFiber(st, f)
			if err != nil {
				return err
			}
			defer unlock()
			block, ok, err := shuttle.BlockOf(f)
			if err != nil {
				return err
			}
			if !ok {
				fmt.Fprintf(a.env.Stdout, "fiber %s has no shuttle: block (nothing to do)\n", args[0])
				return nil
			}
			owner, err := a.routeOwnerForCommand(cmd, args, block.Host)
			if err != nil {
				return err
			}
			if routed, err := a.forwardLifecycleAction(cmd, args, owner, "uninstall", f, nil); routed || err != nil {
				return err
			}
			if err := a.ensureOwnedHere(f, args[0]); err != nil {
				return err
			}
			if err := f.SetExtraField(shuttle.FacetKey, nil); err != nil {
				return fmt.Errorf("removing shuttle block: %w", err)
			}
			if err := a.writeFiber(st, f); err != nil {
				return fmt.Errorf("removing shuttle block: %w", err)
			}
			fmt.Fprintf(a.env.Stdout, "uninstalled %s%s (shuttle: block removed)\n", args[0], ref.Location())
			return nil
		},
	}
	uninstallShuttleCmd.Flags().Bool("local", false, localFlagUsage)
	return uninstallShuttleCmd
}
