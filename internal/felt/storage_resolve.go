package felt

import (
	"bytes"

	"fmt"

	"os"
	"path"

	"slices"
	"sort"

	"strings"
	"sync"
)

// FindInScope returns the first felt matching the query using lexical scoped
// resolution rooted at scopeID.
func (s *Storage) FindInScope(scopeID, query string) (*Felt, error) {
	f, _, err := s.find(scopeID, query, ParseFull)
	return f, err
}

// find is the single fiber-resolution implementation behind the Find* methods,
// also reporting which rule answered: it tries direct on-disk scope-chain
// candidates first, then falls back to a full-store scan with slug and
// (UID-shaped) exact-UID matching.
func (s *Storage) find(scopeID, query string, mode ParseMode) (*Felt, resolution, error) {
	absent, err := s.AbsentNeighbors()
	if err != nil {
		return nil, resolvedExact, err
	}
	if err := absentNeighborError(query, absent); err != nil {
		return nil, resolvedExact, err
	}
	if f, ok, err := s.findExistingPathWithModeAndScope(scopeID, query, mode); ok || err != nil {
		return f, resolvedExact, err
	}

	files, loose, err := s.walkStore()
	if err != nil {
		return nil, resolvedExact, err
	}

	query = cleanLookupID(query)
	scopeID = cleanLookupID(scopeID)

	pathByID := make(map[string]string, len(files))
	ids := make([]string, 0, len(files))
	for _, file := range files {
		pathByID[file.id] = file.path
		ids = append(ids, file.id)
	}

	matchID, via, err := newScopedIDResolverIn(ids, s.ExternalRefs(), absent).resolve(scopeID, query)
	if err != nil {
		// Slug resolution missed. If the query is UID-shaped, fall back to an
		// exact-UID walk: the UID lives in frontmatter (not the path-derived
		// id), so it isn't in `ids`. ULIDs never collide with slugs, so this is
		// purely additive — it only runs when slug resolution already failed.
		if LooksLikeUID(query) {
			if f, ok, uidErr := s.findByUIDWithMode(files, query, mode); ok || uidErr != nil {
				return f, resolvedExact, uidErr
			}
		}
		return nil, via, withStrayHint(err, query, loose)
	}
	f, err := s.readPathWithMode(pathByID[matchID], matchID, mode)
	if err != nil {
		return nil, via, err
	}
	if info, err := os.Stat(pathByID[matchID]); err == nil {
		f.ModifiedAt = info.ModTime()
	}
	return f, via, nil
}

// findByUIDWithMode resolves a fiber by an exact (case-insensitive) UID match.
// The UID is frontmatter-only, so this scans the file list (see uidMatches).
// The caller gates it on LooksLikeUID so the scan only runs for UID-shaped
// queries that slug resolution already failed to resolve.
func (s *Storage) findByUIDWithMode(files []fiberFile, query string, mode ParseMode) (*Felt, bool, error) {
	matches, err := s.uidMatches(files, query)
	if err != nil {
		return nil, true, err
	}
	if len(matches) == 0 {
		return nil, false, nil
	}
	file, f := matches[0].file, matches[0].meta
	if mode != ParseMetadataOnly {
		var err error
		if f, err = s.readFile(file, mode); err != nil {
			return nil, true, err
		}
	}
	if info, statErr := os.Stat(file.path); statErr == nil {
		f.ModifiedAt = info.ModTime()
	}
	return f, true, nil
}

// ListMetadataByUID returns the metadata of every fiber whose UID matches uid
// exactly (case-insensitively). More than one match is a duplicated identity
// for the caller to refuse.
func (s *Storage) ListMetadataByUID(uid string) ([]*Felt, error) {
	if s.cacheDir != "" {
		return s.listMetadataByUIDIndexed(uid)
	}
	files, err := s.listFiberFiles()
	if err != nil {
		return nil, err
	}
	matches, err := s.uidMatches(files, uid)
	if err != nil {
		return nil, err
	}
	var felts []*Felt
	for _, m := range matches {
		m.meta.EntryPoint = m.file.entryPoint
		m.meta.ReportPath = m.file.reportPath
		felts = append(felts, m.meta)
	}
	return felts, nil
}

