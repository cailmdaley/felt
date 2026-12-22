package felt

import (
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
)

const (
	CheckLevelError   = "error"
	CheckLevelWarning = "warning"
	CheckLevelInfo    = "info"
)

// LegacyFlatMigrationHint names the safe path for migrating a flat store.
const LegacyFlatMigrationHint = "run `felt migrate --dry-run`, then `felt migrate`"

type CheckIssue struct {
	Level   string `json:"level"`
	FiberID string `json:"fiber_id"`
	Path    string `json:"path,omitempty"`
	Message string `json:"message"`
}

func (i CheckIssue) String() string {
	location := i.FiberID
	if location == "" {
		return fmt.Sprintf("%s: %s", strings.ToUpper(i.Level), i.Message)
	}
	if i.Path != "" {
		location += " " + i.Path
	}
	return fmt.Sprintf("%s: %s: %s", strings.ToUpper(i.Level), location, i.Message)
}

// FixedByMigrate reports whether `felt migrate` resolves the issue: the layout
// errors — flat files at the root, stray fiber files below it — whose message
// ends by recommending it.
func (i CheckIssue) FixedByMigrate() bool {
	return strings.HasSuffix(i.Message, LegacyFlatMigrationHint)
}

// Check inspects fibers for substrate problems in the relationship model:
// broken narrative/data-flow references plus repository layout/legacy issues.
//
// external comes from Storage.ExternalRefs and is nil for a top-level store.
// It is what keeps a link into the enclosing store — healthy, just outside
// this view — from being reported as broken.
//
// strays are the store's stray fiber files (Storage.StrayFibers). A reference
// that names one is broken — the file is not a fiber yet — rather than
// rescued into a same-named fiber elsewhere.
func Check(felts []*Felt, external *ExternalRefs, strays ...StrayFiber) []CheckIssue {
	issues := checkNativeMetadata(felts)
	issues = append(issues, checkRelationshipIntegrity(felts, external, strays, nil, "", nil, nil)...)

	sortIssues(issues)
	return issues
}

// checkNativeMetadata validates felt-owned frontmatter fields; currently only
// that name is non-empty.
func checkNativeMetadata(felts []*Felt) []CheckIssue {
	var issues []CheckIssue
	for _, f := range felts {
		if strings.TrimSpace(f.Name) == "" {
			issues = append(issues, CheckIssue{
				Level:   CheckLevelError,
				FiberID: f.ID,
				Path:    "frontmatter.name",
				Message: "name cannot be empty",
			})
		}
	}
	return issues
}

// CheckStructure inspects the .felt/ layout for structural problems:
// slug collisions between bare (<slug>.md) and nested (<slug>/<slug>.md)
// fiber forms, multiple bare .md files at .felt/ root (which would mean
// .felt/ itself does not have a single entry-point fiber), and stray fiber
// files below the root (see StrayFiber).
func CheckStructure(s *Storage) ([]CheckIssue, error) {
	root, err := filepath.EvalSymlinks(s.root)
	if err != nil {
		return nil, fmt.Errorf("resolving .felt path: %w", err)
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil, fmt.Errorf("reading .felt directory: %w", err)
	}

	var bareSlugs []string
	bareSet := map[string]struct{}{}
	nestedSet := map[string]struct{}{}
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() {
			nestedPath := filepath.Join(root, name, name+FileExt)
			if info, err := os.Stat(nestedPath); err == nil && !info.IsDir() {
				nestedSet[name] = struct{}{}
			}
			continue
		}
		if name == MystConfigName || !strings.HasSuffix(name, FileExt) {
			continue
		}
		slug := strings.TrimSuffix(name, FileExt)
		bareSlugs = append(bareSlugs, slug)
		bareSet[slug] = struct{}{}
	}

	var issues []CheckIssue
	if len(bareSlugs) > 1 {
		sort.Strings(bareSlugs)
		issues = append(issues, CheckIssue{
			Level:   CheckLevelError,
			FiberID: ".",
			Message: fmt.Sprintf("multiple bare fiber files at .felt/ root: %s — at most one (the entry-point fiber) is allowed; %s", strings.Join(bareSlugs, ", "), LegacyFlatMigrationHint),
		})
	}
	for slug := range bareSet {
		if _, nested := nestedSet[slug]; nested {
			issues = append(issues, CheckIssue{
				Level:   CheckLevelError,
				FiberID: slug,
				Message: fmt.Sprintf("slug collision: both bare .felt/%s.md and nested .felt/%s/%s.md exist", slug, slug, slug),
			})
		}
	}

	strays, err := s.StrayFibers()
	if err != nil {
		return nil, err
	}
	issues = append(issues, checkStrayFibers(strays)...)

	sortIssues(issues)
	return issues, nil
}

