package feltcli

import (
	"fmt"
	"strings"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/spf13/cobra"
)

func (a *app) addCmd() *cobra.Command {
	var addBody string
	var addStatus string
	var addDue string
	var addTags []string
	var addOutcome string
	var addRole string
	var addUID string
	var addTopLevel, addNamespace bool
	command := &cobra.Command{
		Use:   "add <slug> <name>",
		Short: "Create a fiber",
		Long: `Creates .felt/<slug>/<basename>.md and prints the new id. <name> is the
display name; the fiber has no status unless -s gives it one.

When <slug>'s parent path exists (a fiber, or a directory of fibers such as
roles/), the fiber lands exactly there. Otherwise a leading segment that is an
existing fiber's basename places <slug> under that fiber's parent: with
project/launch in the store, launch/log becomes project/launch/log (reported
on stderr). An ambiguous match aborts with the candidates; --top-level skips
resolution and uses <slug> as spelled. store:path creates the fiber in that
named store (felt stores lists them).

If the new name changes existing link resolution, a warning on stderr names
the affected references and their original targets. Resolve it on the spot:
write those links with full paths, or rename the new fiber.

Each path segment <slug> creates must follow the slug convention: lowercase
letters and digits joined by single hyphens. A non-conforming segment is
refused with its conforming form; segments that already exist are kept as they
are spelled. --uid carries a fiber from another store under its existing
intrinsic id and slug, which are not held to the convention. No segment may
start with a dot, with or without --uid.`,
		Example: `  felt add analysis/covariance "Covariance method" -s open
  felt add analysis/jackknife-bias "Jackknife bias" -o "negligible below 200 patches"`,
		Args: cobra.ExactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			root, err := felt.ProjectRoot(a.env, a.dir)
			if err != nil {
				return fmt.Errorf("not in a felt repository (run 'felt init' first)")
			}

			storage := felt.NewStorage(root)
			// Pull [bracketed] tags out of the slug so `felt add "[tag]name"` works
			extractedTags, cleanSlug := felt.ExtractTags(args[0])
			slugArg := args[0]
			printed := func(id string) string { return id }
			if named, ok, err := storeArg(storage, cleanSlug); err != nil {
				return err
			} else if ok {
				storage, cleanSlug, slugArg = named.Storage, named.ID, named.ID
				if named.Elsewhere {
					printed = func(id string) string { return felt.StoreRef(named.Store, id) }
				}
			}
			if addNamespace {
				storage = felt.NamespaceStorage(storage)
			}
			storage.MemoizeWalk()

			f, err := felt.New(cleanSlug, args[1])
			if err != nil {
				return err
			}
			for _, segment := range strings.Split(f.ID, "/") {
				if segment == "" || segment == "." || segment == ".." {
					return fmt.Errorf("slug %q must be a path inside the store", f.ID)
				}
				if strings.HasPrefix(segment, ".") {
					return fmt.Errorf("slug %q starts with \".\", which no segment may%s", segment, felt.ConformingHint(segment))
				}
			}
			if addUID != "" {
				if !felt.LooksLikeUID(addUID) {
					return fmt.Errorf("--uid must be a ULID, got %q", addUID)
				}
				f.UID = strings.ToUpper(addUID)
				// A UID is unique across every store felt find searches.
				existing, found, err := felt.FindUID(storage, f.UID)
				if err != nil {
					return err
				}
				if found {
					return fmt.Errorf("uid %s already belongs to %s", f.UID, existing)
				}
			}
			if addNamespace && f.ID != slugArg {
				return fmt.Errorf("--namespace requires a canonical path (got %q, canonical %q)", slugArg, f.ID)
			}
			if !addTopLevel && !addNamespace {
				felts, err := storage.ListMetadata()
				if err != nil {
					return err
				}
				ids := make([]string, len(felts))
				for i, existing := range felts {
					ids[i] = existing.ID
				}
				resolved, rewritten, err := felt.ResolveAddPath(f.ID, ids)
				if err != nil {
					return err
				}
				if rewritten {
					fmt.Fprintf(a.env.Stderr, "Resolved %s under %s\n", f.ID, resolved)
					f.ID = resolved
				}
			}
			// A carried fiber keeps the slug it already has.
			if addUID == "" {
				if err := storage.CheckNewSlugs(f.ID); err != nil {
					return err
				}
			}
			if err := storage.CheckAvailableID(f.ID); err != nil {
				return err
			}

			// Add extracted tags
			for _, tag := range extractedTags {
				f.AddTag(tag)
			}

			if addBody != "" {
				f.Body = addBody
			}
			if err := f.SetStatus(addStatus, f.CreatedAt); err != nil {
				return err
			}
			for _, tag := range splitListFlag(addTags) {
				f.AddTag(tag)
			}
			if addDue != "" {
				due, err := time.Parse("2006-01-02", addDue)
				if err != nil {
					return fmt.Errorf("invalid due date (use YYYY-MM-DD): %w", err)
				}
				f.Due = &due
			}
			if addOutcome != "" {
				f.SetOutcome(addOutcome, f.CreatedAt)
			}
			if err := f.SetRole(addRole); err != nil {
				return err
			}

			// Seed the durable recency anchor at creation time, so a fresh clone
			// orders a never-edited fiber by when it was born, not file mtime.
			f.Touch(f.CreatedAt)

			changes, warningErr := storage.CreationReferenceChanges(f.ID)
			if err := storage.Create(f); err != nil {
				return err
			}

			if warningErr != nil {
				fmt.Fprintf(a.env.Stderr, "Warning: could not inspect all existing references: %v\n", warningErr)
			}
			a.printReferenceChanges(changes)
			fmt.Fprintln(a.env.Stdout, printed(f.ID))
			// Open work with no outcome has tried nothing yet.
			if f.Outcome != "" || !(f.IsOpen() || f.IsActive()) {
				a.remindLines(storage, f, printed(f.ID))
			}
			return nil
		},
	}
	command.GroupID = groupFibers
	command.Flags().StringVarP(&addBody, "body", "b", "", "Body text")
	command.Flags().StringVarP(&addStatus, "status", "s", "", "Status (open, active, closed)")
	command.Flags().StringVarP(&addDue, "due", "D", "", "Due date (YYYY-MM-DD)")
	command.Flags().StringArrayVarP(&addTags, "tag", "t", nil, "Tag (repeatable or comma-separated)")
	command.Flags().StringVarP(&addOutcome, "outcome", "o", "", "Outcome: what was decided or learned")
	command.Flags().StringVarP(&addRole, "role", "R", "", "Who is responsible: <person>, or <office>/<person> (open work defaults to git config felt.person)")
	command.Flags().BoolVar(&addNamespace, "namespace", false, "Use the exact path relative to the enclosing store, independent of this project view")
	command.Flags().StringVar(&addUID, "uid", "", "Carry an existing fiber: give it this intrinsic id and keep its slug as spelled")
	command.Flags().BoolVar(&addTopLevel, "top-level", false, "Use <slug> as spelled; don't resolve it against existing fibers")
	return command
}
