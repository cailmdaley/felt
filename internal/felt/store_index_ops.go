package felt

import (
	"os"
	"path"
	"path/filepath"
	"slices"
	"sort"
	"strings"
)

func (s *Storage) listIndexed(mode ParseMode, includeModTime bool, fields []string) ([]*Felt, error) {
	felts, _, err := s.listIndexedMatching(mode, includeModTime, fields, nil)
	return felts, err
}

func (s *Storage) listIndexedMatching(mode ParseMode, includeModTime bool, fields, statuses []string) ([]*Felt, int, error) {
	snap, err := s.loadStoreSnapshot(mode == ParseFull)
	if err != nil {
		return nil, 0, err
	}
	if !s.memoWalk {
		defer snap.close()
	}
	snap.ensureMetaSections()
	if mode == ParseFull {
		snap.ensureBodyPacks()
	}

	statusMask := statusMaskFromList(statuses)
	hasStatusFilter := len(statuses) > 0
	files := snap.fiberFiles()

	// Track parseable fiber count matching field filter (before status filter)
	// so callers can report the hidden-fiber count accurately.
	var counts []uint8
	if hasStatusFilter {
		counts = make([]uint8, len(files))
	}

	felts, err := s.listFilesWith(files, includeModTime, func(i int, file fiberFile) (*Felt, error) {
		entry := snap.files[i]
		if entry.fiberIdx < 0 || entry.tier.idx.Fibers[entry.fiberIdx].Unparseable {
			f, readErr := s.readFileHavingFields(file, mode, fields)
			if readErr != nil || f == nil {
				return nil, readErr
			}
			if hasStatusFilter {
				counts[i] = 1
				if statusMask&(1<<encodeStatusCode(f.Status)) == 0 {
					return nil, nil
				}
			}
			return f, nil
		}
		cf := &entry.tier.idx.Fibers[entry.fiberIdx]
		if len(fields) > 0 && !cf.hasFrontmatterKeys(fields) {
			return nil, nil
		}
		if hasStatusFilter {
			counts[i] = 1
			if !cf.matchesStatusMask(statusMask) {
				return nil, nil
			}
		}
		rec, ok := entry.tier.metaRecord(entry.fiberIdx)
		var f *Felt
		var decErr error
		if ok {
			f, decErr = decodeFiberMetaRecord(rec, cf, file, entry.modTime, includeModTime, true)
			if decErr == nil && mode == ParseFull {
				f.Body, decErr = entry.tier.readBodyString(entry.fiberIdx, file.path)
			}
		} else {
			decErr = errCorruptIndex
		}
		if decErr != nil {
			f, readErr := s.readFileHavingFields(file, mode, fields)
			if readErr != nil || f == nil {
				return nil, readErr
			}
			if hasStatusFilter && statusMask&(1<<encodeStatusCode(f.Status)) == 0 {
				return nil, nil
			}
			return f, nil
		}
		return f, nil
	})
	if err != nil {
		return nil, 0, err
	}
	if !hasStatusFilter {
		return felts, len(felts), nil
	}
	total := 0
	for _, c := range counts {
		total += int(c)
	}
	return felts, total, nil
}

