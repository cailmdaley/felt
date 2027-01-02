package felt

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"hash/crc32"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/cailmdaley/felt/internal/atomicfile"
)

const (
	// racySubSecondWindow guards against same-tick in-place edits on filesystems
	// with sub-second timestamps (e.g. Linux coarse timer ticks of ~4ms).
	racySubSecondWindow = 50 * time.Millisecond
	// racyCoarseWindow guards against same-second edits on filesystems whose
	// timestamps only have 1-second resolution.
	racyCoarseWindow = 2 * time.Second
	// bodyPackCompactThreshold is the maximum number of unpacked (recently edited)
	// fibers tolerated before a body search rebuilds and compacts the .body pack.
	bodyPackCompactThreshold = 128
)

// parallelChunkWork splits [0, count) into contiguous chunks across the worker
// pool to avoid per-item channel synchronization on tens of thousands of stats.
func parallelChunkWork(count int, fn func(start, end int)) {
	if count <= 0 {
		return
	}
	workers := min(storageReadWorkers(), count)
	if workers <= 1 {
		fn(0, count)
		return
	}
	chunk := (count + workers - 1) / workers
	var wg sync.WaitGroup
	for start := 0; start < count; start += chunk {
		end := min(start+chunk, count)
		wg.Add(1)
		go func(lo, hi int) {
			defer wg.Done()
			fn(lo, hi)
		}(start, end)
	}
	wg.Wait()
}

func tierCacheKey(tierRoot string) string {
	sum := sha256.Sum256([]byte(tierRoot))
	return hex.EncodeToString(sum[:16])
}

func isRacyStamp(st fileStamp, snapshotTime time.Time) bool {
	window := racySubSecondWindow
	if st.MtimeNsec == 0 && st.CtimeNsec == 0 {
		window = racyCoarseWindow
	}
	cutoff := snapshotTime.Add(-window)
	mt := time.Unix(st.MtimeSec, int64(st.MtimeNsec))
	if !mt.Before(cutoff) {
		return true
	}
	ct := time.Unix(st.CtimeSec, int64(st.CtimeNsec))
	return !ct.Before(cutoff)
}

type loadedTier struct {
	root         string
	idx          *tierIndex
	idxPath      string
	bodyPath     string
	liveModTimes []time.Time

	// idxUnmap releases the mmapped .idx backing sec1Data/sec2Data when loaded
	// from disk. When rebuilt in memory, idxUnmap is nil.
	idxUnmap    func()
	sec1Data    []byte
	sec1CRC     uint32
	sec1Checked bool
	sec1Valid   bool

	sec2Data    []byte
	sec2CRC     uint32
	sec2Checked bool
	sec2Valid   bool

	// bodyData holds the mmapped (or in-memory) .body pack when loaded for full
	// body operations, with bodyUnmap releasing the mapping on close.
	bodyData    []byte
	bodyUnmap   func()
	bodyLoaded  bool
	freshBodies []string
}

func (t *loadedTier) close() {
	if t.bodyUnmap != nil {
		t.bodyUnmap()
		t.bodyUnmap = nil
	}
	t.bodyData = nil
	t.bodyLoaded = false
	if t.idxUnmap != nil {
		t.idxUnmap()
		t.idxUnmap = nil
	}
	t.sec1Data = nil
	t.sec2Data = nil
}

func (t *loadedTier) ensureMetaSection() bool {
	if !t.sec1Checked {
		t.sec1Checked = true
		t.sec1Valid = crc32.Checksum(t.sec1Data, crc32cTable) == t.sec1CRC
	}
	return t.sec1Valid
}

func (t *loadedTier) ensureRefsSection() bool {
	if !t.sec2Checked {
		t.sec2Checked = true
		t.sec2Valid = crc32.Checksum(t.sec2Data, crc32cTable) == t.sec2CRC
	}
	return t.sec2Valid
}

func (t *loadedTier) metaRecord(fiberIdx int32) ([]byte, bool) {
	if !t.sec1Valid {
		return nil, false
	}
	cf := &t.idx.Fibers[fiberIdx]
	end := uint64(cf.MetaOff) + uint64(cf.MetaLen)
	if end > uint64(len(t.sec1Data)) {
		return nil, false
	}
	return t.sec1Data[cf.MetaOff:end], true
}

func (t *loadedTier) refsRecord(fiberIdx int32) ([]byte, bool) {
	if !t.sec2Valid {
		return nil, false
	}
	cf := &t.idx.Fibers[fiberIdx]
	end := uint64(cf.RefsOff) + uint64(cf.RefsLen)
	if end > uint64(len(t.sec2Data)) {
		return nil, false
	}
	return t.sec2Data[cf.RefsOff:end], true
}

func (t *loadedTier) bodySlice(fiberIdx int32) ([]byte, bool) {
	cf := &t.idx.Fibers[fiberIdx]
	if cf.BodyOffset == noBodyPackOffset || !t.bodyLoaded {
		return nil, false
	}
	end := cf.BodyOffset + uint64(cf.BodyLen)
	if end > uint64(len(t.bodyData)) {
		return nil, false
	}
	return t.bodyData[cf.BodyOffset:end], true
}