type uidMatch struct {
	file fiberFile
	meta *Felt
}

// uidScanWorkers bounds the concurrent frontmatter reads of a UID scan. The
// scan waits on file reads, not CPU, and on a network filesystem each read
// is a round trip.
const uidScanWorkers = 16

// uidMatches returns, in file order, every file whose parsed UID matches uid.
// Each frontmatter is read once, concurrently, and YAML-parsed only when its
// raw bytes hold the UID, so a scan costs one read per fiber and one parse
// per match.
func (s *Storage) uidMatches(files []fiberFile, uid string) ([]uidMatch, error) {
	found := make([]*Felt, len(files))
	failures := make([]error, len(files))
	next := make(chan int)
	var wg sync.WaitGroup
	for range min(uidScanWorkers, len(files)) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range next {
				found[i], failures[i] = s.readUIDCandidate(files[i], uid)
			}
		}()
	}
	for i := range files {
		next <- i
	}
	close(next)
	wg.Wait()

	var matches []uidMatch
	for i, meta := range found {
		if failures[i] != nil {
			return nil, failures[i]
		}
		if meta != nil {
			matches = append(matches, uidMatch{file: files[i], meta: meta})
		}
	}
	return matches, nil
}

// readUIDCandidate returns matching metadata, absence, or an unreadable candidate.
// A parse failure after a prefilter hit cannot establish that the UID is absent.
func (s *Storage) readUIDCandidate(file fiberFile, uid string) (*Felt, error) {
	frontmatter, err := readFrontmatterFile(file.path)
	if err != nil {
		return nil, fmt.Errorf("reading UID candidate %s: %w", file.path, err)
	}
	if !frontmatterMayHoldUID(frontmatter, uid) {
		return nil, nil
	}
	meta, err := s.readFile(file, ParseMetadataOnly)
	if err != nil {
		return nil, err
	}
	if !meta.MatchesUID(uid) {
		return nil, nil
	}
	return meta, nil
}

// frontmatterMayHoldUID is a byte-level prefilter: a UID is a plain ASCII
// token, so frontmatter whose parsed UID matches contains it, in some case. A
// hit still has to parse and match. A UID spelled with YAML escapes
// (`id: "\x30\x31…"`) would be missed; felt writes ids as plain scalars.
func frontmatterMayHoldUID(frontmatter []byte, uid string) bool {
	return bytes.Contains(bytes.ToUpper(frontmatter), []byte(strings.ToUpper(uid)))
}

func (s *Storage) findExistingPathWithModeAndScope(scopeID, query string, mode ParseMode) (*Felt, bool, error) {
	query = cleanLookupID(query)
	if query == "" || !validLookupID(query) {
		return nil, false, nil
	}
	scopeID = cleanLookupID(scopeID)
	if scopeID != "" && !validLookupID(scopeID) {
		return nil, false, nil
	}
	var candidates []string
	if strings.Contains(query, "/") {
		candidates = []string{query}
	}
	for _, scope := range scopeChain(scopeID) {
		candidates = append(candidates, scopedQuery(scope, query))
	}
	// A query spelled with this store's own prefix in the enclosing store's
	// namespace names a local fiber — but only once the query's own spelling
	// has come up empty, so a local id that really starts with the prefix
	// keeps its address. Hence: appended last, never substituted.
	if local, stripped := s.ExternalRefs().Localize(query); stripped {
		if strings.Contains(local, "/") {
			candidates = append(candidates, local)
		}
		for _, scope := range scopeChain(scopeID) {
			candidates = append(candidates, scopedQuery(scope, local))
		}
	}

	seen := make(map[string]struct{}, len(candidates))
	for _, candidate := range candidates {
		candidate = path.Clean(candidate)
		if _, ok := seen[candidate]; ok {
			continue
		}
		seen[candidate] = struct{}{}

		f, ok, err := s.readExistingPathWithMode(candidate, mode)
		if ok || err != nil {
			return f, ok, err
		}
		// A candidate that names a stray fiber file stops the lookup: the
		// query means that file, and every later rule — a farther scope, the
		// slug rescue — would answer with a different fiber that `rm` or
		// `nest` then acts on.
		if rel, stray := s.strayAt(candidate); stray {
			return nil, false, strayHintError(&NoFiberMatchError{Query: query}, rel)
		}
	}
	return nil, false, nil
}

