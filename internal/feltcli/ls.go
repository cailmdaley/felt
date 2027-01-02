package feltcli

import (
	"fmt"
	"os"
	"path"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/sysenv"
	"github.com/spf13/cobra"
)

// listForOutput lists fibers the way the active output mode needs them: --json
// carries mod times, and a --has filter that only names frontmatter keys is
// pushed into the walk so unrelated fibers skip a full YAML parse.
func listForOutput(storage *felt.Storage, hasFields []string, jsonMode bool) ([]*felt.Felt, error) {
	return storage.ListMetadataHavingFrontmatterFields(frontmatterPrefilterFields(hasFields), jsonMode)
}

// listForSearch reads the fibers search may match, and names the files it ruled
// out without parsing.
func listForSearch(storage *felt.Storage, hasFields []string, jsonMode, includeBody bool, search lsSearch) (felts []*felt.Felt, ruledOut []string, err error) {
	mode := felt.ParseMetadataOnly
	if search.readsBodies() {
		mode = felt.ParseFull
	}
	if len(search.terms) > 0 && !search.regex && !search.parseAll {
		needExtra := jsonMode || len(search.hasFields) > 0 || len(search.anyFilters) > 0
		needAllBodies := jsonMode && includeBody
		return storage.ListMentioningWithOptions(search.terms, mode, jsonMode, needExtra, needAllBodies)
	}
	if mode == felt.ParseFull {
		felts, err = storage.ListHavingFrontmatterFields(frontmatterPrefilterFields(hasFields), jsonMode)
	} else {
		felts, err = listForOutput(storage, hasFields, jsonMode)
	}
	return felts, nil, err
}