func (t *loadedTier) readBodyString(fiberIdx int32, absPath string) (string, error) {
	if b, ok := t.bodySlice(fiberIdx); ok {
		return string(b), nil
	}
	return readTrimmedBodyFile(absPath)
}

func readTrimmedBodyFile(absPath string) (string, error) {
	data, err := os.ReadFile(absPath)
	if err != nil {
		return "", err
	}
	_, body, err := SplitFrontmatter(data, true)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(body), nil
}

// ensureBodyPack maps an existing valid .body pack or builds/compacts one when
// absent, mismatched, or carrying too many unpacked edits.
func (t *loadedTier) ensureBodyPack() {
	if t.bodyLoaded {
		return
	}
	t.bodyLoaded = true
	fibers := t.idx.Fibers

	unpacked := 0
	for i := range fibers {
		if !fibers[i].Unparseable && fibers[i].BodyOffset == noBodyPackOffset {
			unpacked++
		}
	}

	var oldData []byte
	var oldUnmap func()
	oldValid := false
	if t.idx.BodyPackID != 0 {
		if data, unmap, err := mmapReadOnly(t.bodyPath); err == nil {
			if len(data) >= 16 && string(data[:8]) == bodyPackMagic &&
				binary.LittleEndian.Uint64(data[8:16]) == t.idx.BodyPackID {
				oldData, oldUnmap, oldValid = data, unmap, true
			} else {
				unmap()
			}
		}
	}

	if oldValid && unpacked <= bodyPackCompactThreshold {
		t.bodyData = oldData
		t.bodyUnmap = oldUnmap
		t.freshBodies = nil
		return
	}

	// Build or compact the body pack. Reuse slices from oldData for fibers that
	// are still validly packed, and read from disk (or freshBodies) for the rest.
	bodies := make([][]byte, len(fibers))
	var toRead []int
	for i := range fibers {
		cf := &fibers[i]
		if cf.Unparseable {
			continue
		}
		if len(t.freshBodies) == len(fibers) {
			if t.freshBodies[i] != "" {
				bodies[i] = []byte(t.freshBodies[i])
			}
			continue
		}
		if oldValid && cf.BodyOffset != noBodyPackOffset {
			end := cf.BodyOffset + uint64(cf.BodyLen)
			if end <= uint64(len(oldData)) {
				bodies[i] = oldData[cf.BodyOffset:end]
				continue
			}
		}
		toRead = append(toRead, i)
	}

	if len(toRead) > 0 {
		parallelChunkWork(len(toRead), func(start, end int) {
			for k := start; k < end; k++ {
				idx := toRead[k]
				absPath := joinCleanPath(t.root, fibers[idx].RelPath)
				if b, err := readTrimmedBodyFile(absPath); err == nil {
					bodies[idx] = []byte(b)
				}
			}
		})
	}

	totalSize := 16
	for _, b := range bodies {
		totalSize += len(b)
	}
	packID := newBodyPackID()
	buf := make([]byte, totalSize)
	copy(buf[:8], bodyPackMagic)
	binary.LittleEndian.PutUint64(buf[8:16], packID)
	offset := uint64(16)
	for i := range fibers {
		if fibers[i].Unparseable {
			fibers[i].BodyOffset = noBodyPackOffset
			fibers[i].BodyLen = 0
			continue
		}
		b := bodies[i]
		copy(buf[offset:], b)
		fibers[i].BodyOffset = offset
		fibers[i].BodyLen = uint32(len(b))
		offset += uint64(len(b))
	}

	if oldUnmap != nil {
		oldUnmap()
	}
	t.freshBodies = nil
	t.idx.BodyPackID = packID
	t.bodyData = buf
	t.bodyUnmap = nil

	// Persist .body first, then .idx referencing packID, so readers never see an
	// .idx pointing to an unwritten pack. Ignore persistence errors cleanly.
	if err := saveCacheFile(t.bodyPath, buf); err == nil {
		if t.ensureMetaSection() && t.ensureRefsSection() {
			if encoded, _, _, encErr := encodeTierIndexFile(t.idx, t.sec1Data, t.sec2Data); encErr == nil {
				_ = saveCacheFile(t.idxPath, encoded)
			}
		}
	}
}

func newBodyPackID() uint64 {
	var b [8]byte
	_, _ = rand.Read(b[:])
	id := binary.LittleEndian.Uint64(b[:])
	if id == 0 {
		id = uint64(time.Now().UnixNano())
	}
	if id == 0 {
		id = 1
	}
	return id
}

func saveCacheFile(target string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		return err
	}
	return atomicfile.WriteUnsynced(target, data, 0o600)
}

func joinCleanPath(root, relSlash string) string {
	if relSlash == "" {
		return root
	}
	if filepath.Separator == '/' {
		return root + "/" + relSlash
	}
	return filepath.Join(root, filepath.FromSlash(relSlash))
}

