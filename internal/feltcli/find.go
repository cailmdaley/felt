package feltcli

import (
	"encoding/json"
	"fmt"
	"io"

	"github.com/cailmdaley/felt/internal/felt"
	"github.com/cailmdaley/felt/internal/sysenv"
	"github.com/spf13/cobra"
)

// findOuterCap is how many collapsed outer entries print before the remainder
// line takes over. A loom holds thousands of fibers; a query that matches
// hundreds of them is a query to refine, not a wall to scroll.
const findOuterCap = 20

func (a *app) findCmd() *cobra.Command {
	var q FindQuery
	command := &cobra.Command{
		Use:   "find [query]",
		Short: "Search the whole store, beyond this view",
		Long: `find runs ls's matching over the whole store. When this .felt is mounted
inside a larger store, local hits print first under their local ids, then the
rest of the store under a separator, each by its full id there. Every other
store named in git config (felt stores lists them) follows under its own
separator, its hits spelled store:path. All these ids work as arguments to
show, edit, nest, rm, and tree.

A query, -t, or --has-field is required. Every status is searched and shown,
closed included, since closed fibers hold what was found and decided; -s
narrows to one. Matches under
a matching ancestor fold into it (-v lists them flat), and --limit caps each
other store's block.

Plain queries search bodies by default, placing name/slug hits before metadata
hits and showing the line that matched under a body-dependent hit; --no-body
restores the metadata-only scope.
A query matches a fiber that holds all its words. When none does, find lists
the closest few, those holding the rarest of the words, and names any word that
no fiber holds.

--json is one array with a "store" field on each fiber, the .felt directory its
id is relative to, and "store_name" when the store is named; every match and
status is included; --limit caps it only when given.

shuttle find runs this same search and adds session transcripts.`,
		Example: `  felt find covariance
  felt find -t rule: -r "data|vector"`,
		Args: cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if len(args) == 1 {
				q.Query = args[0]
			}
			q.Changed(cmd)
			result, err := Find(a.env, a.dir, q, a.json)
			if err != nil {
				return err
			}
			if a.json {
				return a.outputJSON(result.Hits())
			}
			result.Write(a.env.Stdout)
			return nil
		},
	}
	command.GroupID = groupSearch
	AddFindFlags(command, &q)
	return command
}

// FindQuery is one fiber search over a whole store, as felt find takes it.
// shuttle find binds the same flags with AddFindFlags and runs the same Find.
type FindQuery struct {
	Query          string
	Status         string
	StatusExplicit bool
	Tags           []string
	HasFields      []string
	Body           bool
	NoBody         bool
	Exact          bool
	Regex          bool
	Verbose        bool
	Person         string
	Limit          int
	LimitExplicit  bool
}

// AddFindFlags binds find's fiber-search flags to q.
func AddFindFlags(command *cobra.Command, q *FindQuery) {
	flags := command.Flags()
	flags.StringVarP(&q.Status, "status", "s", "", "Filter by status (open, active, closed, all)")
	flags.StringArrayVarP(&q.Tags, "tag", "t", nil, "Filter by tag (repeatable, AND; a trailing colon matches a prefix)")
	flags.BoolVar(&q.Body, "body", false, "With --json, include bodies in results; body search is the default")
	flags.BoolVar(&q.NoBody, "no-body", false, "Search only names and metadata")
	flags.BoolVarP(&q.Exact, "exact", "e", false, "Only exact matches: name, id, or id basename, ignoring case")
	flags.BoolVarP(&q.Regex, "regex", "r", false, "Treat the query as a case-insensitive regular expression")
	flags.StringArrayVar(&q.HasFields, "has-field", nil, "Only fibers that have this top-level field (repeatable or comma-separated)")
	flags.StringVar(&q.Person, "person", "", "Only fibers whose role names this person (all: every person)")
	flags.BoolVarP(&q.Verbose, "verbose", "v", false, "List every match flat, without collapsing matches under a matching ancestor")
	// Long-only on purpose: ls's -n is --recent, and one letter meaning two
	// different things across two sibling search verbs is a trap.
	flags.IntVar(&q.Limit, "limit", findOuterCap, "Cap on entries printed from each other store (0 = no cap)")
}