// CheckLegacyFormat inspects raw fiber files for storage-model residue that
// should be eliminated by the relationship-model migration.
func CheckLegacyFormat(s *Storage) ([]CheckIssue, error) {
	files, err := s.listFiberFiles()
	if err != nil {
		return nil, err
	}

	var issues []CheckIssue
	for _, file := range files {
		data, err := os.ReadFile(file.path)
		if err != nil {
			return nil, fmt.Errorf("reading fiber %s: %w", file.path, err)
		}
		frontmatter, body, err := SplitFrontmatter(data, true)
		if err != nil {
			continue
		}
		_, renamedTitle, err := normalizeLegacyFrontmatter(frontmatter)
		if err != nil {
			continue
		}
		if renamedTitle {
			issues = append(issues, CheckIssue{
				Level:   CheckLevelError,
				FiberID: file.id,
				Path:    "frontmatter",
				Message: `legacy frontmatter key "title" should be renamed to "name"`,
			})
		}
		if _, strippedAnchor := stripLegacyMystAnchor(file.id, body); strippedAnchor {
			issues = append(issues, CheckIssue{
				Level:   CheckLevelError,
				FiberID: file.id,
				Path:    "body",
				Message: "legacy MyST anchor should be removed",
			})
		}
	}

	sortIssues(issues)
	return issues, nil
}

// Check checks this store's relationships, including its root fiber's neighbors.
func (s *Storage) Check(felts []*Felt, strays ...StrayFiber) ([]CheckIssue, error) {
	rootID, absent, err := s.neighborState()
	if err != nil && rootID == "" {
		return nil, err
	}
	issues := checkNativeMetadata(felts)
	if err != nil {
		issues = append(issues, CheckIssue{Level: CheckLevelError, FiberID: rootID, Path: "frontmatter.neighbors", Message: err.Error()})
	}
	issues = append(issues, checkRelationshipIntegrity(felts, s.ExternalRefs(), strays, absent, rootID, s.isCompanionLink, s.resolveStoreLink)...)
	sortIssues(issues)
	return issues, nil
}

// isNonFiberDiskPath reports whether absPath exists on disk as a file or a
// directory that is not itself a fiber directory (no <basename>.md inside it).
func isNonFiberDiskPath(absPath string) bool {
	info, err := os.Stat(absPath)
	if err != nil {
		return false
	}
	if info.IsDir() {
		if _, err := os.Stat(filepath.Join(absPath, filepath.Base(absPath)+FileExt)); err == nil {
			return false
		}
	}
	return true
}

// isCompanionLink recognizes markdown targets relative to the source document
// that resolve on disk to a file or a non-fiber directory. A directory carrying
// its own fiber stays a fiber reference.
func (s *Storage) isCompanionLink(source *Felt, site bodyRefSite) bool {
	if site.markdownTarget == "" {
		return false
	}
	docPath := source.Path
	if docPath == "" {
		docPath = s.Path(source.ID)
	}
	target := filepath.Join(filepath.Dir(docPath), filepath.FromSlash(site.markdownTarget))
	return isNonFiberDiskPath(target)
}

