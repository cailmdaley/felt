package felt

import (
	"bytes"

	"fmt"

	"os"
	"path"
	"path/filepath"
	"slices"

	"strings"

	"gopkg.in/yaml.v3"
)

type MigrationEntry struct {
	OldID string
	NewID string
}

type MigrationResult struct {
	Entries []MigrationEntry
	// Strays are the stray fiber files found below the root; each is folded
	// into the directory layout unless Blocked.
	Strays                []StrayFiber
	TitleToNameIDs        []string
	StrippedMystAnchorIDs []string
}

type IdentityBackfillResult struct {
	AssignedIDs []string
}

// Migrate performs the storage-model normalization pass:
// flat-file fibers become directory fibers, stray fiber files fold into the
// directory layout, legacy frontmatter `title` fields become `name`, and
// leading MyST anchor lines are stripped from bodies.
func (s *Storage) Migrate(dryRun bool) (*MigrationResult, error) {
	result, err := s.MigrateFlatFiles(dryRun)
	if err != nil {
		return nil, err
	}

	if result.Strays, err = s.StrayFibers(); err != nil {
		return nil, err
	}
	if !dryRun {
		// A fold that fails is reported like a blocked one and the pass goes
		// on: the folds before it are done, and stopping here would hide them
		// and skip the normalization below.
		for i := range result.Strays {
			sf := &result.Strays[i]
			if sf.Blocked != "" {
				continue
			}
			if err := sf.fold(); err != nil {
				sf.Blocked = err.Error()
			}
		}
		s.forgetWalk()
	}

	if err := s.normalizeFiberFiles(dryRun, result); err != nil {
		return nil, err
	}
	return result, nil
}

// MigrateFlatFiles converts legacy top-level flat markdown fibers to
// directory-based fibers with slug IDs, rewriting data-flow references.
func (s *Storage) MigrateFlatFiles(dryRun bool) (*MigrationResult, error) {
	if err := s.Init(); err != nil {
		return nil, err
	}

	entries, err := os.ReadDir(s.root)
	if err != nil {
		return nil, fmt.Errorf("reading .felt directory: %w", err)
	}

	type legacyFiber struct {
		oldID string
		path  string
		felt  *Felt
	}

	var legacy []legacyFiber
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if name == MystConfigName || filepath.Ext(name) != FileExt {
			continue
		}
		oldID := strings.TrimSuffix(name, FileExt)
		data, err := os.ReadFile(filepath.Join(s.root, name))
		if err != nil {
			return nil, fmt.Errorf("reading legacy fiber %s: %w", name, err)
		}
		f, err := Parse(oldID, data)
		if err != nil {
			return nil, fmt.Errorf("parsing legacy fiber %s: %w", name, err)
		}
		legacy = append(legacy, legacyFiber{
			oldID: oldID,
			path:  filepath.Join(s.root, name),
			felt:  f,
		})
	}

	// Exactly one bare root .md is assumed the entry-point fiber and left
	// untouched; with two or more we can't tell entry-point from stray, so all
	// are migrated (to <slug>/<slug>.md form).
	if len(legacy) == 1 {
		return &MigrationResult{}, nil
	}

	result := &MigrationResult{Entries: make([]MigrationEntry, 0, len(legacy))}
	if len(legacy) == 0 {
		return result, nil
	}

	used := map[string]struct{}{}
	for _, f := range legacy {
		baseID, err := GenerateID(f.felt.DisplayName())
		if err != nil {
			return nil, fmt.Errorf("generate slug for %s: %w", f.oldID, err)
		}
		newID, err := s.nextAvailableMigrationID(baseID, used)
		if err != nil {
			return nil, err
		}
		used[newID] = struct{}{}
		result.Entries = append(result.Entries, MigrationEntry{
			OldID: f.oldID,
			NewID: newID,
		})
	}

	slices.SortFunc(result.Entries, func(a, b MigrationEntry) int {
		return strings.Compare(a.OldID, b.OldID)
	})

	if dryRun {
		return result, nil
	}

	idMap := map[string]string{}
	for _, entry := range result.Entries {
		idMap[entry.OldID] = entry.NewID
	}
	remap := func(ref string) (string, bool) {
		targetFiber, fragment := splitDataFlowRef(ref)
		newID, ok := idMap[targetFiber]
		if !ok {
			return "", false
		}
		if fragment == "" {
			return newID, true
		}
		return newID + "." + fragment, true
	}

	for _, item := range legacy {
		f := item.felt
		f.ID = idMap[item.oldID]
		f.RewriteDataFlowRefs(func(ref string) (string, bool) {
			if remappedFrom, ok := remapDataFlowRef(ref, item.oldID, f.ID); ok {
				return remappedFrom, true
			}
			return remap(ref)
		})
		if err := s.Write(f); err != nil {
			return nil, err
		}
	}

	for _, item := range legacy {
		if err := os.Remove(item.path); err != nil {
			return nil, fmt.Errorf("removing legacy fiber %s: %w", item.path, err)
		}
	}

	// Rewrite stale hex-suffixed data-flow refs in pre-existing directory fibers.
	allFibers, err := s.List()
	if err != nil {
		return nil, fmt.Errorf("listing fibers for input rewrite: %w", err)
	}
	for _, f := range allFibers {
		changed := f.RewriteDataFlowRefs(remap)
		if changed {
			if err := s.Write(f); err != nil {
				return nil, fmt.Errorf("rewriting inputs in %s: %w", f.ID, err)
			}
		}
	}

	return result, nil
}