func persistAndWrapTier(tierRoot, idxPath, bodyPath string, idx *tierIndex, oldSec1, oldSec2 []byte, modTimes []time.Time, freshBodies []string) (*loadedTier, error) {
	encoded, sec1, sec2, err := encodeTierIndexFile(idx, oldSec1, oldSec2)
	if err != nil {
		return nil, err
	}
	_ = saveCacheFile(idxPath, encoded)
	return &loadedTier{
		root:         tierRoot,
		idx:          idx,
		idxPath:      idxPath,
		bodyPath:     bodyPath,
		liveModTimes: modTimes,
		sec1Data:     sec1,
		sec1Checked:  true,
		sec1Valid:    true,
		sec2Data:     sec2,
		sec2Checked:  true,
		sec2Valid:    true,
		freshBodies:  freshBodies,
	}, nil
}

// loadOrBuildTier loads, validates, and incrementally repairs the cached index
// for the resolved directory tree at tierRoot.
func loadOrBuildTier(tierRoot, cacheDir string, captureBodies bool) (*loadedTier, error) {
	scanStart := time.Now()
	key := tierCacheKey(tierRoot)
	idxPath := filepath.Join(cacheDir, "tier-"+key+".idx")
	bodyPath := filepath.Join(cacheDir, "tier-"+key+".body")

	rootFD, err := openDirFD(tierRoot)
	if err != nil {
		return nil, err
	}
	defer closeDirFD(rootFD)

	var (
		idx      *tierIndex
		hdr      tierIndexHeader
		raw      []byte
		rawUnmap func()
	)
	if mapped, unmap, mapErr := mmapReadOnly(idxPath); mapErr == nil && len(mapped) >= tierHeaderSize {
		if h, hErr := decodeTierHeader(mapped); hErr == nil {
			if decoded, decErr := decodeTierSection0(mapped, h); decErr == nil && decoded.TierRoot == tierRoot {
				idx, hdr, raw, rawUnmap = decoded, h, mapped, unmap
			} else {
				unmap()
			}
		} else {
			unmap()
		}
	} else if mapErr == nil {
		unmap()
	}

	if idx == nil {
		built, modTimes, freshBodies, err := buildTierFromScratch(rootFD, tierRoot, scanStart, captureBodies)
		if err != nil {
			return nil, err
		}
		return persistAndWrapTier(tierRoot, idxPath, bodyPath, built, nil, nil, modTimes, freshBodies)
	}

	s1Start := tierHeaderSize + int(hdr.Sec0Len)
	s2Start := s1Start + int(hdr.Sec1Len)
	oldSec1 := raw[s1Start:s2Start]
	oldSec2 := raw[s2Start:]

	// Validate all cached directories and regular fiber files in one parallel pass.
	numDirs := len(idx.Dirs)
	numFibers := len(idx.Fibers)
	dirDirty := make([]bool, numDirs)
	dirMissing := make([]bool, numDirs)
	fiberDirty := make([]bool, numFibers)
	fiberMissing := make([]bool, numFibers)
	liveModTimes := make([]time.Time, numFibers)

	total := numDirs + numFibers
	parallelChunkWork(total, func(start, end int) {
		for k := start; k < end; k++ {
			if k < numDirs {
				d := &idx.Dirs[k]
				if d.PermDenied {
					dirDirty[k] = true
					continue
				}
				st, isDir, _, statErr := lstatRel(rootFD, tierRoot, d.Rel)
				if statErr != nil || !isDir {
					dirDirty[k] = true
					dirMissing[k] = true
					continue
				}
				if st != d.Stamp || isRacyStamp(st, idx.SnapshotTime) {
					dirDirty[k] = true
				}
			} else {
				j := k - numDirs
				cf := &idx.Fibers[j]
				st, _, isReg, statErr := lstatRel(rootFD, tierRoot, cf.RelPath)
				if statErr != nil || !isReg {
					fiberDirty[j] = true
					fiberMissing[j] = true
					continue
				}
				liveModTimes[j] = st.modTime()
				if st != cf.Stamp || isRacyStamp(st, idx.SnapshotTime) {
					fiberDirty[j] = true
				}
			}
		}
	})

	anyDirDirty := false
	anyFiberDirty := false
	for i, dirty := range dirDirty {
		if dirty {
			anyDirDirty = true
		}
		if dirMissing[i] && idx.Dirs[i].Rel != "" {
			markParentDirDirty(idx.Dirs, dirDirty, path.Dir(idx.Dirs[i].Rel))
		}
	}
	for j, dirty := range fiberDirty {
		if dirty {
			anyFiberDirty = true
		}
		if fiberMissing[j] {
			parent := path.Dir(idx.Fibers[j].RelPath)
			if parent == "." {
				parent = ""
			}
			markParentDirDirty(idx.Dirs, dirDirty, parent)
			anyDirDirty = true
		}
	}

	if !anyDirDirty && !anyFiberDirty {
		return &loadedTier{
			root:         tierRoot,
			idx:          idx,
			idxPath:      idxPath,
			bodyPath:     bodyPath,
			liveModTimes: liveModTimes,
			idxUnmap:     rawUnmap,
			sec1Data:     oldSec1,
			sec1CRC:      hdr.Sec1CRC,
			sec2Data:     oldSec2,
			sec2CRC:      hdr.Sec2CRC,
		}, nil
	}

	// Verify old Section 1 and Section 2 before reusing untouched fiber blobs.
	// If either section is corrupt, rebuild cleanly from scratch.
	sec1OK := crc32.Checksum(oldSec1, crc32cTable) == hdr.Sec1CRC
	sec2OK := crc32.Checksum(oldSec2, crc32cTable) == hdr.Sec2CRC
	if !sec1OK || !sec2OK {
		rawUnmap()
		built, modTimes, freshBodies, err := buildTierFromScratch(rootFD, tierRoot, scanStart, captureBodies)
		if err != nil {
			return nil, err
		}
		return persistAndWrapTier(tierRoot, idxPath, bodyPath, built, nil, nil, modTimes, freshBodies)
	}

	if !anyDirDirty {
		var dirtyIdxs []int
		for j, dirty := range fiberDirty {
			if dirty {
				dirtyIdxs = append(dirtyIdxs, j)
			}
		}
		updated := make([]cachedFiber, len(dirtyIdxs))
		updatedMT := make([]time.Time, len(dirtyIdxs))
		parallelChunkWork(len(dirtyIdxs), func(start, end int) {
			for k := start; k < end; k++ {
				j := dirtyIdxs[k]
				old := &idx.Fibers[j]
				cf, mt, _ := parseFiberForIndex(rootFD, tierRoot, old.RelPath, old.InnerID, old.EntryPoint, old.ReportName, false)
				updated[k] = cf
				updatedMT[k] = mt
			}
		})
		changed := false
		for k, j := range dirtyIdxs {
			old := idx.Fibers[j]
			nw := updated[k]
			// Always drop BodyOffset on a dirty/racy re-read so a same-tick
			// body-only edit never reads stale bytes from the .body pack.
			nw.BodyOffset = noBodyPackOffset
			nw.BodyLen = 0
			var oldMeta, oldRefs []byte
			if !old.Unparseable {
				oldMeta = oldSec1[old.MetaOff : old.MetaOff+old.MetaLen]
				oldRefs = oldSec2[old.RefsOff : old.RefsOff+old.RefsLen]
			}
			if nw.Stamp != old.Stamp || nw.Unparseable != old.Unparseable ||
				nw.HasLines != old.HasLines || nw.HasSpecialFold != old.HasSpecialFold || nw.StatusCode != old.StatusCode ||
				nw.NativeKeyMask != old.NativeKeyMask || !slices.Equal(nw.ExtraFieldOrder, old.ExtraFieldOrder) ||
				!bytes.Equal(nw.MetaRaw, oldMeta) || !bytes.Equal(nw.RefsRaw, oldRefs) {
				changed = true
			}
			idx.Fibers[j] = nw
			liveModTimes[j] = updatedMT[k]
		}
		if changed || scanStart.Sub(idx.SnapshotTime) >= racySubSecondWindow {
			idx.SnapshotTime = scanStart
			tier, err := persistAndWrapTier(tierRoot, idxPath, bodyPath, idx, oldSec1, oldSec2, liveModTimes, nil)
			rawUnmap()
			return tier, err
		}
		// Unchanged racy re-read within 50ms: re-encode in memory without disk write.
		_, newSec1, newSec2, err := encodeTierIndexFile(idx, oldSec1, oldSec2)
		rawUnmap()
		if err != nil {
			return nil, err
		}
		return &loadedTier{
			root:         tierRoot,
			idx:          idx,
			idxPath:      idxPath,
			bodyPath:     bodyPath,
			liveModTimes: liveModTimes,
			sec1Data:     newSec1,
			sec1Checked:  true,
			sec1Valid:    true,
			sec2Data:     newSec2,
			sec2Checked:  true,
			sec2Valid:    true,
		}, nil
	}

	repaired, newModTimes, err := repairTier(rootFD, tierRoot, idx, dirDirty, fiberDirty, liveModTimes, scanStart)
	if err != nil {
		rawUnmap()
		return nil, err
	}
	tier, err := persistAndWrapTier(tierRoot, idxPath, bodyPath, repaired, oldSec1, oldSec2, newModTimes, nil)
	rawUnmap()
	return tier, err
}