func (s *Storage) listMentioningIndexed(terms []string, mode ParseMode, includeModTime, needExtraFields, needAllBodies bool) ([]*Felt, []string, error) {
	snap, err := s.loadStoreSnapshot(mode == ParseFull)
	if err != nil {
		return nil, nil, err
	}
	if !s.memoWalk {
		defer snap.close()
	}
	snap.ensureMetaSections()
	if mode == ParseFull {
		snap.ensureBodyPacks()
	}

	runs := searchRuns(terms)
	matchers := make([]FoldMatcher, len(runs))
	exactRuns := len(terms) > 0 && len(runs) == len(terms)
	for i, run := range runs {
		matchers[i] = NewFoldMatcher(string(run))
		if exactRuns && string(run) != terms[i] {
			exactRuns = false
		}
	}

	files := snap.fiberFiles()
	felts, err := s.listFilesWith(files, includeModTime, func(i int, file fiberFile) (*Felt, error) {
		entry := snap.files[i]
		if entry.fiberIdx < 0 || entry.tier.idx.Fibers[entry.fiberIdx].Unparseable {
			return readMentioning(file, runs, mode)
		}

		cf := &entry.tier.idx.Fibers[entry.fiberIdx]
		rec, ok := entry.tier.metaRecord(entry.fiberIdx)
		if !ok {
			return readMentioning(file, runs, mode)
		}

		var bodyBytes []byte
		var diskBody string
		bodyFetched := false
		bodyFromDisk := false

		for mIdx := range matchers {
			m := &matchers[mIdx]
			if metaRecordMatchesSearch(rec, file.id, m, cf.HasSpecialFold) {
				continue
			}
			if mode == ParseMetadataOnly {
				return nil, nil
			}
			if !bodyFetched {
				bodyFetched = true
				if b, ok := entry.tier.bodySlice(entry.fiberIdx); ok {
					bodyBytes = b
				} else {
					var bErr error
					diskBody, bErr = readTrimmedBodyFile(file.path)
					if bErr != nil {
						return nil, nil
					}
					bodyFromDisk = true
				}
			}
			if bodyFromDisk {
				if !m.MatchString(diskBody) {
					return nil, nil
				}
			} else if cf.HasSpecialFold {
				if !m.MatchBytes(bodyBytes) {
					return nil, nil
				}
			} else if !m.MatchBytesASCII(bodyBytes) {
				return nil, nil
			}
		}

		f, decErr := decodeFiberMetaRecord(rec, cf, file, entry.modTime, includeModTime, needExtraFields)
		if decErr == nil && mode == ParseFull {
			// When every term matched in metadata and every term equals its
			// search run, callers that do not emit bodies never inspect f.Body.
			if bodyFetched {
				if bodyFromDisk {
					f.Body = diskBody
				} else {
					f.Body = string(bodyBytes)
				}
			} else if needAllBodies || !exactRuns {
				f.Body, decErr = entry.tier.readBodyString(entry.fiberIdx, file.path)
			}
		}
		if decErr != nil {
			return readMentioning(file, runs, mode)
		}
		return f, nil
	})
	if err != nil {
		return nil, nil, err
	}
	var ruledOut []string
	kept := 0
	for _, file := range files {
		if kept < len(felts) && felts[kept].ID == file.id {
			kept++
			continue
		}
		ruledOut = append(ruledOut, canonicalPath(file))
	}
	return felts, ruledOut, nil
}