// NewLsCmd builds the shared fiber-listing command for a Felt-compatible view.
// It reads the store through env and writes to the output stream its root
// command was given (the felt root sets it from env).
func NewLsCmd(env *sysenv.Env, view ViewOptions) *cobra.Command {
	var lsStatus string
	var lsTags []string
	var lsRecent int
	var lsBody bool
	var lsNoBody bool
	var lsExact bool
	var lsRegex bool
	var lsHasFields []string
	var lsAny []string
	var lsIDsFrom string
	var lsJSONFields []string
	var lsVerbose bool
	var lsPerson string
	var lsUnreadable bool
	var lsSince, lsBefore string
	var lsUntended bool
	command := &cobra.Command{
		Use:   "ls [query]",
		Short: "List and search fibers in this view",
		Long: `Bare ls lists the open and active fibers in this view, oldest first. A query
matches when every word in it occurs, as a case-insensitive substring, somewhere
in the name, outcome, extra frontmatter text, or id; exact matches on name, id,
or basename sort first. Plain queries search bodies by default, placing name/slug
hits before metadata hits and showing the line that matched under a
body-dependent hit; --no-body restores the metadata-only scope. --body is accepted for compatibility and includes bodies in
--json output. -r matches the whole query as one regular expression.

A filter (query, -t, --has-field, --ids-from) widens to every status and counts closed
matches in a trailing hint instead of printing them, unless -s names the
statuses.

Query matches under a matching ancestor fold into it with a count; -v lists
them flat. --json is neither folded nor stripped of closed matches.

Every listing shows everyone's work, each fiber's role (who answers for it)
as @<role> before its tags. --person <name> keeps only fibers whose role
names that person (the role's last segment).

--since 7d keeps the fibers touched in the last week, closed ones included,
latest first; --before 90d keeps those last touched longer ago, oldest first.
Both also take a date. A fiber is touched when felt writes it or an agent edits
it (its updated-at, else its created-at); a file date changed by git or a copy
does not count.

--untended lists the fibers nobody looks after, longest untouched first: not
closed, holding no fibers, linked from no other fiber, and untouched for 60
days, or since --before. It only lists them.

ls never leaves this view. When this .felt is mounted inside a larger store,
felt find searches the rest of it.`,
		Example: `  felt ls                                 open and active fibers
  felt ls --no-body covariance            search, metadata only
  felt ls -t rule: -s all                 every fiber with a rule:* tag
  felt ls --since 7d                      what changed this week
  felt ls --untended --before 120d        loose ends older than four months
  felt ls --json --json-field id,status   machine-readable, two fields`,
		Args: cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			storage, _, err := felt.RequireStore(env, view.directory())
			if err != nil {
				return err
			}
			out := env.Stdout
			query := ""
			if len(args) == 1 {
				query = plainQuery(args[0], lsRegex)
			}
			hasFields := splitListFlag(lsHasFields)
			anyFilters := splitListFlag(lsAny)
			jsonFields := splitListFlag(lsJSONFields)
			if len(jsonFields) > 0 && !view.jsonOutput() {
				return fmt.Errorf("--json-field requires --json")
			}
			if lsUnreadable && !view.jsonOutput() {
				return fmt.Errorf("--unreadable requires --json")
			}

			now := time.Now()
			var since, before time.Time
			if lsSince != "" {
				if since, err = ParseSince("since", lsSince, now); err != nil {
					return err
				}
			}
			if lsBefore != "" {
				if before, err = ParseSince("before", lsBefore, now); err != nil {
					return err
				}
			} else if lsUntended {
				before = now.Add(-felt.UntendedAfter)
			}
			dated := !since.IsZero() || !before.IsZero()

			// If any filter is active (tags, query, recent) and -s wasn't explicitly set,
			// widen to all statuses. Bare `ls` stays open+active (actionable view).
			statusExplicit := cmd.Flags().Changed("status")
			hasFilters := len(lsTags) > 0 || len(hasFields) > 0 || len(anyFilters) > 0 || query != "" || lsRecent > 0 || lsIDsFrom != "" || dated

			// A search widens past open+active so untracked fibers can match, but a
			// store accumulates far more closed work than live work and the closed
			// matches bury the live ones. They're counted and offered instead of
			// printed. -n and --since are exempt: what was recently finished is
			// part of what they ask for.
			suppressClosed := !statusExplicit && hasFilters && lsRecent == 0 && since.IsZero()

			search, err := compileSearch(query, lsStatus, !statusExplicit && hasFilters,
				lsTags, hasFields, anyFilters, lsExact, lsRegex, !lsNoBody, lsVerbose)
			if err != nil {
				return err
			}
			search.person = lsPerson
			search.parseAll = lsUnreadable
			var felts []*felt.Felt
			totalFelts := 0
			bodiesLoaded := false
			idOrder := map[string]int(nil)
			if lsIDsFrom == "" {
				prefilterFields := hasFields
				if len(anyFilters) > 0 {
					prefilterFields = nil
				}
				bodiesLoaded = search.readsBodies()
				if !bodiesLoaded && len(search.terms) == 0 && !search.regex && !search.parseAll {
					var statuses []string
					switch search.effectiveStatus {
					case "":
						statuses = []string{felt.StatusOpen, felt.StatusActive}
					case "all":
					default:
						statuses = []string{search.effectiveStatus}
					}
					felts, totalFelts, err = storage.ListMetadataMatching(frontmatterPrefilterFields(prefilterFields), statuses, view.jsonOutput())
				} else {
					felts, _, err = listForSearch(storage, prefilterFields, view.jsonOutput(), lsBody, search)
					totalFelts = len(felts)
				}
			} else {
				data, readErr := os.ReadFile(lsIDsFrom)
				if readErr != nil {
					return fmt.Errorf("reading ids from %s: %w", lsIDsFrom, readErr)
				}
				ids := strings.Split(string(data), "\n")
				idOrder = make(map[string]int, len(ids))
				for _, id := range ids {
					id = strings.TrimSuffix(id, "\r")
					if strings.TrimSpace(id) != "" {
						if _, exists := idOrder[id]; !exists {
							idOrder[id] = len(idOrder)
						}
					}
				}
				felts, err = storage.ListMetadataByIDs(ids, frontmatterPrefilterFields(hasFields), view.jsonOutput())
				totalFelts = len(felts)
			}
			if err != nil {
				return err
			}
			unreadable := storage.Unreadable()
			exactMatches, rest, bodyHits, err := search.match(storage, felts, bodiesLoaded)
			if err != nil {
				return err
			}
			filtered := append(exactMatches, rest...)
			if dated {
				filtered = slices.DeleteFunc(filtered, func(f *felt.Felt) bool {
					touched := f.RecencyAnchor()
					return touched.Before(since) || !before.IsZero() && !touched.Before(before)
				})
			}
			if lsUntended || slices.Contains(jsonFields, "untended") {
				if before.IsZero() {
					before = now.Add(-felt.UntendedAfter)
				}
				untended, err := storage.Untended(filtered, before)
				if err != nil {
					return err
				}
				for _, f := range filtered {
					f.SetJSONField("untended", untended[f.ID])
				}
				if lsUntended {
					filtered = slices.DeleteFunc(filtered, func(f *felt.Felt) bool { return !untended[f.ID] })
				}
			}

			if dated {
				oldestFirst := since.IsZero()
				sort.SliceStable(filtered, func(i, j int) bool {
					if !oldestFirst {
						i, j = j, i
					}
					return filtered[i].RecencyAnchor().Before(filtered[j].RecencyAnchor())
				})
				if lsRecent > 0 && len(filtered) > lsRecent {
					filtered = filtered[:lsRecent]
				}
			} else if lsRecent > 0 {
				// Sort by most recent activity (closed-at for closed, created-at otherwise)
				sort.Slice(filtered, func(i, j int) bool {
					ti := filtered[i].CreatedAt
					if filtered[i].ClosedAt != nil {
						ti = *filtered[i].ClosedAt
					}
					tj := filtered[j].CreatedAt
					if filtered[j].ClosedAt != nil {
						tj = *filtered[j].ClosedAt
					}
					return ti.After(tj) // Most recent first
				})
				if len(filtered) > lsRecent {
					filtered = filtered[:lsRecent]
				}
			} else if query == "" && lsIDsFrom == "" {
				// Keep each OR arm's listing together in filter order, then retain
				// the ordinary creation-time order within that arm.
				sort.SliceStable(filtered, func(i, j int) bool {
					ri, rj := anyFilterIndex(filtered[i], anyFilters), anyFilterIndex(filtered[j], anyFilters)
					if ri != rj {
						return ri < rj
					}
					return filtered[i].CreatedAt.Before(filtered[j].CreatedAt)
				})
			}
			if idOrder != nil {
				sort.SliceStable(filtered, func(i, j int) bool {
					return idOrder[filtered[i].ID] < idOrder[filtered[j].ID]
				})
			}

			if view.jsonOutput() {
				if view.Decorate != nil {
					if err := view.Decorate(filtered...); err != nil {
						return err
					}
				}
				if lsBody {
					if !bodiesLoaded {
						filtered, err = hydrateBodies(storage, filtered)
						if err != nil {
							return err
						}
					}
				} else {
					for _, f := range filtered {
						f.Body = ""
					}
				}
				rows := make([]interface{}, 0, len(filtered))
				if len(jsonFields) > 0 {
					projected, err := projectFeltsJSON(filtered, jsonFields)
					if err != nil {
						return err
					}
					for _, row := range projected {
						rows = append(rows, row)
					}
				} else {
					for _, f := range filtered {
						rows = append(rows, f)
					}
				}
				// A file the walk could not read matches no filter and fails
				// none: it is listed whole, in place of the fiber it holds.
				if lsUnreadable {
					for _, u := range unreadable {
						rows = append(rows, u)
					}
				}
				return writeJSON(out, rows)
			}

			// Closed suppression is a human-output concern only: --json is the wire
			// the daemon poll, the hook, and the board read, and they expect every
			// status they asked for. Dropping closed happens after the JSON branch
			// has already returned, and before the collapse — so a collapsed
			// ancestor's descendant count counts only lines that would have printed.
			//
			// Containment collapse: a query that matches a directory fiber also
			// matches every descendant by slug, which buries the one hit worth
			// seeing under its whole subtree. Show the ancestor with a count.
			shown, filtered, collapsed, closedSuppressed := finish(filtered, exactMatches, suppressClosed, query != "" && !lsVerbose)

			if len(shown) == 0 {
				if query != "" {
					fmt.Fprintf(out, "No fibers matching %q\n", query)
					if closedSuppressed == 0 && lsIDsFrom == "" {
						near, err := search.closestTo([]felt.Peer{{Storage: storage}})
						if err != nil {
							return err
						}
						near.write(out)
					}
				} else {
					fmt.Fprintln(out, "No fibers found")
				}
			} else {
				for _, f := range shown {
					var marks []string
					if dated {
						marks = append(marks, touchedMark(f))
					}
					fmt.Fprint(out, formatFeltTwoLine(f, collapsed[f.ID], bodyHits[f.ID], marks...))
				}
				if lsUntended {
					fmt.Fprintf(out, "\n(%d untended: no other fiber links to them, last touched before %s)\n", len(shown), before.Local().Format(time.DateOnly))
				}
			}

			if closedSuppressed > 0 {
				fmt.Fprintf(out, "\n(+%d closed — add -s closed)\n", closedSuppressed)
			}

			// Show count of hidden fibers when the default filter is active
			if !statusExplicit && !hasFilters {
				hidden := totalFelts - len(filtered)
				if hidden > 0 {
					fmt.Fprintf(out, "\n(%d more — use -s all to see everything)\n", hidden)
				}
			}

			// A filtered ls in a substore answers a narrower question than the one
			// that was probably asked: this view's fibers, not the store's. Say so
			// once, and name the verb that does search the store. A bare listing
			// is the question it looks like and needs no note. The check is one
			// memoized symlink-eval and an ancestor walk — no outer ids are read.
			if (hasFilters || statusExplicit) && !view.jsonOutput() {
				if outerRoot, _, ok := storage.EnclosingStore(); ok {
					fmt.Fprintf(out, "\n(view-local — `felt find` searches the whole store at %s)\n", outerRoot)
				}
			}

			return nil
		},
	}

	command.GroupID = groupSearch
	command.Flags().StringVarP(&lsStatus, "status", "s", "", "Filter by status (open, active, closed, all)")
	command.Flags().StringArrayVarP(&lsTags, "tag", "t", nil, "Filter by tag (repeatable, AND; a trailing colon matches a prefix)")
	command.Flags().IntVarP(&lsRecent, "recent", "n", 0, "Show the N most recent, every status (by closed-at, else created-at); with a date filter, its first N")
	command.Flags().StringVar(&lsSince, "since", "", "Only fibers touched since then, latest first (7d, 12h, YYYY-MM-DD or RFC3339)")
	command.Flags().StringVar(&lsBefore, "before", "", "Only fibers last touched before then, oldest first (same forms)")
	command.Flags().BoolVar(&lsUntended, "untended", false, "Only open or untracked fibers no other fiber links to, untouched for 60 days (or since --before)")
	command.Flags().BoolVar(&lsBody, "body", false, "With --json, include bodies in results; body search is the default")
	command.Flags().BoolVar(&lsNoBody, "no-body", false, "Search only names and metadata")
	command.Flags().BoolVarP(&lsExact, "exact", "e", false, "Only exact matches: name, id, or id basename, ignoring case")
	command.Flags().BoolVarP(&lsRegex, "regex", "r", false, "Treat the query as a case-insensitive regular expression")
	command.Flags().StringArrayVar(&lsHasFields, "has-field", nil, "Only fibers that have this top-level field (repeatable or comma-separated)")
	command.Flags().StringArrayVar(&lsAny, "any", nil, "Match any field:<name> or tag:<tag> filter (repeatable)")
	command.Flags().StringVar(&lsIDsFrom, "ids-from", "", "Read fiber ids from a file (one id per line) without walking the store")
	command.Flags().StringArrayVar(&lsJSONFields, "json-field", nil, "With --json, emit only these top-level fields (repeatable or comma-separated)")
	command.Flags().BoolVar(&lsUnreadable, "unreadable", false, "With --json, also emit {id, path, unreadable} for each fiber file the walk could not read")
	command.Flags().StringVar(&lsPerson, "person", "", "Only fibers whose role names this person")
	command.Flags().BoolVarP(&lsVerbose, "verbose", "v", false, "List every match flat, without collapsing matches under a matching ancestor")
	if view.Binary != "" && view.Binary != "felt" {
		command.Example = strings.ReplaceAll(command.Example, "felt ls", view.commandName("ls"))
	}
	return command
}