func validLookupID(id string) bool {
	return id != ".." && !strings.HasPrefix(id, "../") && !path.IsAbs(id)
}

func (s *Storage) readExistingPathWithMode(id string, mode ParseMode) (*Felt, bool, error) {
	filePath := s.Path(id)
	if !s.pathInStore(filePath) {
		return nil, false, nil
	}
	info, err := os.Stat(filePath)
	if os.IsNotExist(err) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, fmt.Errorf("checking file %s: %w", filePath, err)
	}
	if !readableFile(info) {
		return nil, false, nil
	}

	f, err := s.readPathWithMode(filePath, id, mode)
	if err != nil {
		return nil, true, err
	}
	f.ModifiedAt = info.ModTime()
	return f, true, nil
}

// ResolveAddPath disambiguates a new fiber's slug-path against the existing
// tree. When the leading segment of slug matches the basename of an existing
// fiber, the slug is rewritten so the new fiber lands under that fiber's
// parent — preventing silent top-level creation when the user meant to nest
// below a fiber that already lives deep in the tree.
//
// Resolution rules:
//   - Single-segment slugs (no `/`) are never resolved; top-level creation is
//     unambiguous in intent.
//   - A slug whose parent already exists as a directory in the tree — a
//     fiber, or a namespace directory such as roles/ that holds fibers without
//     a fiber of its own — is placed exactly as spelled; a basename match
//     elsewhere never overrides a path that exists. Slugs under RolesNamespace
//     are always placed as spelled: that namespace is fixed at the top level.
//   - If no existing fiber has a basename equal to the leading segment, the
//     slug is returned unchanged.
//   - If exactly one existing fiber matches, the new path is `<parent>/<slug>`,
//     and rewritten is true so the caller can inform the user.
//   - If the slug already corresponds to one of the candidate placements
//     (typically because the user passed a fully-qualified path), it's
//     returned as-is with rewritten=false — fully-qualified callers get no
//     surprise rewrite and no info chatter.
//   - If multiple candidates resolve to distinct paths, the function returns
//     an ambiguity error listing each candidate path; the caller must
//     fully-qualify the slug or opt into top-level placement.
func ResolveAddPath(slug string, existingIDs []string) (resolved string, rewritten bool, err error) {
	slug = path.Clean(strings.TrimSpace(slug))
	if !strings.Contains(slug, "/") {
		return slug, false, nil
	}
	leading := slug[:strings.Index(slug, "/")]
	if leading == RolesNamespace || NamespaceExists(ParentPath(slug), existingIDs) {
		return slug, false, nil
	}

	// Candidate parents: each existing fiber whose basename matches the
	// leading segment contributes its parent directory. Parents are
	// deduplicated because two fibers can't share the same id, but two
	// fibers can share a basename in different subtrees.
	var candidates []string
	seenParents := map[string]struct{}{}
	for _, id := range existingIDs {
		if path.Base(id) != leading {
			continue
		}
		parent := ParentPath(id)
		if _, ok := seenParents[parent]; ok {
			continue
		}
		seenParents[parent] = struct{}{}
		var resolvedPath string
		if parent == "" {
			resolvedPath = slug
		} else {
			resolvedPath = parent + "/" + slug
		}
		candidates = append(candidates, resolvedPath)
	}

	if len(candidates) == 0 {
		return slug, false, nil
	}

	// If the user's input already matches one of the candidate placements
	// (e.g. they passed a fully-qualified path or top-level was the right
	// answer), use it as-is — no rewrite, no info chatter.
	if slices.Contains(candidates, slug) {
		return slug, false, nil
	}

	if len(candidates) == 1 {
		return candidates[0], true, nil
	}

	// Ambiguous: stable-sorted candidate list for a deterministic error.
	sort.Strings(candidates)
	return "", false, fmt.Errorf(
		"%q could resolve to multiple existing locations:\n  %s\npass a fully-qualified path or --top-level to disambiguate",
		slug,
		strings.Join(candidates, "\n  "),
	)
}