func (s *Storage) filesHoldingIndexed(runs []string, mode ParseMode) ([]Holding, error) {
	snap, err := s.loadStoreSnapshot(mode == ParseFull)
	if err != nil {
		return nil, err
	}
	if !s.memoWalk {
		defer snap.close()
	}
	snap.ensureMetaSections()
	if mode == ParseFull {
		snap.ensureBodyPacks()
	}

	matchers := make([]FoldMatcher, len(runs))
	for i, run := range runs {
		matchers[i] = NewFoldMatcher(run)
	}
	found := make([]Holding, len(snap.files))
	parallelChunkWork(len(snap.files), func(start, end int) {
		for i := start; i < end; i++ {
			entry := snap.files[i]
			var rec []byte
			recOK := false
			if entry.fiberIdx >= 0 && !entry.tier.idx.Fibers[entry.fiberIdx].Unparseable {
				rec, recOK = entry.tier.metaRecord(entry.fiberIdx)
			}
			if !recOK {
				var data []byte
				var readErr error
				if mode == ParseMetadataOnly {
					data, readErr = readFrontmatterFile(entry.file.path)
				} else {
					data, readErr = os.ReadFile(entry.file.path)
				}
				if readErr != nil {
					continue
				}
				holds := make([]bool, len(matchers))
				any := false
				for j := range matchers {
					if matchers[j].MatchString(entry.file.id) || matchers[j].MatchBytes(data) {
						holds[j] = true
						any = true
					}
				}
				if any {
					found[i] = Holding{ID: entry.file.id, Path: canonicalPath(entry.file), Holds: holds}
				}
				continue
			}

			cf := &entry.tier.idx.Fibers[entry.fiberIdx]
			holds := make([]bool, len(matchers))
			var bodyBytes []byte
			var diskBody string
			bodyFetched := false
			bodyFromDisk := false
			any := false
			for j := range matchers {
				if metaRecordMatchesSearch(rec, entry.file.id, &matchers[j], cf.HasSpecialFold) {
					holds[j] = true
					any = true
					continue
				}
				if mode == ParseMetadataOnly {
					continue
				}
				if !bodyFetched {
					bodyFetched = true
					if b, ok := entry.tier.bodySlice(entry.fiberIdx); ok {
						bodyBytes = b
					} else if s, err := readTrimmedBodyFile(entry.file.path); err == nil {
						diskBody = s
						bodyFromDisk = true
					}
				}
				if bodyFromDisk {
					if matchers[j].MatchString(diskBody) {
						holds[j] = true
						any = true
					}
				} else if len(bodyBytes) > 0 {
					var ok bool
					if cf.HasSpecialFold {
						ok = matchers[j].MatchBytes(bodyBytes)
					} else {
						ok = matchers[j].MatchBytesASCII(bodyBytes)
					}
					if ok {
						holds[j] = true
						any = true
					}
				}
			}
			if any {
				found[i] = Holding{ID: entry.file.id, Path: canonicalPath(entry.file), Holds: holds}
			}
		}
	})
	return slices.DeleteFunc(found, func(h Holding) bool { return h.Holds == nil }), nil
}

func (s *Storage) listWithLinesIndexed() ([]*Felt, error) {
	snap, err := s.loadStoreSnapshot(false)
	if err != nil {
		return nil, err
	}
	if !s.memoWalk {
		defer snap.close()
	}
	snap.ensureMetaSections()

	var matchedIndices []int
	for i := range snap.files {
		entry := snap.files[i]
		if entry.fiberIdx < 0 {
			matchedIndices = append(matchedIndices, i)
			continue
		}
		cf := &entry.tier.idx.Fibers[entry.fiberIdx]
		if !cf.Unparseable && cf.HasLines {
			matchedIndices = append(matchedIndices, i)
		}
	}

	results := make([]*Felt, len(matchedIndices))
	parallelChunkWork(len(matchedIndices), func(start, end int) {
		for k := start; k < end; k++ {
			entry := snap.files[matchedIndices[k]]
			if entry.fiberIdx < 0 {
				frontmatter, readErr := readFrontmatterFile(entry.file.path)
				if readErr != nil || !linesKey.Match(frontmatter) {
					continue
				}
				f, parseErr := parseFrontmatter(entry.file.id, frontmatter)
				if parseErr != nil {
					continue
				}
				f.Path = canonicalPath(entry.file)
				f.EntryPoint = entry.file.entryPoint
				f.ReportPath = entry.file.reportPath
				results[k] = f
				continue
			}
			cf := &entry.tier.idx.Fibers[entry.fiberIdx]
			if rec, ok := entry.tier.metaRecord(entry.fiberIdx); ok {
				if f, decErr := decodeFiberMetaRecord(rec, cf, entry.file, entry.modTime, false, true); decErr == nil {
					results[k] = f
					continue
				}
			}
			// Fallback on corrupt Section 1.
			if frontmatter, readErr := readFrontmatterFile(entry.file.path); readErr == nil && linesKey.Match(frontmatter) {
				if f, parseErr := parseFrontmatter(entry.file.id, frontmatter); parseErr == nil {
					f.Path = canonicalPath(entry.file)
					f.EntryPoint = entry.file.entryPoint
					f.ReportPath = entry.file.reportPath
					results[k] = f
				}
			}
		}
	})

	felts := make([]*Felt, 0, len(results))
	for _, f := range results {
		if f != nil {
			felts = append(felts, f)
		}
	}
	return felts, nil
}