// lsSearch is one compiled query: the flags and the regex, applied by apply()
// to a slice of fibers. It exists so the same predicate runs over this store's
// fibers (the local listing) and over the enclosing store (`felt find`).
type lsSearch struct {
	query           string
	queryLower      string
	terms           []string
	matchers        []felt.FoldMatcher
	re              *regexp.Regexp
	effectiveStatus string
	hasFields       []string
	anyFilters      []string
	tags            []string
	exact           bool
	regex           bool
	body            bool
	verbose         bool
	person          string // "": every person
	parseAll        bool   // parse every file, to learn which cannot be
}

func (search lsSearch) readsBodies() bool {
	return search.query != "" && search.body && !search.exact
}

// compile builds the predicate from one invocation's flag values. Both ls and
// find call it, so the two verbs cannot drift in what a query means.
// widen asks for the every-status-but-closed reading a filter implies; the
// caller decides, because ls counts -n as a filter and find has no -n.
func compileSearch(query string, status string, widen bool, tags, hasFields, anyFilters []string, exact, regex, body, verbose bool) (lsSearch, error) {
	var re *regexp.Regexp
	for _, filter := range anyFilters {
		kind, value, ok := strings.Cut(filter, ":")
		if !ok || value == "" || (kind != "field" && kind != "tag") {
			return lsSearch{}, fmt.Errorf("--any filter %q must be field:<name> or tag:<tag>", filter)
		}
	}
	if regex && query != "" {
		compiled, err := regexp.Compile("(?i)" + query)
		if err != nil {
			return lsSearch{}, fmt.Errorf("invalid regex: %w", err)
		}
		re = compiled
	}
	effectiveStatus := status
	if widen {
		effectiveStatus = "all"
	}
	terms := strings.Fields(strings.ToLower(query))
	var matchers []felt.FoldMatcher
	if !regex && len(terms) > 0 {
		matchers = make([]felt.FoldMatcher, len(terms))
		for i, term := range terms {
			matchers[i] = felt.NewFoldMatcher(term)
		}
	}
	return lsSearch{
		query:           query,
		queryLower:      strings.ToLower(query),
		terms:           terms,
		matchers:        matchers,
		re:              re,
		effectiveStatus: effectiveStatus,
		hasFields:       hasFields,
		anyFilters:      anyFilters,
		tags:            tags,
		exact:           exact,
		regex:           regex,
		body:            body,
		verbose:         verbose,
	}, nil
}