// ResolveScopedIDIn resolves query by walking up from scopeID like lexical
// scope, with knowledge of the enclosing store for callers that have a *Storage
// in hand (see Storage.ExternalRefs). A nil external is the top-level-store
// case.
func ResolveScopedIDIn(ids []string, scopeID, query string, external *ExternalRefs, absent ...map[string]int) (string, error) {
	return newScopedIDResolverIn(ids, external, absent...).Resolve(scopeID, query)
}

type scopedIDResolver struct {
	external *ExternalRefs
	absent   map[string]int
	// strayAt, when set, names the stray fiber file an id would be (see
	// Storage.strayAt), so a query naming one stops there.
	strayAt      func(id string) (rel string, ok bool)
	ids          []string
	exact        map[string]struct{}
	parentSorted map[string][]scopedIDEntry
	byBase       map[string][]string
}

type scopedIDEntry struct {
	base string
	id   string
}

func newScopedIDResolverIn(ids []string, external *ExternalRefs, absent ...map[string]int) *scopedIDResolver {
	resolver := &scopedIDResolver{
		external:     external,
		ids:          make([]string, 0, len(ids)),
		exact:        make(map[string]struct{}, len(ids)),
		parentSorted: map[string][]scopedIDEntry{},
		byBase:       map[string][]string{},
	}
	if len(absent) > 0 {
		resolver.absent = absent[0]
	}
	for _, id := range ids {
		cleanID := path.Clean(id)
		resolver.ids = append(resolver.ids, cleanID)
		resolver.exact[cleanID] = struct{}{}

		parent := ParentPath(cleanID)
		base := path.Base(cleanID)
		resolver.parentSorted[parent] = append(resolver.parentSorted[parent], scopedIDEntry{base: base, id: cleanID})
		resolver.byBase[base] = append(resolver.byBase[base], cleanID)
	}
	sort.Strings(resolver.ids)
	for parent, entries := range resolver.parentSorted {
		sort.Slice(entries, func(i, j int) bool {
			if entries[i].base != entries[j].base {
				return entries[i].base < entries[j].base
			}
			return entries[i].id < entries[j].id
		})
		resolver.parentSorted[parent] = entries
	}
	return resolver
}

// resolution names the rule that answered a lookup.
type resolution int

const (
	// resolvedExact: the exact id, or the query joined to the citing fiber's
	// scope or one of its ancestors — spelled locally or with this view's
	// prefix in the enclosing store's namespace.
	resolvedExact resolution = iota
	// resolvedByTail: the query is the whole-segment tail of exactly one id
	// — a unique bare slug, or a correct partial path.
	resolvedByTail
	// resolvedByPrefix: the query is a string prefix of exactly one id in
	// scope, not a whole segment of it.
	resolvedByPrefix
	// resolvedBySlug: the stale-path rescue. The query's path matched
	// nothing and only its final segment was kept, so the rest of what it
	// wrote is contradicted by where the fiber actually lives.
	resolvedBySlug
)

// guess reports whether the rule guessed: kept less of the query than it
// wrote. A command that deletes or moves never acts on a guess.
func (v resolution) guess() bool {
	return v == resolvedByPrefix || v == resolvedBySlug
}

