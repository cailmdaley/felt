package felt

import (
	"bytes"
	"os"
	"slices"
	"sort"
	"strings"
)

// Citation is a resolved link from one fiber's body or outcome to another — a
// narrative reference surfaced under `show --citations`.
type Citation struct {
	SourceID   string
	TargetID   string
	Fragment   string
	SourceName string
}

// DataFlowConsumer is a fiber that names another as a data-flow input via the
// `inputs.from` convention — surfaced under `show --consumers`.
type DataFlowConsumer struct {
	SourceID   string
	TargetID   string
	OutputID   string
	InputID    string
	SourceName string
}

// ScanRelationships answers both reverse-reference queries for a target in a
// single markdown walk, since one pass over the references yields both edge
// kinds. Callers needing only one side discard the other — the walk cost is
// the same either way.
func (s *Storage) ScanRelationships(targetID string) ([]Citation, []DataFlowConsumer, error) {
	if s.cacheDir != "" {
		return s.scanRelationshipsIndexed(targetID)
	}
	files, err := s.listFiberFiles()
	if err != nil {
		return nil, nil, err
	}
	absent, err := s.AbsentNeighbors()
	if err != nil {
		return nil, nil, err
	}
	resolver := newScopedIDResolverIn(sortedFileIDs(files), s.ExternalRefs(), absent)
	collect := newRelationshipCollector(s, targetID)
	s.iterReferences(files, resolver, func(r resolvedRef) {
		if r.ResolvedID == targetID {
			collect.add(r)
		}
	})
	sortCitations(collect.citations)
	sortConsumers(collect.consumers)
	return collect.citations, collect.consumers, nil
}

// ScanRelationshipsAcrossStore is ScanRelationships plus the enclosing store's
// backlinks, labelled by their full outer ids, and the other named stores',
// labelled store:path.
//
// A view narrows what is listed, not what points at you, and in a substore the
// fibers most likely to cite this one live in the rest of the loom. But the
// answer costs a walk of every body out there — five thousand fibers, most of
// a second — so it is not what the default `felt show` pays for on its way to
// printing a fiber. Only the verbs whose whole subject IS the backlinks
// (`--citations`, `--consumers`) ask for this; `-d summary`'s back-ref block
// stays view-local, like the listing it sits in.
func (s *Storage) ScanRelationshipsAcrossStore(targetID string) ([]Citation, []DataFlowConsumer, error) {
	citations, consumers, err := s.ScanRelationships(targetID)
	if err != nil {
		return nil, nil, err
	}
	outerCitations, outerConsumers, err := s.outerRelationships(targetID)
	if err != nil {
		return nil, nil, err
	}
	peerCitations, peerConsumers, err := s.peerRelationships(targetID)
	if err != nil {
		return nil, nil, err
	}
	citations = slices.Concat(citations, outerCitations, peerCitations)
	consumers = slices.Concat(consumers, outerConsumers, peerConsumers)
	sortCitations(citations)
	sortConsumers(consumers)
	return citations, consumers, nil
}

// outerRelationships collects back-references from the enclosing store.
func (s *Storage) outerRelationships(targetID string) (citations []Citation, consumers []DataFlowConsumer, err error) {
	if s.cacheDir != "" {
		return s.scanOuterRelationshipsIndexed(targetID)
	}
	collect := newRelationshipCollector(s, targetID)
	err = s.iterOuterReferences(func(r resolvedRef, id string) {
		if id == targetID {
			collect.add(r)
		}
	})
	return collect.citations, collect.consumers, err
}