func checkRelationshipIntegrity(felts []*Felt, external *ExternalRefs, strays []StrayFiber, absent map[string]int, neighborRoot string, skip func(*Felt, bodyRefSite) bool, resolveStoreLink func(store, id string) (string, resolution, error)) []CheckIssue {
	ids := make([]string, 0, len(felts))
	byID := make(map[string]*Felt, len(felts))
	for _, f := range felts {
		ids = append(ids, f.ID)
		byID[f.ID] = f
	}
	sort.Strings(ids)

	var issues []CheckIssue
	resolver := newScopedIDResolverIn(ids, external, absent)
	if len(strays) > 0 {
		byID := make(map[string]string, len(strays))
		for _, sf := range strays {
			byID[sf.ID] = sf.Rel
		}
		resolver.strayAt = func(id string) (string, bool) {
			rel, ok := byID[id]
			return rel, ok
		}
	}
	unmounted := map[string]int{}
	_ = iterRefsResolvedSkipping(felts, resolver, skip, func(r resolvedRef) error {
		if store, id, ok := SplitStoreRef(r.RawTarget); ok {
			if issue := checkStoreLink(r, store, id, resolveStoreLink, unmounted); issue != nil {
				issues = append(issues, *issue)
			}
			return nil
		}
		// A reference that resolves to a fiber in the enclosing store is not
		// broken — this store simply cannot see it. Silence, not an issue,
		// EXCEPT where an INFERRED external hit shadowed a local basename
		// rescue: the reader loses the local repair that would otherwise apply, and that loss
		// should be visible rather than silent. A link written out in full
		// from the enclosing store's root is not that case — it is someone
		// naming the fiber they meant, and it gets the same silence a healthy
		// local link gets, local twin or no.
		if errors.Is(r.ResolveErr, ErrExternalReference) {
			if ref, ok := AsExternalReference(r.ResolveErr); ok && ref.Inferred {
				if local := resolver.byBase[path.Base(cleanLookupID(r.RawTarget))]; len(local) == 1 {
					issues = append(issues, CheckIssue{
						Level:   CheckLevelInfo,
						FiberID: r.Source.ID,
						Path:    r.Path,
						Message: fmt.Sprintf("reference %q resolves to %s in the enclosing store, shadowing a local basename rescue to %s", r.Label, ref.ID, local[0]),
					})
				}
			}
			return nil
		}
		if r.ResolveErr != nil {
			neighbor := strings.SplitN(cleanLookupID(r.RawTarget), "/", 2)[0]
			if _, ok := absent[neighbor]; ok {
				absent[neighbor]++
				return nil
			}
		}
		if r.ResolveErr == nil && r.Via == resolvedBySlug {
			// Resolution keeps a stale path working through its final
			// segment; check is where that repair becomes visible, before a
			// second fiber with the same slug quietly redirects the link.
			// The same classification is what rm, nest and unnest refuse.
			issues = append(issues, CheckIssue{
				Level:   CheckLevelWarning,
				FiberID: r.Source.ID,
				Path:    r.Path,
				Message: fmt.Sprintf("stale path in reference %q: no fiber lives there; it resolves to %s only by its final segment", r.Label, r.ResolvedID),
			})
		}
		if r.Kind == refKindReference {
			level, kind := proseRefSeverity(r)
			if r.ResolveErr != nil {
				issues = append(issues, CheckIssue{
					Level:   level,
					FiberID: r.Source.ID,
					Path:    r.Path,
					Message: fmt.Sprintf("broken %s reference %q", kind, r.Label) + strayReason(r.ResolveErr),
				})
				return nil
			}
			if strings.TrimSpace(r.Fragment) != "" && !hasFrontmatterElement(byID[r.ResolvedID], r.Fragment) {
				issues = append(issues, CheckIssue{
					Level:   level,
					FiberID: r.Source.ID,
					Path:    r.Path,
					Message: fmt.Sprintf("broken %s reference %q: target has no element %q", kind, r.Label, r.Fragment),
				})
			}
			return nil
		}
		// data-flow reference
		if r.ResolveErr != nil {
			issues = append(issues, CheckIssue{
				Level:   CheckLevelError,
				FiberID: r.Source.ID,
				Path:    r.Path,
				Message: fmt.Sprintf("broken data-flow reference %q", r.Label) + strayReason(r.ResolveErr),
			})
			return nil
		}
		if strings.TrimSpace(r.Fragment) != "" && !hasOutput(byID[r.ResolvedID], r.Fragment) {
			issues = append(issues, CheckIssue{
				Level:   CheckLevelError,
				FiberID: r.Source.ID,
				Path:    r.Path,
				Message: fmt.Sprintf("broken data-flow reference %q: target has no output %q", r.Label, r.Fragment),
			})
		}
		return nil
	})
	for store, count := range unmounted {
		issues = append(issues, CheckIssue{Level: CheckLevelInfo, FiberID: neighborRoot, Message: fmt.Sprintf("%s: not mounted, %d %s", store, count, Pluralize(count, "link", "links"))})
	}
	for neighbor, count := range absent {
		if count > 0 {
			issues = append(issues, CheckIssue{Level: CheckLevelInfo, FiberID: neighborRoot, Message: fmt.Sprintf("%s: not mounted, %d %s", neighbor, count, Pluralize(count, "link", "links"))})
		}
	}
	return issues
}

// proseRefSeverity is the level a broken narrative reference reports at and
// what check calls it. An outcome is a record of what was found, often years
// old, so a dead link in one is a warning where a body's is an error.
func proseRefSeverity(r resolvedRef) (level, kind string) {
	if r.Path == pathOutcome {
		return CheckLevelWarning, "outcome"
	}
	return CheckLevelError, "body"
}