// Changed records which of q's flags the caller set explicitly.
func (q *FindQuery) Changed(command *cobra.Command) {
	q.StatusExplicit = command.Flags().Changed("status")
	q.LimitExplicit = command.Flags().Changed("limit")
}

// FindResult is a completed fiber search: the local view's matches, then each
// other store's, the enclosing one first.
type FindResult struct {
	query         string
	jsonMode      bool
	limit         int
	limitExplicit bool
	local         findBlock
	outer         []findBlock
	closest       closest // set when nothing matched
}

type findBlock struct {
	shown      []*felt.Felt
	collapsed  map[string]int
	bodyHits   map[string]*bodyHit
	matchLines map[string]string
	store      string // the .felt directory its ids are relative to
	name       string // the store's configured name, for a block reached by it
}

// id spells a hit's id as an argument from where the search ran.
func (b findBlock) id(f *felt.Felt) string {
	if b.name != "" {
		return felt.StoreRef(b.name, f.ID)
	}
	return f.ID
}

// Find runs q against the store that dir resolves to. jsonMode keeps every
// match, the wire form.
func Find(env *sysenv.Env, dir string, q FindQuery, jsonMode bool) (*FindResult, error) {
	storage, _, err := felt.RequireStore(env, dir)
	if err != nil {
		return nil, err
	}
	query := ""
	if q.Query != "" {
		query = plainQuery(q.Query, q.Regex)
	}
	hasFields := splitListFlag(q.HasFields)
	if len(q.Tags) == 0 && len(hasFields) == 0 && query == "" {
		return nil, fmt.Errorf("find needs something to search for: a query, -t, or --has-field (felt ls lists this view)")
	}
	search, err := compileSearch(query, q.Status, !q.StatusExplicit, q.Tags, hasFields, nil, q.Exact, q.Regex, !q.NoBody, q.Verbose)
	if err != nil {
		return nil, err
	}
	search.person = q.Person
	result := &FindResult{query: query, jsonMode: jsonMode, limit: q.Limit, limitExplicit: q.LimitExplicit}
	// A fiber prints once, under the first store that reaches it.
	seen := map[string]bool{}
	var searched []felt.Peer
	matched := false
	run := func(st *felt.Storage, name string) (findBlock, error) {
		searched = append(searched, felt.Peer{Name: name, Storage: st})
		block, err := findIn(st, name, search, seen, jsonMode, q.Body)
		matched = matched || len(block.shown) > 0
		return block, err
	}
	if result.local, err = run(storage, ""); err != nil {
		return nil, err
	}
	if external := storage.ExternalRefs(); external != nil {
		block, err := run(felt.NewStorageWithEnv(env, external.ProjectDir()), "")
		if err != nil {
			return nil, err
		}
		result.outer = append(result.outer, block)
	}
	for _, peer := range storage.Peers() {
		block, err := run(peer.Storage, peer.Name)
		if err != nil {
			return nil, err
		}
		result.outer = append(result.outer, block)
	}
	if !matched && !jsonMode {
		if result.closest, err = search.closestTo(searched); err != nil {
			return nil, err
		}
	}
	return result, nil
}

// findIn runs the predicate over one store, passing over the documents in
// seen and adding those it reads.
func findIn(storage *felt.Storage, name string, search lsSearch, seen map[string]bool, jsonMode, includeBody bool) (findBlock, error) {
	block := findBlock{store: storage.Root(), name: name}
	bodiesLoaded := search.readsBodies()
	felts, ruledOut, err := listForSearch(storage, nil, jsonMode, includeBody, search)
	if err != nil {
		return block, err
	}
	fresh := felts[:0:0]
	for _, f := range felts {
		if !seen[f.Path] {
			fresh = append(fresh, f)
		}
	}
	// Only now: one store may list a document under several ids, and the query
	// may match any of them.
	for _, f := range fresh {
		seen[f.Path] = true
	}
	for _, path := range ruledOut {
		seen[path] = true
	}
	block.shown, block.collapsed, block.bodyHits, _, err = search.run(storage, fresh, false, bodiesLoaded)
	if err != nil {
		return block, err
	}
	if jsonMode && len(block.bodyHits) > 0 {
		block.matchLines = make(map[string]string, len(block.bodyHits))
		for id, bh := range block.bodyHits {
			if line := bh.line(); line != "" {
				block.matchLines[id] = line
			}
		}
	}
	if jsonMode && includeBody && !bodiesLoaded {
		if block.shown, err = hydrateBodies(storage, block.shown); err != nil {
			return block, err
		}
	}
	// Bodies participate in matching by default, but are an output opt-in.
	if jsonMode && !includeBody {
		for _, f := range block.shown {
			f.Body = ""
		}
	}
	return block, nil
}