// iterOuterReferences yields every reference the enclosing store's fibers make
// into this one, with the target's id here. This store's own subtree is
// excluded as a source: a local scan reads it, and reporting a link twice under
// two spellings is worse than not reporting it.
func (s *Storage) iterOuterReferences(yield func(r resolvedRef, id string)) error {
	external := s.ExternalRefs()
	if external == nil {
		return nil
	}
	prefix := external.Prefix()
	outer := s.openRoot(external.root)
	files, err := outer.listFiberFiles()
	if err != nil {
		return err
	}
	outside := make([]fiberFile, 0, len(files))
	for _, file := range files {
		if file.id == prefix || strings.HasPrefix(file.id, prefix+"/") {
			continue
		}
		outside = append(outside, file)
	}
	absent, err := outer.AbsentNeighbors()
	if err != nil {
		return err
	}
	// The resolver needs every outer id, including this store's own, so a link
	// out there still resolves to its target; only the SOURCES are narrowed.
	outer.iterReferences(outside, newScopedIDResolverIn(sortedFileIDs(files), nil, absent), func(r resolvedRef) {
		if id, inside := strings.CutPrefix(r.ResolvedID, prefix+"/"); inside {
			yield(r, id)
		}
	})
	return nil
}

// peerRelationships collects the store:path references to targetID, each
// source outside this store's namespace labelled by its own address.
func (s *Storage) peerRelationships(targetID string) (citations []Citation, consumers []DataFlowConsumer, err error) {
	target, ok := s.addressOf(targetID)
	if !ok {
		return nil, nil, nil
	}
	err = s.iterStoreRefs(target.Store, func(r resolvedRef) {
		if r.ResolvedID != target.ID {
			return
		}
		if r.Kind == refKindReference {
			citations = append(citations, Citation{r.Source.ID, targetID, r.Fragment, r.Source.DisplayName()})
		} else {
			consumers = append(consumers, DataFlowConsumer{r.Source.ID, targetID, r.Fragment, r.InputID, r.Source.DisplayName()})
		}
	})
	return citations, consumers, err
}

// iterStoreRefs yields every reference that reaches a fiber of the named store
// by its store:path, ResolvedID being the fiber's id there. The sources are the
// other named stores' fibers and those of the store s reads, which may mount
// the named one.
func (s *Storage) iterStoreRefs(store string, yield func(resolvedRef)) error {
	holder, err := s.NamedStore(store)
	if err != nil {
		return err
	}
	sources := s.Peers()
	peers := len(sources)
	namespace := NamespaceStorage(s)
	if own, named := s.addressIn(namespace.root, ""); !named || own.Store != store {
		sources = append(sources, Peer{own.Store, namespace})
	}
	seen := map[string]bool{}
	for i, peer := range sources {
		felts, err := peer.Mentioning(store + ":")
		if err != nil {
			return err
		}
		for _, f := range felts {
			source, named := s.addressOfFile(f.Path)
			if seen[f.Path] || !named && i < peers || named && source.Store == store {
				continue
			}
			seen[f.Path] = true
			if i < peers {
				f.ID = StoreRef(source.Store, source.ID)
			}
			_ = iterRefsResolved([]*Felt{f}, newScopedIDResolverIn(nil, nil), func(r resolvedRef) error {
				in, id, ok := SplitStoreRef(r.RawTarget)
				if !ok || in != store {
					return nil
				}
				if r.ResolvedID, r.Via, r.ResolveErr = holder.resolveStoreLink(in, id); r.ResolveErr == nil {
					yield(r)
				}
				return nil
			})
		}
	}
	return nil
}

// iterReferences yields every reference among files that resolves. A file that
// does not parse is no source.
func (s *Storage) iterReferences(files []fiberFile, resolver *scopedIDResolver, yield func(resolvedRef)) {
	_ = iterRefsResolvedSkipping(s.readReferring(files), resolver, s.isCompanionLink, func(r resolvedRef) error {
		if r.ResolveErr == nil {
			yield(r)
		}
		return nil
	})
}

// relationshipCollector gathers the references to one fiber. A source's
// frontmatter is parsed, for its name, only once it holds one: the rest of the
// store costs its bytes, not its YAML.
type relationshipCollector struct {
	storage   *Storage
	targetID  string
	seen      map[Citation]bool
	names     map[string]string
	citations []Citation
	consumers []DataFlowConsumer
}