func markParentDirDirty(dirs []cachedDir, dirDirty []bool, parent string) {
	if parent == "." {
		parent = ""
	}
	for i := range dirs {
		if dirs[i].Rel == parent {
			dirDirty[i] = true
			return
		}
	}
}

type scannedDir struct {
	rel        string
	stamp      fileStamp
	permDenied bool
	reportName string
	entries    []scannedEntry
}

type scannedEntry struct {
	name       string
	kind       uint8
	innerID    string
	entryPoint bool
}

func readDirForIndex(rootFD int, tierRoot, rel string) (scannedDir, []string, error) {
	st, isDir, _, statErr := lstatRel(rootFD, tierRoot, rel)
	if statErr != nil {
		return scannedDir{}, nil, statErr
	}
	if !isDir {
		return scannedDir{}, nil, fmt.Errorf("%s is not a directory", rel)
	}
	absDir := joinCleanPath(tierRoot, rel)
	dirEntries, err := os.ReadDir(absDir)
	if err != nil {
		if errors.Is(err, os.ErrPermission) {
			return scannedDir{rel: rel, stamp: st, permDenied: true}, nil, nil
		}
		return scannedDir{}, nil, err
	}
	reportName := companionName(dirEntries)
	var entries []scannedEntry
	var subdirs []string
	for _, d := range dirEntries {
		name := d.Name()
		if d.Type()&os.ModeSymlink != 0 {
			entries = append(entries, scannedEntry{name: name, kind: entryKindSymlink})
			continue
		}
		if d.IsDir() {
			entries = append(entries, scannedEntry{name: name, kind: entryKindSubdir})
			childRel := name
			if rel != "" {
				childRel = rel + "/" + name
			}
			subdirs = append(subdirs, childRel)
			continue
		}
		if !strings.HasSuffix(name, FileExt) {
			continue
		}
		fileRel := name
		if rel != "" {
			fileRel = rel + "/" + name
		}
		id, ep, ok := fiberIDFromRelativePath(filepath.FromSlash(fileRel))
		if !ok {
			entries = append(entries, scannedEntry{name: name, kind: entryKindLoose})
			continue
		}
		entries = append(entries, scannedEntry{
			name:       name,
			kind:       entryKindFiber,
			innerID:    id,
			entryPoint: ep,
		})
	}
	return scannedDir{
		rel:        rel,
		stamp:      st,
		reportName: reportName,
		entries:    entries,
	}, subdirs, nil
}