func (r *scopedIDResolver) Resolve(scopeID, query string) (string, error) {
	id, _, err := r.resolve(scopeID, query)
	return id, err
}

// resolve is Resolve, also reporting which rule answered.
//
// Resolution runs in tiers, and every exact answer — anywhere in the store
// this view is a lens on — outranks every inferred one. A query that spells
// out a real id means that id, even when a local id happens to begin with the
// same letters: `other/deep` names the enclosing store's `other/deep`, never
// this view's `other/deepx`.
//
//  1. Exact: the id itself or the query joined to a scope in the lexical
//     chain, in this store, then spelled with this view's own prefix, then
//     the id in the enclosing store written from its root (stray files count
//     as exact: a path naming one means that file).
//  2. Inferred locally: a unique whole-segment tail (exact basename or
//     partial path), then prefix completion along the scope chain.
//  3. Inferred by the enclosing store's own slug, suffix and prefix rules.
//  4. The basename rescue for a stale path.
func (r *scopedIDResolver) resolve(scopeID, query string) (string, resolution, error) {
	query = cleanLookupID(query)
	scopeID = cleanLookupID(scopeID)
	if query == "" {
		return "", resolvedExact, &NoFiberMatchError{Query: query}
	}

	if id, via, ok, err := r.resolveByPath(scopeID, query); ok || err != nil {
		return id, via, err
	}

	// Nothing in this store answers to the query. Before the basename rescue
	// below gets to guess, ask the enclosing store whether ITS inference
	// rules reach a fiber out there: a path that names a real fiber THERE is
	// not a stale local path, it is a link out of this view. This walks the
	// enclosing store's id list — once, memoized, and only on a local miss —
	// so a partial foreign path resolves whether or not its slug happens to
	// collide with a local one.
	//
	// The two rescues overlap, and this order resolves the overlap in the
	// enclosing store's favour. A stale local path whose slug is unique here
	// AND which the enclosing store INFERS — by its own suffix and basename
	// rules, over a far larger id set — is reported as external instead of
	// being repaired into the local fiber. The reader loses that repair, so
	// `felt check` reports it: an info issue naming both candidates, emitted
	// on the inferred branch only (see checkRelationshipIntegrity). The trade
	// is deliberate: a wrong redirect sends a reader one command away
	// (`felt -C ...`), while the misresolution it replaces silently answered
	// with the wrong fiber — and `felt rm` and `felt nest` act on that answer.
	if id, via, ok := r.external.Lookup(scopeID, query); ok {
		return "", resolvedExact, r.external.err(query, id, true, via != resolvedExact)
	}

	// Last resort: the query's final segment names exactly one fiber. This is
	// the rescue for a link whose PATH has gone stale — `felt nest` moves a
	// fiber and every wikilink written against the old path still points at the
	// right slug — and the store leans on it heavily (removing it turns some
	// five hundred healthy loom links into broken ones). It is also the step
	// that misreads a foreign path as a local slug, which is why an id known to
	// the enclosing store is refused above before ever reaching here.
	//
	// A one-segment query never lands here — it is its own tail, so the
	// unique-tail fallback already answered it — which makes every rescue a
	// written path that turned out wrong. `felt check` warns on each one.
	if ids := r.byBase[path.Base(query)]; len(ids) == 1 {
		return ids[0], resolvedBySlug, nil
	}

	if matches := r.suffixMatches(query); len(matches) > 1 {
		return "", resolvedExact, &AmbiguousFiberError{Query: query, Candidates: matches}
	}
	return "", resolvedExact, &NoFiberMatchError{Query: query}
}

// ResolvePath is the answer a reference's PATH gives, as opposed to the one
// its slug gives: tiers 1 and 2 of resolve, the steps it takes before it asks
// the enclosing store to infer or falls back to the basename rescue. A query
// resolve answers with resolvedBySlug is exactly one ResolvePath does not
// answer: a stale path held up only by its final segment. A path that names a
// fiber in the enclosing store answers nothing here either — it is a link out
// of this view, and a move inside the view leaves it alone.
func (r *scopedIDResolver) ResolvePath(scopeID, query string) (string, bool) {
	query = cleanLookupID(query)
	scopeID = cleanLookupID(scopeID)
	if query == "" {
		return "", false
	}
	id, _, ok, err := r.resolveByPath(scopeID, query)
	return id, ok && err == nil
}