func newRelationshipCollector(s *Storage, targetID string) *relationshipCollector {
	return &relationshipCollector{storage: s, targetID: targetID, seen: map[Citation]bool{}, names: map[string]string{}}
}

func (c *relationshipCollector) add(r resolvedRef) {
	name, ok := c.name(r.Source)
	if !ok {
		return
	}
	switch r.Kind {
	case refKindReference:
		citation := Citation{SourceID: r.Source.ID, TargetID: c.targetID, Fragment: r.Fragment, SourceName: name}
		if !c.seen[citation] {
			c.seen[citation] = true
			c.citations = append(c.citations, citation)
		}
	case refKindDataFlow:
		c.consumers = append(c.consumers, DataFlowConsumer{
			SourceID:   r.Source.ID,
			TargetID:   c.targetID,
			OutputID:   r.Fragment,
			InputID:    r.InputID,
			SourceName: name,
		})
	}
}

// name is source's display name, ok false when its frontmatter does not parse.
func (c *relationshipCollector) name(source *Felt) (name string, ok bool) {
	if name, ok := c.names[source.ID]; ok {
		return name, name != ""
	}
	c.names[source.ID] = ""
	f, err := readFiberAt(source.Path, source.Path, source.ID, ParseMetadataOnly)
	if err != nil {
		c.storage.warnUnparsed(source.Path, err)
		return "", false
	}
	c.names[source.ID] = f.DisplayName()
	return c.names[source.ID], true
}

// readReferring reads the fibers among files that may refer to another, each
// carrying only its id, path, body, outcome and inputs. Everything a body
// refers to is in its bytes, so only a frontmatter that may spell a link or an
// inputs field is parsed.
func (s *Storage) readReferring(files []fiberFile) []*Felt {
	felts := make([]*Felt, len(files))
	failures := make([]error, len(files))
	parallelFileWork(len(files), func(i int) {
		data, err := os.ReadFile(files[i].path)
		if err != nil {
			failures[i] = err
			return
		}
		frontmatter, body, err := SplitFrontmatter(data, true)
		if err != nil {
			failures[i] = err
			return
		}
		f := &Felt{ID: files[i].id, Body: body}
		if bytes.Contains(frontmatter, []byte("inputs")) || mayHoldRefs(string(frontmatter)) {
			if f, failures[i] = Parse(files[i].id, data); failures[i] != nil {
				return
			}
		} else if !mayHoldRefs(body) {
			return
		}
		f.Path = canonicalPath(files[i])
		felts[i] = f
	})
	for i, err := range failures {
		if err != nil {
			s.warnUnparsed(files[i].path, err)
		}
	}
	return slices.DeleteFunc(felts, func(f *Felt) bool { return f == nil })
}

// Ref edge-kind discriminants, matching the link table's edge_type values.
const (
	refKindReference = "reference"
	refKindDataFlow  = "data_flow"
)

// Where a narrative reference is written, as felt check names it.
const (
	pathBody    = "body"
	pathOutcome = "frontmatter.outcome"
)

// resolvedRef is one outbound reference from a source fiber after scope
// resolution. It carries BOTH outcomes: ResolvedID is set when resolution
// succeeded, ResolveErr is set otherwise (check emits a broken-ref issue on
// the unresolved branch). The fields are sufficient to reconstruct every
// site-specific need without a second pass over the source.
type resolvedRef struct {
	Source    *Felt
	Kind      string // refKindReference | refKindDataFlow
	RawTarget string // body ref target, or the data-flow target fiber
	Fragment  string
	InputID   string // data-flow input id; empty for prose refs and unlabelled inputs
	Path      string // where it is written: pathBody, pathOutcome or DataFlowInputRef.Path
	// Label is the human-facing reference rendering used in broken-ref
	// messages: BodyRef.String() for references, and the data-flow source
	// spelling (full `input.From` when it carries a fragment, else the bare
	// target fiber) for data-flow refs.
	Label      string
	ResolvedID string
	// Via is the rule that resolved the reference; meaningful only when
	// ResolveErr is nil.
	Via        resolution
	ResolveErr error
}