func scannedFromCachedDir(d *cachedDir, fibers []cachedFiber) (scannedDir, []string) {
	sd := scannedDir{
		rel:        d.Rel,
		stamp:      d.Stamp,
		permDenied: d.PermDenied,
		reportName: d.ReportName,
		entries:    make([]scannedEntry, len(d.Entries)),
	}
	var subdirs []string
	for i, e := range d.Entries {
		se := scannedEntry{name: e.Name, kind: e.Kind}
		switch e.Kind {
		case entryKindSubdir:
			childRel := e.Name
			if d.Rel != "" {
				childRel = d.Rel + "/" + e.Name
			}
			subdirs = append(subdirs, childRel)
		case entryKindFiber:
			cf := &fibers[e.TargetIdx]
			se.innerID = cf.InnerID
			se.entryPoint = cf.EntryPoint
		}
		sd.entries[i] = se
	}
	return sd, subdirs
}

type pendingFiberParse struct {
	fiberIdx   int
	relPath    string
	innerID    string
	entryPoint bool
	reportName string
}

func buildTierFromScratch(rootFD int, tierRoot string, scanStart time.Time, captureBodies bool) (*tierIndex, []time.Time, []string, error) {
	byRel := make(map[string]scannedDir)
	level := []string{""}
	for len(level) > 0 {
		dirs := make([]scannedDir, len(level))
		subLists := make([][]string, len(level))
		errs := make([]error, len(level))
		parallelChunkWork(len(level), func(start, end int) {
			for i := start; i < end; i++ {
				dirs[i], subLists[i], errs[i] = readDirForIndex(rootFD, tierRoot, level[i])
			}
		})
		var next []string
		for i, rel := range level {
			if errs[i] != nil {
				if rel == "" {
					return nil, nil, nil, errs[i]
				}
				continue
			}
			byRel[rel] = dirs[i]
			next = append(next, subLists[i]...)
		}
		level = next
	}

	idx, pending := flattenScannedTier(tierRoot, scanStart, 0, byRel, nil)
	modTimes := make([]time.Time, len(idx.Fibers))
	var freshBodies []string
	if captureBodies {
		freshBodies = make([]string, len(idx.Fibers))
	}
	parallelChunkWork(len(pending), func(start, end int) {
		for k := start; k < end; k++ {
			p := pending[k]
			cf, mt, body := parseFiberForIndex(rootFD, tierRoot, p.relPath, p.innerID, p.entryPoint, p.reportName, captureBodies)
			idx.Fibers[p.fiberIdx] = cf
			modTimes[p.fiberIdx] = mt
			if captureBodies {
				freshBodies[p.fiberIdx] = body
			}
		}
	})
	return idx, modTimes, freshBodies, nil
}