// run applies the search to one store's fibers and returns what to print:
// exact matches first, containment-collapsed, with the closed matches
// partitioned out when the caller asks. It is the whole body of a search over
// a store, so ls and find print the same shape from the same code.
func (search lsSearch) run(storage *felt.Storage, felts []*felt.Felt, suppressClosed, bodiesLoaded bool) (shown []*felt.Felt, collapsedCounts map[string]int, bodyHits map[string]*bodyHit, closed int, err error) {
	exactMatches, filtered, bodyHits, err := search.match(storage, felts, bodiesLoaded)
	if err != nil {
		return nil, nil, nil, 0, err
	}
	shown, _, collapsedCounts, closed = finish(append(exactMatches, filtered...), exactMatches, suppressClosed, !search.verbose)
	return shown, collapsedCounts, bodyHits, closed, nil
}

// match orders name and slug matches before other metadata, then body-dependent
// hits. Exact name and id matches remain pinned through containment collapse.
func (search lsSearch) match(storage *felt.Storage, felts []*felt.Felt, bodiesLoaded bool) (exact, rest []*felt.Felt, bodyHits map[string]*bodyHit, err error) {
	exact, names, metadata, bodyCandidates := search.apply(felts)
	rest = append(names, metadata...)
	if search.readsBodies() && len(bodyCandidates) > 0 {
		bodyMatches, scanErr := scanBodyMatches(storage, bodyCandidates, search.re, search.terms, search.matchers, search.regex, bodiesLoaded)
		if scanErr != nil {
			return nil, nil, nil, scanErr
		}
		bodyHits = make(map[string]*bodyHit, len(bodyMatches))
		for _, f := range bodyMatches {
			bodyHits[f.ID] = &bodyHit{&search, f}
		}
		rest = append(append(names, metadata...), bodyMatches...)
	}
	return exact, rest, bodyHits, nil
}