func (s *Storage) listMetadataByUIDIndexed(uid string) ([]*Felt, error) {
	snap, err := s.loadStoreSnapshot(false)
	if err != nil {
		return nil, err
	}
	if !s.memoWalk {
		defer snap.close()
	}
	snap.ensureMetaSections()

	var felts []*Felt
	for i := range snap.files {
		entry := snap.files[i]
		if entry.fiberIdx < 0 || entry.tier.idx.Fibers[entry.fiberIdx].Unparseable {
			meta, candErr := s.readUIDCandidate(entry.file, uid)
			if candErr != nil {
				return nil, candErr
			}
			if meta != nil {
				meta.EntryPoint = entry.file.entryPoint
				meta.ReportPath = entry.file.reportPath
				felts = append(felts, meta)
			}
			continue
		}
		cf := &entry.tier.idx.Fibers[entry.fiberIdx]
		rec, ok := entry.tier.metaRecord(entry.fiberIdx)
		if !ok {
			meta, candErr := s.readUIDCandidate(entry.file, uid)
			if candErr != nil {
				return nil, candErr
			}
			if meta != nil {
				meta.EntryPoint = entry.file.entryPoint
				meta.ReportPath = entry.file.reportPath
				felts = append(felts, meta)
			}
			continue
		}
		if metaRecordUIDMatches(rec, uid) {
			f, decErr := decodeFiberMetaRecord(rec, cf, entry.file, entry.modTime, false, true)
			if decErr != nil {
				meta, candErr := s.readUIDCandidate(entry.file, uid)
				if candErr != nil {
					return nil, candErr
				}
				if meta != nil {
					meta.EntryPoint = entry.file.entryPoint
					meta.ReportPath = entry.file.reportPath
					felts = append(felts, meta)
				}
				continue
			}
			felts = append(felts, f)
		}
	}
	return felts, nil
}

// couldResolveTo is a conservative prefilter for scopedIDResolver.resolve:
// it returns false only when rawTarget cannot resolve to targetID under any
// resolution tier (exact, localized, suffix, prefix, or basename rescue).
func couldResolveTo(rawTarget, targetID, targetBase string, external *ExternalRefs) bool {
	q := cleanLookupID(rawTarget)
	if q == "" {
		return false
	}
	if _, _, isStore := SplitStoreRef(q); isStore {
		return false
	}
	if strings.Contains(q, "..") {
		return true
	}
	if path.Base(q) == targetBase {
		return true
	}
	if !strings.Contains(q, "/") {
		if strings.HasPrefix(targetBase, q) {
			return true
		}
	} else if strings.Contains(targetID, q) {
		return true
	}
	if local, ok := external.Localize(q); ok {
		if !strings.Contains(local, "/") {
			if strings.HasPrefix(targetBase, local) {
				return true
			}
		} else if strings.Contains(targetID, local) {
			return true
		}
	}
	return false
}

func (s *Storage) scanRelationshipsIndexed(targetID string) ([]Citation, []DataFlowConsumer, error) {
	snap, err := s.loadStoreSnapshot(false)
	if err != nil {
		return nil, nil, err
	}
	if !s.memoWalk {
		defer snap.close()
	}
	snap.ensureRefsSections()
	absent, err := s.AbsentNeighbors()
	if err != nil {
		return nil, nil, err
	}
	external := s.ExternalRefs()
	citations, consumers := s.collectIndexedRelationships(snap, targetID, targetID, "", external, absent)
	sortCitations(citations)
	sortConsumers(consumers)
	return citations, consumers, nil
}

func (s *Storage) scanOuterRelationshipsIndexed(targetID string) ([]Citation, []DataFlowConsumer, error) {
	external := s.ExternalRefs()
	if external == nil {
		return nil, nil, nil
	}
	prefix := external.Prefix()
	outer := s.openRoot(external.root)
	snap, err := outer.loadStoreSnapshot(false)
	if err != nil {
		return nil, nil, err
	}
	defer snap.close()
	snap.ensureRefsSections()
	absent, err := outer.AbsentNeighbors()
	if err != nil {
		return nil, nil, err
	}
	outerTargetID := path.Join(prefix, targetID)
	citations, consumers := outer.collectIndexedRelationships(snap, outerTargetID, targetID, prefix, nil, absent)
	return citations, consumers, nil
}