func repairTier(rootFD int, tierRoot string, old *tierIndex, dirDirty, fiberDirty []bool, oldModTimes []time.Time, scanStart time.Time) (*tierIndex, []time.Time, error) {
	oldDirs := make(map[string]int, len(old.Dirs))
	for i := range old.Dirs {
		oldDirs[old.Dirs[i].Rel] = i
	}
	cleanFibers := make(map[string]cachedFiber, len(old.Fibers))
	cleanModTimes := make(map[string]time.Time, len(old.Fibers))
	for j := range old.Fibers {
		if !fiberDirty[j] {
			rel := old.Fibers[j].RelPath
			cleanFibers[rel] = old.Fibers[j]
			cleanModTimes[rel] = oldModTimes[j]
		}
	}

	byRel := make(map[string]scannedDir, len(old.Dirs))
	level := []string{""}
	for len(level) > 0 {
		var toRead []string
		var next []string
		for _, rel := range level {
			if oldIdx, ok := oldDirs[rel]; ok && !dirDirty[oldIdx] {
				sd, subs := scannedFromCachedDir(&old.Dirs[oldIdx], old.Fibers)
				byRel[rel] = sd
				next = append(next, subs...)
			} else {
				toRead = append(toRead, rel)
			}
		}
		if len(toRead) > 0 {
			dirs := make([]scannedDir, len(toRead))
			subLists := make([][]string, len(toRead))
			errs := make([]error, len(toRead))
			parallelChunkWork(len(toRead), func(start, end int) {
				for i := start; i < end; i++ {
					dirs[i], subLists[i], errs[i] = readDirForIndex(rootFD, tierRoot, toRead[i])
				}
			})
			for i, rel := range toRead {
				if errs[i] != nil {
					if rel == "" {
						return nil, nil, errs[i]
					}
					continue
				}
				byRel[rel] = dirs[i]
				next = append(next, subLists[i]...)
			}
		}
		level = next
	}

	idx, pending := flattenScannedTier(tierRoot, scanStart, old.BodyPackID, byRel, cleanFibers)
	modTimes := make([]time.Time, len(idx.Fibers))
	for i := range idx.Fibers {
		if mt, ok := cleanModTimes[idx.Fibers[i].RelPath]; ok {
			modTimes[i] = mt
		}
	}
	if len(pending) > 0 {
		parallelChunkWork(len(pending), func(start, end int) {
			for k := start; k < end; k++ {
				p := pending[k]
				cf, mt, _ := parseFiberForIndex(rootFD, tierRoot, p.relPath, p.innerID, p.entryPoint, p.reportName, false)
				idx.Fibers[p.fiberIdx] = cf
				modTimes[p.fiberIdx] = mt
			}
		})
	}
	return idx, modTimes, nil
}

func flattenScannedTier(
	tierRoot string,
	scanStart time.Time,
	bodyPackID uint64,
	byRel map[string]scannedDir,
	cleanFibers map[string]cachedFiber,
) (*tierIndex, []pendingFiberParse) {
	idx := &tierIndex{
		TierRoot:     tierRoot,
		SnapshotTime: scanStart,
		BodyPackID:   bodyPackID,
		Dirs:         make([]cachedDir, 0, len(byRel)),
	}
	var pending []pendingFiberParse

	var visit func(rel string) int32
	visit = func(rel string) int32 {
		sd, ok := byRel[rel]
		if !ok {
			return -1
		}
		dirIdx := int32(len(idx.Dirs))
		idx.Dirs = append(idx.Dirs, cachedDir{
			Rel:        sd.rel,
			Stamp:      sd.stamp,
			PermDenied: sd.permDenied,
			ReportName: sd.reportName,
		})
		entries := make([]cachedDirEntry, 0, len(sd.entries))
		for _, se := range sd.entries {
			switch se.kind {
			case entryKindSymlink, entryKindLoose:
				entries = append(entries, cachedDirEntry{Name: se.name, Kind: se.kind, TargetIdx: -1})
			case entryKindSubdir:
				childRel := se.name
				if rel != "" {
					childRel = rel + "/" + se.name
				}
				childIdx := visit(childRel)
				if childIdx >= 0 {
					entries = append(entries, cachedDirEntry{Name: se.name, Kind: entryKindSubdir, TargetIdx: childIdx})
				}
			case entryKindFiber:
				fileRel := se.name
				if rel != "" {
					fileRel = rel + "/" + se.name
				}
				fIdx := int32(len(idx.Fibers))
				if existing, ok := cleanFibers[fileRel]; ok {
					existing.ReportName = sd.reportName
					existing.EntryPoint = se.entryPoint
					existing.InnerID = se.innerID
					idx.Fibers = append(idx.Fibers, existing)
				} else {
					idx.Fibers = append(idx.Fibers, cachedFiber{
						InnerID:    se.innerID,
						RelPath:    fileRel,
						EntryPoint: se.entryPoint,
						ReportName: sd.reportName,
						BodyOffset: noBodyPackOffset,
					})
					pending = append(pending, pendingFiberParse{
						fiberIdx:   int(fIdx),
						relPath:    fileRel,
						innerID:    se.innerID,
						entryPoint: se.entryPoint,
						reportName: sd.reportName,
					})
				}
				entries = append(entries, cachedDirEntry{Name: se.name, Kind: entryKindFiber, TargetIdx: fIdx})
			}
		}
		idx.Dirs[dirIdx].Entries = entries
		return dirIdx
	}

	visit("")
	return idx, pending
}