// finish turns the matches into what prints: the closed ones partitioned out
// when the caller asks, then containment-collapsed. ls and find gate the
// collapse differently - a bare `-t` listing is never collapsed - so it is a
// parameter, not a property of the search.
func finish(matches, exact []*felt.Felt, suppressClosed, collapse bool) (shown, kept []*felt.Felt, collapsedCounts map[string]int, closed int) {
	if suppressClosed {
		matches, closed = partitionOutClosed(matches)
		exact, _ = partitionOutClosed(exact)
	}
	shown = matches
	if collapse {
		shown, collapsedCounts = collapseByContainment(matches, exact)
	}
	return shown, matches, collapsedCounts, closed
}

func anyFilterIndex(f *felt.Felt, filters []string) int {
	for i, filter := range filters {
		if matchesAnyFilter(f, []string{filter}) {
			return i
		}
	}
	return len(filters)
}

func matchesAnyFilter(f *felt.Felt, filters []string) bool {
	for _, filter := range filters {
		kind, value, _ := strings.Cut(filter, ":")
		switch kind {
		case "field":
			if feltHasField(f, value) {
				return true
			}
		case "tag":
			if f.HasTag(value) {
				return true
			}
		}
	}
	return false
}

// apply splits name and slug hits from other metadata and the fibers whose
// bodies still need scanning.
func (search lsSearch) apply(felts []*felt.Felt) (exactMatches, nameMatches, metadataMatches, bodyCandidates []*felt.Felt) {
	query, queryLower, terms, re, effectiveStatus, hasFields := search.query, search.queryLower, search.terms, search.re, search.effectiveStatus, search.hasFields
	anyFilters := search.anyFilters
	tags, exact, regex, body := search.tags, search.exact, search.regex, search.body
	for _, f := range felts {
		if search.person != "" && (f.Role == "" || felt.RolePerson(f.Role) != search.person) {
			continue
		}
		if effectiveStatus != "all" && effectiveStatus != "" {
			if f.Status != effectiveStatus {
				continue
			}
		} else if effectiveStatus == "" {
			// Default: open+active, must have status
			if !f.HasStatus() {
				continue
			}
			if f.Status != felt.StatusOpen && f.Status != felt.StatusActive {
				continue
			}
		}

		// AND logic across tags, prefix match supported.
		if len(tags) > 0 {
			hasAll := true
			for _, tag := range tags {
				if !f.HasTag(tag) {
					hasAll = false
					break
				}
			}
			if !hasAll {
				continue
			}
		}

		if len(anyFilters) > 0 && !matchesAnyFilter(f, anyFilters) {
			continue
		}

		if len(hasFields) > 0 {
			hasAll := true
			for _, field := range hasFields {
				if !feltHasField(f, field) {
					hasAll = false
					break
				}
			}
			if !hasAll {
				continue
			}
		}

		if query != "" {
			nameLower := strings.ToLower(f.DisplayName())
			idLower := strings.ToLower(f.ID)

			// Exact match: name, full id, or id basename (sorted first; regex excluded)
			basenameLower := strings.ToLower(path.Base(f.ID))
			if !regex && (nameLower == queryLower || idLower == queryLower || basenameLower == queryLower) {
				exactMatches = append(exactMatches, f)
				continue
			}

			if exact {
				continue
			}

			if matchesNameOrSlugQuery(f, terms, search.matchers, re, regex) {
				nameMatches = append(nameMatches, f)
				continue
			}

			if matchesQuery(f, terms, search.matchers, re, regex) {
				metadataMatches = append(metadataMatches, f)
				continue
			}

			if body {
				bodyCandidates = append(bodyCandidates, f)
				continue
			}

			continue // no match
		}

		metadataMatches = append(metadataMatches, f)
	}
	return exactMatches, nameMatches, metadataMatches, bodyCandidates
}

