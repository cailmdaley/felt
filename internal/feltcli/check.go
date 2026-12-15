package feltcli

import (
	"fmt"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/spf13/cobra"
)

func (a *app) checkCmd() *cobra.Command {
	command := &cobra.Command{
		Use:   "check",
		Short: "Report broken links and store layout problems",
		Long: `Exits non-zero when it finds an error, under --json too. It reports:
  - fibers that fail to parse, which every other command skips
  - empty names
  - wikilinks and inputs.from ids that resolve to no fiber
  - store:path links that name no fiber in a named store this machine holds;
    links into any other store are counted in one info line per store
  - absent neighbors declared in the root fiber's neighbors: [store, ...]
    field: one info summary per unmounted neighbor, not broken-link errors
  - a link whose path names no fiber but whose last segment does (a warning:
    it resolves only by that guess, which rm, nest, and unnest refuse)
  - legacy title and MyST anchor forms (felt migrate converts them)
  - a slug in both bare and nested form, and more than one bare .md at the
    .felt root
  - stray fiber files: a bare <dir>/<slug>.md with fiber frontmatter below the
    root, which belongs at <dir>/<slug>/<slug>.md (felt migrate folds it)
  - two entries in one directory whose names differ only by case, on disk or
    in the git index (a case-insensitive filesystem can check out only one)
  - a fiber whose slug is outside the slug convention, lowercase letters and
    digits joined by single hyphens (a warning, naming the conforming form)`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			storage, _, err := felt.RequireStore(a.env, a.dir)
			if err != nil {
				return err
			}
			// The walk's own stderr warning about a file it skipped would duplicate
			// the issue CheckParseability raises below, and only one of the two
			// carries an exit code.
			storage.SilenceWalkWarnings()
			// Every check below walks the store; they share one walk.
			storage.MemoizeWalk()
			felts, err := storage.List()
			if err != nil {
				return err
			}

			// Parseability leads. Every other check runs over the fibers that
			// parsed, so an unparseable one is absent from their input entirely —
			// it would be reported by nothing at all if this didn't run, and it is
			// the most serious thing check can find: the fiber is gone from the
			// assemblage, not merely blemished.
			issues, err := felt.CheckParseability(storage)
			if err != nil {
				return err
			}
			strays, err := storage.StrayFibers()
			if err != nil {
				return err
			}
			relationshipIssues, err := storage.Check(felts, strays...)
			if err != nil {
				return err
			}
			issues = append(issues, relationshipIssues...)
			structureIssues, err := felt.CheckStructure(storage)
			if err != nil {
				return err
			}
			issues = append(issues, structureIssues...)
			caseIssues, err := felt.CheckCaseCollisions(a.env, storage)
			if err != nil {
				return err
			}
			issues = append(issues, caseIssues...)
			issues = append(issues, felt.CheckSlugConvention(felts)...)
			legacyIssues, err := felt.CheckLegacyFormat(storage)
			if err != nil {
				return err
			}
			issues = append(issues, legacyIssues...)
			errors := 0
			for _, issue := range issues {
				if issue.Level == felt.CheckLevelError {
					errors++
				}
			}
			if a.json {
				if err := a.outputJSON(issues); err != nil {
					return err
				}
			} else if len(issues) == 0 {
				fmt.Fprintln(a.env.Stdout, "Check OK")
			} else {
				for _, issue := range issues {
					fmt.Fprintln(a.env.Stdout, issue.String())
				}
			}
			if errors > 0 {
				return fmt.Errorf("check failed: %d error(s)", errors)
			}
			return nil
		},
	}
	command.GroupID = groupStore
	return command
}