// iterRefsResolved walks every outbound reference (the body's, the outcome's,
// then data-flow inputs) of each felt in document order, resolving each against the
// prebuilt resolver and invoking yield once per ref. Empty/blank data-flow
// targets are skipped before yielding. A non-nil yield error halts iteration
// and propagates.
//
// The resolver is passed in, not built here, so a caller that walks many fibers
// against the same id set builds it once for the whole walk — newScopedIDResolverIn
// rebuilds maps + sorts over every id. Extraction, the costly half over a
// whole store, runs across workers first; resolution and yield stay in order.
func iterRefsResolved(felts []*Felt, resolver *scopedIDResolver, yield func(resolvedRef) error) error {
	return iterRefsResolvedSkipping(felts, resolver, nil, yield)
}

func iterRefsResolvedSkipping(felts []*Felt, resolver *scopedIDResolver, skip func(*Felt, bodyRefSite) bool, yield func(resolvedRef) error) error {
	proseRefs := make([][2][]BodyRef, len(felts))
	parallelFileWork(len(felts), func(i int) {
		for part, text := range [2]string{felts[i].Body, felts[i].Outcome} {
			proseRefs[i][part] = extractBodyRefs(text, func(site bodyRefSite) bool {
				return skip != nil && skip(felts[i], site)
			})
		}
	})
	for i, f := range felts {
		for part, where := range [2]string{pathBody, pathOutcome} {
			for _, ref := range proseRefs[i][part] {
				resolved, via, err := resolver.resolve(f.ID, ref.Target)
				if err := yield(resolvedRef{
					Source:     f,
					Kind:       refKindReference,
					RawTarget:  ref.Target,
					Fragment:   ref.Fragment,
					Path:       where,
					Label:      ref.String(),
					ResolvedID: resolved,
					Via:        via,
					ResolveErr: err,
				}); err != nil {
					return err
				}
			}
		}
		for _, input := range f.DataFlowInputs() {
			targetFiber, fragment := splitDataFlowRef(input.From)
			if targetFiber == "" {
				continue
			}
			label := targetFiber
			if strings.TrimSpace(fragment) != "" {
				label = input.From
			}
			resolved, via, err := resolver.resolve(f.ID, targetFiber)
			if err := yield(resolvedRef{
				Source:     f,
				Kind:       refKindDataFlow,
				RawTarget:  targetFiber,
				Fragment:   fragment,
				InputID:    input.InputID,
				Path:       input.Path(),
				Label:      label,
				ResolvedID: resolved,
				Via:        via,
				ResolveErr: err,
			}); err != nil {
				return err
			}
		}
	}
	return nil
}

func sortCitations(citations []Citation) {
	sort.Slice(citations, func(i, j int) bool {
		if citations[i].SourceID != citations[j].SourceID {
			return citations[i].SourceID < citations[j].SourceID
		}
		return citations[i].Fragment < citations[j].Fragment
	})
}

func sortConsumers(consumers []DataFlowConsumer) {
	sort.Slice(consumers, func(i, j int) bool {
		leftOutput := strings.TrimSpace(consumers[i].OutputID)
		rightOutput := strings.TrimSpace(consumers[j].OutputID)
		if leftOutput != rightOutput {
			return leftOutput < rightOutput
		}
		if consumers[i].SourceID != consumers[j].SourceID {
			return consumers[i].SourceID < consumers[j].SourceID
		}
		return strings.TrimSpace(consumers[i].InputID) < strings.TrimSpace(consumers[j].InputID)
	})
}

func sortedFileIDs(files []fiberFile) []string {
	ids := make([]string, 0, len(files))
	for _, file := range files {
		ids = append(ids, file.id)
	}
	sort.Strings(ids)
	return ids
}
