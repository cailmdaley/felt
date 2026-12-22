package feltcli

import (
	"fmt"
	"slices"
	"strings"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/spf13/cobra"
)

func (a *app) rmCmd() *cobra.Command {
	command := &cobra.Command{
		Use:   "rm <id>",
		Short: "Delete a fiber",
		Long: `Deletes the fiber's file. Nested fibers are not removed: they keep their ids
under a directory that no longer has a fiber of its own. Links to the deleted
fiber are left broken, and the output names each fiber that holds one.

rm never acts on a guess. An id that resolves only by its last segment or as a
prefix completion is refused, naming the fiber it would have reached; exact
ids, scope-relative paths, unique bare slugs, and correct partial paths are
not guesses.`,
		Example: `  felt show analysis/scratch --citations   # the fibers whose links would break
  felt rm analysis/scratch`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			storage, root, err := felt.RequireStore(a.env, a.dir)
			if err != nil {
				return err
			}
			scopeID := felt.CommandScope(a.env, root, a.dir)

			// An id that names a fiber in the enclosing store is deleted there,
			// and the output says where — a cross-store deletion is never silent.
			target, err := felt.ResolveExactRef(storage, scopeID, args[0])
			if err != nil {
				return err
			}

			// Read before the fiber goes: a link to nothing resolves to nothing. A
			// store that cannot be scanned does not stop the deletion.
			citations, consumers, scanErr := target.Storage.ScanRelationshipsAcrossStore(target.ID)

			if err := target.Storage.Delete(target.ID); err != nil {
				return err
			}

			// Deletion records nothing: every read walks the markdown tree, so a
			// removed fiber is observable as absence. Git history of .felt/
			// captures the deletion if archaeology is needed.

			fmt.Fprintf(a.env.Stdout, "Deleted %s%s\n", target.ID, target.Location())
			if scanErr != nil {
				fmt.Fprintf(a.env.Stderr, "warning: links to it were not checked: %v\n", scanErr)
			}
			var broken []string
			for _, citation := range citations {
				broken = append(broken, citation.SourceID)
			}
			for _, consumer := range consumers {
				broken = append(broken, consumer.SourceID)
			}
			slices.Sort(broken)
			broken = slices.DeleteFunc(slices.Compact(broken), func(id string) bool { return id == target.ID })
			if len(broken) > 0 {
				fmt.Fprintf(a.env.Stdout, "Broken links to it remain in:\n  %s\n", strings.Join(broken, "\n  "))
			}
			return nil
		},
	}
	command.GroupID = groupFibers
	return command
}