// Hits is the --json answer: local hits, then each other store's, each
// carrying the store that holds it.
func (r *FindResult) Hits() []FindHit {
	hits := make([]FindHit, 0, len(r.local.shown))
	for i, block := range append([]findBlock{r.local}, r.outer...) {
		shown := block.shown
		if i > 0 {
			shown = limitOuter(shown, r.limit, r.limitExplicit)
		}
		for _, f := range shown {
			hits = append(hits, FindHit{
				Felt:      f,
				Store:     block.store,
				StoreName: block.name,
				MatchLine: block.matchLines[f.ID],
			})
		}
	}
	return hits
}

// Write prints the human form.
func (r *FindResult) Write(w io.Writer) {
	printed := len(r.local.shown) > 0
	for _, f := range r.local.shown {
		fmt.Fprint(w, formatFeltTwoLine(f, r.local.collapsed[f.ID], r.local.bodyHits[f.ID]))
	}
	for _, block := range r.outer {
		if len(block.shown) == 0 {
			continue
		}
		if printed {
			fmt.Fprintln(w)
			fmt.Fprintf(w, "── elsewhere in %s ──\n", block.store)
		} else {
			// With no hits above it the block introduces nothing, so it names
			// the store plainly rather than pointing "elsewhere" from nowhere.
			fmt.Fprintf(w, "── in %s ──\n", block.store)
		}
		printed = true
		shown := limitOuter(block.shown, r.limit, true)
		for _, f := range shown {
			spelled := *f
			spelled.ID = block.id(f)
			fmt.Fprint(w, formatFeltTwoLine(&spelled, block.collapsed[f.ID], block.bodyHits[f.ID]))
		}
		if remainder := len(block.shown) - len(shown); remainder > 0 {
			fmt.Fprintf(w, "… %d more — refine the query or pass --limit 0\n", remainder)
		}
	}
	if !printed {
		if r.query != "" {
			fmt.Fprintf(w, "No fibers matching %q\n", r.query)
			r.closest.write(w)
		} else {
			fmt.Fprintln(w, "No fibers found")
		}
	}
}

// FindHit is one fiber in --json, carrying the store that holds it alongside
// the fiber's own fields. A merged array of these is the whole answer: each
// fiber under its id in its store, and `store` saying which that is.
type FindHit struct {
	*felt.Felt
	Store     string
	StoreName string
	MatchLine string
}

// MarshalJSON splices the store into the fiber's own JSON. Felt marshals itself
// (field order, omitempty, the shuttle facet), so embedding alone would let
// that method swallow the wrapper and drop the field entirely.
func (h FindHit) MarshalJSON() ([]byte, error) {
	data, err := json.Marshal(h.Felt)
	if err != nil {
		return nil, err
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return nil, err
	}
	store, err := json.Marshal(h.Store)
	if err != nil {
		return nil, err
	}
	fields["store"] = store
	if h.StoreName != "" {
		if fields["store_name"], err = json.Marshal(h.StoreName); err != nil {
			return nil, err
		}
	}
	if h.MatchLine != "" {
		if fields["match_line"], err = json.Marshal(h.MatchLine); err != nil {
			return nil, err
		}
	}
	return json.Marshal(fields)
}

// limitOuter trims the outer block to limit (--limit). apply is false for a wire that
// was not explicitly capped: a human reads the first screen, a machine wants
// the whole answer.
func limitOuter(outer []*felt.Felt, limit int, apply bool) []*felt.Felt {
	if !apply || limit <= 0 || len(outer) <= limit {
		return outer
	}
	return outer[:limit]
}