// resolveByPath is resolve's tiers 1 and 2: every exact answer, then local
// inference. ok is false with a nil error when nothing matched; a non-nil
// error is a hard stop (a stray file, an ambiguity, an id that lives in the
// enclosing store), not an invitation to try the fallbacks in resolve.
func (r *scopedIDResolver) resolveByPath(scopeID, query string) (string, resolution, bool, error) {
	// store:path names a fiber by its store; no rule over this store's ids may
	// answer it (see Storage.resolveStoreLink).
	if _, _, ok := SplitStoreRef(query); ok {
		return "", resolvedExact, false, &NoFiberMatchError{Query: query}
	}
	if err := absentNeighborError(query, r.absent); err != nil {
		return "", resolvedExact, false, err
	}
	if id, ok, err := r.exactInStore(scopeID, query); ok || err != nil {
		return id, resolvedExact, ok, err
	}

	// A target spelled from the enclosing store's namespace but pointing back
	// into this one (`ai-futures/felt/debug`) names a LOCAL fiber. It is tried
	// only after the query's own spelling, so a local fiber whose id
	// genuinely begins with this store's own prefix still answers to it — and
	// a miss keeps the query the caller typed in its error.
	local, localized := r.external.Localize(query)
	if localized {
		if id, ok, err := r.exactInStore(scopeID, local); ok || err != nil {
			return id, resolvedExact, ok, err
		}
	}

	// A path naming a stray fiber file in the enclosing store means that
	// file; the enclosing store's own slug and suffix rules must not answer
	// it with a same-named fiber elsewhere.
	if rel, ok := r.external.strayAt(scopeID, query); ok {
		return "", resolvedExact, false, strayHintError(&NoFiberMatchError{Query: query}, rel)
	}

	// A query that is a fiber's id in the enclosing store, written out from
	// its root, is a link out of this view. That is how a foreign id is
	// normally written (it is what `felt ls` prints and what a user copies),
	// and it is what lets `felt rm ai-futures/portolan/debug` reach the fiber
	// it names. A stat pair, memoized — no walk. A spelling relative to the
	// citing fiber's scopes out there is the enclosing store's inference,
	// asked by resolve after this store's own.
	if id, ok := r.external.LookupPath(query); ok {
		return "", resolvedExact, false, r.external.err(query, id, false, false)
	}

	if id, via, ok, err := r.inferInStore(scopeID, query); ok || err != nil {
		return id, via, ok, err
	}
	if localized {
		if id, via, ok, _ := r.inferInStore(scopeID, local); ok {
			return id, via, true, nil
		}
	}
	return "", resolvedExact, false, nil
}

// exactInStore answers a query that names an id in this store outright: the
// id itself, or the query joined to the citing fiber's scope or one of its
// ancestors, innermost first. A candidate naming a stray fiber file is a hard
// stop — that file is what the query means, and no looser rule may answer it
// with some other fiber.
func (r *scopedIDResolver) exactInStore(scopeID, query string) (string, bool, error) {
	if _, ok := r.exact[query]; ok {
		return query, true, nil
	}
	for _, scope := range scopeChain(scopeID) {
		candidate := scopedQuery(scope, query)
		if _, ok := r.exact[candidate]; ok {
			return candidate, true, nil
		}
		if r.strayAt != nil {
			if rel, ok := r.strayAt(candidate); ok {
				return "", false, strayHintError(&NoFiberMatchError{Query: query}, rel)
			}
		}
	}
	return "", false, nil
}