// normalizeFiberFiles rewrites legacy per-file format details in-place:
// frontmatter `title` -> `name`, and leading MyST anchor lines in bodies.
func (s *Storage) normalizeFiberFiles(dryRun bool, result *MigrationResult) error {
	files, err := s.listFiberFiles()
	if err != nil {
		return err
	}

	for _, file := range files {
		data, err := os.ReadFile(file.path)
		if err != nil {
			return fmt.Errorf("reading fiber %s: %w", file.path, err)
		}

		rewritten, renamedTitle, strippedAnchor, err := normalizeFiberFile(file.id, data)
		if err != nil {
			return fmt.Errorf("normalize fiber %s: %w", file.path, err)
		}
		if !renamedTitle && !strippedAnchor {
			continue
		}
		if renamedTitle {
			result.TitleToNameIDs = append(result.TitleToNameIDs, file.id)
		}
		if strippedAnchor {
			result.StrippedMystAnchorIDs = append(result.StrippedMystAnchorIDs, file.id)
		}
		if dryRun {
			continue
		}
		if err := WriteFiberFile(file.path, rewritten); err != nil {
			return fmt.Errorf("writing normalized fiber %s: %w", file.path, err)
		}
	}

	slices.Sort(result.TitleToNameIDs)
	slices.Sort(result.StrippedMystAnchorIDs)
	return nil
}

// BackfillIntrinsicIDs assigns an intrinsic ULID to every fiber missing one.
// Every fiber write also stamps a missing id (WriteFiberFile), so this sweep is
// for fibers nothing has written since they were hand-made. Two replicas that
// stamp the same id-less fiber before syncing mint different ids, which surfaces
// as a git conflict on the `id:` line; sync first.
func (s *Storage) BackfillIntrinsicIDs(dryRun bool) (*IdentityBackfillResult, error) {
	files, err := s.listFiberFiles()
	if err != nil {
		return nil, err
	}

	result := &IdentityBackfillResult{}
	for _, file := range files {
		data, err := os.ReadFile(file.path)
		if err != nil {
			return nil, fmt.Errorf("reading fiber %s: %w", file.path, err)
		}
		rewritten, changed, err := backfillIntrinsicID(data)
		if err != nil {
			fmt.Fprintf(os.Stderr, "warning: failed to backfill %s: %v\n", file.path, err)
			continue
		}
		if !changed {
			continue
		}
		result.AssignedIDs = append(result.AssignedIDs, file.id)
		if dryRun {
			continue
		}
		if err := WriteFiberFile(file.path, rewritten); err != nil {
			return nil, fmt.Errorf("writing identity-backfilled fiber %s: %w", file.path, err)
		}
	}

	slices.Sort(result.AssignedIDs)
	return result, nil
}