func parseFiberForIndex(rootFD int, tierRoot, relPath, innerID string, entryPoint bool, reportName string, captureBody bool) (cachedFiber, time.Time, string) {
	cf := cachedFiber{
		InnerID:    innerID,
		RelPath:    relPath,
		EntryPoint: entryPoint,
		ReportName: reportName,
		BodyOffset: noBodyPackOffset,
	}
	st, _, isReg, statErr := lstatRel(rootFD, tierRoot, relPath)
	if statErr != nil || !isReg {
		cf.Unparseable = true
		return cf, time.Time{}, ""
	}
	cf.Stamp = st
	modTime := st.modTime()

	absPath := joinCleanPath(tierRoot, relPath)
	data, err := os.ReadFile(absPath)
	if err != nil {
		cf.Unparseable = true
		return cf, modTime, ""
	}
	fmBytes, bodyStr, err := SplitFrontmatter(data, true)
	if err != nil {
		cf.Unparseable = true
		return cf, modTime, ""
	}
	doc, err := frontmatterDocument(fmBytes)
	if err != nil {
		cf.Unparseable = true
		return cf, modTime, ""
	}
	mapping, err := documentMapping(doc)
	if err != nil {
		cf.Unparseable = true
		return cf, modTime, ""
	}
	f, err := feltFromDocument(innerID, doc)
	if err != nil {
		cf.Unparseable = true
		return cf, modTime, ""
	}

	cf.NativeKeyMask = computeNativeKeyMask(mapping)
	cf.StatusCode = encodeStatusCode(f.Status)
	cf.ExtraFieldOrder = f.ExtraFieldOrder
	cf.HasSpecialFold = containsSpecialFoldRunes(data)

	var extraYAML, extraNodes string
	if len(f.ExtraFields) > 0 {
		cf.HasLines = f.ExtraFields[TriedKey] != nil || f.ExtraFields[AsksKey] != nil
		extraYAML = f.ExtraFieldsYAML()
		encoded, encErr := encodeExtraFields(f)
		if encErr != nil {
			cf.Unparseable = true
			return cf, modTime, ""
		}
		extraNodes = encoded
	}

	body := strings.TrimSpace(bodyStr)
	bodyRefs := extractCachedProseRefs(body)
	outcomeRefs := extractCachedProseRefs(f.Outcome)
	inputs := f.DataFlowInputs()

	cf.MetaRaw = encodeFiberMetaRecord(f, extraYAML, extraNodes)
	cf.RefsRaw = encodeFiberRefsRecord(f.Name, bodyRefs, outcomeRefs, inputs)

	if captureBody {
		return cf, modTime, body
	}
	return cf, modTime, ""
}

func extractCachedProseRefs(text string) []cachedProseRef {
	sites := bodyRefSites(text)
	if len(sites) == 0 {
		return nil
	}
	type refKey struct {
		target         string
		fragment       string
		markdownTarget string
	}
	seen := make(map[refKey]struct{}, len(sites))
	out := make([]cachedProseRef, 0, len(sites))
	for _, site := range sites {
		key := refKey{site.ref.Target, site.ref.Fragment, site.markdownTarget}
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, cachedProseRef{
			Target:         site.ref.Target,
			Fragment:       site.ref.Fragment,
			MarkdownTarget: site.markdownTarget,
		})
	}
	return out
}

// --- Store-level snapshot assembling mounted tiers in exact walk DFS order ---

type indexedFile struct {
	file     fiberFile
	tier     *loadedTier
	fiberIdx int32
	modTime  time.Time
}

type storeSnapshot struct {
	tiers []*loadedTier
	files []indexedFile
	loose []looseFile
}

func (snap *storeSnapshot) close() {
	if snap == nil {
		return
	}
	for _, t := range snap.tiers {
		t.close()
	}
}

func (snap *storeSnapshot) ensureBodyPacks() {
	for _, t := range snap.tiers {
		t.ensureBodyPack()
	}
}

func (snap *storeSnapshot) ensureMetaSections() {
	for _, t := range snap.tiers {
		t.ensureMetaSection()
	}
}

func (snap *storeSnapshot) ensureRefsSections() {
	for _, t := range snap.tiers {
		t.ensureRefsSection()
	}
}

func (snap *storeSnapshot) fiberFiles() []fiberFile {
	out := make([]fiberFile, len(snap.files))
	for i := range snap.files {
		out[i] = snap.files[i].file
	}
	return out
}

func (s *Storage) loadStoreSnapshot(captureBodies bool) (*storeSnapshot, error) {
	if s.memoWalk {
		s.walkMu.Lock()
		defer s.walkMu.Unlock()
		if s.snap != nil {
			return s.snap, nil
		}
		snap, err := s.loadStoreSnapshotOnce(captureBodies)
		if err != nil {
			return nil, err
		}
		s.snap = snap
		return snap, nil
	}
	return s.loadStoreSnapshotOnce(captureBodies)
}