// collapseByContainment folds matches that live under another match into their
// shallowest matching ancestor. Because `ls` searches the slug, a query
// naming a directory fiber matches its entire subtree; without this a one-fiber
// question comes back as a hundred lines. Returns the fibers to print (in the
// order given) and a per-ancestor count of what it swallowed.
//
// Exact matches are never suppressed — they're the most likely target of the
// query, and they sort first for exactly that reason.
func collapseByContainment(matches []*felt.Felt, exact []*felt.Felt) ([]*felt.Felt, map[string]int) {
	matched := make(map[string]bool, len(matches))
	for _, f := range matches {
		matched[f.ID] = true
	}
	pinned := make(map[string]bool, len(exact))
	for _, f := range exact {
		pinned[f.ID] = true
	}

	// shallowestMatchingAncestor is the fiber a suppressed match is counted
	// against: the topmost match on its ancestor chain, which by construction
	// has no match above it and so is itself shown.
	shallowest := func(id string) string {
		found := ""
		for parent := felt.ParentPath(id); parent != ""; parent = felt.ParentPath(parent) {
			if matched[parent] {
				found = parent
			}
		}
		return found
	}

	shown := make([]*felt.Felt, 0, len(matches))
	collapsed := make(map[string]int)
	for _, f := range matches {
		if pinned[f.ID] {
			shown = append(shown, f)
			continue
		}
		if ancestor := shallowest(f.ID); ancestor != "" {
			collapsed[ancestor]++
			continue
		}
		shown = append(shown, f)
	}
	return shown, collapsed
}

// partitionOutClosed returns the non-closed matches (order preserved) and the
// number of closed ones dropped.
func partitionOutClosed(matches []*felt.Felt) ([]*felt.Felt, int) {
	kept := make([]*felt.Felt, 0, len(matches))
	dropped := 0
	for _, f := range matches {
		if f.Status == felt.StatusClosed {
			dropped++
			continue
		}
		kept = append(kept, f)
	}
	return kept, dropped
}

func splitListFlag(values []string) []string {
	var out []string
	for _, value := range values {
		for _, part := range strings.Split(value, ",") {
			part = strings.TrimSpace(part)
			if part != "" {
				out = append(out, part)
			}
		}
	}
	return out
}

// nativeFieldSpec describes one native top-level field as addressed by the
// --has-field / --json-field selectors. accessor returns the JSON value and
// whether the field is present; the same predicate drives feltHasField.
//
// prefilterable=false means the field cannot be answered from the lightweight
// frontmatter prefilter (it needs a full read or is derived), so any --has-field
// query touching it disables the prefilter. prefilterKey is the frontmatter key
// to gate on when prefilterable=true and the key differs from the canonical
// field name (empty prefilterKey with prefilterable=true means "no gate needed",
// e.g. id, which every discovered fiber has).
type nativeFieldSpec struct {
	accessor      func(f *felt.Felt) (any, bool)
	prefilterKey  string
	prefilterable bool
}

// nativeFields is the single source of truth for the --has-field / --json-field
// field-name aliases. feltHasField, feltJSONField, and frontmatterPrefilterFields
// are thin adapters over it.
var nativeFields = map[string]nativeFieldSpec{
	"id": {accessor: func(f *felt.Felt) (any, bool) { return f.ID, true }, prefilterable: true}, // slug, always present for a discovered fiber

	"uid":            {accessor: feltUIDValue, prefilterKey: "id", prefilterable: true},
	"ulid":           {accessor: feltUIDValue, prefilterKey: "id", prefilterable: true},
	"frontmatter_id": {accessor: feltUIDValue, prefilterKey: "id", prefilterable: true},
	"frontmatter-id": {accessor: feltUIDValue, prefilterKey: "id", prefilterable: true},
	"name":           {accessor: func(f *felt.Felt) (any, bool) { return f.Name, f.Name != "" }, prefilterKey: "name", prefilterable: true},
	"status":         {accessor: func(f *felt.Felt) (any, bool) { return f.Status, f.Status != "" }, prefilterKey: "status", prefilterable: true},
	"tags":           {accessor: func(f *felt.Felt) (any, bool) { return f.Tags, len(f.Tags) > 0 }, prefilterKey: "tags", prefilterable: true},
	"created_at":     {accessor: feltCreatedAtValue, prefilterKey: "created-at", prefilterable: true},
	"created-at":     {accessor: feltCreatedAtValue, prefilterKey: "created-at", prefilterable: true},
	"closed_at":      {accessor: feltClosedAtValue, prefilterKey: "closed-at", prefilterable: true},
	"closed-at":      {accessor: feltClosedAtValue, prefilterKey: "closed-at", prefilterable: true},
	"outcome":        {accessor: func(f *felt.Felt) (any, bool) { return f.Outcome, f.Outcome != "" }, prefilterKey: "outcome", prefilterable: true},
	"outcome_at":     {accessor: feltOutcomeAtValue, prefilterKey: "outcome-at", prefilterable: true},
	"outcome-at":     {accessor: feltOutcomeAtValue, prefilterKey: "outcome-at", prefilterable: true},
	"due":            {accessor: func(f *felt.Felt) (any, bool) { return f.Due, f.Due != nil }, prefilterKey: "due", prefilterable: true},
	"description":    {accessor: func(f *felt.Felt) (any, bool) { return f.Description, f.Description != "" }, prefilterKey: "description", prefilterable: true},
	"role":           {accessor: func(f *felt.Felt) (any, bool) { return f.Role, f.Role != "" }, prefilterKey: "role", prefilterable: true},
	"body":           {accessor: func(f *felt.Felt) (any, bool) { return f.Body, f.Body != "" }, prefilterable: false},
	"modified_at":    {accessor: feltModifiedAtValue, prefilterable: false},
	"modified-at":    {accessor: feltModifiedAtValue, prefilterable: false},
	"touched_at":     {accessor: feltTouchedAtValue, prefilterable: false},
	"touched-at":     {accessor: feltTouchedAtValue, prefilterable: false},
	"path":           {accessor: func(f *felt.Felt) (any, bool) { return f.Path, f.Path != "" }, prefilterable: false},
	"report_path":    {accessor: func(f *felt.Felt) (any, bool) { return f.ReportPath, f.ReportPath != "" }, prefilterable: false},
	"report-path":    {accessor: func(f *felt.Felt) (any, bool) { return f.ReportPath, f.ReportPath != "" }, prefilterable: false},
	"entry_point":    {accessor: func(f *felt.Felt) (any, bool) { return f.EntryPoint, f.EntryPoint }, prefilterable: false},
	"entry-point":    {accessor: func(f *felt.Felt) (any, bool) { return f.EntryPoint, f.EntryPoint }, prefilterable: false},
}