// checkStoreLink judges a store:path link in the store it names. One into a
// store this machine does not hold is counted, not judged.
func checkStoreLink(r resolvedRef, store, id string, resolve func(store, id string) (string, resolution, error), unmounted map[string]int) *CheckIssue {
	if resolve == nil {
		unmounted[store]++
		return nil
	}
	level, kind := CheckLevelError, "data-flow"
	if r.Kind == refKindReference {
		level, kind = proseRefSeverity(r)
	}
	found, via, err := resolve(store, id)
	var absent *UnmountedStoreError
	switch {
	case errors.As(err, &absent):
		unmounted[store]++
		return nil
	case err != nil:
		return &CheckIssue{Level: level, FiberID: r.Source.ID, Path: r.Path, Message: fmt.Sprintf("broken %s reference %q", kind, r.Label)}
	case via != resolvedExact:
		return &CheckIssue{Level: CheckLevelWarning, FiberID: r.Source.ID, Path: r.Path,
			Message: fmt.Sprintf("stale path in reference %q: no fiber lives there; it resolves to %s only by its final segment", r.Label, StoreRef(store, found))}
	}
	return nil
}

func hasFrontmatterElement(f *Felt, id string) bool {
	id = strings.TrimSpace(id)
	if f == nil || id == "" {
		return false
	}
	return f.HasFrontmatterFragment(id)
}

func hasOutput(f *Felt, id string) bool {
	id = strings.TrimSpace(id)
	if f == nil || id == "" {
		return false
	}
	return f.HasDataFlowOutput(id)
}

// CheckParseability reports fibers that exist on disk but cannot be read into
// the assemblage — almost always malformed YAML frontmatter (an unquoted
// scalar containing ": " is the classic: YAML reads it as a nested mapping and
// the whole file stops parsing).
//
// This is the one failure the rest of the walk deliberately swallows.
// Storage.listWithMode warns on stderr and skips, which is right for `ls` and
// `show` — one broken file must not take down every other fiber — but it means
// a fiber can drop out of the store entirely and stay dropped. felt's own
// write path quotes correctly, so these files come from agents hand-editing
// frontmatter, which is the documented workflow for multi-line outcomes;
// nothing else validates that editing afterwards. `check` is where the
// swallowed failure gets a voice, and it outranks every other issue: a broken
// wikilink is cosmetic next to a fiber that has silently ceased to exist.
func CheckParseability(s *Storage) ([]CheckIssue, error) {
	files, err := s.listFiberFiles()
	if err != nil {
		return nil, err
	}

	var issues []CheckIssue
	for _, file := range files {
		if _, err := s.readFile(file, ParseFull); err != nil {
			// An iCloud-dataless file is not malformed — the bytes simply
			// aren't here yet. Same symptom (invisible fiber), different fix,
			// and it isn't the store's fault, so it lands as a warning.
			if isEvictedFileError(err) {
				issues = append(issues, CheckIssue{
					Level:   CheckLevelWarning,
					FiberID: file.id,
					Path:    file.path,
					Message: "not materialized (iCloud) — run `brctl download` or open it in Files to hydrate",
				})
				continue
			}
			issues = append(issues, CheckIssue{
				Level:   CheckLevelError,
				FiberID: file.id,
				Path:    file.path,
				Message: fmt.Sprintf("unparseable, so invisible to every felt command until it is fixed: %s", parseFailureDetail(file.path, err)),
			})
		}
	}

	sortIssues(issues)
	return issues, nil
}

// parseFailureDetail strips the "reading file <path>: " wrapper Storage adds to
// I/O failures, since CheckIssue already carries the path — repeating it once
// per issue buries the part the reader needs (the YAML line and reason).
func parseFailureDetail(path string, err error) string {
	return strings.TrimPrefix(err.Error(), fmt.Sprintf("reading file %s: ", path))
}

// sortIssues gives every check a single stable ordering. Path and Level are
// constant within the checks that never set them, so the wider key sequence
// leaves their output unchanged.
func sortIssues(issues []CheckIssue) {
	sort.Slice(issues, func(i, j int) bool {
		if issues[i].FiberID != issues[j].FiberID {
			return issues[i].FiberID < issues[j].FiberID
		}
		if issues[i].Path != issues[j].Path {
			return issues[i].Path < issues[j].Path
		}
		if issues[i].Level != issues[j].Level {
			return issues[i].Level < issues[j].Level
		}
		return issues[i].Message < issues[j].Message
	})
}

// CheckSlugConvention warns about each fiber whose own slug, its last path
// segment, is outside the slug convention. Such a fiber works with every verb;
// the warning names the conforming form felt rename can give it.
func CheckSlugConvention(felts []*Felt) []CheckIssue {
	var issues []CheckIssue
	for _, f := range felts {
		if err := CheckSlug(path.Base(f.ID)); err != nil {
			issues = append(issues, CheckIssue{Level: CheckLevelWarning, FiberID: f.ID, Message: err.Error()})
		}
	}
	sortIssues(issues)
	return issues
}