func (s *Storage) collectIndexedRelationships(
	snap *storeSnapshot,
	resolveTargetID string,
	reportTargetID string,
	excludePrefix string,
	external *ExternalRefs,
	absent map[string]int,
) ([]Citation, []DataFlowConsumer) {
	targetBase := path.Base(resolveTargetID)
	var resolver *scopedIDResolver
	ensureResolver := func() *scopedIDResolver {
		if resolver == nil {
			ids := make([]string, len(snap.files))
			for i := range snap.files {
				ids[i] = snap.files[i].file.id
			}
			sort.Strings(ids)
			resolver = newScopedIDResolverIn(ids, external, absent)
		}
		return resolver
	}

	seen := map[Citation]bool{}
	var citations []Citation
	var consumers []DataFlowConsumer
	var fallbackFiles []fiberFile

	for i := range snap.files {
		entry := snap.files[i]
		sourceID := entry.file.id
		if excludePrefix != "" && (sourceID == excludePrefix || strings.HasPrefix(sourceID, excludePrefix+"/")) {
			continue
		}
		if entry.fiberIdx < 0 || entry.tier.idx.Fibers[entry.fiberIdx].Unparseable {
			fallbackFiles = append(fallbackFiles, entry.file)
			continue
		}
		rec, ok := entry.tier.refsRecord(entry.fiberIdx)
		if !ok {
			fallbackFiles = append(fallbackFiles, entry.file)
			continue
		}
		if err := scanFiberRefsForTarget(rec, sourceID, entry.file.path, resolveTargetID, reportTargetID, targetBase, external, ensureResolver, seen, &citations, &consumers); err != nil {
			fallbackFiles = append(fallbackFiles, entry.file)
		}
	}

	if len(fallbackFiles) > 0 {
		collect := newRelationshipCollector(s, reportTargetID)
		collect.seen = seen
		s.iterReferences(fallbackFiles, ensureResolver(), func(r resolvedRef) {
			if r.ResolvedID == resolveTargetID {
				collect.add(r)
			}
		})
		citations = append(citations, collect.citations...)
		consumers = append(consumers, collect.consumers...)
	}

	return citations, consumers
}

func scanFiberRefsForTarget(
	rec []byte,
	sourceID, sourcePath string,
	resolveTargetID, reportTargetID, targetBase string,
	external *ExternalRefs,
	ensureResolver func() *scopedIDResolver,
	seen map[Citation]bool,
	citations *[]Citation,
	consumers *[]DataFlowConsumer,
) error {
	r := byteReader{b: rec}
	nameBytes, err := r.readSlice()
	if err != nil {
		return err
	}
	var sourceName string
	getName := func() string {
		if sourceName == "" && len(nameBytes) > 0 {
			sourceName = string(nameBytes)
		}
		return sourceName
	}

	for range 2 { // BodyRefs, then OutcomeRefs
		n, err := r.readUvarint()
		if err != nil {
			return err
		}
		for range n {
			targetBytes, err := r.readSlice()
			if err != nil {
				return err
			}
			fragBytes, err := r.readSlice()
			if err != nil {
				return err
			}
			mdTargetBytes, err := r.readSlice()
			if err != nil {
				return err
			}
			if !couldResolveToBytes(targetBytes, resolveTargetID, targetBase, external) {
				continue
			}
			if len(mdTargetBytes) > 0 {
				targetPath := filepath.Join(filepath.Dir(sourcePath), filepath.FromSlash(string(mdTargetBytes)))
				if isNonFiberDiskPath(targetPath) {
					continue
				}
			}
			resolved, _, resErr := ensureResolver().resolve(sourceID, string(targetBytes))
			if resErr == nil && resolved == resolveTargetID {
				c := Citation{
					SourceID:   sourceID,
					TargetID:   reportTargetID,
					Fragment:   string(fragBytes),
					SourceName: getName(),
				}
				if !seen[c] {
					seen[c] = true
					*citations = append(*citations, c)
				}
			}
		}
	}

	nInputs, err := r.readUvarint()
	if err != nil {
		return err
	}
	for range nInputs {
		inputIDBytes, err := r.readSlice()
		if err != nil {
			return err
		}
		fromBytes, err := r.readSlice()
		if err != nil {
			return err
		}
		if _, err := r.readUvarint(); err != nil {
			return err
		}
		targetFiber, fragment := splitDataFlowRef(string(fromBytes))
		if targetFiber == "" || !couldResolveTo(targetFiber, resolveTargetID, targetBase, external) {
			continue
		}
		resolved, _, resErr := ensureResolver().resolve(sourceID, targetFiber)
		if resErr == nil && resolved == resolveTargetID {
			*consumers = append(*consumers, DataFlowConsumer{
				SourceID:   sourceID,
				TargetID:   reportTargetID,
				OutputID:   fragment,
				InputID:    string(inputIDBytes),
				SourceName: getName(),
			})
		}
	}
	return nil
}