func feltUIDValue(f *felt.Felt) (any, bool)        { return f.UID, f.UID != "" }
func feltCreatedAtValue(f *felt.Felt) (any, bool)  { return f.CreatedAt, !f.CreatedAt.IsZero() }
func feltClosedAtValue(f *felt.Felt) (any, bool)   { return f.ClosedAt, f.ClosedAt != nil }
func feltOutcomeAtValue(f *felt.Felt) (any, bool)  { return f.OutcomeAt, f.OutcomeAt != nil }
func feltModifiedAtValue(f *felt.Felt) (any, bool) { return f.ModifiedAt, !f.ModifiedAt.IsZero() }
func feltTouchedAtValue(f *felt.Felt) (any, bool) {
	touched := f.RecencyAnchor()
	return touched, !touched.IsZero()
}

func feltHasField(f *felt.Felt, field string) bool {
	if spec, ok := nativeFields[field]; ok {
		_, present := spec.accessor(f)
		return present
	}
	_, ok := f.ExtraFields[field]
	return ok
}

// frontmatterPrefilterFields names the frontmatter keys a fiber must hold to have
// every one of fields, or none when the raw frontmatter cannot settle it.
func frontmatterPrefilterFields(fields []string) []string {
	var frontmatterFields []string
	for _, field := range fields {
		spec, ok := nativeFields[field]
		if !ok {
			// Non-native field: gate on the key as given.
			frontmatterFields = append(frontmatterFields, field)
			continue
		}
		if !spec.prefilterable {
			return nil
		}
		if spec.prefilterKey != "" {
			frontmatterFields = append(frontmatterFields, spec.prefilterKey)
		}
		// prefilterable with empty prefilterKey (id): every discovered fiber
		// has it; no frontmatter gate needed.
	}
	return frontmatterFields
}

func projectFeltsJSON(felts []*felt.Felt, fields []string) ([]map[string]interface{}, error) {
	projected := make([]map[string]interface{}, 0, len(felts))
	for _, f := range felts {
		item := make(map[string]interface{}, len(fields))
		for _, field := range fields {
			value, ok, err := feltJSONField(f, field)
			if err != nil {
				return nil, err
			}
			if ok {
				item[field] = value
			}
		}
		projected = append(projected, item)
	}
	return projected, nil
}

func feltJSONField(f *felt.Felt, field string) (interface{}, bool, error) {
	if value, ok := f.JSONField(field); ok {
		return value, true, nil
	}
	if spec, ok := nativeFields[field]; ok {
		value, present := spec.accessor(f)
		return value, present, nil
	}
	node, ok := f.ExtraFields[field]
	if !ok || node == nil {
		return nil, false, nil
	}
	var value interface{}
	if err := node.Decode(&value); err != nil {
		return nil, false, fmt.Errorf("decode extra field %q: %w", field, err)
	}
	return value, true, nil
}

// plainQuery drops a plain query with no words in it, so a blank or
// whitespace-only argument reads as no query at all rather than as zero terms
// that every fiber satisfies. A regex keeps its whitespace: it is a pattern.
func plainQuery(arg string, regex bool) string {
	if !regex && strings.TrimSpace(arg) == "" {
		return ""
	}
	return arg
}