// inferInStore completes a query no id in this store matches exactly: first
// the whole-segment tail of exactly one id anywhere in the store (an exact
// basename or partial path), then a string prefix of exactly one id along the
// scope chain (a segmented query completes as a path, a bare one as a
// sibling's basename). When multiple ids share the exact whole-segment tail,
// prefix completion does not override them; ambiguity is left to resolve.
func (r *scopedIDResolver) inferInStore(scopeID, query string) (string, resolution, bool, error) {
	// Whole-segment tail anywhere in the store beats prefix completion: a
	// fiber literally named `report` (e.g. `a/report`) answers `report` ahead
	// of a sibling named `report2`.
	if matches := r.suffixMatches(query); len(matches) == 1 {
		return matches[0], resolvedByTail, true, nil
	} else if len(matches) > 1 {
		return "", resolvedExact, false, nil
	}

	segmented := strings.Contains(query, "/")
	for _, scope := range scopeChain(scopeID) {
		var matches []string
		if segmented {
			matches = r.prefixMatches(scopedQuery(scope, query))
		} else {
			matches = r.basenamePrefixMatches(scope, query)
		}
		switch len(matches) {
		case 0:
			continue
		case 1:
			return matches[0], resolvedByPrefix, true, nil
		default:
			return "", resolvedExact, false, fmt.Errorf("ambiguous ID %q in scope %q matches: %s", query, displayScope(scope), strings.Join(matches, ", "))
		}
	}

	return "", resolvedExact, false, nil
}

// suffixMatches lists the ids a query names the tail of; exactly one is a
// resolution, several an ambiguity.
//
// The match must land on a SEGMENT boundary, and the whole query has to
// participate: matching only `path.Base(query)` would turn a link written out
// in full to a fiber in ANOTHER store — [[ai-futures/portolan/debug]] — into a
// link to whatever local fiber happens to be called `debug`. A path that fails
// here is a path with no home in this store, and saying so is the honest
// answer. A one-segment query is its own tail.
func (r *scopedIDResolver) suffixMatches(query string) []string {
	// Any id ending in `query` ends in its basename, so the basename bucket is
	// the candidate set — the loop only has to reject the near misses.
	suffix := "/" + query
	var matches []string
	for _, id := range r.byBase[path.Base(query)] {
		if id == query || strings.HasSuffix(id, suffix) {
			matches = append(matches, id)
		}
	}
	sort.Strings(matches)
	return matches
}

func (r *scopedIDResolver) prefixMatches(candidate string) []string {
	start := sort.SearchStrings(r.ids, candidate)
	var matches []string
	for _, id := range r.ids[start:] {
		if id != candidate && !strings.HasPrefix(id, candidate) {
			break
		}
		matches = append(matches, id)
	}
	return matches
}

func (r *scopedIDResolver) basenamePrefixMatches(scopeID, query string) []string {
	entries := r.parentSorted[scopeID]
	start := sort.Search(len(entries), func(i int) bool {
		return entries[i].base >= query
	})
	var matches []string
	for _, entry := range entries[start:] {
		if !strings.HasPrefix(entry.base, query) {
			break
		}
		matches = append(matches, entry.id)
	}
	return matches
}

// cleanLookupID trims and cleans a query or scope id; an empty or "." one is "".
func cleanLookupID(id string) string {
	id = strings.TrimSpace(id)
	if id == "" {
		return ""
	}
	id = path.Clean(id)
	if id == "." {
		return ""
	}
	return id
}

func scopeChain(scopeID string) []string {
	scopeID = cleanLookupID(scopeID)
	if scopeID == "" {
		return []string{""}
	}
	var scopes []string
	for {
		scopes = append(scopes, scopeID)
		parent := ParentPath(scopeID)
		if parent == "" {
			break
		}
		scopeID = parent
	}
	return append(scopes, "")
}

func scopedQuery(scopeID, query string) string {
	if scopeID == "" {
		return query
	}
	return path.Join(scopeID, query)
}

func displayScope(scopeID string) string {
	if scopeID == "" {
		return "."
	}
	return scopeID
}
