package feltcli

import (
	"fmt"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/spf13/cobra"
)

func (a *app) storesCmd() *cobra.Command {
	command := &cobra.Command{
		Use:   "stores",
		Short: "List the stores this machine names",
		Long: `Lists each store named in git config: its name, its directory, and whether it is
on this machine. A named store is reached from any other as store:path, in
commands (felt show pando:cmbx/covariance) and in links
([[pando:cmbx/covariance]], inputs.from). The git config key
felt.store.<name> holds a store's directory; set it globally, so every
repository on the machine sees the same names. Names are part of the links, so
everyone who holds a store uses the same one.
Naming a store lets felt read it and grants nothing else.`,
		Example: `  felt stores`,
		Args:    cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			storage, _, err := felt.RequireStore(a.env, a.dir)
			if err != nil {
				return err
			}
			stores := storage.RegisteredStores()
			if a.json {
				return a.outputJSON(stores)
			}
			if len(stores) == 0 {
				fmt.Fprintln(a.env.Stdout, "No named stores: name one with `git config --global felt.store.<name> <dir>`")
			}
			for _, store := range stores {
				note := ""
				if !store.Mounted {
					note = "\t(not on this machine)"
				}
				fmt.Fprintf(a.env.Stdout, "%s\t%s%s\n", store.Name, store.Dir, note)
			}
			return nil
		},
	}
	command.GroupID = groupStore
	return command
}