func (s *Storage) iterAllIndexedReferences(snap *storeSnapshot, excludePrefix string, resolver *scopedIDResolver, yield func(sourceID, resolvedID string)) {
	snap.ensureRefsSections()
	var fallbackFiles []fiberFile
	for i := range snap.files {
		entry := snap.files[i]
		sourceID := entry.file.id
		if excludePrefix != "" && (sourceID == excludePrefix || strings.HasPrefix(sourceID, excludePrefix+"/")) {
			continue
		}
		if entry.fiberIdx < 0 || entry.tier.idx.Fibers[entry.fiberIdx].Unparseable {
			fallbackFiles = append(fallbackFiles, entry.file)
			continue
		}
		rec, ok := entry.tier.refsRecord(entry.fiberIdx)
		if !ok {
			fallbackFiles = append(fallbackFiles, entry.file)
			continue
		}
		if err := iterFiberRefsRecord(rec, sourceID, entry.file.path, resolver, yield); err != nil {
			fallbackFiles = append(fallbackFiles, entry.file)
		}
	}
	if len(fallbackFiles) > 0 {
		s.iterReferences(fallbackFiles, resolver, func(r resolvedRef) {
			yield(r.Source.ID, r.ResolvedID)
		})
	}
}

func iterFiberRefsRecord(rec []byte, sourceID, sourcePath string, resolver *scopedIDResolver, yield func(sourceID, resolvedID string)) error {
	r := byteReader{b: rec}
	if _, err := r.readSlice(); err != nil {
		return err
	}
	for range 2 {
		n, err := r.readUvarint()
		if err != nil {
			return err
		}
		for range n {
			targetBytes, err := r.readSlice()
			if err != nil {
				return err
			}
			if _, err := r.readSlice(); err != nil {
				return err
			}
			mdTargetBytes, err := r.readSlice()
			if err != nil {
				return err
			}
			if len(mdTargetBytes) > 0 {
				targetPath := filepath.Join(filepath.Dir(sourcePath), filepath.FromSlash(string(mdTargetBytes)))
				if isNonFiberDiskPath(targetPath) {
					continue
				}
			}
			if resolved, _, err := resolver.resolve(sourceID, string(targetBytes)); err == nil {
				yield(sourceID, resolved)
			}
		}
	}
	nInputs, err := r.readUvarint()
	if err != nil {
		return err
	}
	for range nInputs {
		if _, err := r.readSlice(); err != nil {
			return err
		}
		fromBytes, err := r.readSlice()
		if err != nil {
			return err
		}
		if _, err := r.readUvarint(); err != nil {
			return err
		}
		targetFiber, _ := splitDataFlowRef(string(fromBytes))
		if targetFiber == "" {
			continue
		}
		if resolved, _, err := resolver.resolve(sourceID, targetFiber); err == nil {
			yield(sourceID, resolved)
		}
	}
	return nil
}