// matchesQuery reports whether f matches the query. A regex matches any of the
// fiber's display name, id (slug), or SearchText; plain terms (the lowercased
// words of the query) must each occur somewhere across those three.
func matchesQuery(f *felt.Felt, terms []string, matchers []felt.FoldMatcher, re *regexp.Regexp, useRegex bool) bool {
	if useRegex {
		return re.MatchString(f.DisplayName()) ||
			re.MatchString(f.ID) ||
			re.MatchString(f.SearchText())
	}
	if len(matchers) > 0 {
		name := f.DisplayName()
		var searchText string
		searchLoaded := false
		for i := range matchers {
			m := &matchers[i]
			if m.MatchString(name) || m.MatchString(f.ID) {
				continue
			}
			if !searchLoaded {
				searchText = f.SearchText()
				searchLoaded = true
			}
			if !m.MatchString(searchText) {
				return false
			}
		}
		return true
	}
	return containsAllTerms(metadataText(f), terms)
}

func matchesNameOrSlugQuery(f *felt.Felt, terms []string, matchers []felt.FoldMatcher, re *regexp.Regexp, useRegex bool) bool {
	if useRegex {
		return re.MatchString(f.DisplayName()) || re.MatchString(f.ID)
	}
	if len(matchers) > 0 {
		name := f.DisplayName()
		for i := range matchers {
			m := &matchers[i]
			if !m.MatchString(name) && !m.MatchString(f.ID) {
				return false
			}
		}
		return true
	}
	return containsAllTerms(strings.ToLower(f.DisplayName()+"\n"+f.ID), terms)
}

// metadataText is the lowercased text a plain query searches without --body.
func metadataText(f *felt.Felt) string {
	return strings.ToLower(f.DisplayName() + "\n" + f.ID + "\n" + f.SearchText())
}

// containsAllTerms reports whether every term is a substring of haystack.
func containsAllTerms(haystack string, terms []string) bool {
	for _, term := range terms {
		if !strings.Contains(haystack, term) {
			return false
		}
	}
	return true
}

func containsAllTermsAcross(first, second string, terms []string) bool {
	for _, term := range terms {
		if !strings.Contains(first, term) && !strings.Contains(second, term) {
			return false
		}
	}
	return true
}

// scanBodyMatches returns candidates whose bodies complete the query. Plain
// terms may be split between metadata and body; regex queries match the body.
func scanBodyMatches(storage *felt.Storage, candidates []*felt.Felt, re *regexp.Regexp, terms []string, matchers []felt.FoldMatcher, useRegex, bodiesLoaded bool) ([]*felt.Felt, error) {
	fullCandidates := candidates
	if !bodiesLoaded {
		var err error
		fullCandidates, err = hydrateBodies(storage, candidates)
		if err != nil {
			return nil, err
		}
	}

	checkOne := func(f *felt.Felt) bool {
		if useRegex {
			return re.MatchString(f.Body)
		}
		if len(matchers) == 1 {
			// Single-term candidates already failed matchesQuery on metadata, so
			// only the body can satisfy the term.
			return matchers[0].MatchString(f.Body)
		}
		if len(matchers) > 1 {
			name := f.DisplayName()
			var searchText string
			searchLoaded := false
			for i := range matchers {
				m := &matchers[i]
				if m.MatchString(name) || m.MatchString(f.ID) || m.MatchString(f.Body) {
					continue
				}
				if !searchLoaded {
					searchText = f.SearchText()
					searchLoaded = true
				}
				if !m.MatchString(searchText) {
					return false
				}
			}
			return true
		}
		return containsAllTermsAcross(metadataText(f), strings.ToLower(f.Body), terms)
	}

	if len(fullCandidates) < 64 {
		var matches []*felt.Felt
		for _, f := range fullCandidates {
			if checkOne(f) {
				matches = append(matches, f)
			}
		}
		return matches, nil
	}

	keep := make([]bool, len(fullCandidates))
	const workers = 4
	chunk := (len(fullCandidates) + workers - 1) / workers
	var wg sync.WaitGroup
	for start := 0; start < len(fullCandidates); start += chunk {
		end := min(start+chunk, len(fullCandidates))
		wg.Add(1)
		go func(lo, hi int) {
			defer wg.Done()
			for i := lo; i < hi; i++ {
				keep[i] = checkOne(fullCandidates[i])
			}
		}(start, end)
	}
	wg.Wait()

	var matches []*felt.Felt
	for i, f := range fullCandidates {
		if keep[i] {
			matches = append(matches, f)
		}
	}
	return matches, nil
}

func hydrateBodies(storage *felt.Storage, felts []*felt.Felt) ([]*felt.Felt, error) {
	hydrated := make([]*felt.Felt, 0, len(felts))
	for _, f := range felts {
		full, err := storage.Read(f.ID)
		if err != nil {
			return nil, err
		}
		full.ModifiedAt = f.ModifiedAt
		hydrated = append(hydrated, full)
	}
	return hydrated, nil
}