func normalizeFiberFile(id string, content []byte) ([]byte, bool, bool, error) {
	frontmatter, body, err := SplitFrontmatter(content, true)
	if err != nil {
		return nil, false, false, err
	}

	rewrittenFrontmatter, renamedTitle, err := normalizeLegacyFrontmatter(frontmatter)
	if err != nil {
		return nil, false, false, err
	}
	rewrittenBody, strippedAnchor := stripLegacyMystAnchor(id, body)
	if !renamedTitle && !strippedAnchor {
		return content, false, false, nil
	}

	var out bytes.Buffer
	out.WriteString("---\n")
	out.Write(rewrittenFrontmatter)
	out.WriteString("---\n")
	if rewrittenBody != "" {
		out.WriteString("\n")
		out.WriteString(rewrittenBody)
		if !strings.HasSuffix(rewrittenBody, "\n") {
			out.WriteString("\n")
		}
	}
	return out.Bytes(), renamedTitle, strippedAnchor, nil
}

func backfillIntrinsicID(content []byte) ([]byte, bool, error) {
	frontmatter, body, err := SplitFrontmatter(content, true)
	if err != nil {
		return nil, false, err
	}

	rewrittenFrontmatter, changed, err := backfillIntrinsicIDFrontmatter(frontmatter)
	if err != nil {
		return nil, false, err
	}
	if !changed {
		return content, false, nil
	}

	var out bytes.Buffer
	out.WriteString("---\n")
	out.Write(rewrittenFrontmatter)
	out.WriteString("---\n")
	if body != "" {
		out.WriteString(body)
	}
	return out.Bytes(), true, nil
}

func backfillIntrinsicIDFrontmatter(frontmatter []byte) ([]byte, bool, error) {
	mapping, err := frontmatterMappingNode(frontmatter)
	if err != nil {
		return nil, false, err
	}
	if mapping == nil {
		return frontmatter, false, nil
	}

	idValue := &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: NewULID()}
	stamped := false
	for i := 0; i+1 < len(mapping.Content); i += 2 {
		if mapping.Content[i].Value != "id" {
			continue
		}
		if strings.TrimSpace(mapping.Content[i+1].Value) != "" {
			return frontmatter, false, nil
		}
		// A blank `id:` takes the ULID in place, so the key never appears twice.
		mapping.Content[i+1] = idValue
		stamped = true
	}
	if !stamped {
		idKey := &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: "id"}
		mapping.Content = append([]*yaml.Node{idKey, idValue}, mapping.Content...)
	}

	rewritten, err := yaml.Marshal(mapping)
	if err != nil {
		return nil, false, fmt.Errorf("marshaling YAML frontmatter: %w", err)
	}
	return rewritten, true, nil
}

func (s *Storage) nextAvailableMigrationID(baseID string, reserved map[string]struct{}) (string, error) {
	for n := 1; ; n++ {
		candidate := baseID
		if n > 1 {
			candidate = fmt.Sprintf("%s-%d", baseID, n)
		}
		if _, ok := reserved[candidate]; ok {
			continue
		}
		if _, err := os.Stat(s.Path(candidate)); err == nil {
			continue
		} else if !os.IsNotExist(err) {
			return "", fmt.Errorf("checking id %s: %w", candidate, err)
		}
		return candidate, nil
	}
}

func remapIDPrefix(id, oldPrefix, newPrefix string) (string, bool) {
	id = path.Clean(id)
	oldPrefix = path.Clean(oldPrefix)
	newPrefix = path.Clean(newPrefix)
	if id == oldPrefix {
		return newPrefix, true
	}
	if strings.HasPrefix(id, oldPrefix+"/") {
		return newPrefix + strings.TrimPrefix(id, oldPrefix), true
	}
	return id, false
}