func (s *Storage) loadStoreSnapshotOnce(captureBodies bool) (*storeSnapshot, error) {
	rootResolved, err := filepath.EvalSymlinks(s.root)
	if err != nil {
		return nil, fmt.Errorf("resolving .felt path: %w", err)
	}
	snap := &storeSnapshot{}
	visited := map[string]struct{}{}

	var walkTier func(walkBase, idPrefix string, within []string) error
	var walkDir func(tier *loadedTier, dirIdx int32, idPrefix string, within []string) error

	walkDir = func(tier *loadedTier, dirIdx int32, idPrefix string, within []string) error {
		d := &tier.idx.Dirs[dirIdx]
		dirAbs := joinCleanPath(tier.root, d.Rel)
		if d.PermDenied {
			if idPrefix != "" {
				return nil
			}
			_, err := os.ReadDir(dirAbs)
			if err != nil {
				return err
			}
			return os.ErrPermission
		}
		reportPath := ""
		if d.ReportName != "" {
			reportPath = joinCleanPath(dirAbs, d.ReportName)
		}
		for _, e := range d.Entries {
			switch e.Kind {
			case entryKindSymlink:
				fullPath := joinCleanPath(dirAbs, e.Name)
				target, err := filepath.EvalSymlinks(fullPath)
				if err != nil {
					continue
				}
				info, err := os.Stat(target)
				if err != nil {
					continue
				}
				if info.IsDir() {
					back := idPrefix != "" && slices.ContainsFunc(within, func(base string) bool { return holdsPath(base, target) })
					if back || !insideFeltDir(target) {
						continue
					}
					inner := e.Name
					if d.Rel != "" {
						inner = d.Rel + "/" + e.Name
					}
					nextPrefix := path.Join(idPrefix, inner)
					if err := walkTier(target, nextPrefix, within); err != nil {
						return err
					}
					continue
				}
				if !readableFile(info) {
					continue
				}
				if !strings.HasSuffix(e.Name, FileExt) {
					continue
				}
				rel := e.Name
				if d.Rel != "" {
					rel = d.Rel + "/" + e.Name
				}
				id, ep, ok := fiberIDFromRelativePath(filepath.FromSlash(rel))
				if !ok {
					if logical := path.Join(idPrefix, rel); !hiddenPath(logical) {
						snap.loose = append(snap.loose, looseFile{path: fullPath, rel: logical, symlink: true})
					}
					continue
				}
				if idPrefix != "" {
					id = path.Join(idPrefix, id)
					ep = false
				}
				snap.files = append(snap.files, indexedFile{
					file:     fiberFile{id: id, path: fullPath, canonical: false, entryPoint: ep, reportPath: reportPath},
					tier:     nil,
					fiberIdx: -1,
				})

			case entryKindSubdir:
				if err := walkDir(tier, e.TargetIdx, idPrefix, within); err != nil {
					return err
				}

			case entryKindFiber:
				cf := &tier.idx.Fibers[e.TargetIdx]
				id, ep := cf.InnerID, cf.EntryPoint
				if idPrefix != "" {
					id = idPrefix + "/" + id
					ep = false
				}
				fullPath := joinCleanPath(tier.root, cf.RelPath)
				snap.files = append(snap.files, indexedFile{
					file:     fiberFile{id: id, path: fullPath, canonical: true, entryPoint: ep, reportPath: reportPath},
					tier:     tier,
					fiberIdx: e.TargetIdx,
					modTime:  tier.liveModTimes[e.TargetIdx],
				})

			case entryKindLoose:
				rel := e.Name
				if d.Rel != "" {
					rel = d.Rel + "/" + e.Name
				}
				logical := rel
				if idPrefix != "" {
					logical = idPrefix + "/" + rel
				}
				if !hiddenPath(logical) {
					snap.loose = append(snap.loose, looseFile{
						path:    joinCleanPath(dirAbs, e.Name),
						rel:     logical,
						symlink: false,
					})
				}
			}
		}
		return nil
	}

	walkTier = func(walkBase, idPrefix string, within []string) error {
		walkBaseResolved, err := filepath.EvalSymlinks(walkBase)
		if err != nil {
			return nil
		}
		if _, seen := visited[walkBaseResolved]; seen {
			return nil
		}
		visited[walkBaseResolved] = struct{}{}
		tier, err := loadOrBuildTier(walkBaseResolved, s.cacheDir, captureBodies)
		if err != nil {
			if idPrefix != "" && errors.Is(err, os.ErrPermission) {
				return nil
			}
			return err
		}
		snap.tiers = append(snap.tiers, tier)
		snap.files = slices.Grow(snap.files, len(tier.idx.Fibers))
		within = append(slices.Clone(within), walkBaseResolved)
		return walkDir(tier, 0, idPrefix, within)
	}

	if err := walkTier(rootResolved, "", nil); err != nil {
		snap.close()
		return nil, fmt.Errorf("walking .felt directory: %w", err)
	}
	return snap, nil
}
